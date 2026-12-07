import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ops } from '../dist/cli/ops.js';
import { withLease } from '../dist/engine/lease.js';
import { FileStateStore, transcriptSink } from '../dist/engine/store.js';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fw-ops-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new FileStateStore(root) };
}

function capture(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => { lines.push(line); });
  return lines;
}

test('transcript storage redacts values and appends one durable marker at the 2 MiB cap', async t => {
  const { root, store } = await fixture(t);
  const secret = 'synthetic-ops-credential-do-not-store';
  const prior = process.env.OPS_API_KEY;
  process.env.OPS_API_KEY = secret;
  t.after(() => { if (prior === undefined) delete process.env.OPS_API_KEY; else process.env.OPS_API_KEY = prior; });
  const sink = transcriptSink(store, 'run');
  sink.emit({ type: 'stderr', text: 'Key ' + secret });
  await sink.flush();
  const payload = 'x'.repeat(128 * 1024 - 1);
  await Promise.all(Array.from({ length: 24 }, () => store.appendTranscript('run', { type: 'assistant', text: payload })));
  await new FileStateStore(root).appendTranscript('run', { type: 'assistant', text: 'record after cap' });
  const location = join(root, '.agent-runtime', 'runs', 'run', 'transcript.jsonl');
  const body = await readFile(location, 'utf8');
  const info = await stat(location);
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o600);
  assert(info.size > 1024 * 1024 && info.size <= 2 * 1024 * 1024);
  assert(!body.includes(secret));
  assert(!body.includes('record after cap'));
  const entries = await store.readTranscript('run');
  assert.equal(entries[0]?.text, 'Key [REDACTED]');
  assert.equal(entries.filter(entry => entry.type === 'truncated').length, 1);
  assert.equal(entries.at(-1)?.type, 'truncated');
});

test('runs excludes ledgers, orders by activity and applies the requested limit', async t => {
  const { root, store } = await fixture(t);
  await store.writeState('first', { stage: 'Developing' });
  await store.appendTranscript('first', { type: 'session', model: 'model-one', sessionId: 'live-native-session' });
  await store.writeState('latest', { stage: 'Paused', qa: 'blocked', sessionId: 'session-123' });
  await store.writeState('test-claims-this', { status: 'claimed' });
  await store.writeState('remote-this', { status: 'running' });
  await store.writeState('gitlab-this', { stage: 'Done' });
  for (const file of ['state.json', 'transcript.jsonl']) {
    await utimes(join(root, '.agent-runtime', 'runs', 'first', file), new Date(1000), new Date(1000));
  }
  const lines = capture(t);
  assert.equal(await ops('runs', ['--project', root, '--json', '--limit', '2']), 0);
  const rows = JSON.parse(lines[0]);
  assert.deepEqual(rows.map(row => row.runId), ['latest', 'first']);
  assert.equal(rows[0].sessionId, 'session-123');
  assert.equal(rows[1].model, 'model-one');
  assert.equal(rows[1].sessionId, 'live-native-session');
  assert.equal(await ops('runs', ['--project', root, '--json', '--limit', '1']), 0);
  assert.equal(JSON.parse(lines[1]).length, 1);
  await assert.rejects(ops('runs', ['--project', root, '--limit', '201']), /between 1 and 200/);
});

test('logs renders snapshots and follows by byte offset until paused', async t => {
  const { root, store } = await fixture(t);
  await store.writeState('run', { stage: 'Developing' });
  await store.appendTranscript('run', { type: 'assistant', text: 'first 中文' });
  const lines = capture(t);
  const opts = ['--project', root, '--run', 'run'];
  assert.equal(await ops('logs', opts), 0);
  assert.match(lines[0], /assistant {2}first 中文/);
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), 'logs', ...opts, '--raw', '-f'], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const signal = AbortSignal.timeout(7000);
  const finished = once(child, 'close', { signal });
  void finished.catch(() => {});
  let output = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  await once(child.stdout, 'data', { signal });
  await store.appendTranscript('run', { type: 'tool', text: 'second 日志' });
  await store.writeState('run', { stage: 'Paused' });
  assert.equal((await finished)[0], 0);
  assert.deepEqual(output.trimEnd().split('\n').map(line => JSON.parse(line).text), ['first 中文', 'second 日志']);
});

test('steer accepts message and safe file input, redacts before saving, and refuses QA and a held lease', async t => {
  const { root, store } = await fixture(t);
  const initial = { stage: 'Paused', paused_from_stage: 'FixingProduct', config_hash: 'same-hash' };
  const manifest = '{"config_hash":"same-hash"}';
  await store.writeState('dev', initial);
  await store.writeArtifact('dev', 'delivery-input.json', manifest);
  const opts = ['--project', root, '--run', 'dev'];
  const file = join(root, 'instruction.txt');
  const secret = 'synthetic-correction-secret-key';
  await writeFile(file, `Authorization: Bearer ${secret}\nKeep focused on the approved fix.`);
  capture(t);
  assert.equal(await ops('steer', [...opts, '--message', 'Review the duplicate receipt check.']), 0);
  assert.equal(await ops('steer', [...opts, '--file', file]), 0);
  assert.deepEqual(await store.readState('dev'), initial);
  assert.equal(await store.readArtifact('dev', 'delivery-input.json'), manifest);
  const interventions = await store.readInterventions('dev');
  assert.equal(interventions.length, 2);
  assert.equal(interventions[1].stage_hint, 'FixingProduct');
  assert.match(interventions[1].message, /\[REDACTED\]/);
  assert(!JSON.stringify(interventions).includes(secret));
  await withLease(root, 'dev', () => assert.rejects(ops('steer', [...opts, '--message', 'Try once.']), /pause --run dev/));
  for (const rejected of [{ stage: 'ReadyForTest' }, { stage: 'Testing' }, { stage: 'Paused', paused_from_stage: 'Testing' }, { stage: 'Done' }]) {
    await store.writeState('qa', rejected);
    await assert.rejects(ops('steer', ['--project', root, '--run', 'qa', '--message', 'Change checks.']), /unavailable/);
  }
  for (const invalid of ['', 'Bearer synthetic-correction-secret-key', 'x'.repeat(8193)]) {
    await writeFile(file, invalid);
    await assert.rejects(ops('steer', [...opts, '--file', file]), /redaction|at most 8 KiB/);
  }
  assert.equal((await store.readInterventions('dev')).length, 2);
});
