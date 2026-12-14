import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig } from '../dist/config/loader.js';
import { deliveryRecipe, deriveDeliveryRecipe } from '../dist/cli/workflows.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';
import { validateContract } from '../dist/contracts/validator.js';
import { GitLabCIExecutor } from '../dist/executors/gitlab-ci.js';
import { runDelivery, type DeliveryActions, type DeliveryInput } from '../dist/engine/runner-delivery.js';
import { git, headSha } from '../dist/integrations/git.js';
import { fixtureHead } from './fixture-head.ts';

const builds = { 'web-build': ['web/', 'package-lock.json'], 'go-build': ['server/'] };

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'build-checks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('build checks belong to a trusted target and accept only command IDs and literal relative paths', async t => {
  const projectRoot = await scratch(t), globalPath = join(projectRoot, 'config.json');
  await writeFile(globalPath, JSON.stringify({ dev: { runtime: 'codex', model: 'dev' },
    qa: { runtime: 'claude', model: 'qa' }, checks: { 'web-build': ['node', '--version'] } }));
  const { config } = await loadConfig({ projectRoot, globalPath });
  const ci = { kind: 'gitlab-ci' as const, api_base_url: 'https://gitlab.example.invalid/api/v4',
    token_env: 'PROJECT_ACCESS', project_id: 'team/demo', ref: 'verify', job_name: 'qa', artifact_paths: [] };
  const local = config.execution_targets['project-local']!;
  const validate = (build_checks: unknown, target: object = ci) => validateContract('agent-config', {
    ...config, execution_targets: { ...config.execution_targets, additional: { ...target, build_checks } },
  });
  validate(builds);
  const registered = { ...ci, build_checks: builds };
  new GitLabCIExecutor(registered);
  validate({ 'web-build': ['web/', 'web/config.ts', '.nvmrc'] }, local);
  assert.throws(() => validate(builds, local), /unknown build_checks command/);
  for (const rule of [{}, { preflight: ['app/'] }, { 'build;ls': ['app/'] }, { build: [] }, { build: 'web/' },
    ...['', '.', './web', '..', 'web/../app', '../', 'x/./', 'x//y', '/etc', 'C:/Temp', 'a\\b',
      'web/*', 'web/ab?', 'web/[a]', 'sub;echo', 'web/\n'].map(path => ({ build: [path] }))]) {
    assert.throws(() => validate(rule), /Invalid agent-config/);
  }
});

const developer = { actual_runtime: 'fake', actual_model: 'writer', actual_host: 'dev' };
const verifier = { actual_runtime: 'fake', actual_model: 'reviewer', actual_host: 'qa' };

async function commit(cwd: string) {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['commit', '-qm', 'Fixture update']);
  return headSha(cwd);
}

async function fixture(t: TestContext, edit: (cwd: string) => Promise<unknown>) {
  const repo = await scratch(t);
  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'user.name', 'Fixture']);
  await git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await mkdir(join(repo, 'web'));
  await writeFile(join(repo, 'web/view'), 'original');
  await writeFile(join(repo, 'package-lock.json'), '{}');
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '## Approved\n');
  const baseSha = await commit(repo);
  const input: DeliveryInput = {
    repo, baseSha, approval: { designRef: 'design.md', specRevision: baseSha }, runId: 'build-case',
    task: { plan_key: 'compile', depth: 'feature', risks: [], depends_on: [],
      write_paths: ['web', 'server', 'web-old', 'package-lock.json', 'package-lock.json.copy'],
      acceptance: [{ id: 'AC', required: true, description: 'UI visible', command: 'browser' }] },
    selfCheckCommand: 'self', fixedCheckCommands: ['ci-verify', 'browser'], supplementCommands: ['web-build', 'extra'],
    expectedBuildId: 'lab', buildChecks: builds,
  };
  const calls: string[] = [];
  const actions: DeliveryActions = {
    async develop(ctx) { await edit(ctx.cwd); await commit(ctx.cwd); return developer; },
    async inspectEnvironment(ctx) { return { candidateSha: await fixtureHead(ctx.cwd), buildId: 'lab' }; },
    async check(ctx, id, clientRequestId) {
      calls.push(id);
      return { candidateSha: await fixtureHead(ctx.cwd), clientRequestId, exitCode: 0, stdout: '', stderr: '',
        timedOut: false, aborted: false, signal: null, truncated: false, stdoutTruncated: false };
    },
    async test(ctx) {
      const browser = ctx.fixedEvidence.find(proof => proof.command_id === 'browser')!;
      return { ...verifier, tested_commit: ctx.candidateSha, request_id: ctx.requestId, build_id: ctx.buildId,
        status: 'passed', acceptance: [{ acceptance_id: 'AC', executed: true, status: 'passed', runner_host: 'lab',
          actual_runtime: 'fake', actual_model: 'reviewer', producer: browser.producer, evidence_ref: browser.evidence_ref }] };
    },
    async mergeHead(sha) { return sha; },
  };
  return { input, actions, calls };
}

test('CLI resolves rules from the selected QA target only and keeps the ready-test handoff baseline', async t => {
  const { input } = await fixture(t, async () => {});
  const globalPath = join(await scratch(t), 'config.json');
  await writeFile(globalPath, JSON.stringify({
    dev: { runtime: 'codex', model: 'dev' }, qa: { runtime: 'claude', model: 'qa' },
    checks: { self: ['node', '--version'], browser: ['node', '--version'] },
    execution_targets: { lab: {
      kind: 'gitlab-ci', api_base_url: 'https://gitlab.example.invalid/api/v4', project_id: 'team/demo',
      token_env: 'PROJECT_ACCESS', ref: 'verify', job_name: 'qa', artifact_paths: [], build_checks: builds,
    } },
  }));
  const { config } = await loadConfig({ projectRoot: input.repo, globalPath });
  const [entry] = await new LocalTaskBackend(input.repo).syncPlanByKey(input.approval, [input.task]);
  const local = deriveDeliveryRecipe(config, input.task.plan_key, entry);
  assert.equal((await deliveryRecipe(input.repo, config, local)).input.buildChecks, undefined);
  config.profiles.qa!.execution_target = 'lab';
  const handedOff = deriveDeliveryRecipe(config, input.task.plan_key, { ...entry!, stage: 'stage:ready-test',
    routing: { base_sha: input.baseSha, candidate_sha: 'c'.repeat(40), mr_iid: 123,
      last_dev_model: 'codex:dev', last_dev_host: 'dev' } });
  const { input: qa } = await deliveryRecipe(input.repo, config, handedOff);
  assert.deepEqual(qa.buildChecks, builds);
  assert.equal(qa.baseSha, input.baseSha);
  assert.equal(qa.candidateSha, 'c'.repeat(40));
  assert.deepEqual(qa.fixedCheckCommands, ['ci-verify', 'browser']);
  assert.equal(handedOff.fixProfile, undefined);
});

test('cross-directory move triggers both builds once before fixed checks and survives sealed recovery', async t => {
  const { input, actions, calls } = await fixture(t, async cwd => {
    await mkdir(join(cwd, 'server'), { recursive: true });
    await rename(join(cwd, 'web/view'), join(cwd, 'server/view'));
  });
  input.fixedCheckCommands = ['ci-verify', 'go-build', 'browser'];
  await assert.rejects(runDelivery(input, {
    ...actions,
    async test(ctx) {
      assert.deepEqual(ctx.supplementCommands, ['extra']);
      assert.throws(() => ctx.supplement('web-build', ctx.candidateSha), /allowlisted/);
      await ctx.supplement('extra', ctx.candidateSha);
      return actions.test(ctx);
    },
    async afterReport() { throw new Error('simulated interruption'); },
  }), /Interrupted after durable QA report/);
  const resumed = await runDelivery({ ...input, resumeStage: 'Testing' }, actions);
  assert.equal(resumed.stage, 'AwaitingMerge', resumed.reason);
  assert.deepEqual(calls, ['self', 'web-build', 'go-build', 'ci-verify', 'browser', 'extra']);
});

test('exact file deletion is still in scope after a repair and missing build proof cannot pass', async t => {
  const { input, actions, calls } = await fixture(t, cwd => rm(join(cwd, 'package-lock.json')));
  const result = await runDelivery(input, {
    ...actions,
    async fix(ctx) {
      await writeFile(join(ctx.cwd, 'package-lock.json.copy'), 'repair');
      await commit(ctx.cwd);
      return developer;
    },
    async test(ctx) {
      if (calls.length === 4) {
        return { ...verifier, tested_commit: ctx.candidateSha, request_id: ctx.requestId, build_id: ctx.buildId,
          status: 'failed', failure_kind: 'product_defect', acceptance: [] };
      }
      await rm(join(ctx.evidenceRoot, ctx.fixedEvidence.find(p => p.command_id === 'web-build')!.evidence_ref));
      return actions.test(ctx);
    },
  });
  assert.equal(result.stage, 'Paused');
  assert.match(result.reason!, /Missing or mismatched fixed check receipt: web-build/);
  assert.deepEqual(calls, Array(2).fill(['self', 'web-build', 'ci-verify', 'browser']).flat());
});

test('test-only candidate builds use the locked diff, not declared write scope or the current checkout', async t => {
  const { input, actions, calls } = await fixture(t, async () => assert.fail('test_only must not edit'));
  input.task.task_mode = 'test_only';
  input.developer = developer;
  await writeFile(join(input.repo, 'web-old'), 'unrelated');
  await writeFile(join(input.repo, 'package-lock.json.copy'), 'unrelated');
  input.candidateSha = await commit(input.repo);
  const first = await runDelivery(input, actions);
  assert.equal(first.stage, 'AwaitingMerge', first.reason);
  assert.deepEqual(calls, ['self', 'ci-verify', 'browser']);
  await writeFile(join(input.repo, 'web/view'), 'updated');
  input.candidateSha = await commit(input.repo);
  const second = await runDelivery({ ...input, runId: 'failed-build' }, {
    ...actions,
    async check(ctx, id, req) {
      const result = await actions.check(ctx, id, req);
      return id === 'web-build' ? { ...result, exitCode: 1 } : result;
    },
  });
  assert.equal(second.stage, 'Paused');
  assert.match(second.reason!, /Failed QA evidence.*web-build/);
  assert.deepEqual(calls.slice(3), ['self', 'web-build', 'ci-verify', 'browser']);
});
