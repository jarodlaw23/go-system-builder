import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { loadConfig } from '../dist/config/loader.js';
import { deliveryClientId, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';
import { finalizeOrcaRun } from '../dist/integrations/orca.js';

async function mergeFixture(t: TestContext) {
  const { repo, store, addWorktree, removals } = await fixture(t);
  const commit = async (message: string) => {
    await git(repo, ['add', 'design.md', 'receipt.txt']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', message]);
    return headSha(repo);
  };
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), 'Frozen receipt design');
  await writeFile(join(repo, 'receipt.txt'), 'Base');
  const base = await commit('Base');
  await writeFile(join(repo, 'receipt.txt'), 'Parent candidate');
  const parentSha = await commit('Parent');
  await writeFile(join(repo, 'receipt.txt'), 'Repair candidate');
  const childSha = await commit('Repair');
  const approval = { designRef: 'design.md', specRevision: base };
  const gitlab = { api_base_url: 'https://gitlab.example.invalid', project_id: '1',
    token_env: 'FINALIZE_MERGE_FIXTURE_TOKEN', target_branch: 'main' };
  const globalPath = join(repo, 'fixture-config.json');
  const noop = { command: process.execPath, args: ['--version'] };
  await writeFile(globalPath, JSON.stringify({
    gitlab, default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: ['fixture'],
    profiles: { qa: { model: 'fixture', runtime: 'qa', agent_host: 'local', tool_profile: 'read',
      execution_target: 'local', environment_target: 'isolated' } },
    runtimes: { qa: { kind: 'generic-cli', node_script_path: process.execPath, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: { check: { binary_path: process.execPath, args: ['--version'] } } } },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: 'fixture-build',
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: noop } },
  }));
  const issues = new Map<number, { iid: number; state: string; labels: string[]; description: string }>();
  const mrs = new Map<number, { iid: number; state: string; sha: string; merge_commit_sha?: string;
    source_branch: string; target_branch: string; source_project_id: number; target_project_id: number }>();
  const writes: string[] = [];
  const position = new Map<string, string>();
  t.mock.method(GitLabTaskBackend.prototype, 'pages', async (path: string) => {
    assert.match(path, /^issues\?/);
    return [...issues.values()];
  });
  t.mock.method(GitLabTaskBackend.prototype, 'request', async (path: string, options?: { method?: string }) => {
    if (options?.method && options.method !== 'GET') writes.push(path);
    if (path === '') return { id: 1, default_branch: 'main' };
    if (path.startsWith('issues/')) return issues.get(Number(path.slice('issues/'.length)));
    if (path.startsWith('merge_requests/')) return mrs.get(Number(path.slice('merge_requests/'.length)));
    if (path.startsWith('repository/branches/')) {
      const name = decodeURIComponent(path.slice('repository/branches/'.length));
      return { name, protected: false, default: false, commit: { id: position.get(name) } };
    }
    assert.fail('Unexpected fixture request ' + path);
  });
  t.mock.method(GitLabTaskBackend.prototype, 'credentialUsername', async () => 'fixture');
  t.mock.method(GitLabTaskBackend.prototype, 'markDone', async () => { writes.push('markDone'); });
  t.mock.method(GitLabTaskBackend.prototype, 'setStage', async (_issue: string, stage: string) => { writes.push(stage); });
  const observed: string[] = [];
  t.mock.method(console, 'log', (message: string) => observed.push(message));

  const write = (run: string, name: string, value: unknown) => store.writeArtifact(run, name, JSON.stringify(value));
  const stageRun = async (iid: number, sha: string, stack?: { source: string; sha: string }, paused = false) => {
    const plan = iid === 1 ? 'receipt' : 'repair';
    const issue = String(iid), run = plan + '-run', request = plan + '-request';
    const source = iid === 1 ? 'feature/1-receipt' : 'bugfix/2-repair';
    const target = stack?.source ?? 'main';
    const runBase = stack?.sha ?? base;
    const task = { plan_key: plan, spec_revision: base, depth: iid === 1 ? 'feature' : 'bug_fix',
      write_paths: ['receipt.txt'], risks: [], depends_on: [],
      acceptance: [{ id: 'AC-1', required: true, description: 'Verify the receipt.' }] };
    const { config_hash } = await loadConfig({ projectRoot: repo, globalPath, runId: run });
    const developer = { actual_runtime: 'codex', actual_model: 'fixture', actual_host: 'developer' };
    const delivery: DeliveryState = {
      runId: run, history: paused ? ['Testing', 'Paused'] : ['Developing', 'AwaitingMerge'],
      candidateSha: sha, specRevision: base, requestId: request, developer,
      exitCode: 0, productFixes: 0, testFixes: 0, selfFixes: 0,
      ...(paused ? { stage: 'Paused', paused_from_stage: 'Testing', qa: 'blocked' } :
        { stage: 'AwaitingMerge', qa: 'passed', passedQaSha: sha }),
    };
    await store.writeState(run, delivery);
    await write(run, 'local-recipe.json', { configHash: config_hash, recipe: {
      planKey: plan, gitlabIssue: issue, mrIid: iid, baseSha: runBase, baseBranch: target, workBranch: source,
      targetBranch: target, finalTargetBranch: 'main', developProfile: 'qa', testProfile: 'qa', supplementCommands: ['check'],
    } });
    await write(run, 'delivery-input.json', { task, approval, base: runBase,
      expectedBuildId: 'fixture-build', supplementCommands: ['check'] });
    await write(run, 'handoff.json', { request_id: request, commit_sha: sha, spec_revision: base,
      plan_key: plan, build_id: 'fixture-build', ...developer });
    const clientRequestId = deliveryClientId(request, 'Testing', 'check');
    const evidence_ref = 'supplement-' + clientRequestId + '.json';
    await write(run, evidence_ref, { producer: 'qa_supplement', evidence_ref,
      candidateSha: sha, clientRequestId, exitCode: 0, timedOut: false, aborted: false });
    const result = JSON.stringify({ request_id: request, tested_commit: sha, status: 'passed', build_id: 'fixture-build',
      actual_runtime: 'claude', actual_model: 'fixture', actual_host: 'tester',
      acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: 'qa_supplement',
        evidence_ref, runner_host: 'tester', actual_runtime: 'claude', actual_model: 'fixture' }] });
    const seal = createHash('sha256').update(result).digest('hex');
    await store.writeArtifact(run, 'result.json', result);
    await write(run, 'result-seal.json', { requestId: request, digest: seal, files: [evidence_ref] });
    const scope = JSON.stringify([gitlab.api_base_url, gitlab.project_id]);
    const key = (kind: string) => 'gitlab-' + kind + '-' + createHash('sha256').update(JSON.stringify([scope, issue])).digest('hex');
    await store.writeState(key('approval'), { task, approval });
    await store.writeState(key('delivery'), { runId: run });
    if (!paused) await store.appendEvent(run, { stage: 'Developing' });
    issues.set(iid, { iid, state: 'opened', labels: [paused ? 'stage:rework' : 'stage:ready-merge'],
      description: '---\n' + JSON.stringify({ ...task, design_ref: approval.designRef, mr_iid: iid,
        candidate_sha: sha, ...(!paused && { passed_qa_sha: sha }), request_id: request, base_sha: runBase,
        base_branch: target, work_branch: source, target_branch: target, final_target_branch: 'main' }) + '\n---\n' });
    mrs.set(iid, { iid, state: 'opened', sha, source_branch: source, target_branch: target,
      source_project_id: 1, target_project_id: 1 });
    position.set(source, sha);
    return { run, source, sha, mr: mrs.get(iid)! };
  };
  const approve = (run: string, ...args: string[]) =>
    lifecycle('approve', ['--project', repo, '--global', globalPath, '--run', run, '--merge', ...args]);
  return { store, writes, observed, position, parentSha, childSha, stageRun, approve, write, addWorktree, removals };
}


async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-cleanup-lineage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  const store = new FileStateStore(repo);
  const log = join(root, 'orca.jsonl');
  const binary = join(root, 'orca.mjs');
  await writeFile(log, '');
  await writeFile(binary, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
console.log(JSON.stringify({ ok: true, result: {} }));
`, { mode: 0o755 });
  for (const [key, value] of Object.entries({
    AGENT_WORKFLOW_ORCA: '1', AGENT_WORKFLOW_ORCA_BIN: binary, AGENT_WORKFLOW_ORCA_MODE: undefined,
  })) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const addWorktree = async (name: string) => {
    const path = join(root, name);
    await git(repo, ['worktree', 'add', '-qb', name, path]);
    return path;
  };
  const removals = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as string[]).filter(args => args[0] === 'worktree' && args[1] === 'rm');
  return { repo, store, addWorktree, removals };
}

const remove = (path: string) =>
  ['worktree', 'rm', '--worktree', 'path:' + path, '--force', '--delete-branch', '--json'];

async function lineageFixture(t: TestContext) {
  const f = await fixture(t);
  await git(f.repo, ['init', '-q', '--initial-branch=main']);
  await git(f.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Base']);
  const bridge = (run: string, owned: boolean, path?: string) => f.store.writeArtifact(run, 'orca-bridge.json',
    JSON.stringify({ taskWorktreeOwned: owned, taskWorktreePath: path }));
  const finalize = (run: string, status: 'completed' | 'todo' = 'completed') =>
    finalizeOrcaRun(f.repo, f.store, run, 'receipt', status);
  return { ...f, bridge, finalize };
}

for (const target of ['child', 'main']) {
  test(`completed rework inherits Orca ownership in the ${target} terminal`, async t => {
    const f = await lineageFixture(t);
    const child = await f.addWorktree('child');
    await f.bridge('owner', true, child);
    await f.bridge('rework', false, target === 'child' ? child : undefined);
    await f.store.writeArtifact('rework', 'local-recipe.json', JSON.stringify({ recipe: { reworkOrigin: 'owner' } }));
    await f.finalize('rework');
    assert.deepEqual(await f.removals(), [remove(child)]);
  });
}

test('multihop reverify inherits Orca ownership only after completion', async t => {
  const f = await lineageFixture(t);
  const child = await f.addWorktree('child');
  await f.bridge('owner', true, child);
  await f.store.writeState('middle', { reverifyFromRunId: 'owner' });
  await f.store.writeState('latest', { reverifyFromRunId: 'middle' });
  await f.bridge('latest', false, child);
  await f.finalize('latest', 'todo');
  assert.deepEqual(await f.removals(), []);
  await f.finalize('latest');
  assert.deepEqual(await f.removals(), [remove(child)]);
});

test('Orca cleanup rejects external ownership, mismatched paths, unsafe IDs and cyclic lineage', { timeout: 10_000 }, async t => {
  const f = await lineageFixture(t);
  const external = await f.addWorktree('external');
  const child = await f.addWorktree('child');
  await f.bridge('owner', true, child);
  await f.bridge('external', false, external);
  await f.bridge('external-origin', false, external);
  await f.store.writeState('external', { reverifyFromRunId: 'external-origin' });
  await f.finalize('external');
  await f.store.writeState('external', { reverifyFromRunId: 'owner' });
  await f.finalize('external');
  await f.store.writeState('external', { reverifyFromRunId: '../owner' });
  await f.finalize('external');
  await f.store.writeState('external', { reverifyFromRunId: 'cycle' });
  await f.store.writeState('cycle', { reverifyFromRunId: 'external' });
  await f.finalize('external');
  assert.deepEqual(await f.removals(), []);
});

for (const inherited of [false, true]) {
  test(`linked repair cleans its ${inherited ? 'inherited' : 'owned'} Orca worktree only after landing`, async t => {
    const f = await mergeFixture(t);
    const parent = await f.stageRun(1, f.parentSha, undefined, true);
    const child = await f.stageRun(2, f.childSha, parent);
    const path = await f.addWorktree('orca-child');
    const origin = 'repair-origin';
    await f.write(inherited ? origin : child.run, 'orca-bridge.json', { taskWorktreeOwned: true, taskWorktreePath: path });
    if (inherited) {
      const state = await f.store.readState<DeliveryState>(child.run);
      await f.store.writeState(origin, { ...state, runId: origin });
      await f.store.appendEvent(origin, { stage: 'Developing' });
      const recipe = await f.store.readArtifact(child.run, 'local-recipe.json');
      assert.ok(recipe);
      await f.store.writeArtifact(origin, 'local-recipe.json', recipe);
      await f.store.writeState(child.run, { ...state, reverifyFromRunId: origin });
      await f.write(child.run, 'orca-bridge.json', { taskWorktreeOwned: false, taskWorktreePath: path });
    }
    t.mock.method(GitLabTaskBackend.prototype, 'mergeMergeRequest', async () => {
      assert.deepEqual(await f.removals(), []);
      child.mr.state = 'merged';
      child.mr.merge_commit_sha = child.sha;
      parent.mr.sha = child.sha;
      f.position.set(parent.source, child.sha);
    });
    const repair = ['--repair-of', parent.run];
    assert.equal(await f.approve(child.run, ...repair), 0);
    assert.deepEqual(await f.removals(), []);
    assert.deepEqual(f.writes, []);
    const preview = JSON.parse(f.observed.at(-1)!);
    assert.equal(await f.approve(child.run, ...repair, '--execute', '--confirm-exclusive', preview.confirm_exclusive), 0);
    assert.deepEqual(f.writes, ['stage:repair-landed']);
    assert.equal((await f.store.readState<DeliveryState>(child.run))?.stage, 'Done');
    assert.deepEqual(await f.removals(), [remove(path)]);
  });
}
