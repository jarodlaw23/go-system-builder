import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAgentAdapter } from '../dist/adapters/index.js';
import type { AgentRequest, TranscriptEntry } from '../dist/adapters/interface.js';
import { REDACTED, TRUNCATED_LINE, runProcess } from '../dist/adapters/process-tree.js';
import { publishDelivery, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig } from '../dist/config/loader.js';
import { assembleStageContext } from '../dist/engine/prompt-builder.js';
import { deliveryClientId, readFastFix, runDelivery, runSnapshot, verifySealedPass,
  type DeliveryActions, type DeliveryInput, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { createProgressReporter } from '../dist/engine/run-observability.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';
import { OrcaBridge, finalizeOrcaRun } from '../dist/integrations/orca.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const runCliProcess = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

// Streams and configuration

async function streamFixture(t: TestContext, kind: 'codex' | 'claude' = 'claude') {
  const cwd = await mkdtemp(join(tmpdir(), 'v053-stream-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'client.mjs');
  const entries: TranscriptEntry[] = [];
  const launch = (options: Partial<AgentRequest> = {}) => createAgentAdapter(kind).run({
    cwd, runtime: { kind, node_script_path: script }, model: 'fixture', prompt: 'Inspect the fixture.',
    toolProfile: { allowed_tools: [] }, stage: 'test', outputPath: 'unused', timeoutMs: 5_000,
    onTranscript: entry => entries.push(entry), ...options,
  });
  return { cwd, launch, entries, write: (source: string) => writeFile(script, source) };
}

const streamSuccess = 'console.log(JSON.stringify({ type: "result", result: \'{"ok":true}\' }));';

test('v053 native stream preserves NDJSON progress while protecting cross-line PEM', async t => {
  const fixture = await streamFixture(t);
  const pemStartHead = '-----' + 'BEGIN PRIV';
  const pemStartTail = 'ATE KEY-----';
  const pemEnd = '-----' + 'END PRIVATE KEY-----';
  await fixture.write([
    `const marker = ${JSON.stringify(pemStartHead + pemStartTail)};`,
    'const item = { type: "text", text: "before " + marker + "\\nprivate structured fixture" };',
    'console.log(JSON.stringify({ type: "assistant", message: { content: [item] } }));',
    'process.stdout.write(JSON.stringify({ type: "result", result: \'{"ok":true}\' }));',
  ].join('\n'));
  const outcome = await fixture.launch({ floodLimit: { maxLines: 1, windowMs: 1_000 } });
  assert.equal(outcome.fileOut, '{"ok":true}');
  assert.deepEqual(fixture.entries.map(entry => entry.text), ['before [REDACTED]', 'completed']);

  const lines: Record<'stdout' | 'stderr', string[]> = { stdout: [], stderr: [] };
  await runProcess({
    binary: process.execPath, cwd: fixture.cwd, timeoutMs: 5_000, lineLimitBytes: 80,
    args: ['-e', [
      `process.stdout.write("x".repeat(100) + ${JSON.stringify(pemStartHead)});`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(pemStartTail + '\nprivate stdout fixture\n')} +`,
      `  ${JSON.stringify('{"type":"result","result":"private embedded material"}\n' + pemEnd + '\nafter\n')}), 40);`,
      `process.stderr.write(${JSON.stringify(pemStartHead + pemStartTail + '\nprivate stderr fixture\n' + pemEnd + '\nafter\n')});`,
    ].join('\n')],
    onLine: (stream, line) => lines[stream].push(line),
  });
  assert.deepEqual(lines.stdout, [TRUNCATED_LINE, REDACTED, REDACTED, REDACTED, 'after']);
  assert.deepEqual(lines.stderr, [REDACTED, REDACTED, REDACTED, 'after']);
});

test('v053 native stream flood counts each anomaly kind and clears on recognized progress', async t => {
  const fixture = await streamFixture(t);
  for (const sample of ['unexpected text', REDACTED, 'x'.repeat(131_073), '{"type":"unknown"}']) {
    fixture.entries.length = 0;
    await fixture.write([
      'const sample = ' + JSON.stringify(sample) + ';',
      'console.log(sample); console.log(sample); process.stdout.write(sample);',
    ].join('\n'));
    await assert.rejects(fixture.launch({ floodLimit: { maxLines: 3, windowMs: 5_000 } }), /\[AW_STREAM_FLOOD\]/);
    assert.equal(fixture.entries.filter(entry => entry.text?.includes('[AW_STREAM_FLOOD]')).length, 1);
  }
  fixture.entries.length = 0;
  await fixture.write([
    'console.log("unexpected text");',
    'for (let i = 0; i < 30; i++) console.log("[claude-code:unrecognized_model] configured alias");',
    'console.log(JSON.stringify({ type: "assistant" }));',
    'console.log("unexpected text");',
    streamSuccess,
  ].join('\n'));
  assert.equal((await fixture.launch({ floodLimit: { maxLines: 2, windowMs: 5_000 } })).fileOut, '{"ok":true}');
  assert.doesNotMatch(JSON.stringify(fixture.entries), /unrecognized_model/);

  await fixture.write([
    'console.log("unexpected text"); console.log("unexpected text");',
    'setTimeout(() => { console.log("unexpected text"); console.log("unexpected text"); ' + streamSuccess + ' }, 300);',
  ].join('\n'));
  assert.equal((await fixture.launch({ floodLimit: { maxLines: 3, windowMs: 150 } })).fileOut, '{"ok":true}');
});

test('v053 native stream default flood fuse waits for process-group cleanup', async t => {
  const fixture = await streamFixture(t, 'codex');
  const heartbeat = join(fixture.cwd, 'heartbeat');
  const workerPid = join(fixture.cwd, 'pid');
  const worker = [
    'const fs = require("node:fs");',
    'process.on("SIGTERM", () => {});',
    'fs.writeFileSync(' + JSON.stringify(workerPid) + ', String(process.pid));',
    'fs.writeFileSync(' + JSON.stringify(heartbeat) + ', ".");',
    'setInterval(() => fs.appendFileSync(' + JSON.stringify(heartbeat) + ', "."), 20);',
    'console.log("ready");',
  ].join('\n');
  await fixture.write([
    'import { spawn } from "node:child_process";',
    'process.on("SIGTERM", () => {});',
    'const worker = spawn(process.execPath, ["-e", ' + JSON.stringify(worker) + ']);',
    'worker.stdout.once("data", () => {',
    '  for (let i = 0; i < 300; i++) console.log("[REDACTED]");',
    '});',
  ].join('\n'));
  try {
    await assert.rejects(fixture.launch(), /\[AW_STREAM_FLOOD\].*300/);
    const before = await readFile(heartbeat, 'utf8');
    assert.ok(before.length > 0);
    await delay(100);
    assert.equal(await readFile(heartbeat, 'utf8'), before);
  } finally {
    const pid = Number(await readFile(workerPid, 'utf8').catch(() => '0'));
    if (pid > 0) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
  }
});

test('v053 native stream optional stall fuse only resets on structured progress and preserves first cause', async t => {
  const fixture = await streamFixture(t);
  await fixture.write([
    'console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fixture-stall-session" }));',
    'const noise = setInterval(() => console.error("alive"), 50);',
    'setTimeout(() => { clearInterval(noise); ' + streamSuccess + ' }, 1_200);',
  ].join('\n'));
  assert.equal((await fixture.launch()).fileOut, '{"ok":true}');
  await assert.rejects(fixture.launch({ stallTimeoutMs: 600 }), /\[AW_STAGE_STALL\]/);
  assert.ok(fixture.entries.some(entry => entry.type === 'stderr' && entry.text === 'alive'));
  const timedOut = await fixture.launch({ timeoutMs: 300, stallTimeoutMs: 600 });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.aborted, false);
  assert.notEqual(timedOut.exitCode, 0);
  assert.equal(timedOut.sessionId, 'fixture-stall-session');

  const controller = new AbortController();
  const cancelled = await fixture.launch({
    signal: controller.signal, stallTimeoutMs: 600,
    onTranscript: entry => { if (entry.type === 'stderr') controller.abort(new Error('Fixture cancellation')); },
  });
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.timedOut, false);
  assert.notEqual(cancelled.exitCode, 0);
  assert.equal(cancelled.sessionId, 'fixture-stall-session');
  await fixture.write([
    'const progress = setInterval(() => console.log(JSON.stringify({ type: "assistant" })), 100);',
    'setTimeout(() => { clearInterval(progress); ' + streamSuccess + ' }, 1_200);',
  ].join('\n'));
  assert.equal((await fixture.launch({ stallTimeoutMs: 600 })).fileOut, '{"ok":true}');
  await assert.rejects(fixture.launch({
    runtime: { kind: 'claude', binary_path: join(fixture.cwd, 'missing-executable') },
    stallTimeoutMs: 600,
  }), /Could not start configured executable \(ENOENT\)/);
});

test('v053 configuration leaves the legacy hash intact and validates the three optional settings', async t => {
  const { cwd } = await streamFixture(t);
  const command = { command: 'node', args: ['--version'] };
  const globalPath = join(cwd, 'config.json');
  await writeFile(globalPath, JSON.stringify({
    default_profile: 'fixture', dispatcher_host: 'fixture-host', allowed_trigger_users: ['fixture-user'],
    profiles: { fixture: { model: 'fixture', runtime: 'mock', agent_host: 'local', tool_profile: 'read',
      execution_target: 'mock', environment_target: 'test' } },
    runtimes: { mock: { kind: 'mock' } }, agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { read: { allowed_tools: [] } }, execution_targets: { mock: { kind: 'mock' } },
    environment_targets: { test: { kind: 'isolated_test', expected_build_id: 'fixture',
      prepare: command, reset_data: command, teardown: command, verify_identity: command } },
  }));
  const base = { projectRoot: cwd, globalPath, ignoreExternalBinding: true };
  const before = await loadConfig(base);
  assert.equal(before.config_hash, '5ba4897e05d6c7b4f6a4cac4dfbe1d15a7ccb3a9cad4cc21da9c6a17ad977782');
  const settings = { stage_stall_timeout_ms: 60_000, max_reverify: 0, fast_fix_on_check_failure: false };
  for (const key of Object.keys(settings)) assert.equal(Object.hasOwn(before.config, key), false);
  const after = await loadConfig({ ...base, override: settings });
  for (const [key, value] of Object.entries(settings)) assert.equal(after.config[key as keyof typeof settings], value);
  assert.notEqual(after.config_hash, before.config_hash);
  for (const [key, value] of [
    ['stage_stall_timeout_ms', 59_999], ['stage_stall_timeout_ms', 7_200_001],
    ['max_reverify', -1], ['max_reverify', 11], ['max_reverify', 1.25],
    ['fast_fix_on_check_failure', 'false'],
  ] as const) {
    await assert.rejects(loadConfig({ ...base, override: { [key]: value } }), new RegExp(key));
  }
});

// Observability and Orca

async function obsFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aw-observe-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: new FileStateStore(root) };
}

test('progress reports redacted single-line events and stops its heartbeat', async t => {
  const secret = 'synthetic-progress-secret-value';
  const oldToken = process.env.OBS_TEST_PASSWORD;
  process.env.OBS_TEST_PASSWORD = secret;
  t.after(() => {
    if (oldToken === undefined) delete process.env.OBS_TEST_PASSWORD;
    else process.env.OBS_TEST_PASSWORD = oldToken;
  });
  const lines: string[] = [];
  const stream = { write(data: string | Uint8Array) { lines.push(String(data)); return true; } };
  const progress = createProgressReporter({ stream, enabled: true, heartbeatMs: 8, runId: 'observed' });
  try {
    progress.onStage('ReadyForTest', `${secret}\x1b[31m\u2028正在准备`);
    progress.onCheck('fixed-e2e', 1, 42, '2 tests');
    progress.onTranscript({ type: 'workflow', text: '证据已生成' });
    progress.onTranscript({ type: 'stdout', text: '[REDACTED]' });
    await delay(24);
    assert.match(lines.join(''), /ReadyForTest.*\[REDACTED\].*正在准备/);
    assert.match(lines.join(''), /fixed-e2e.*exit 1.*42 ms.*2 tests/);
    assert.match(lines.join(''), /证据已生成/);
    assert.match(lines.join(''), /heartbeat.*ReadyForTest/);
    assert.ok(lines.every(line => !line.includes(secret) && !/[\x1b\u2028]/.test(line) && line.split('\n').length === 2));
  } finally { progress.stop(); }
  const count = lines.length;
  progress.onNotice('should be quiet');
  const silent = createProgressReporter({ stream, enabled: false, heartbeatMs: 8 });
  silent.onStage('Testing');
  silent.stop();
  await delay(24);
  assert.equal(lines.length, count);
});

test('status preserves JSON and shows recorded timing, sampled redaction, and distinct candidate attempts', async t => {
  const { root, store } = await obsFixture(t);
  const sha = 'a'.repeat(40), oldState = { stage: 'Paused', candidateSha: sha };
  const stageStartedAt = '2026-01-01T02:00:00.000Z', stageDeadlineAt = '2099-01-01T03:00:00.000Z';
  const runId = 'observed', planKey = 'OBS-SUMMARY';
  await store.writeState('old', oldState);
  await store.writeArtifact('old', 'delivery-input.json', JSON.stringify({ task: { plan_key: planKey } }));
  const state = { ...oldState, runId, stage: 'ReadyForTest', stageStartedAt, stageDeadlineAt,
    productFixes: 1, testFixes: 2, selfFixes: 0, reverifyFromRunId: 'old', reverifyDepth: 1, reverifyAttempts: 1 };
  await store.writeState(runId, state);
  await store.writeArtifact(runId, 'delivery-input.json', JSON.stringify({ task: { plan_key: planKey }, reverify: true }));
  await store.writeArtifact(runId, 'reverify-reservation.json', JSON.stringify({ planKey, candidateSha: sha, reverifyFromRunId: 'old', reverifyDepth: 1, reverifyAttempts: 1 }));
  await store.writeArtifact(runId, 'telemetry.json', JSON.stringify({ totals: { inputTokens: 33, outputTokens: 2, cachedInputTokens: 5 } }));
  await store.appendTranscript(runId, { type: 'stderr', text: '[REDACTED]' });
  await store.appendTranscript(runId, { type: 'assistant', text: 'x'.repeat(70 * 1024) });
  await store.appendTranscript(runId, { type: 'stdout', text: '[REDACTED]' });
  await store.appendTranscript(runId, { type: 'stderr', text: '[REDACTED]' });
  await store.writeState('legacy-sibling', oldState);
  await store.writeArtifact('legacy-sibling', 'delivery-input.json', JSON.stringify({ task: { plan_key: planKey }, reverify: true }));
  await store.writeState('damaged-sibling', oldState);
  await store.writeArtifact('damaged-sibling', 'local-recipe.json', JSON.stringify({ recipe: { planKey } }));
  await store.writeArtifact('damaged-sibling', 'delivery-input.json', '{');
  await symlink(join(root, '.agent-runtime', 'runs', 'legacy-sibling'), join(root, '.agent-runtime', 'runs', 'symlink-sibling'), 'dir');
  const cli = (...args: string[]) => runCliProcess(process.execPath, [cliEntry, ...args, '--project', root]);
  assert.deepEqual(JSON.parse((await cli('status', '--run', runId)).stdout), state);
  const summary = (await cli('status', '--run', runId, '--summary')).stdout;
  assert.ok(summary.includes(stageStartedAt) && summary.includes(stageDeadlineAt));
  assert.match(summary, /\[REDACTED\] 计数（尾部样本[^\n]* 2\n/);
  assert.match(summary, /reverifyDepth 1.*reverifyAttempts 3/);
  assert.match(summary, /Token 累计 输入 33.*输出 2.*缓存输入 5/);
  assert.match(summary, /返修次数 产品 1.*测试 2.*自检 0/);
  assert.match(summary, /疑似同链运行记录损坏或不可读 damaged-sibling/);
  assert.match((await cli('status', '--run', 'old', '--summary')).stdout, /stageStartedAt 未知\n.*stageDeadlineAt 未知/);
  await assert.rejects(cli('logs', '--run', runId, '--summary'), /--summary is only supported by status/);
  await assert.rejects(cli('status', '--run', runId, '--force-reverify'), /--force-reverify is only supported by reverify/);
});

async function obsWaitFor(condition: () => boolean) {
  const limit = Date.now() + 5_000;
  while (!condition()) {
    assert.ok(Date.now() < limit, 'timed out waiting for followed output');
    await delay(25);
  }
}

test('logs follow collapses across reads and on idle while snapshots and raw JSONL retain events', async t => {
  const { root, store } = await obsFixture(t);
  const runId = 'followed';
  const args = [cliEntry, 'logs', '--project', root, '--run', runId];
  await store.writeState(runId, { stage: 'Developing' });
  await store.appendTranscript(runId, { type: 'assistant', text: 'initial event' });
  await store.appendTranscript(runId, { type: 'stdout', runtime: 'codex', model: 'model-1', text: '[REDACTED]' });
  const snapshot = await runCliProcess(process.execPath, args);
  assert.match(snapshot.stdout.split('\n')[0]!, /assistant.*initial event/);
  assert.equal(snapshot.stderr, '');
  const child = spawn(process.execPath, [...args, '-f'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const done = once(child, 'close', { signal: AbortSignal.timeout(7_000) });
  void done.catch(() => undefined);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '', stderr = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { stderr += data; });
  await obsWaitFor(() => output.includes('initial event'));
  await delay(150);
  await store.appendTranscript(runId, { type: 'stdout', runtime: 'codex', model: 'model-1', text: '[REDACTED]' });
  await store.appendTranscript(runId, { type: 'stdout', runtime: 'codex', model: 'model-2', text: '[REDACTED]' });
  await store.appendTranscript(runId, { type: 'stdout', runtime: 'codex', model: 'model-2', text: '[REDACTED]' });
  const collapsed = '[已折叠 2 条连续 [REDACTED] 输出]';
  await obsWaitFor(() => output.split(collapsed).length === 3);
  await store.appendTranscript(runId, { type: 'assistant', text: 'last event' });
  await store.writeState(runId, { stage: 'Paused' });
  assert.equal((await done)[0], 0);
  assert.match(stderr, /followed.*Developing/);
  assert.ok(!output.includes('followed') && output.includes('last event'));
  const raw = await runCliProcess(process.execPath, [...args, '-f', '--raw']);
  assert.equal(raw.stderr, '');
  assert.equal(raw.stdout, await readFile(join(root, '.agent-runtime', 'runs', runId, 'transcript.jsonl'), 'utf8'));
});

test('Orca bridge observes only main and refuses destructive actions on main aliases or unregistered checkouts', async t => {
  const { root } = await obsFixture(t);
  const repo = join(root, 'repo'), alias = join(root, 'repo-alias'), unrelated = join(root, 'unrelated');
  const bin = join(root, 'bin'), callsPath = join(root, 'orca-calls.jsonl');
  const taskBranch = 'workflow/obs-orca', planKey = 'OBS-ORCA';
  const managed = join(root, 'registered-child'), childBranch = 'workflow/registered-child';
  await Promise.all([mkdir(repo), mkdir(bin), mkdir(unrelated)]);
  const git = async (cwd: string, ...args: string[]) => (await runCliProcess('git', args, { cwd })).stdout.trim();
  const seed = async (cwd: string) => {
    await git(cwd, 'init', '-q', '-b', taskBranch);
    await writeFile(join(cwd, 'tracked'), 'committed\n');
    await git(cwd, 'add', 'tracked');
    await git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'initial');
    await writeFile(join(cwd, 'tracked'), 'uncommitted\n');
    await writeFile(join(cwd, 'untracked'), 'preserved\n');
  };
  await seed(repo);
  await seed(unrelated);
  await symlink(repo, alias, 'dir');
  const sha = await git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(bin, 'orca'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');
const worktree = { path: ${JSON.stringify(alias)}, branch: ${JSON.stringify(taskBranch)} };
const child = { path: ${JSON.stringify(managed)}, branch: ${JSON.stringify(childBranch)} };
console.log(JSON.stringify({ ok: true, result: { worktree, worktrees: [worktree, child] } }));
`, { mode: 0o755 });
  for (const name of ['AGENT_WORKFLOW_ORCA', 'AGENT_WORKFLOW_ORCA_MODE', 'AGENT_WORKFLOW_ORCA_BIN', 'ORCA_CLI_COMMAND', 'ORCA_AGENT_SESSION_ID', 'PATH']) {
    const value = process.env[name];
    t.after(() => { if (value === undefined) delete process.env[name]; else process.env[name] = value; });
    if (name !== 'PATH') delete process.env[name];
  }
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
  process.env.AGENT_WORKFLOW_ORCA = '0';
  process.env.AGENT_WORKFLOW_ORCA_MODE = 'bridge';
  const store = new FileStateStore(repo);
  const bridge = (runId: string) => new OrcaBridge({ repo, runId, planKey, store });
  const start = { devLabel: 'verified model', taskBranch, baseSha: sha };
  await bridge('disabled').onRunStart(start);
  await assert.rejects(readFile(callsPath, 'utf8'), { code: 'ENOENT' });
  delete process.env.AGENT_WORKFLOW_ORCA;
  await store.writeArtifact('old-orca', 'orca-bridge.json', JSON.stringify({ taskBranch, taskWorktreePath: alias, terminalCreated: true, terminalTarget: 'child' }));
  const active = bridge('old-orca');
  await active.onRunStart(start);
  await bridge('old-orca').onRunStart(start);
  await active.onWorktreeActive(alias, 'qa', 'model');
  await active.onHandoffReady({ shortSha: sha.slice(0, 8), qaLabel: 'model' });
  await active.onRunSettled({ stage: 'AwaitingMerge', candidateSha: sha, changedFiles: ['tracked'] });
  await finalizeOrcaRun(repo, store, 'old-orca', planKey, 'completed');
  const calls = async () => (await readFile(callsPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const observed = await calls();
  const terminals = observed.filter(args => args[0] === 'terminal' && args[1] === 'create');
  assert.equal(terminals.length, 1);
  assert.ok(terminals[0]?.includes(`path:${repo}`) && terminals[0]?.includes(`Workflow · ${planKey}`));
  assert.ok(observed.every(args => !args.includes('--display-name') && !(args[0] === 'worktree' && ['create', 'rm'].includes(args[1]!))));
  assert.ok(observed.filter(args => args[0] === 'worktree' && args[1] === 'set').every(args => args.includes(`path:${repo}`)));
  await bridge('new-orca').onRunStart(start);
  const saved = JSON.parse((await store.readArtifact('new-orca', 'orca-bridge.json'))!);
  assert.deepEqual(saved, { terminalCreated: true, terminalTarget: 'main' });

  delete process.env.AGENT_WORKFLOW_ORCA_MODE;
  process.env.AGENT_WORKFLOW_ORCA = '1';
  for (const [index, taskWorktreePath] of [undefined, alias, repo, unrelated].entries()) {
    const runId = `unsafe-orca-${index}`;
    await store.writeArtifact(runId, 'orca-bridge.json', JSON.stringify({ taskBranch, taskWorktreePath, taskWorktreeOwned: true }));
    await bridge(runId).onRunSettled({ stage: 'AwaitingMerge', candidateSha: sha });
    await finalizeOrcaRun(repo, store, runId, planKey, 'completed');
  }
  const branchReuse = bridge('candidate-on-main');
  await branchReuse.onRunStart(start);
  const reused = JSON.parse((await store.readArtifact('candidate-on-main', 'orca-bridge.json'))!);
  assert.deepEqual(reused, { terminalCreated: true, terminalTarget: 'main' });
  await git(repo, 'worktree', 'add', '-q', '-b', childBranch, managed, sha);
  const borrowed = bridge('borrowed-orca');
  await borrowed.onRunStart({ ...start, taskBranch: childBranch });
  const borrowedState = JSON.parse((await store.readArtifact('borrowed-orca', 'orca-bridge.json'))!);
  assert.equal(borrowedState.taskWorktreePath, managed);
  assert.equal(borrowedState.taskWorktreeOwned, false);
  await borrowed.onWorktreeActive(repo, 'dev', 'model');
  assert.ok((await calls()).at(-1)?.includes(`path:${managed}`));
  await finalizeOrcaRun(repo, store, 'borrowed-orca', planKey, 'todo');
  await store.writeArtifact('legacy-orca', 'orca-bridge.json', JSON.stringify({ taskBranch: childBranch, taskWorktreePath: managed }));
  await finalizeOrcaRun(repo, store, 'legacy-orca', planKey, 'completed');
  assert.ok((await calls()).every(args => !(args[0] === 'worktree' && args[1] === 'rm')));

  await writeFile(join(managed, 'tracked'), 'superseded\n');
  await writeFile(join(managed, 'untracked'), 'discarded\n');
  await store.writeArtifact('registered-orca', 'orca-bridge.json', JSON.stringify({
    taskBranch: childBranch, taskWorktreePath: managed, taskWorktreeOwned: true,
  }));
  await bridge('registered-orca').onRunSettled({ stage: 'AwaitingMerge', candidateSha: sha });
  assert.equal(await readFile(join(managed, 'tracked'), 'utf8'), 'committed\n');
  await assert.rejects(readFile(join(managed, 'untracked'), 'utf8'), { code: 'ENOENT' });
  await finalizeOrcaRun(repo, store, 'registered-orca', planKey, 'completed');
  const removals = (await calls()).filter(args => args[0] === 'worktree' && args[1] === 'rm');
  assert.equal(removals.length, 1);
  assert.ok(removals[0]?.includes(`path:${managed}`));
  for (const cwd of [repo, unrelated]) {
    assert.equal(await readFile(join(cwd, 'tracked'), 'utf8'), 'uncommitted\n');
    assert.equal(await readFile(join(cwd, 'untracked'), 'utf8'), 'preserved\n');
  }
});

// Fast-fix engine

async function fastFixFixture(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'aw-053-fastfix-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const design = 'docs/design.md';
  const app = 'app.js';
  await mkdir(join(repo, 'docs'));
  await writeFile(join(repo, design), '# Delivery\n\nAC-1: The fixed check succeeds.\n');
  await writeFile(join(repo, app), 'export const app = 1;\n');
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await git(repo, ['init']);
  await git(repo, ['config', 'user.name', 'Fast Fix Fixture']);
  await git(repo, ['config', 'user.email', 'fast-fix@example.invalid']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'Baseline']);
  const baseSha = await headSha(repo);
  const input: DeliveryInput = {
    repo, runId: 'fast-fix-engine', baseSha, approval: { designRef: design + '#delivery', specRevision: baseSha },
    task: { plan_key: 'fast-fix-engine', depth: 'feature', risks: [], depends_on: [], write_paths: [app],
      acceptance: [{ id: 'AC-1', description: 'Fixed check succeeds', required: true }] },
    expectedBuildId: 'fast-fix-build', selfCheckCommand: 'self', fixedCheckCommands: ['fixed-build'],
    supplementCommands: [], fastFixOnCheckFailure: true,
  };
  const developer = { actual_runtime: 'fixture', actual_model: 'developer', actual_host: 'dev-host' };
  const qa = { actual_runtime: 'fixture', actual_model: 'qa', actual_host: 'qa-host' };
  const edit = async (cwd: string, note: string) => {
    await appendFile(join(cwd, app), `// ${note}\n`);
    await git(cwd, ['add', app]);
    await git(cwd, ['commit', '-qm', note]);
    return developer;
  };
  const store = new FileStateStore(repo);
  let fixedRuns = 0, qaRuns = 0, fixRuns = 0;
  const actions: DeliveryActions = {
    async develop(ctx) { return edit(ctx.cwd, 'Develop'); },
    async check(ctx, command, clientRequestId) {
      const failed = command === 'fixed-build' && ++fixedRuns === 1;
      return { candidateSha: ctx.candidateSha, clientRequestId, exitCode: failed ? 1 : 0, signal: null,
        timedOut: false, aborted: false, truncated: false, stdoutTruncated: false,
        stdout: failed ? 'not ok 1 - build failed' : '', stderr: failed ? 'Bad build password=private-fixture-value' : '',
        ...(failed && { tapSummary: '0 pass / 1 fail', tapFailures: ['not ok 1 - build failed'] }) };
    },
    async inspectEnvironment(ctx) { return { candidateSha: await headSha(ctx.cwd), buildId: input.expectedBuildId }; },
    async test(ctx) {
      qaRuns++;
      assert.equal(ctx.stage, 'Testing');
      assert.equal(ctx.fixedEvidence[0]?.exit_code, 0);
      return { ...qa, request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId, status: 'passed',
        acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', runner_host: qa.actual_host,
          actual_runtime: qa.actual_runtime, actual_model: qa.actual_model,
          producer: 'ci_fixed', evidence_ref: ctx.fixedEvidence[0]?.evidence_ref }] };
    },
    async fix(ctx) { return edit(ctx.cwd, `Repair ${++fixRuns}`); },
    async mergeHead(candidateSha) { return candidateSha; },
  };
  return { repo, input, store, actions, counts: () => ({ fixedRuns, qaRuns, fixRuns }) };
}

test('fast fix retains same-request evidence, then requires sealed QA on the repaired candidate', async t => {
  const f = await fastFixFixture(t);
  let failedRequest: string | undefined, qaCwd: string | undefined;
  const state = await runDelivery(f.input, { ...f.actions,
    async check(ctx, command, requestId) {
      if (ctx.stage === 'ReadyForTest' && !failedRequest) {
        qaCwd = ctx.cwd;
        await f.store.writeArtifact(ctx.runId, 'result.json', JSON.stringify({
          request_id: 'old-attempt', tested_commit: ctx.candidateSha, status: 'failed', failure_kind: 'design_defect',
        }));
      }
      return f.actions.check(ctx, command, requestId);
    },
    async onRework(ctx, rework) {
      const fast = await readFastFix(f.store, rework);
      failedRequest = ctx.requestId;
      assert.equal(fast?.request_id, failedRequest);
      assert.equal(fast?.candidate_sha, ctx.candidateSha);
      assert.deepEqual(fast?.failed_checks.map(check => check.command_id), ['fixed-build']);
      assert.equal(f.counts().qaRuns, 0);
      assert.equal(rework.stage, 'FixingProduct');
      assert.match(rework.stageStartedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
      await assert.rejects(access(qaCwd!), { code: 'ENOENT' });
      assert.match(await runSnapshot(f.store, rework), /独立 QA 未执行（必检失败直转返修）/);
    },
    async fix(ctx, kind, paths) {
      assert.equal(ctx.requestId, failedRequest);
      const deadline = new Date(Date.now() + 60_000).toISOString();
      await ctx.recordStageDeadline?.(deadline);
      assert.equal((await f.store.readState<DeliveryState>(ctx.runId))?.stageDeadlineAt, deadline);
      const dossier = (await assembleStageContext({ ...ctx, repo: f.repo, stage: 'fix', store: f.store,
        baseSha: f.input.baseSha })).failure_dossier;
      assert.equal(dossier?.previous_result?.failure_kind, 'product_defect');
      assert.equal(dossier?.failed_checks?.[0]?.tapSummary, '0 pass / 1 fail');
      assert.deepEqual(dossier?.failed_checks?.[0]?.tapFailures, ['not ok 1 - build failed']);
      assert.match(dossier?.failed_checks?.[0]?.stderr_tail ?? '', /Bad build.*REDACTED/);
      assert.doesNotMatch(JSON.stringify(dossier), /private-fixture-value/);
      return f.actions.fix!(ctx, kind, paths);
    },
  });
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  assert.equal(state.stageDeadlineAt, undefined);
  assert.notEqual(state.requestId, failedRequest);
  assert.equal(state.reworkPublishedRequestId, failedRequest);
  assert.deepEqual(f.counts(), { fixedRuns: 2, qaRuns: 1, fixRuns: 1 });
  assert.deepEqual(state.history.slice(-7), ['ReadyForTest', 'FixingProduct', 'StaticGating', 'SelfChecking', 'ReadyForTest', 'Testing', 'AwaitingMerge']);
  assert.equal((await verifySealedPass(f.store, state)).ok, true);
});

test('failed fixed checks exhaust product repair budget without entering Testing', async t => {
  const f = await fastFixFixture(t);
  const state = await runDelivery(f.input, { ...f.actions,
    async check(ctx, command, requestId) {
      const receipt = await f.actions.check(ctx, command, requestId);
      return command === 'fixed-build' ? { ...receipt, exitCode: 1 } : receipt;
    },
  });
  assert.equal(state.stage, 'Paused');
  assert.equal(state.paused_from_stage, 'ReadyForTest');
  assert.equal(state.pause_reason, 'budget');
  assert.equal(state.qa, 'product_defect');
  assert.match(state.reason ?? '', /Repair budget exhausted.*fixed-build/);
  assert.equal(state.history.includes('Testing'), false);
  assert.equal(state.productFixes, 2);
  assert.deepEqual(f.counts(), { fixedRuns: 3, qaRuns: 0, fixRuns: 2 });
  assert.match(await f.store.readArtifact(state.runId, 'run-summary.md') ?? '', /独立 QA 未执行（必检失败直转返修）/);
});

test('ReadyForTest resumes fixed checks and FixingProduct retries only unpublished rework', async t => {
  const f = await fastFixFixture(t);
  let cleanupInterrupted = false, published = 0, fixInterrupted = false, publicationAttempts = 0;
  const actions: DeliveryActions = { ...f.actions,
    async check(ctx, command, requestId) {
      const receipt = await f.actions.check(ctx, command, requestId);
      return command === 'fixed-build' && f.counts().fixRuns === 0 ? { ...receipt, exitCode: 1 } : receipt;
    },
    async teardownEnvironment(ctx) {
      if (ctx.stage === 'ReadyForTest' && !cleanupInterrupted) {
        cleanupInterrupted = true;
        throw new Error('Interruption before teardown completed');
      }
    },
    async onRework() {
      if (++publicationAttempts === 1) throw new Error('Interruption before rework published');
      published++;
    },
    async fix(ctx, kind, paths) {
      if (!fixInterrupted) {
        fixInterrupted = true;
        throw new Error('Interruption after rework published');
      }
      return f.actions.fix!(ctx, kind, paths);
    },
  };
  const ready = await runDelivery(f.input, actions);
  assert.equal(ready.paused_from_stage, 'ReadyForTest');
  assert.equal(await readFastFix(f.store, ready), undefined);
  const resume = (resumeStage: DeliveryInput['resumeStage']) => runDelivery({ ...f.input, resumeStage }, actions);
  const unpublished = await resume('ReadyForTest');
  assert.equal(unpublished.paused_from_stage, 'FixingProduct');
  assert.equal(unpublished.requestId, ready.requestId);
  assert.equal(unpublished.reworkPublishedRequestId, undefined);
  const repairedStage = await resume('FixingProduct');
  assert.equal(repairedStage.paused_from_stage, 'FixingProduct');
  assert.equal(repairedStage.reworkPublishedRequestId, ready.requestId);
  const passed = await resume('FixingProduct');
  assert.equal(passed.stage, 'AwaitingMerge', passed.reason);
  assert.equal(passed.productFixes, 1);
  assert.equal(publicationAttempts, 2);
  assert.equal(published, 1);
});

// CLI delivery and reverify

async function cliDeliveryFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aw-v053-cli-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'project');
  await mkdir(join(repo, '.workflow'), { recursive: true });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Receipt delivery\n');
  await writeFile(join(repo, 'receipt.txt'), 'pending\n');
  await git(repo, ['add', 'design.md', 'receipt.txt']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Approved design']);
  const baseSha = await headSha(repo);
  const task: TaskSpec = {
    plan_key: 'receipt-observability', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['receipt.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'The receipt is approved', command: 'fixed-e2e' }],
  };
  await new LocalTaskBackend(repo).syncPlanByKey({ designRef: 'design.md', specRevision: baseSha }, [task]);
  const trace = join(root, 'trace');
  const adapter = join(root, 'agent.mjs');
  await writeFile(adapter, [
    "import assert from 'node:assert/strict';",
    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
    "const p = JSON.parse(readFileSync(0, 'utf8'));",
    "appendFileSync(" + JSON.stringify(trace) + ", p.stage + '\\n');",
    "if (p.stage === 'test') {",
    "  const proof = p.directives.evidence.find(e => e.command_id === 'fixed-e2e');",
    "  assert.equal(proof.exit_code, 0);",
    "  const {actual_runtime, actual_model, actual_host: runner_host} = p.identity;",
    "  const result = {request_id:p.request_id, tested_commit:p.candidate_sha, build_id:p.directives.build_id,",
    "    status:'passed', summary:'Receipt verified', acceptance:[{acceptance_id:'AC-1', executed:true,",
    "      status:'passed', producer:proof.producer, evidence_ref:proof.evidence_ref, runner_host, actual_runtime, actual_model}]};",
    "  console.log(JSON.stringify({type:'result', is_error:false, result:JSON.stringify(result)}));",
    "} else {",
    "  appendFileSync('receipt.txt', p.stage === 'develop' ? 'recorded\\n' : 'approved\\n');",
    "  const output = process.argv[process.argv.indexOf('--output-last-message') + 1];",
    "  writeFileSync(output, JSON.stringify({completed:true}));",
    "}",
  ].join('\n'));
  const checkScript = [
    "const fs = require('node:fs');",
    "fs.appendFileSync(process.argv[1], 'fixed-e2e\\n');",
    "if (!fs.readFileSync('receipt.txt', 'utf8').includes('approved')) process.exitCode = 1;",
  ].join('\n');
  const profile = { model: 'fixture', agent_host: 'local', execution_target: 'local', environment_target: 'isolated' };
  const noop = { command: process.execPath, args: ['--version'] };
  const global = join(root, 'global.json');
  await writeFile(global, JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: { ...profile, runtime: 'codex', tool_profile: 'write' }, qa: { ...profile, runtime: 'claude', tool_profile: 'read' } },
    runtimes: { codex: { kind: 'codex', node_script_path: adapter }, claude: { kind: 'claude', node_script_path: adapter } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      'self-check': { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      'fixed-e2e': { binary_path: process.execPath, args: ['-e', checkScript, trace] },
    } } },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: 'v053-build',
      prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse','HEAD'],{encoding:'utf8'}).trim(); " +
        "console.log(JSON.stringify({candidate_sha:sha, build_id:'v053-build'}));"] },
    } },
  }));
  const projectConfig = join(repo, '.workflow', 'project.yaml');
  const config = (max: number, actor = userInfo().username) => writeFile(projectConfig,
    JSON.stringify({ max_reverify: max, allowed_trigger_users: [actor] }));
  await config(0);
  const override = join(root, 'override.json');
  await writeFile(override, JSON.stringify({ max_reverify: 10, allowed_trigger_users: [userInfo().username] }));
  const recipePath = join(root, 'recipe.json');
  await writeFile(recipePath, JSON.stringify({
    planKey: task.plan_key, baseSha, developProfile: 'dev', testProfile: 'qa', fixProfile: 'dev',
    selfCheckCommand: 'self-check', fixedCheckCommands: ['fixed-e2e'], supplementCommands: [],
  } satisfies DeliveryRecipe));
  const run = async (args: string[], env: NodeJS.ProcessEnv = { AGENT_WORKFLOW_ORCA: '0', AGENT_WORKFLOW_PROGRESS: undefined }) => {
    try {
      const result = await runCliProcess(process.execPath, [cliEntry, ...args, '--project', repo, '--global', global],
        { env: { ...process.env, HOME: root, ...env } });
      return { ...result, code: 0 };
    } catch (error) {
      const failure = error as { stdout: string; stderr: string; code: number };
      if (typeof failure.code !== 'number') throw error;
      return failure;
    }
  };
  return { root, repo, trace, config, override, recipePath, run, store: new FileStateStore(repo) };
}

test('CLI delivery default fast-fixes before QA and reserves concurrent authorized reverifies', async t => {
  const f = await cliDeliveryFixture(t);
  const delivery = await f.run(['run', 'delivery', '--request', f.recipePath]);
  assert.equal(delivery.code, 0, delivery.stderr);
  const state: DeliveryState = JSON.parse(delivery.stdout);
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.candidateSha, state.passedQaSha);
  assert.equal(state.productFixes, 1);
  assert.ok(state.history.indexOf('FixingProduct') < state.history.indexOf('Testing'));
  assert.match(delivery.stderr, /阶段 ReadyForTest[\s\S]*检查 fixed-e2e · exit 1[\s\S]*阶段 FixingProduct[\s\S]*阶段 Testing/);
  assert.equal(await readFile(f.trace, 'utf8'), 'develop\nfixed-e2e\nfix\nfixed-e2e\ntest\n');

  const reverify = (runId: string, ...args: string[]) => f.run(['reverify', '--run', runId, ...args]);
  const denied = await reverify(state.runId, '--override', f.override);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /\[AW_REVERIFY_LIMIT\].*上限 0/);
  await f.config(0, 'unapproved-fixture-actor');
  const unauthorized = await reverify(state.runId, '--force-reverify', '--override', f.override);
  assert.equal(unauthorized.code, 1);
  assert.match(unauthorized.stderr, /authorized trigger user/);
  await f.config(0);

  const orca = join(f.root, 'orca-fixture.cjs');
  await writeFile(orca, '#!' + process.execPath + '\n' +
    'require("node:fs").appendFileSync(' + JSON.stringify(f.trace) + ', JSON.stringify(process.argv.slice(2)) + "\\n");\n' +
    'console.log(JSON.stringify({ok:true,result:{}}));\n');
  await chmod(orca, 0o700);
  await writeFile(f.trace, '');
  const forced = await f.run(['reverify', '--run', state.runId, '--force-reverify'], {
    AGENT_WORKFLOW_ORCA: undefined, AGENT_WORKFLOW_ORCA_BIN: orca, AGENT_WORKFLOW_ORCA_MODE: 'bridge', AGENT_WORKFLOW_PROGRESS: '0',
  });
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(forced.stderr, '');
  const child: DeliveryState = JSON.parse(forced.stdout);
  assert.equal(child.reverifyFromRunId, state.runId);
  assert.equal(child.reverifyDepth, 1);
  assert.equal(child.reverifyAttempts, 1);
  assert.equal(child.candidateSha, state.candidateSha);
  assert.ok(child.history.includes('Testing'));
  assert.ok(!child.history.includes('FixingProduct'));
  const trace = (await readFile(f.trace, 'utf8')).trimEnd().split('\n');
  const terminal = trace.findIndex(line => line.startsWith('["terminal","create"'));
  assert.ok(terminal >= 0 && terminal < trace.indexOf('fixed-e2e'), trace.join('\n'));
  assert.ok(JSON.parse(trace[terminal]!).includes('path:' + f.repo));
  assert.equal(trace.filter(line => line.startsWith('["terminal","create"')).length, 1);
  assert.doesNotMatch(trace.join('\n'), /"worktree","create"|--display-name/);

  await f.config(2);
  const contenders = await Promise.all([reverify(state.runId), reverify(child.runId)]);
  const accepted = contenders.find(run => run.code === 0);
  const rejected = contenders.find(run => run.code === 1);
  assert.ok(accepted && rejected, contenders.map(run => run.stderr).join('\n'));
  assert.match(rejected.stderr, /\[AW_REVERIFY_LIMIT\].*2/);
  const winner: DeliveryState = JSON.parse(accepted.stdout);
  assert.equal(winner.reverifyAttempts, 2);
  assert.equal(winner.reverifyDepth, winner.reverifyFromRunId === child.runId ? 2 : 1);
  const manifest = JSON.parse((await f.store.readArtifact(winner.runId, 'delivery-input.json'))!);
  assert.equal(manifest.reverifyAttempts, 2);
  assert.equal(manifest.reverifyFromRunId, winner.reverifyFromRunId);
  assert.equal(manifest.reverifyDepth, winner.reverifyDepth);
});

test('GitLab fast-fix publication uses the bound fixed checks and reports QA as unexecuted', async t => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'aw-v053-publication-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const store = new FileStateStore(repo);
  const planKey = 'fixed-check-publication';
  const state: DeliveryState = {
    runId: 'publication-run', requestId: 'publication-request', candidateSha: 'a'.repeat(40),
    specRevision: 'b'.repeat(40), stage: 'FixingProduct', history: ['ReadyForTest', 'FixingProduct'],
    qa: 'product_defect', productFixes: 1, selfFixes: 0, testFixes: 0, exitCode: 0,
  };
  const branch = 'feature/receipt';
  const recipe = { planKey, gitlabIssue: '1', mrIid: 7, workBranch: branch };
  await store.writeArtifact(state.runId, 'local-recipe.json', JSON.stringify({ recipe }));
  await store.writeArtifact(state.runId, 'result.json', JSON.stringify({
    request_id: 'stale-run', tested_commit: state.candidateSha, status: 'passed', summary: 'stale result',
  }));
  const evidenceRef = 'fixed-' + deliveryClientId(state.requestId!, 'ReadyForTest', 'fixed-e2e') + '.json';
  const receipt = {
    request_id: state.requestId, candidate_sha: state.candidateSha, summary: 'fixed-e2e failed',
    failed_checks: [{ command_id: 'fixed-e2e', exit_code: 1, evidence_ref: evidenceRef }],
  };
  await store.writeState(state.runId, state);
  await store.writeArtifact(state.runId, 'fast-fix.json', JSON.stringify(receipt));
  const backend = GitLabTaskBackend.prototype;
  t.mock.method(backend, 'getEntry', async () => ({
    id: '1', stage: 'stage:ready-test', approval: { specRevision: state.specRevision }, issue: { state: 'opened', labels: [] },
    routing: { mr_iid: 7, work_branch: branch, candidate_sha: state.candidateSha, request_id: state.requestId },
    task: {},
  }));
  t.mock.method(backend, 'deliveryOwner', async () => ({ runId: state.runId }));
  const stages: string[] = [];
  const replies: { kind: string; body: string }[] = [];
  const mrNotes: string[] = [];
  t.mock.method(backend, 'updateHandoffRouting', async (_iid, routing) => {
    assert.equal(routing.passed_qa_sha, undefined);
  });
  t.mock.method(backend, 'setStage', async (_iid, stage) => { stages.push(stage); });
  t.mock.method(backend, 'postReply', async (_iid, kind, body) => { replies.push({ kind, body }); });
  t.mock.method(backend, 'syncQaNote', async (_binding, body) => { mrNotes.push(body); });
  const config = { gitlab: { api_base_url: 'https://gitlab.example.invalid/api/v4',
    project_id: '1', token_env: 'AW_FIXTURE_GITLAB_TOKEN' } };
  await publishDelivery(repo, config, planKey, state);
  assert.deepEqual(stages, ['stage:rework']);
  assert.equal(replies[0]?.kind, 'product_defect');
  assert.match(replies[0]!.body, /必检失败，直转自动返修/);
  assert.match(replies[0]!.body, /独立 QA.*未执行/);
  assert.ok(replies[0]!.body.includes(evidenceRef));
  assert.doesNotMatch(replies[0]!.body, /stale result|结论.*PASS/);
  assert.match(mrNotes[0]!, /独立 QA 未执行/);

  const paused: DeliveryState = {
    ...state, stage: 'Paused', paused_from_stage: 'ReadyForTest', pause_reason: 'budget',
    history: ['ReadyForTest', 'Paused'], productFixes: 2, exitCode: 1, reason: 'Repair budget exhausted',
  };
  await store.writeState(state.runId, paused);
  await publishDelivery(repo, config, planKey, paused);
  assert.deepEqual(stages, ['stage:rework', 'stage:blocked']);
  assert.equal(replies[1]?.kind, 'product_defect');

  await store.writeState(state.runId, state);
  await store.writeArtifact(state.runId, 'fast-fix.json', JSON.stringify({ ...receipt, request_id: 'old-request' }));
  await publishDelivery(repo, config, planKey, state);
  assert.equal(stages[2], 'stage:blocked');
  assert.equal(replies[2]?.kind, 'blocked');
  assert.doesNotMatch(replies[2]!.body, /必检失败，直转自动返修/);
});
