import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileStateStore } from '../dist/engine/store.js';

async function temporaryProject(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'workflow-state-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('run snapshots remain readable through concurrent replacements and reopen', async t => {
  const project = await temporaryProject(t);
  const store = new FileStateStore(project);
  assert.equal(await store.readState('run-one'), undefined);
  await store.writeState('run-one', { generation: 0 });
  const writes = Array.from({ length: 12 }, (_, index) => store.writeState('run-one', { generation: index + 1 }));
  const reads = Array.from({ length: 12 }, () => store.readState<{ generation: number }>('run-one'));
  const [, snapshots] = await Promise.all([Promise.all(writes), Promise.all(reads)]);
  assert.ok(snapshots.every(state => state && Number.isInteger(state.generation)));
  const after = await new FileStateStore(project).readState<{ generation: number }>('run-one');
  assert.ok(after && after.generation >= 1 && after.generation <= 12);
  assert.equal(await store.readState('run-two'), undefined);
});

test('remote check state uses a private directory and prefers the new copy over legacy state', async t => {
  const project = await temporaryProject(t), store = new FileStateStore(project);
  const runtime = join(project, '.agent-runtime'), checks = join(runtime, 'remote-checks');
  assert.equal(await store.readRemoteIntentState('check'), undefined);
  await store.writeRemoteIntentState('check', { generation: 1 });
  await assert.rejects(readdir(join(runtime, 'runs')), { code: 'ENOENT' });
  assert.equal((await lstat(checks)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(checks, 'check'))).mode & 0o777, 0o700);
  assert.equal((await lstat(join(checks, 'check/state.json'))).mode & 0o777, 0o600);
  await store.writeState('remote-old', { generation: 0 });
  assert.deepEqual(await store.readRemoteIntentState('old'), { generation: 0 });
  await store.writeRemoteIntentState('old', { generation: 2 });
  assert.deepEqual(await new FileStateStore(project).readRemoteIntentState('old'), { generation: 2 });
  assert.deepEqual(await store.readState('remote-old'), { generation: 0 });
  assert.deepEqual(await store.listRuns(), []);
  await assert.rejects(store.readRemoteIntentState('../old'), /Invalid remote intent key/);
  await assert.rejects(store.writeRemoteIntentState('../old', {}), /Invalid remote intent key/);

  const path = join(checks, 'old/state.json'), legacy = join(runtime, 'runs/remote-old/state.json');
  await rm(path);
  await symlink(legacy, path);
  await assert.rejects(store.readRemoteIntentState('old'), /Unsafe state file/);
  await store.writeRemoteIntentState('old', { generation: 3 });
  assert.deepEqual(await store.readRemoteIntentState('old'), { generation: 3 });
  assert.deepEqual(await store.readState('remote-old'), { generation: 0 });

  await symlink(join(checks, 'old'), join(checks, 'linked'), 'dir');
  await assert.rejects(store.readRemoteIntentState('linked'), /Unsafe remote check directory/);
  await assert.rejects(store.writeRemoteIntentState('linked', {}), /Unsafe remote check directory/);
});

test('concurrent event appends retain every JSONL record and run boundaries', async t => {
  const project = await temporaryProject(t);
  const store = new FileStateStore(project);
  await Promise.all(Array.from({ length: 24 }, (_, offset) => store.appendEvent('run-one', { offset, note: 'line\nbreak' })));
  const events = await new FileStateStore(project).readEvents<{ offset: number; note: string }>('run-one');
  assert.deepEqual(events.map(event => event.offset).sort((left, right) => left - right),
    Array.from({ length: 24 }, (_, offset) => offset));
  assert.ok(events.every(event => event.note === 'line\nbreak'));
  assert.deepEqual(await store.readEvents('run-two'), []);
});

test('state persistence rejects a traversal ID and a linked runtime directory', async t => {
  const project = await temporaryProject(t);
  const opposite = await temporaryProject(t);
  const store = new FileStateStore(project);
  await assert.rejects(store.writeState('../outside', { stage: 'test' }), /Invalid run ID/);
  await mkdir(join(opposite, 'runs'));
  await symlink(opposite, join(project, '.agent-runtime'), 'junction');
  await assert.rejects(store.writeState('run-one', { stage: 'test' }), /Unsafe run directory/);
  await assert.rejects(readFile(join(opposite, 'runs', 'run-one', 'state.json')), { code: 'ENOENT' });
});
