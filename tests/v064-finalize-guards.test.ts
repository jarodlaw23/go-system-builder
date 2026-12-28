import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runProcess } from '../dist/adapters/process-tree.js';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { requireMergeTargetProof } from '../dist/cli/merge-target.js';
import type { SavedRecipe } from '../dist/cli/workflows.js';
import { loadConfig } from '../dist/config/loader.js';
import { deliveryClientId, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';
import { withWorktree, WORKTREE_GIT_TIMEOUT_MS } from '../dist/integrations/worktree.js';

const candidateSha = 'a'.repeat(40);
const specRevision = 'b'.repeat(40);
const binding = { planKey: 'receipt', gitlabIssue: '1', mrIid: 2, candidateSha,
  workBranch: 'feature/receipt', targetBranch: 'main' };

async function fixture(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'finalize-guards-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  return { repo, store: new FileStateStore(repo) };
}

function state(runId: string, history: DeliveryState['history']): DeliveryState {
  return { runId, history, stage: 'AwaitingMerge', candidateSha, specRevision, qa: 'passed',
    passedQaSha: candidateSha, requestId: 'qa-request', exitCode: 0, productFixes: 0, testFixes: 0, selfFixes: 0 };
}

function saved(extra: Partial<SavedRecipe['recipe']> = {}): SavedRecipe {
  return { configHash: 'fixture', recipe: { ...binding, developProfile: 'dev',
    testProfile: 'qa', supplementCommands: [], ...extra } };
}

test('legacy external QA and incomplete handoffs require fresh tracked target proof', async t => {
  const { repo, store } = await fixture(t);
  const legacy = state('external', ['StaticGating', 'SelfChecking', 'AwaitingMerge']);
  await store.appendEvent(legacy.runId, { stage: 'StaticGating' });
  await store.appendEvent(legacy.runId, { stage: 'SelfChecking' });
  const check = (run: DeliveryState, owner = { runId: run.runId } as Awaited<ReturnType<GitLabTaskBackend['deliveryOwner']>>) =>
    requireMergeTargetProof(repo, store, run, saved(), owner);
  const diagnostic = /\[AW_QA_TARGET\].*reverify --run external/;
  await assert.rejects(check({ ...legacy, requestId: legacy.runId }), diagnostic);
  await assert.rejects(check({ ...legacy, retryFromRequestId: legacy.runId }), diagnostic);
  const ledgerId = 'test-claims-' + createHash('sha256').update(JSON.stringify(['fixture'])).digest('hex');
  await store.writeState(ledgerId, { requests: { [legacy.runId]: { request_id: legacy.runId } } });
  await assert.rejects(check(legacy), diagnostic);
  await assert.rejects(check(legacy, { runId: legacy.runId, externalTarget: 'main' }), diagnostic);
  await assert.rejects(check(legacy, { runId: legacy.runId, externalTarget: '', handoffTracked: true }), diagnostic);
  await check(legacy, { runId: legacy.runId, externalTarget: 'main', handoffTracked: true });

  const readOnly = state('legacy-ready-test', ['Testing', 'AwaitingMerge']);
  await store.appendEvent(readOnly.runId, { stage: 'Testing' });
  await assert.rejects(check(readOnly), /AW_QA_TARGET/);
});

test('legacy target proof accepts intact origins and requires a matching acyclic reverify lineage', async t => {
  const { repo, store } = await fixture(t);
  const developed = state('dev-run', ['Developing', 'AwaitingMerge']);
  const submitted = state('submitted', ['StaticGating', 'SelfChecking', 'AwaitingMerge']);
  const snapshot = state('snapshot', ['Testing', 'AwaitingMerge']);
  await store.appendEvent(developed.runId, { stage: 'Developing' });
  await store.appendEvent(submitted.runId, { stage: 'StaticGating' });
  await store.appendEvent(submitted.runId, { stage: 'SelfChecking' });
  for (const run of [developed, submitted, snapshot]) {
    await requireMergeTargetProof(repo, store, run, saved(), undefined);
  }
  await assert.rejects(requireMergeTargetProof(repo, store, developed, saved({ verificationOnly: true }), undefined), /AW_QA_TARGET/);
  await store.writeArtifact(snapshot.runId, 'events.jsonl', '');
  await assert.rejects(requireMergeTargetProof(repo, store, snapshot, saved(), undefined), /AW_QA_TARGET/);

  const rework = { ...state('rework', developed.history), requestId: 'rework', reworkLanding: candidateSha };
  await store.appendEvent(rework.runId, { stage: 'Developing' });
  const reworkSaved = saved({ reworkOrigin: developed.runId });
  await assert.rejects(requireMergeTargetProof(repo, store, rework, reworkSaved, { runId: rework.runId }), /AW_QA_TARGET/);
  await requireMergeTargetProof(repo, store, rework, reworkSaved, { runId: rework.runId, reverifyFrom: developed.runId });

  const successor = { ...state('successor', ['Testing', 'AwaitingMerge']), reverifyFromRunId: developed.runId };
  const verify = () => requireMergeTargetProof(repo, store, successor, saved({ verificationOnly: true }), undefined);
  await store.writeState(developed.runId, developed);
  await store.writeArtifact(developed.runId, 'local-recipe.json', JSON.stringify(saved()));
  await verify();
  await store.writeArtifact(developed.runId, 'local-recipe.json', JSON.stringify(saved({ mrIid: 3 })));
  await assert.rejects(verify(), /AW_QA_TARGET/);
  await store.writeArtifact(developed.runId, 'local-recipe.json', JSON.stringify(saved()));
  await store.writeState(developed.runId, { ...developed, reverifyFromRunId: successor.runId });
  await assert.rejects(verify(), /AW_QA_TARGET/);
});

test('GitLab guarded ready-test and reverify pin the live authorized target', async t => {
  const { repo, store } = await fixture(t);
  const config = { api_base_url: 'https://gitlab.example.invalid', project_id: '1',
    token_env: 'FINALIZE_FIXTURE_TOKEN', target_branch: 'main' };
  const scope = JSON.stringify([config.api_base_url, config.project_id]);
  const key = (kind: string) => 'gitlab-' + kind + '-' +
    createHash('sha256').update(JSON.stringify([scope, binding.gitlabIssue])).digest('hex');
  const task = { plan_key: binding.planKey, depth: 'feature', spec_revision: specRevision,
    write_paths: ['src/receipt.ts'], depends_on: [], risks: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify the receipt.' }] };
  const approval = { designRef: 'design.md', specRevision };
  await store.writeState(key('approval'), { task, approval });
  const issue = { iid: 1, state: 'opened', labels: ['stage:ready-test'],
    description: '---\n' + JSON.stringify({ ...task, design_ref: approval.designRef,
      candidate_sha: candidateSha, work_branch: binding.workBranch, target_branch: 'main', mr_iid: binding.mrIid }) + '\n---\n' };
  let targetBranch = 'wrong-target';
  const backend = new (class extends GitLabTaskBackend {
    override async request<T>(path: string): Promise<T> {
      assert.equal(path, 'issues/1');
      return issue as T;
    }
    override async getMergeRequestStatus() {
      return { headSha: candidateSha, targetBranch, state: 'opened' };
    }
  })(repo, config);
  const readOnly = (run: string) => backend.withDeliveryLease(binding, run, false, async () => {},
    undefined, { guardPublication: true });
  await assert.rejects(readOnly('wrong-target'), /MR target changed/);
  assert.equal(await backend.deliveryOwner('1'), undefined);
  targetBranch = 'main';
  await readOnly('ready-test');
  const tracked = await backend.deliveryOwner('1');
  assert.deepEqual(tracked, { runId: 'ready-test', externalTarget: 'main', handoffTracked: true });
  await requireMergeTargetProof(repo, store, state('ready-test', ['Testing', 'AwaitingMerge']), saved(), tracked);

  const prior = state('legacy', ['Testing', 'AwaitingMerge']);
  issue.labels = ['stage:ready-merge'];
  await store.writeState(prior.runId, prior);
  await store.writeState(key('delivery'), { runId: prior.runId });
  await backend.withDeliveryLease(binding, 'reverified', false, async () => {}, undefined, {
    guardPublication: true, reverifyFrom: { runId: prior.runId, requestId: prior.requestId!, specRevision },
  });
  const reverified = await backend.deliveryOwner('1');
  assert.deepEqual(reverified, { runId: 'reverified', reverifyFrom: prior.runId, externalTarget: 'main', handoffTracked: true });
  await requireMergeTargetProof(repo, store, state('reverified', ['Testing', 'AwaitingMerge']), saved(), reverified);
});

async function mergeFixture(t: TestContext) {
  const { repo, store } = await fixture(t);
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
    const issue = String(iid), run = plan + '-run', request = run;
    const source = iid === 1 ? 'feature/1-receipt' : 'bugfix/2-repair';
    const target = stack?.source ?? 'main';
    const runBase = stack?.sha ?? base;
    const task = { plan_key: plan, spec_revision: base, depth: iid === 1 ? 'feature' : 'bug_fix',
      write_paths: ['receipt.txt'], risks: [], depends_on: [],
      acceptance: [{ id: 'AC-1', required: true, description: 'Verify the receipt.' }] };
    const { config_hash } = await loadConfig({ projectRoot: repo, globalPath, runId: run });
    const developer = { actual_runtime: 'codex', actual_model: 'fixture', actual_host: 'developer' };
    await store.writeState(run, { ...state(run, ['Testing', paused ? 'Paused' : 'AwaitingMerge']),
      candidateSha: sha, specRevision: base, requestId: request, developer,
      ...(paused ? { stage: 'Paused', paused_from_stage: 'Testing', qa: 'blocked', passedQaSha: undefined } : { passedQaSha: sha }) });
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
    issues.set(iid, { iid, state: 'opened', labels: [paused ? 'stage:rework' : 'stage:ready-merge'],
      description: '---\n' + JSON.stringify({ ...task, design_ref: approval.designRef, mr_iid: iid,
        candidate_sha: sha, ...(!paused && { passed_qa_sha: sha }), request_id: request, base_sha: runBase,
        base_branch: target, work_branch: source, target_branch: target, final_target_branch: 'main' }) + '\n---\n' });
    mrs.set(iid, { iid, state: 'opened', sha, source_branch: source, target_branch: target,
      source_project_id: 1, target_project_id: 1 });
    position.set(source, sha);
    return { run, source, sha, mr: mrs.get(iid)!, ref: {
      run, issue, mr: iid, plan, source, target, base: runBase, candidate: sha, request, spec: base,
    }, config_hash, seal };
  };
  const approve = (run: string, ...args: string[]) =>
    lifecycle('approve', ['--project', repo, '--global', globalPath, '--run', run, '--merge', ...args]);
  return { store, writes, observed, position, parentSha, childSha, stageRun, approve, write };
}

test('ordinary GitLab preview and execution reject legacy external QA before writes but reconcile a merged MR', async t => {
  const { writes, parentSha, stageRun, approve } = await mergeFixture(t);
  const { run, mr } = await stageRun(1, parentSha);
  for (const flags of [[], ['--execute']]) await assert.rejects(approve(run, ...flags), /AW_QA_TARGET/);
  assert.deepEqual(writes, []);
  mr.state = 'merged';
  assert.equal(await approve(run), 0);
  assert.deepEqual(writes, ['markDone']);
});

test('linked GitLab preview and execution reject legacy external QA before writes but allow landed reconciliation', async t => {
  const { store, writes, observed, position, parentSha, childSha, stageRun, approve, write } = await mergeFixture(t);
  const parent = await stageRun(1, parentSha, undefined, true);
  const child = await stageRun(2, childSha, parent);
  const repair = ['--repair-of', parent.run];
  await assert.rejects(approve(child.run, ...repair), /AW_QA_TARGET/);
  await assert.rejects(approve(child.run, ...repair, '--execute', '--confirm-exclusive', 'fixture'), /AW_QA_TARGET/);
  assert.deepEqual(writes, []);
  assert.equal(await store.readArtifact(child.run, 'linked-repair.json'), undefined);

  await write(child.run, 'linked-repair.json', { actor: 'fixture', started: new Date().toISOString(),
    pair: { project: 1, parent: parent.ref, child: child.ref, config: child.config_hash, seal: child.seal } });
  child.mr.state = 'merged';
  child.mr.merge_commit_sha = childSha;
  parent.mr.sha = childSha;
  position.set(parent.source, childSha);
  assert.equal(await approve(child.run, ...repair), 0);
  const preview = JSON.parse(observed.at(-1)!);
  assert.equal(preview.merge_check, 'reconcile_only');
  assert.deepEqual(writes, []);
  assert.equal(await approve(child.run, ...repair, '--execute', '--confirm-exclusive', preview.confirm_exclusive), 0);
  assert.deepEqual(writes, ['stage:repair-landed']);
  assert.equal((await store.readState<DeliveryState>(child.run))?.stage, 'Done');
});

test('isolated worktree creation and cleanup give Git 180 seconds', async t => {
  const { repo } = await fixture(t);
  await git(repo, ['init', '-q']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Fixture']);
  const sha = await headSha(repo);
  const calls: Array<[string | undefined, number | undefined]> = [];
  await assert.rejects(withWorktree(repo, 'timeout', sha, async cwd => {
    assert.equal(await headSha(cwd), sha);
    throw new Error('fixture callback failure');
  }, { runGit: (root, args, options) => {
    assert.equal(args[0], 'worktree');
    calls.push([args[1], options?.timeoutMs]);
    return git(root, args, options);
  } }), /fixture callback failure/);
  assert.equal(WORKTREE_GIT_TIMEOUT_MS, 180_000);
  assert.deepEqual(calls, [['add', 180_000], ['remove', 180_000]]);
});

test('truncated TAP keeps structured zero-skip counts and the original summary', async t => {
  const { repo } = await fixture(t);
  const script = join(repo, 'fixture.cjs');
  await writeFile(script, `
    console.log('TAP version 13');
    console.log('x'.repeat(10_000));
    console.log('# tests 17\\n# pass 17\\n# fail 0\\n# cancelled 0\\n# skipped 0');
  `);
  const options = { binary: process.execPath, args: [script], cwd: repo, timeoutMs: 5000 };
  const result = await runProcess({ ...options, stdoutLimitBytes: 1024 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.tapSummary, '17 pass / 0 fail');
  assert.deepEqual(result.tapCounts, { tests: 17, pass: 17, fail: 0, cancelled: 0, skipped: 0 });

  const complete = await runProcess({ ...options, stdoutLimitBytes: 20_000 });
  assert.equal(complete.stdoutTruncated, false);
  assert.equal(complete.tapSummary, undefined);
  assert.equal(complete.tapCounts, undefined);
});
