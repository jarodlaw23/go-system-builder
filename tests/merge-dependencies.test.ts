import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig, readData } from '../dist/config/loader.js';
import { withLease } from '../dist/engine/lease.js';
import { type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

test('approve --merge unlocks dependent tasks only after confirming the passing SHA', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'merge-dependencies-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  const designRef = 'design.md';
  await writeFile(join(repo, designRef), '# Receipt workflow\n\nRecord receipt before sending the acknowledgement.\n');
  await git(repo, ['add', designRef]);
  const commit = (...args: string[]) => git(repo, [
    '-c', 'user.name=Merge fixture', '-c', 'user.email=merge-fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', ...args,
  ]);
  await commit('-m', 'Approve receipt workflow');
  await commit('--allow-empty', '-m', 'Receipt candidate');
  const [specRevision, candidate] = (await git(repo, ['rev-parse', 'HEAD^', 'HEAD'])).trim().split(/\s+/);

  const task = {
    depth: 'feature',
    risks: [],
    write_paths: ['src/receipt.ts'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Receipt recording unlocks acknowledgement.' }],
  } satisfies Omit<TaskSpec, 'plan_key' | 'depends_on'>;
  const upstream = 'receipt.record';
  const downstream = 'receipt.acknowledge';
  const retryUpstream = 'retry.record';
  const retryDownstream = 'retry.acknowledge';
  const backend = new LocalTaskBackend(repo);
  await backend.syncPlanByKey({ designRef, specRevision }, [
    { ...task, plan_key: upstream, depends_on: [] },
    { ...task, plan_key: downstream, depends_on: [upstream] },
    { ...task, plan_key: retryUpstream, depends_on: [] },
    { ...task, plan_key: retryDownstream, depends_on: [retryUpstream] },
  ]);
  await assert.rejects(backend.assertReady(downstream), /waiting on receipt\.record/);

  const example = (name: string) => readData(fileURLToPath(new URL(`../config/${name}.example.yaml`, import.meta.url)));
  const config = { ...await example('agents') as object, ...await example('project') as object,
    execution_targets: { 'deterministic-mock': { kind: 'local', commands: {} } },
  };
  const configPath = join(repo, 'fixture-config.json');
  await writeFile(configPath, JSON.stringify(config));
  const { config_hash: configHash } = await loadConfig({ projectRoot: repo, globalPath: configPath });
  const recipe: DeliveryRecipe = {
    planKey: upstream, developProfile: 'demo', testProfile: 'demo', baseSha: specRevision,
    mergeRef: 'refs/heads/main', selfCheckCommand: 'self', supplementCommands: [],
  };
  const store = new FileStateStore(repo);
  const seed = async (runId: string, passedQaSha: string, planKey = upstream) => {
    const requestId = runId + '-qa';
    await store.writeState(runId, {
      runId, stage: 'AwaitingMerge', history: ['Testing', 'AwaitingMerge'],
      productFixes: 0, testFixes: 0, selfFixes: 0,
      candidateSha: passedQaSha, passedQaSha, specRevision, requestId, qa: 'passed', exitCode: 0,
    } satisfies DeliveryState);
    const result = JSON.stringify({ request_id: requestId, tested_commit: passedQaSha, status: 'passed' });
    await store.writeArtifact(runId, 'result.json', result);
    await store.writeArtifact(runId, 'result-seal.json', JSON.stringify({
      requestId, digest: createHash('sha256').update(result).digest('hex'),
    }));
    await store.writeArtifact(runId, 'local-recipe.json', JSON.stringify({ configHash, recipe: { ...recipe, planKey } }));
    await store.writeArtifact(runId, 'delivery-input.json', JSON.stringify({ task: (await backend.get(planKey))?.task }));
  };
  const mergeArgs = (runId: string) => ['--merge', '--project', repo, '--run', runId, '--global', configPath];
  const approve = (runId: string) => lifecycle('approve', mergeArgs(runId));
  t.mock.method(console, 'log', () => {});

  await seed('stale-qa', specRevision);
  assert.equal(await approve('stale-qa'), 1);
  assert.equal((await store.readState<DeliveryState>('stale-qa'))?.stage, 'StaticGating');
  await assert.rejects(backend.assertReady(downstream), /waiting on receipt\.record/);

  await seed('verified-qa', candidate);
  const { stdout } = await exec(process.execPath, [cli, 'approve', ...mergeArgs('verified-qa')]);
  const done = JSON.parse(stdout) as DeliveryState;
  assert.equal(done.stage, 'Done');
  assert.equal((await store.readState<DeliveryState>('verified-qa'))?.stage, 'Done');
  assert.equal((await backend.get(upstream))?.stage, 'stage:done');
  assert.equal((await backend.assertReady(downstream)).task.plan_key, downstream);

  // If the task store is briefly unavailable, durable Done can safely finish the unlock on retry.
  await seed('blocked-writer', candidate, retryUpstream);
  await withLease(repo, 'local-tasks', async () => {
    await assert.rejects(approve('blocked-writer'), /Lease local-tasks is already held/);
    assert.equal((await store.readState<DeliveryState>('blocked-writer'))?.stage, 'Done');
    await assert.rejects(backend.assertReady(retryDownstream), /waiting on retry\.record/);
  });
  assert.equal(await approve('blocked-writer'), 0);
  assert.equal((await backend.assertReady(retryDownstream)).task.plan_key, retryDownstream);
});
