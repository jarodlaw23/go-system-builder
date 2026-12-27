import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkHotfixStatus, hotfixCli, latestProduction } from '../dist/cli/hotfix.js';
import { loadConfig, readData } from '../dist/config/loader.js';
import { deliveryClientId } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';

const environment = 'production', prod = 'prod3', integration = 'feature/test7', stage = 'feature/test3';
const runId = 'test-hotfix', requestId = 'hotfix-qa', planKey = 'BUG-45';
const digest = (raw: string) => createHash('sha256').update(raw).digest('hex');
const deployment = (id: number, sha: string) => ({ id, sha, status: 'success', environment: { name: environment },
  finished_at: new Date(Date.UTC(2026, 11, 1, id)).toISOString() });

async function fixture(t: TestContext) {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'hotfix-status-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q');
  const commit = async (text: string) => {
    await writeFile(join(repo, 'app.txt'), text);
    git('add', 'app.txt');
    git('commit', '-qm', text);
    return git('rev-parse', 'HEAD');
  };
  const base = await commit('baseline'), candidate = await commit('hotfix');
  const global = join(repo, 'global.yaml');
  const gitlab = { api_base_url: 'http://127.0.0.1:1234/api/v4', project_id: 7, token_env: 'SYNTHETIC_HOTFIX_GITLAB_TOKEN',
    base_branch: integration, target_branch: integration };
  const policy = { production_branch: prod, staging_branch: stage, environment };
  await mkdir(join(repo, '.workflow'));
  await writeFile(global, JSON.stringify(await readData('config/agents.example.yaml')));
  const project = { ...await readData('config/project.example.yaml') as object, gitlab, dispatcher_host: hostname(),
    allowed_trigger_users: ['fixture'], delivery_policy: { hotfix: policy } };
  await writeFile(join(repo, '.workflow/project.yaml'), JSON.stringify(project));
  const { config_hash: configHash } = await loadConfig({ projectRoot: repo, globalPath: global });
  const task = { plan_key: planKey, depth: 'bug_fix' as const, risks: [], write_paths: ['app.txt'], depends_on: [], spec_revision: base,
    acceptance: [{ id: 'A', description: 'fixed', required: true, command: 'regression' }],
    hotfix: { production_branch: prod, deployed_sha: base, rollback_ref: 'release-v1' } };
  const approval = { designRef: 'app.txt', specRevision: base };
  const store = new FileStateStore(repo);
  const api = new GitLabTaskBackend(repo, gitlab);
  const source = api.canonicalWorkBranch('45', task);
  const mr = { source_branch: source, source_project_id: 7, target_branch: prod, target_project_id: 7, iid: 51,
    state: 'merged', sha: candidate, merge_commit_sha: candidate, merged_at: '2026-12-01T01:30:00Z' };
  const route = { ...task, design_ref: approval.designRef, base_branch: prod, target_branch: prod, final_target_branch: prod,
    work_branch: source, base_sha: base, mr_iid: mr.iid, request_id: requestId, candidate_sha: candidate, passed_qa_sha: candidate };
  const scope = JSON.stringify([gitlab.api_base_url, gitlab.project_id]);
  const approvalKey = 'gitlab-approval-' + digest(JSON.stringify([scope, '45']));
  await store.writeState(approvalKey, { task, approval });
  await store.writeState(api.deliveryKey('45'), { runId });
  const developer = { actual_runtime: 'mock', actual_model: 'dev', actual_host: 'dev-host' };
  const qa = { actual_runtime: 'mock', actual_model: 'qa', actual_host: 'qa-host' };
  const state = { developer, requestId, runId, candidateSha: candidate, stage: 'AwaitingMerge',
    history: ['Testing', 'AwaitingMerge'], passedQaSha: candidate, qa: 'passed', specRevision: base };
  await store.writeState(runId, state);
  const put = (name: string, value: unknown) => store.writeArtifact(runId, name, JSON.stringify(value));
  const recipe = { planKey, gitlabIssue: '45', baseSha: base, baseBranch: prod, targetBranch: prod,
    finalTargetBranch: prod, workBranch: source, mrIid: mr.iid, testProfile: 'demo' };
  await put('local-recipe.json', { recipe, configHash });
  await put('delivery-input.json', { task, approval, base, expectedBuildId: 'build', fixedCheckCommands: ['regression'], supplementCommands: [] });
  await put('handoff.json', { ...developer, plan_key: planKey, request_id: requestId, commit_sha: candidate, spec_revision: base, build_id: 'build' });
  const clientRequestId = deliveryClientId(requestId, 'ReadyForTest', 'regression');
  const ref = 'fixed-' + clientRequestId + '.json';
  const receipt = { request_id: requestId, candidateSha: candidate, clientRequestId, exitCode: 0, timedOut: false,
    aborted: false, command_id: 'regression', evidence_ref: ref, producer: 'ci_fixed' };
  await put(ref, receipt);
  const result = { ...qa, request_id: requestId, tested_commit: candidate, build_id: 'build', status: 'passed',
    acceptance: [{ actual_model: qa.actual_model, actual_runtime: qa.actual_runtime, runner_host: 'ci', acceptance_id: 'A', producer: 'ci_fixed', evidence_ref: ref, executed: true, status: 'passed' }] };
  await put('result.json', result);
  await put('result-seal.json', { requestId, digest: digest(JSON.stringify(result)),
    proofs: { [ref]: { commandId: 'regression', exitCode: 0, producer: 'ci_fixed' } } });
  const remote = {
    mr, route, closed: false, afterRead: undefined as undefined | (() => void), latest: deployment(2, candidate), previous: deployment(1, base),
    protected: true, branches: { [prod]: candidate, [integration]: candidate, [stage]: candidate, [source]: candidate },
    ancestor: candidate, parents: [base, candidate], diffs: [] as unknown[], timeout: false,
  };
  const methods: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    methods.push(options.method ?? 'GET');
    const path = decodeURIComponent(url.pathname).replace(/^\/api\/v4\/projects\/7\/?/, '');
    const json = (data: unknown) => Response.json(data);
    if (!path) return json({ id: 7 });
    if (path === 'issues/45') return json({ iid: 45, project_id: 7, labels: [remote.closed ? 'stage:done' : 'stage:ready-merge'], state: remote.closed ? 'closed' : 'opened',
      description: '<!-- workflow-handoff:start -->\n' + JSON.stringify(route) + '\n<!-- workflow-handoff:end -->' });
    if (path === 'merge_requests/51') return json(mr);
    if (path.startsWith('repository/branches/')) {
      const name = path.slice('repository/branches/'.length);
      return json({ name, protected: name === prod && remote.protected, commit: { id: remote.branches[name] } });
    }
    if (path === 'repository/merge_base') return json({ id: remote.ancestor });
    if (path === 'repository/commits/' + mr.merge_commit_sha) return json({ id: mr.merge_commit_sha, parent_ids: remote.parents });
    if (path === 'repository/compare') return json({ commit: { id: mr.merge_commit_sha }, compare_timeout: remote.timeout, diffs: remote.diffs });
    if (path === 'deployments' && url.searchParams.get('environment') === environment && url.searchParams.get('status') === 'success') {
      const byId = url.searchParams.get('order_by') === 'id';
      const result = json(byId ? [remote.latest] : [remote.latest, remote.previous]);
      if (!byId) remote.afterRead?.();
      return result;
    }
    return new Response(null, { status: 404 });
  });
  const check = () => checkHotfixStatus(repo, runId, global);
  return { repo, global, base, candidate, check, remote, methods, put, ref, receipt, store, approvalKey, api };
}

test('hotfix distinguishes pending merge, release, rollback and unrecognized deployment', async t => {
  const { check, base, candidate, remote: r } = await fixture(t);
  r.mr.state = 'opened';
  r.branches[prod] = base;
  r.latest = { ...deployment(2, base), finished_at: '2026-12-01T01:15:00Z' };
  r.protected = false;
  assert.equal((await check()).stage, 'unverified');
  r.protected = true;
  const pending = await check();
  assert.equal(pending.stage, 'awaiting_merge', pending.next);
  assert.equal(pending.rollback_ref, 'release-v1');
  r.branches[prod] = candidate;
  assert.equal((await check()).stage, 'unverified');
  r.mr.state = 'merged';
  assert.equal((await check()).stage, 'awaiting_deployment');
  r.previous = deployment(2, candidate);
  r.latest = deployment(3, base);
  const rolled = await check();
  assert.equal(rolled.stage, 'rolled_back');
  assert.equal(rolled.rolled_back, true);
  r.previous = deployment(2, base);
  assert.equal((await check()).rolled_back, null);
  r.latest = deployment(4, 'f'.repeat(40));
  assert.equal((await check()).stage, 'unverified');
  r.latest = deployment(4, candidate);
  r.latest.environment.name = '105';
  assert.equal((await check()).stage, 'unverified');
});

test('hotfix checks both branch heads, accepts containment and remains read-only on repeat', async t => {
  const { check, repo, global, base, candidate, remote: r, methods } = await fixture(t);
  const before = await readdir(repo, { recursive: true });
  r.branches[stage] = 'f'.repeat(40);
  r.ancestor = base;
  const partial = await check();
  assert.equal(partial.stage, 'awaiting_sync', partial.next);
  assert.equal(partial.integration?.contains_fix, true);
  assert.equal(partial.staging?.contains_fix, false);
  r.ancestor = candidate;
  const status = await check();
  assert.equal(status.stage, 'verified', status.next);
  assert.equal(status.rolled_back, false);
  const log = t.mock.method(console, 'log', () => {});
  const args = ['status', '--project', repo, '--global', global, '--run', runId];
  assert.equal(await hotfixCli(args), 0);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), status);
  await assert.rejects(hotfixCli([...args, '--execute']));
  await assert.rejects(hotfixCli([...args, '--close']));
  r.closed = true;
  assert.equal((await check()).stage, 'verified');
  r.afterRead = () => { r.latest = deployment(3, base); };
  assert.equal((await check()).stage, 'unverified');
  assert.deepEqual(new Set(methods), new Set(['GET']));
  assert.deepEqual(await readdir(repo, { recursive: true }), before);
});

test('hotfix rejects foreign MR, rerouted issue, tampered receipts and missing approval cache', async t => {
  const { check, remote: r, put, ref, receipt, store, approvalKey } = await fixture(t);
  r.mr.source_project_id = 99;
  assert.equal((await check()).stage, 'unverified');
  r.mr.source_project_id = 7;
  r.route.target_branch = integration;
  assert.equal((await check()).stage, 'unverified');
  r.route.target_branch = prod;
  await put(ref, { ...receipt, exitCode: 1 });
  assert.equal((await check()).stage, 'unverified');
  await put(ref, receipt);
  assert.equal((await check()).stage, 'verified');
  await store.writeState(approvalKey, {});
  assert.equal((await check()).stage, 'unverified');
  assert.deepEqual(await store.readState(approvalKey), {});
});

test('hotfix generated merge requires approved first parent and unchanged tested content', async t => {
  const { check, candidate, remote: r } = await fixture(t);
  const merged = 'c'.repeat(40);
  r.mr.merge_commit_sha = merged;
  r.latest = deployment(3, merged);
  r.branches[prod] = merged;
  const verified = await check();
  assert.equal(verified.stage, 'verified', verified.next);
  r.latest = deployment(3, candidate);
  assert.equal((await check()).stage, 'unverified');
  r.latest = deployment(3, merged);
  r.diffs.push({ new_path: 'hidden.txt' });
  assert.equal((await check()).stage, 'unverified');
  r.diffs = [];
  r.timeout = true;
  assert.equal((await check()).stage, 'unverified');
  r.timeout = false;
  r.parents[0] = 'a'.repeat(40);
  assert.equal((await check()).stage, 'unverified');
});

test('hotfix latest production fails closed for equal completion times or competing deployment order', async () => {
  const head = deployment(2, 'b'.repeat(40));
  const older = deployment(1, 'a'.repeat(40));
  let recent = [older, head];
  const api = { request: async (path: string) => path.includes('order_by=id') ? [head] : recent } as unknown as GitLabTaskBackend;
  await assert.rejects(latestProduction(api, environment));
  recent = [head, older];
  older.finished_at = head.finished_at;
  await assert.rejects(latestProduction(api, environment));
});
