import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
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
