import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gitlabCli } from '../dist/cli/gitlab.js';
import { git } from '../dist/integrations/git.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';
import { metricsCli, readMetrics } from '../dist/cli/metrics.js';
import { withPriorityQueue } from '../dist/engine/priority-queue.js';
import { FileStateStore } from '../dist/engine/store.js';

const sha = 'c'.repeat(40);
const fresh = (id: string, urgent = false) => ({
  id, stage: 'stage:ready-dev', priority: 'p2', routing: {}, approval: { specRevision: sha, designRef: 'plan.md' },
  task: { plan_key: 'PLAN-' + id, write_paths: ['app.txt'], ...(urgent && { hotfix: { production_branch: 'prod', deployed_sha: sha, rollback_ref: 'stable' } }) },
  issue: { labels: ['stage:ready-dev'], state: 'opened' },
});
const complete = (runId: string) => ({
  runId, stage: 'AwaitingMerge', exitCode: 0, qa: 'passed', passedQaSha: sha, candidateSha: sha,
  history: ['Developing', 'SelfChecking', 'ReadyForTest', 'Testing', 'AwaitingMerge'],
});

async function fixture(t: TestContext) {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'priority-queue-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const store = new FileStateStore(repo);
  const items = [fresh('1'), fresh('2')];
  const owners = new Map<string, string>();
  const started: { issue: string; runId: string; recovering: boolean }[] = [];
  const publish = async (id: string, runId: string) => {
    const item = items.find(i => i.id === id)!;
    owners.set(id, runId);
    item.stage = 'stage:ready-merge';
    item.routing = { candidate_sha: sha, passed_qa_sha: sha };
    const state = complete(runId);
    await store.writeState(runId, state);
    return state;
  };
  const control = { allowed: true, config: 'a', start: (id: string, run: string): Promise<unknown> => publish(id, run) };
  const options = {
    repo, dispatcherHost: hostname(), role: 'dev' as const, scope: { backend: 1, actors: ['authorized'] },
    checkScope: async () => { if (!control.allowed) throw new Error('changed authority'); },
    backend: {
      nextBoardTask: async (options: { role?: string; preferHotfix?: boolean }) => {
        assert.equal(options.role, 'dev');
        assert.equal(options.preferHotfix, true);
        const available = items.filter(item => item.stage === 'stage:ready-dev');
        return available.find(item => item.task.hotfix) ?? available[0];
      },
      getEntry: async (plan: string) => items.find(item => item.task.plan_key === plan),
      deliveryOwner: async (id: string) => owners.has(id) ? { runId: owners.get(id)! } : undefined,
    },
    prepare: async (task: ReturnType<typeof fresh>) => ({
      configHash: control.config,
      start: async (runId: string, recovering: boolean) => {
        started.push({ issue: task.id, runId, recovering });
        return control.start(task.id, runId);
      },
    }),
  };
  const run = (limit = 1, override = {}) => withPriorityQueue(
    { ...options, ...override } as Parameters<typeof withPriorityQueue>[0], async (pick, dispatch) => {
      for (let i = 0; i < limit; i++) {
        const next = await pick();
        if (!next || (await dispatch(next)).exitCode !== 0) return;
      }
    });
  return { repo, run, store, control, items, started, owners, publish };
}

test('priority queue picks urgent work at the next safe boundary then restores normal order', async t => {
  const f = await fixture(t);
  f.control.start = async (id, runId) => {
    if (id === '1') {
      f.items.push(fresh('3', true));
      await assert.rejects(f.run(), /already held/);
      assert.equal(f.started.length, 1);
    }
    return f.publish(id, runId);
  };
  await f.run(4);
  assert.deepEqual(f.started.map(row => row.issue), ['1', '3', '2']);
  assert.equal(new Set(f.started.map(row => row.runId)).size, 3);
  await f.run();
  assert.equal(f.started.length, 3);
});

test('a rejected preflight before ownership does not permanently reserve the board', async t => {
  const f = await fixture(t);
  f.items.push(fresh('3', true));
  f.control.start = async () => { throw new Error('changed production'); };
  await assert.rejects(f.run(), /尚未领取/);
  f.items[2]!.stage = 'stage:blocked';
  f.control.start = f.publish;
  await f.run();
  assert.deepEqual(f.started.map(s => s.issue), ['3','1']);
  assert.equal(f.owners.has('3'), false);
});

test('an empty reservation can be released when a retried preflight rejects it', async t => {
  const f = await fixture(t);
  f.control.start = async (id, runId) => {
    f.owners.set(id, runId);
    throw new Error('interrupted');
  };
  await assert.rejects(f.run(), /interrupted/);
  f.owners.clear(); // simulate a ticket saved before the first claim
  f.control.start = async () => { throw new Error('changed design'); };
  await assert.rejects(f.run(), /尚未领取/);
  assert.deepEqual(f.started[1], { ...f.started[0], recovering: true });
  f.items[0]!.stage = 'stage:blocked';
  f.control.start = f.publish;
  await f.run();
  assert.equal(f.started[2]!.issue, '2');
});

test('a run artifact without its owner or first state blocks queue replay', async t => {
  const f = await fixture(t);
  f.control.start = async (_, runId) => {
    await f.store.writeArtifact(runId, 'delivery-input.json', '{}');
    throw new Error('interrupted');
  };
  await assert.rejects(f.run(), /已保留运行/);
  const { runId } = f.started[0]!;
  f.control.start = f.publish;
  await assert.rejects(f.run(), new RegExp('status --run ' + runId));
  assert.equal(f.started.length, 1);
  assert.equal(await f.store.readArtifact(runId, 'delivery-input.json'), '{}');
});

test('before the first state, only the same reservation with matching scope and handoff can retry', async t => {
  const f = await fixture(t);
  f.control.start = async (issue, runId) => {
    f.owners.set(issue, runId);
    throw new Error('offline');
  };
  await assert.rejects(f.run(), /offline/);
  const first = f.started[0]!;
  await assert.rejects(f.run(1, { role: 'all' }), /--role dev/);
  await assert.rejects(f.run(1, { scope: { backend: 2 } }), /AW_QUEUE/);
  f.control.config = 'b';
  await assert.rejects(f.run(), /AW_QUEUE/);
  f.control.config = 'a';
  f.items[0]!.routing = { candidate_sha: 'b'.repeat(40) };
  await assert.rejects(f.run(), /AW_QUEUE/);
  f.items[0]!.routing = {};
  f.control.start = f.publish;
  await f.run();
  assert.deepEqual(f.started, [first, { ...first, recovering: true }]);
});

test('an interrupted or paused run is preserved until an operator recovers its exact handoff', async t => {
  const f = await fixture(t);
  f.control.start = async (id, runId) => {
    f.owners.set(id, runId);
    await f.store.writeState(runId, { runId, stage: 'Developing', history: ['Developing'] });
    throw new Error('interrupted');
  };
  await assert.rejects(f.run(), /interrupted/);
  const { runId } = f.started[0]!;
  await assert.rejects(f.run(), new RegExp('status --run ' + runId));
  const paused = { runId, stage: 'Paused', history: ['Developing', 'Paused'], exitCode: 1 };
  await f.store.writeState(runId, paused);
  await assert.rejects(f.run(), /AW_QUEUE/);
  assert.deepEqual(await f.store.readState(runId), paused);
  await f.store.writeState(runId, complete(runId));
  await assert.rejects(f.run(), /AW_QUEUE/); // local completion without the remote handoff
  assert.equal(f.started.length, 1);
  await f.publish('1', 'unrelated-run');
  await assert.rejects(f.run(), /AW_QUEUE/);
  await f.publish('1', 'replacement');
  await f.store.writeState('replacement', { ...complete('replacement'), reverifyFromRunId: runId });
  f.control.start = f.publish;
  await f.run();
  assert.deepEqual(f.started.map(row => row.issue), ['1', '2']);
});

test('queue refuses an unrelated owner and rechecks authority between tasks', async t => {
  const f = await fixture(t);
  f.owners.set('1', 'prior-run');
  await assert.rejects(f.run(), /status --run prior-run/);
  assert.equal(f.started.length, 0);
  f.owners.clear();
  f.control.start = async (id, runId) => {
    const result = await f.publish(id, runId);
    f.control.allowed = false;
    return result;
  };
  await assert.rejects(f.run(2), /changed authority/);
  assert.equal(f.started.length, 1);
  f.control.allowed = true;
  f.control.start = f.publish;
  await f.run();
  assert.deepEqual(f.started.map(row => row.issue), ['1', '2']);
});

test('metrics samples timings without disclosing text or treating unknown, skipped and broken data as success', async t => {
  const { repo, store } = await fixture(t);
  const secret = 'user-private-text-never-printed';
  await store.writeState('a', { ...complete('a'), stageStartedAt: new Date(100).toISOString(), reason: secret });
  await store.writeArtifact('a', 'telemetry.json', JSON.stringify({
    stages: [{ stage: 'develop', durationMs: 0, model: secret }, { stage: 'develop', durationMs: 200 },
      { stage: 'test', durationMs: 500 }, { stage: 'test', durationMs: -4 }, { stage: secret, durationMs: 5 }],
    checks: [{ stage: 'ReadyForTest', durationMs: 7, exitCode: 1, commandLine: secret },
      { stage: 'Testing', durationMs: 8, exitCode: null }, { stage: 'SelfChecking', durationMs: 3, exitCode: 0 }],
  }));
  await symlink('state.json', join(await store.artifactDirectory('a'), 'transcript.jsonl'));
  await store.writeState('b', { runId: 'b', stage: 'Paused', history: ['ReadyForTest','FixingProduct','Paused'] });
  await store.writeState('c', { runId: 'c', stage: 'Testing', history: ['Testing'] });
  await store.writeArtifact('c', 'telemetry.json', '{');
  await store.writeArtifact('d', 'state.json', '{');
  await store.writeState('gitlab-approval-irrelevant', { task: secret });
  const all = await readMetrics(repo, undefined, 250);
  assert.equal(all.runs.sampled, 3);
  assert.equal(all.runs.activeOrInterrupted, 1);
  assert.equal(all.runs.paused, 1);
  assert.equal(all.qa.reportedPassed, 1);
  assert.equal(all.qa.skippedAttempts, 1);
  assert.equal(all.qa.unverified, 2);
  assert.deepEqual(all.checks, { passed: 1, failed: 1, unknown: 1 });
  assert.deepEqual(all.agentStages.develop, { samples: 2, totalMs: 200, p50Ms: 0, p95Ms: 200 });
  assert.equal(all.agentStages.fix.totalMs, null);
  assert.equal(all.currentWait.totalMs, 150);
  assert.deepEqual(all.unavailable, { invalidState: 1, invalidTelemetry: 1, invalidSamples: 2, missingTelemetry: 1, unknownWait: 1 });
  assert.ok(!JSON.stringify(all).includes(secret));
  await assert.rejects(readMetrics(repo, '../unsafe'), /Invalid run ID/);
  await assert.rejects(readMetrics(repo, 'unknown-run'), /not found/);
  const out = t.mock.method(console, 'log', () => {});
  assert.equal(await metricsCli(['--project', repo, '--run', 'a']), 0);
  assert.equal(JSON.parse(out.mock.calls[0]!.arguments[0]).currentStage, 'AwaitingMerge');
});

test('gitlab next --run and --drain respect opt-in, role, task limit and project authority', async t => {
  const { repo, items, owners, publish } = await fixture(t);
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await mkdir(join(repo, '.workflow'));
  const global = join(repo, 'global.json');
  await writeFile(global, '{}');
  const config = join(repo, '.workflow', 'project.yaml');
  const role = { runtime: 'mock', model: 'fixture' };
  const configure = (project_id: string) => writeFile(config, JSON.stringify({
    gitlab: { project_id, api_base_url: 'https://queue.invalid', token_env: 'PRIORITY_FIXTURE_TOKEN' },
    dispatcher_host: hostname(), allowed_trigger_users: ['first'], delivery_policy: { priority_queue: true },
    dev: role, qa: role, checks: { 'self-check': [process.execPath, '--version'], 'fixed-e2e': [process.execPath, '--version'] },
  }));
  await configure('17');
  const backend = GitLabTaskBackend.prototype;
  const output = t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected external request'));
  t.mock.method(backend, 'deliveryOwner', async id => owners.has(id) ? { runId: owners.get(id)! } : undefined);
  t.mock.method(backend, 'getEntry', async key => items.find(item => item.task.plan_key === key));
  t.mock.method(backend, 'nextBoardTask', async options => {
    assert.equal(options.role, 'dev');
    assert.equal(options.preferHotfix, true);
    return items.find(item => item.stage === 'stage:ready-dev');
  });
  let change = false;
  t.mock.method(backend, 'withDeliveryLease', async (binding, runId) => {
    const state = await publish(binding.gitlabIssue, runId);
    if (change) await configure('18');
    return state;
  });
  const args = ['next', '--role', 'dev', '--project', repo, '--global', global];
  assert.equal(await gitlabCli(args), 0);
  assert.equal(owners.size, 0);
  assert.equal(await gitlabCli([...args, '--run', '--drain', '--max-tasks', '1']), 0);
  assert.equal(JSON.parse(output.mock.calls.at(-1)!.arguments[0]).stoppedReason, 'max_tasks_reached');
  assert.equal(owners.size, 1);
  items.push(fresh('3'));
  change = true;
  await assert.rejects(gitlabCli([...args, '--run', '--drain']), /AW_QUEUE/);
  assert.deepEqual([...owners.keys()], ['1','2']);
  await configure('17');
  change = false;
  assert.equal(await gitlabCli([...args, '--run']), 0);
  assert.equal(JSON.parse(output.mock.calls.at(-1)!.arguments[0]).runId, owners.get('3'));
});
