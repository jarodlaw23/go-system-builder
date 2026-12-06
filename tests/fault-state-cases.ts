import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from '../dist/adapters/process-tree.js';
import { cancelRemoteIntent, dispatchOnce, runRemoteIntent } from '../dist/engine/dispatcher.js';
import {
  acquireLease, assertDispatcherHost, requestLeaseCancellation, withCancellation, withLease,
} from '../dist/engine/lease.js';
import { transition, type WorkflowState } from '../dist/engine/state-machine.js';
import { FileStateStore } from '../dist/engine/store.js';

const storeModule = new URL('../dist/engine/store.js', import.meta.url).href;
const stateModule = new URL('../dist/engine/state-machine.js', import.meta.url).href;
const leaseModule = new URL('../dist/engine/lease.js', import.meta.url).href;
const initial: WorkflowState = {
  stage: 'Testing', candidateSha: 'a'.repeat(40), productFixes: 0, testFixes: 0, selfFixes: 0,
};

async function project(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'workflow-fault-state-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repairInNewProcess(repo: string, id: string, branch: string): Promise<WorkflowState> {
  const worker = [
    `import { FileStateStore } from ${JSON.stringify(storeModule)};`,
    `import { transition } from ${JSON.stringify(stateModule)};`,
    'const [repo, id, branch] = process.argv.slice(1);',
    'const store = new FileStateStore(repo);',
    'let state = transition(await store.readState(id), branch);',
    'await store.writeState(id, state);',
    "if (state.stage !== 'Paused') {",
    "  const candidateSha = (state.productFixes + state.testFixes).toString(16).repeat(40);",
    "  state = transition(state, 'StaticGating', { candidateSha });",
    "  state = transition(state, 'SelfChecking');",
    "  state = transition(state, 'ReadyForTest');",
    "  state = transition(state, 'Testing');",
    '  await store.writeState(id, state);',
    '}',
    'process.stdout.write(JSON.stringify(state));',
  ].join('\n');
  const reply = await runProcess({
    binary: process.execPath, args: ['--input-type=module', '-e', worker, repo, id, branch],
    cwd: repo, timeoutMs: 4000,
  });
  assert.equal(reply.exitCode, 0, reply.stderr);
  return JSON.parse(reply.stdout) as WorkflowState;
}

async function readHeartbeat(path: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const value = await readFile(path, 'utf8');
      if (value.length > 1) return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await delay(15);
  }
  throw new Error('Grandchild never started writing heartbeat');
}

export function registerStateFaults(test: typeof import('node:test').default): void {
  test('04 persists per-kind and alternating total repair caps across process restart', async t => {
    const repo = await project(t);
    const store = new FileStateStore(repo);
    const cases = [
      { id: 'product', stages: ['FixingProduct', 'FixingProduct', 'FixingProduct'], product: 2, tests: 0 },
      { id: 'test', stages: ['FixingTest', 'FixingTest', 'FixingTest'], product: 0, tests: 2 },
      { id: 'total', stages: ['FixingProduct', 'FixingTest', 'FixingProduct', 'FixingTest'], product: 2, tests: 1 },
    ];
    await Promise.all(cases.map(async ({ id, stages, product, tests }) => {
      await store.writeState(id, initial);
      for (let index = 0; index < stages.length; index++) {
        const state = await repairInNewProcess(repo, id, stages[index]!);
        assert.equal(state.stage, index === stages.length - 1 ? 'Paused' : 'Testing');
      }
      const state = await store.readState<WorkflowState>(id);
      assert.equal(state?.paused_from_stage, 'Testing');
      assert.equal(state?.pause_reason, 'budget');
      assert.equal(state?.productFixes, product);
      assert.equal(state?.testFixes, tests);
    }));
  });

  test('05 overlapping same-host processes cannot both write and dead owner can be fenced', async t => {
    const repo = await project(t);
    const worker = [
      `import { acquireLease } from ${JSON.stringify(leaseModule)};`,
      `import { FileStateStore } from ${JSON.stringify(storeModule)};`,
      'const repo = process.argv[1];',
      "const lease = await acquireLease(repo, 'test-dispatch');",
      "await lease.fenced(() => new FileStateStore(repo).appendEvent('lock', { by: 'owner' }));",
      'process.stdout.write(lease.fencing_token);',
      'process.stdin.resume();',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker, repo], { cwd: repo, shell: false });
    const closed = once(child, 'close');
    t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await closed; });
    const first = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk)),
      closed.then(() => { throw new Error('Original lease holder exited before acquiring'); }),
    ]);
    assert.match(first, /^[a-f0-9-]{36}$/);
    const store = new FileStateStore(repo);
    await assert.rejects(withLease(repo, 'test-dispatch', async lease => {
      await lease.fenced(() => store.appendEvent('lock', { by: 'duplicate' }));
    }), /already held/);
    await assert.rejects(dispatchOnce({
      repo, project: 'fixture', dispatcherHost: hostname(), allowedActors: [], allowedProfiles: [],
    }, [], async () => assert.fail('Second dispatcher acquired its active lease')), /already held/);
    assert.deepEqual(await store.readEvents('lock'), [{ by: 'owner' }]);
    child.kill('SIGKILL');
    await closed;
    await withLease(repo, 'test-dispatch', async lease => {
      assert.notEqual(lease.fencing_token, first);
      await lease.fenced(() => store.appendEvent('lock', { by: 'successor' }));
    });
    assert.deepEqual(await store.readEvents('lock'), [{ by: 'owner' }, { by: 'successor' }]);
  });

  test('06 persisted cancel kills the process tree, attempts remote cancel and rejects a late writer', async t => {
    const repo = await project(t);
    const store = new FileStateStore(repo);
    const lease = await acquireLease(repo, 'active');
    t.after(() => lease.release());
    const request = { candidateSha: initial.candidateSha!, commandId: 'qa', stage: 'Testing' as const };
    const remote = await runRemoteIntent(repo, 'active', request, {
      launch: async identity => ({ ...identity, state: 'running', jobId: 'remote-6' }),
      query: async () => assert.fail('New remote job was unexpectedly reconciled'),
    }, lease);
    assert.equal(remote.remoteJobId, 'remote-6');
    const cancelled: unknown[] = [];
    const heartbeat = join(repo, 'heartbeat');
    const grandchild = 'const f=require("node:fs"); process.on("SIGTERM",()=>{}); setInterval(()=>f.appendFileSync(process.argv[1],"x"),15);';
    const worker = `process.on("SIGTERM",()=>{}); require("node:child_process").spawn(process.execPath,["-e",${JSON.stringify(grandchild)},process.argv[1]],{stdio:"inherit",shell:false}); setInterval(()=>{},1000);`;
    const running = withCancellation(lease, async signal => {
      const result = await runProcess({
        binary: process.execPath, args: ['-e', worker, heartbeat], cwd: repo, signal, timeoutMs: 4000,
      });
      assert.equal(await cancelRemoteIntent(repo, 'active', request, {
        cancel: async (identity, jobId) => { cancelled.push([identity.clientRequestId, jobId]); return true; },
      }), true);
      await lease.fenced(() => store.writeState('active', transition(initial, 'Cancelled', { action: 'cancel' })));
      return result;
    });
    await readHeartbeat(heartbeat);
    assert.equal(await requestLeaseCancellation(repo, 'active'), true);
    const result = await running;
    assert.equal(result.timedOut, false);
    assert.equal(result.aborted, true);
    const stopped = await readHeartbeat(heartbeat);
    await delay(150);
    assert.equal(await readFile(heartbeat, 'utf8'), stopped, 'grandchild stopped writing');
    assert.deepEqual(cancelled, [[remote.clientRequestId, 'remote-6']]);
    await lease.release();
    assert.equal(await requestLeaseCancellation(repo, 'active'), false);
    await withLease(repo, 'active', async next => {
      assert.notEqual(next.fencing_token, lease.fencing_token);
      assert.equal(await next.cancelRequested(), false);
      await assert.rejects(lease.fenced(() => store.writeState('active', initial)), /Stale fencing_token/);
      assert.equal((await store.readState<WorkflowState>('active'))?.stage, 'Cancelled');
    });
  });

  test('14 rejects a non-dispatcher host and an illegal SelfChecking-to-Testing resume', async t => {
    const repo = await project(t);
    assert.throws(() => assertDispatcherHost(hostname() + '-other'), /dispatcher_host/);
    await assert.rejects(dispatchOnce({
      repo, project: 'fixture', dispatcherHost: hostname() + '-other', allowedActors: [], allowedProfiles: [],
    }, [], async () => assert.fail('Wrong-host dispatcher consumed a request')), /dispatcher_host/);
    const store = new FileStateStore(repo);
    const paused = transition({ ...initial, stage: 'SelfChecking' }, 'Paused');
    await store.writeState('resume', paused);
    const saved = (await new FileStateStore(repo).readState<WorkflowState>('resume'))!;
    assert.throws(() => transition(saved, 'Testing', { action: 'resume' }), /paused_from_stage/);
    assert.deepEqual(await store.readState('resume'), saved);
    assert.equal(transition(saved, 'SelfChecking', { action: 'resume' }).stage, 'SelfChecking');
  });
}
