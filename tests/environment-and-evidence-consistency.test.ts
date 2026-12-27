import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { beginDelivery, deliveryRecipe, publishDelivery, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig, type AgentConfig } from '../dist/config/loader.js';
import { withLease } from '../dist/engine/lease.js';
import { assembleStageContext } from '../dist/engine/prompt-builder.js';
import { deliveryClientId, runDelivery, verifySealedPass, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { GitLabTaskBackend, parseIssueHandoffHeader } from '../dist/integrations/gitlab.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const developer = { actual_runtime: 'fixture', actual_model: 'dev-fixture', actual_host: 'dev-host' };
const gitlab = { api_base_url: 'http://127.0.0.1:1/api/v4', project_id: '12',
  token_env: 'WORKFLOW_CONSISTENCY_GITLAB', base_branch: 'main', target_branch: 'main' };
const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');
const parse = (raw: string | undefined) => JSON.parse(raw ?? 'null');

async function fixture(t: TestContext, taskPatch: Partial<TaskSpec> = {}, candidate = 'verified receipt\n') {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'environment-evidence-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const store = new FileStateStore(repo);
  const configPath = join(repo, 'agent-config.json');
  const capture = join(repo, 'qa-prompt.json');
  const log = join(repo, 'environment.log');
  const runtime = join(repo, 'agent.mjs');
  const task: TaskSpec = {
    plan_key: 'receipt.verify', depth: 'feature', risks: [], depends_on: [], write_paths: ['receipt.txt'],
    acceptance: [{ id: 'AC-1', description: 'Receipt content is verified.', command: 'verify', required: true }],
    ...taskPatch,
  };
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n/agent-config.json\n/qa-prompt.json\n/environment.log\n/agent.mjs\n');
  const commit = async () => {
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Test fixture']);
    return headSha(repo);
  };
  await writeFile(join(repo, 'design.md'), '# Verify receipts\n');
  await writeFile(join(repo, 'receipt.txt'), 'initial receipt\n');
  const baseSha = await commit();
  const approval = { designRef: 'design.md', specRevision: baseSha };
  await writeFile(join(repo, 'receipt.txt'), candidate);
  const candidateSha = await commit();
  await new LocalTaskBackend(repo).syncPlanByKey(approval, [task]);

  await writeFile(runtime, [
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "const input = readFileSync(0, 'utf8');",
    "const p = JSON.parse(input);",
    "writeFileSync(" + JSON.stringify(capture) + ", input);",
    "const proof = p.directives.evidence.find(item => Object.hasOwn(item, 'exit_code'));",
    "const result = { request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,",
    "  summary: '已复验收据。', status: proof ? 'passed' : 'inconclusive',",
    "  acceptance: proof ? [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer,",
    "    runner_host: p.identity.actual_host, actual_runtime: p.identity.actual_runtime,",
    "    actual_model: p.identity.actual_model, evidence_ref: proof.evidence_ref }] : [] };",
    "if (!proof) result.failure_kind = 'insufficient_evidence';",
    "console.log(JSON.stringify(result));",
  ].join('\n'));
  const command = (label: string, code = '') => ({ binary_path: process.execPath, args: ['-e',
    "require('node:fs').appendFileSync(" + JSON.stringify(log) + ', ' + JSON.stringify(label + '\n') + '); ' + code,
  ] });
  const environment = (name: string) => {
    const buildId = name + '-build';
    const exec = (id: string, code?: string) => ({ command: process.execPath, args: command(name + ':' + id, code).args });
    return {
      kind: 'isolated_test' as const, expected_build_id: buildId,
      prepare: exec('prepare'), reset_data: exec('reset_data'), teardown: exec('teardown'),
      verify_identity: exec('verify_identity',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: " + JSON.stringify(buildId) + "}));"),
    };
  };
  const profile = { runtime: 'fixture', model: 'offline-fixture', agent_host: 'local', tool_profile: 'ro' };
  const config = {
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: {
      dev: { ...profile, execution_target: 'dev', environment_target: 'dev' },
      qa: { ...profile, execution_target: 'qa', environment_target: 'qa' },
    },
    runtimes: { fixture: { kind: 'generic-cli', node_script_path: runtime, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { ro: { allowed_tools: [] } },
    execution_targets: {
      dev: { kind: 'local', commands: { preflight: command('dev:preflight'), self: command('dev:self') } },
      qa: { kind: 'local', commands: {
        preflight: command('qa:preflight'), verify: command('qa:verify', "if (!require('node:fs').readFileSync('receipt.txt', 'utf8').includes('verified')) process.exit(1);"),
      } },
    },
    environment_targets: { dev: environment('dev'), qa: environment('qa') },
    stage_timeout_ms: 30_000, check_timeout_ms: 8_000,
  } satisfies Partial<AgentConfig>;
  const configure = async (value: Partial<AgentConfig> = config) => {
    await writeFile(configPath, JSON.stringify(value));
    return loadConfig({ projectRoot: repo, globalPath: configPath });
  };
  const recipe: DeliveryRecipe = {
    planKey: task.plan_key, baseSha, developProfile: 'dev', testProfile: 'qa',
    candidateSha, developer, selfCheckCommand: 'self', fixedCheckCommands: ['verify'], supplementCommands: [],
  };
  const runCommand = (name: string, runId: string, ...args: string[]) =>
    lifecycle(name, ['--project', repo, '--global', configPath, '--run', runId, ...args]);
  return { repo, store, task, approval, commit, baseSha, candidateSha, recipe, config, configure, runCommand, capture, log };
}

function withTimeoutEnv(t: TestContext, stage: string, check: string) {
  const names = ['AGENT_WORKFLOW_STAGE_TIMEOUT_MS', 'AGENT_WORKFLOW_CHECK_TIMEOUT_MS'];
  const old = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, i) => {
    if (old[i] === undefined) delete process.env[name];
    else process.env[name] = old[i];
  }));
  process.env[names[0]] = stage;
  process.env[names[1]] = check;
}

test('self-check uses the dev lifecycle and the handoff and QA use the QA Build ID', async t => {
  const f = await fixture(t);
  withTimeoutEnv(t, '45000', '');
  const { config, config_hash } = await f.configure();
  const state = await beginDelivery(f.repo, config, config_hash, f.recipe, { runId: 'dual-environment' });
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  assert.deepEqual((await readFile(f.log, 'utf8')).trim().split('\n'), [
    'dev:preflight', 'dev:prepare', 'dev:reset_data', 'dev:self', 'dev:verify_identity', 'dev:teardown',
    'qa:preflight', 'qa:prepare', 'qa:reset_data', 'qa:verify_identity', 'qa:verify_identity', 'qa:verify',
    'qa:verify_identity', 'qa:verify_identity', 'qa:teardown',
  ]);
  assert.equal(parse(await f.store.readArtifact(state.runId, 'handoff.json')).build_id, 'qa-build');
  assert.equal(parse(await readFile(f.capture, 'utf8')).directives.build_id, 'qa-build');
  const manifest = parse(await f.store.readArtifact(state.runId, 'delivery-input.json'));
  assert.deepEqual([manifest.devExpectedBuildId, manifest.expectedBuildId, manifest.stageTimeoutMs, manifest.checkTimeoutMs],
    ['dev-build', 'qa-build', 45_000, 8_000]);

  await f.configure({ ...f.config, environment_targets: {
    ...f.config.environment_targets, dev: { ...f.config.environment_targets.dev, kind: 'staging' },
  } });
  await writeFile(f.log, '');
  const output: string[] = [];
  t.mock.method(console, 'log', (line: string) => output.push(line));
  process.env.AGENT_WORKFLOW_CHECK_TIMEOUT_MS = 'invalid';
  await assert.rejects(f.runCommand('reverify', state.runId, '--probe-qa'), /Invalid AGENT_WORKFLOW_CHECK_TIMEOUT_MS/);
  assert.equal(await readFile(f.log, 'utf8'), '');
  process.env.AGENT_WORKFLOW_CHECK_TIMEOUT_MS = '';
  assert.equal(await f.runCommand('reverify', state.runId), 0);
  assert.equal(parse(output.at(-1)).stage, 'AwaitingMerge');
  assert.doesNotMatch(await readFile(f.log, 'utf8'), /dev:/);
});

test('self-check preserves the first error, resume rejects timeout drift, and cancel bypasses admission', async t => {
  const f = await fixture(t);
  withTimeoutEnv(t, '', '');
  const { config, config_hash } = await f.configure();
  const { input, actions } = await deliveryRecipe(f.repo, config, f.recipe);
  let teardownRan = false;
  const state = await runDelivery({ ...input, runId: 'failed-self-check' }, {
    ...actions,
    async prepareEnvironment() { throw new Error('Primary dev prepare failure'); },
    async teardownEnvironment() { teardownRan = true; throw new Error('Secondary dev teardown failure'); },
  });
  assert(teardownRan);
  assert.equal(state.paused_from_stage, 'SelfChecking');
  assert.equal(state.reason, 'Primary dev prepare failure');

  const saved = { configHash: config_hash, recipe: f.recipe };
  await f.store.writeArtifact(state.runId, 'local-recipe.json', JSON.stringify(saved));
  process.env.AGENT_WORKFLOW_STAGE_TIMEOUT_MS = '60000';
  await assert.rejects(f.runCommand('resume', state.runId), /timeout drift/);
  await assert.rejects(runDelivery({
    ...input, candidateSha: undefined, runId: state.runId, resumeStage: 'SelfChecking', stageTimeoutMs: 60_000,
  }, actions), /timeout drift/);
  assert.deepEqual(await f.store.readState(state.runId), parse(JSON.stringify(state)));

  const staging = await f.configure({
    ...f.config, environment_targets: {
      dev: { ...f.config.environment_targets.dev, kind: 'staging' },
      qa: { ...f.config.environment_targets.qa, kind: 'staging' },
    },
  });
  await f.store.writeArtifact(state.runId, 'local-recipe.json', JSON.stringify({ ...saved, configHash: staging.config_hash }));
  process.env.AGENT_WORKFLOW_STAGE_TIMEOUT_MS = 'invalid';
  t.mock.method(console, 'log', () => {});
  assert.equal(await f.runCommand('cancel', state.runId), 0);
  assert.equal((await f.store.readState<DeliveryState>(state.runId))?.stage, 'Cancelled');
});

test('legacy manifests permit ordinary resume and reviewed redline scope expansion', async t => {
  const f = await fixture(t);
  withTimeoutEnv(t, '', '');
  const { config } = await f.configure();
  const { input, actions } = await deliveryRecipe(f.repo, config, f.recipe);
  const { devExpectedBuildId, stageTimeoutMs, checkTimeoutMs, ...legacy } = input;
  const paused = await runDelivery({ ...legacy, runId: 'legacy-pause' }, {
    ...actions, async prepareEnvironment() { throw new Error('Pause before QA'); },
  });
  const old = parse(await f.store.readArtifact(paused.runId, 'delivery-input.json'));
  for (const key of ['devExpectedBuildId', 'stageTimeoutMs', 'checkTimeoutMs']) assert(!Object.hasOwn(old, key));
  const { candidateSha: _candidate, ...continuation } = input;
  const resumed = await runDelivery({ ...continuation, runId: paused.runId, resumeStage: 'SelfChecking' }, actions);
  assert.equal(resumed.stage, 'AwaitingMerge', resumed.reason);

  const task = { ...input.task, plan_key: 'receipt.redline', write_paths: ['notes.txt'] };
  const prior = await runDelivery({ ...legacy, task, runId: 'legacy-redline' }, actions);
  assert.equal(prior.stage, 'Paused');
  assert.match(prior.reason ?? '', /AW_WRITE_SCOPE/);
  // Seed a historical redline checkpoint while preserving the manifest written by the runner.
  await f.store.writeState(prior.runId, { ...prior, stage: 'PausedRedline', history: ['StaticGating', 'PausedRedline'], exitCode: 2 });
  const reviewed = await runDelivery({
    ...continuation, task: { ...task, write_paths: ['notes.txt', 'receipt.txt'] },
    runId: prior.runId, resumeStage: 'StaticGating', redlineReviewed: true,
  }, actions);
  assert.equal(reviewed.stage, 'AwaitingMerge', reviewed.reason);
  const revised = parse(await f.store.readArtifact(prior.runId, 'delivery-input.json'));
  assert.deepEqual([revised.devExpectedBuildId, revised.stageTimeoutMs, revised.checkTimeoutMs],
    [devExpectedBuildId, stageTimeoutMs, checkTimeoutMs]);
});

async function gitlabFixture(t: TestContext) {
  const f = await fixture(t);
  const { config_hash } = await f.configure({ ...f.config, gitlab });
  const backend = new GitLabTaskBackend(f.repo, gitlab);
  const branch = 'feature/1-receipt';
  const recipe = { ...f.recipe, gitlabIssue: '1', mrIid: 7, workBranch: branch, targetBranch: 'main' };
  const issue = { iid: 1, state: 'opened', title: '', description: '', labels: [] as string[] };
  const mr = { iid: 7, sha: f.candidateSha, state: 'opened', source_branch: branch, target_branch: 'main' };
  const issueNotes: { id: number; body: string }[] = [];
  const mrNotes: { id: number; body: string; author: { id: number } }[] = [];
  const writes: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, options?: RequestInit) => {
    assert.equal(String(url.origin), 'http://127.0.0.1:1');
    const path = url.pathname.replace(/^\/api\/v4\/projects\/12\//, '');
    const method = options?.method ?? 'GET';
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    if (method !== 'GET') writes.push(method + ' ' + path);
    const json = (value: unknown) => Response.json(value);
    if (path === '/api/v4/user') return json({ id: 1 });
    if (path === 'issues') {
      if (method === 'GET') return json(issue.title ? [issue] : []);
      Object.assign(issue, body, { labels: body.labels.split(',') });
      return json(issue);
    }
    if (path === 'issues/1') {
      if (method === 'PUT') {
        const { add_labels, remove_labels, ...patch } = body;
        Object.assign(issue, patch);
        issue.labels = [...new Set([
          ...issue.labels.filter(label => !(remove_labels?.split(',') ?? []).includes(label)),
          ...(add_labels?.split(',') ?? []),
        ])];
      }
      return json(issue);
    }
    if (path === 'issues/1/notes') {
      if (method === 'GET') return json(issueNotes);
      issueNotes.push({ id: issueNotes.length + 1, body: body.body });
      return json(issueNotes.at(-1));
    }
    if (path === 'merge_requests/7') {
      if (method === 'PUT') Object.assign(mr, body);
      return json(mr);
    }
    if (path === 'merge_requests/7/merge' && method === 'PUT') {
      assert.equal(body.sha, mr.sha);
      mr.state = 'merged';
      return json(mr);
    }
    if (path === 'merge_requests/7/notes') {
      if (method === 'GET') return json(mrNotes);
      mrNotes.push({ id: 1, body: body.body, author: { id: 1 } });
      return json(mrNotes[0]);
    }
    if (path === 'merge_requests/7/notes/1' && method === 'PUT') {
      mrNotes[0].body = body.body;
      return json(mrNotes[0]);
    }
    return new Response('Unexpected fixture route ' + path, { status: 404 });
  });
  await backend.syncPlanByKey(f.approval, [f.task]);
  const state: DeliveryState = {
    runId: 'active-delivery', candidateSha: f.candidateSha, passedQaSha: f.candidateSha,
    requestId: 'active-qa', specRevision: f.baseSha, qa: 'passed', stage: 'AwaitingMerge',
    history: ['Testing', 'AwaitingMerge'], exitCode: 0, productFixes: 0, testFixes: 0, selfFixes: 0,
  };
  await backend.updateHandoffRouting(1, { candidate_sha: f.candidateSha, mr_iid: 7, work_branch: branch });
  await backend.withDeliveryLease(recipe, state.runId, false, async () => {});
  await f.store.writeState(state.runId, state);
  await f.store.writeArtifact(state.runId, 'delivery-input.json', JSON.stringify({
    task: (await backend.get(f.task.plan_key))?.task, stageTimeoutMs: 30_000, checkTimeoutMs: 8_000,
  }));
  await f.store.writeArtifact(state.runId, 'local-recipe.json', JSON.stringify({ configHash: config_hash, recipe }));
  return { ...f, recipe, backend, state, issue, mr, issueNotes, mrNotes, writes, configHash: config_hash };
}

test('Issue, current MR and merge approval share one sealed PASS decision', async t => {
  const f = await gitlabFixture(t);
  const { state, store, issue, mr, issueNotes, mrNotes, writes } = f;
  const publish = (attempt = state) => publishDelivery(f.repo, { gitlab }, f.task.plan_key, attempt);
  const put = (name: string, raw: string) => store.writeArtifact(state.runId, name, raw);
  const clientRequestId = deliveryClientId(state.requestId!, 'ReadyForTest', 'verify');
  const ref = 'fixed-' + clientRequestId + '.json';
  const proof = { producer: 'ci_fixed', commandId: 'verify', exitCode: 0 };
  await put('delivery-input.json', JSON.stringify({ ...parse(await store.readArtifact(state.runId, 'delivery-input.json')),
    base: f.baseSha, approval: f.approval, expectedBuildId: 'qa-build', configHash: f.configHash,
    fixedCheckCommands: ['verify'], supplementCommands: [] }));
  await put(ref, JSON.stringify({ ...proof, clientRequestId, candidateSha: state.candidateSha, request_id: state.requestId,
    evidence_ref: ref, command_id: 'verify', aborted: false, timedOut: false, exit_code: 0 }));
  const seal = (raw: string, requestId = state.requestId) => JSON.stringify({ requestId, digest: hash(raw), proofs: { [ref]: proof } });
  const raw = JSON.stringify({ request_id: state.requestId, tested_commit: state.candidateSha, build_id: 'qa-build',
    status: 'passed', summary: 'verified', actual_host: hostname(), actual_runtime: 'fixture', actual_model: 'offline-fixture',
    acceptance: [{ acceptance_id: 'AC-1', status: 'passed', executed: true, producer: 'ci_fixed', evidence_ref: ref,
      runner_host: hostname(), actual_runtime: 'fixture', actual_model: 'offline-fixture' }] });
  await put('result.json', raw);
  t.mock.method(console, 'log', () => {});

  const assertBlocked = async () => {
    assert.deepEqual(issue.labels, ['stage:blocked']);
    assert(!parseIssueHandoffHeader(issue.description)?.passed_qa_sha);
    assert.doesNotMatch(issue.description, /\[x\]/i);
    assert.match(issueNotes.at(-1)?.body ?? '', /结论.*BLOCKED[\s\S]*QA result seal is missing or mismatched/);
    assert.doesNotMatch(issueNotes.at(-1)?.body ?? '', /结论.*\x60PASS\x60|独立 QA 通过/);
    assert.match(mrNotes[0]?.body ?? '', /阻塞（QA 证据封条缺失或不匹配）/);
    assert.deepEqual(await store.readState(state.runId), state);
  };
  await publish();
  await assertBlocked();
  await assert.rejects(f.runCommand('approve', state.runId, '--merge', '--execute'), /Cannot merge or confirm PASS/);
  assert(!writes.some(path => path.endsWith('/merge')));

  await put('result-seal.json', seal(raw));
  const reader = t.mock.method(FileStateStore.prototype, 'readArtifact');
  await publish();
  for (const name of ['result.json', 'result-seal.json']) {
    assert.equal(reader.mock.calls.filter(call => call.arguments[1] === name).length, 1, name);
  }
  reader.mock.restore();
  assert.deepEqual(issue.labels, ['stage:ready-merge']);
  assert.equal(parseIssueHandoffHeader(issue.description)?.passed_qa_sha, state.candidateSha);
  assert.match(issue.description, /\[x\]/i);
  assert.match(issueNotes.at(-1)?.body ?? '', /独立 QA 通过/);
  assert.match(mrNotes[0].body, /通过 \(PASS\)/);
  assert.equal(await f.runCommand('approve', state.runId, '--merge'), 0);
  assert(!writes.some(path => path.endsWith('/merge')));

  // Another run or a changed live HEAD must preserve the MR's current managed report.
  const goodNote = mrNotes[0].body;
  await put('result-seal.json', '{malformed');
  const oldRun = { ...state, runId: 'older-delivery' };
  await store.writeState(oldRun.runId, oldRun);
  const before = writes.length;
  await publish(oldRun);
  assert.equal(writes.length, before);
  assert.equal(mrNotes[0].body, goodNote);
  mr.sha = f.baseSha;
  await publish();
  assert.equal(mrNotes[0].body, goodNote);
  mr.sha = state.candidateSha;
  await publish();
  await assertBlocked();
  await assert.rejects(f.runCommand('approve', state.runId, '--merge'), /Cannot merge or confirm PASS/);
  mr.state = 'merged';
  await assert.rejects(f.runCommand('approve', state.runId, '--merge'), /Cannot merge or confirm PASS/);
  mr.state = 'opened';
  for (const [badResult, badSeal] of [
    [raw, seal(raw, 'other-request')], [raw, seal(raw + ' ')],
    [raw.replace(state.candidateSha, f.baseSha), undefined],
    [raw.replace('"passed"', '"blocked"'), undefined],
    [raw.replace('active-qa', 'previous-qa'), undefined],
    ['{malformed', undefined],
  ]) {
    assert.equal((await verifySealedPass(store, state, { raw: badResult, sealRaw: badSeal ?? seal(badResult) })).ok, false);
  }
  for (const invalid of [
    { ...state, requestId: undefined }, { ...state, candidateSha: 'broken-sha' }, { ...state, passedQaSha: f.baseSha },
  ]) {
    assert.equal((await verifySealedPass(store, invalid, { raw, sealRaw: seal(raw) })).ok, false);
  }
  await put('result-seal.json', seal(raw + ' '));
  await publish();
  await assertBlocked();
  await put('result-seal.json', seal(raw));
  // Restoring the local result alone does not release a blocked GitLab handoff.
  await assert.rejects(f.runCommand('approve', state.runId, '--merge', '--execute'), /stage:ready-merge/);
  assert(!writes.some(path => path.endsWith('/merge')));
  await publish();
  assert.deepEqual(issue.labels, ['stage:ready-merge']);
  assert.equal(await f.runCommand('approve', state.runId, '--merge', '--execute'), 0);
  assert.equal(writes.filter(path => path.endsWith('/merge')).length, 1);
  assert.equal((await store.readState<DeliveryState>(state.runId))?.stage, 'Done');
  await put('result-seal.json', seal(raw + ' '));
  await assert.rejects(f.runCommand('approve', state.runId, '--merge'), /Cannot merge or confirm PASS/);
});

test('PausedDesign timeout drift stops a stacked resume before MR retarget', async t => {
  const f = await gitlabFixture(t);
  withTimeoutEnv(t, '', '10000');
  const paused = { ...f.state, stage: 'PausedDesign', history: ['Testing', 'PausedDesign'], qa: 'design_defect', exitCode: 1 };
  await f.store.writeState(paused.runId, paused);
  await f.store.writeArtifact(paused.runId, 'local-recipe.json', JSON.stringify({
    configHash: f.configHash, recipe: { ...f.recipe, targetBranch: 'feature/upstream', finalTargetBranch: 'main' },
  }));
  await writeFile(join(f.repo, 'design.md'), '# Revised receipt design\n');
  const revision = await f.commit();
  await f.backend.syncPlanByKey({ ...f.approval, specRevision: revision }, [f.task]);
  await f.backend.setStage(1, 'stage:blocked');
  f.mr.target_branch = 'feature/upstream';
  const before = f.writes.length;
  await assert.rejects(f.runCommand('resume', paused.runId), /timeout drift/);
  assert.equal(f.writes.length, before);
  assert.equal(f.mr.target_branch, 'feature/upstream');
  assert.deepEqual(await f.store.readState(paused.runId), paused);
});

test('candidate audit distinguishes zero changes, a complete diff, redaction, and both context limits', async t => {
  const f = await fixture(t, {}, 'verified ' + 'x'.repeat(6_000) + '\n');
  const pack = (candidateSha: string, maxPackBytes?: number) =>
    assembleStageContext({ ...f, cwd: f.repo, stage: 'test', runId: 'audit', candidateSha, maxPackBytes });
  assert.deepEqual((await pack(f.baseSha)).candidate_audit, {
    changed_files: [], changed_files_total: 0, changed_files_truncated: false, diff_truncated: false,
    diff: '', write_paths: ['receipt.txt'], forbidden_paths: [],
  });
  const fullPack = await pack(f.candidateSha);
  const complete = fullPack.candidate_audit!;
  assert.equal(complete.changed_files_total, 1);
  assert.equal(complete.diff_truncated, false);
  assert.match(complete.diff, /\+verified/);
  const fullPackBytes = Buffer.byteLength(JSON.stringify(fullPack));
  const relieved = await pack(f.candidateSha, fullPackBytes - 1_200);
  assert(Buffer.byteLength(JSON.stringify(relieved.matched_references ?? [])) <
    Buffer.byteLength(JSON.stringify(fullPack.matched_references)));
  assert.deepEqual(relieved.candidate_audit, complete);
  const { matched_references, compound_solutions, skill_guide, ...essential } = fullPack;
  const clipped = (await pack(f.candidateSha, Buffer.byteLength(JSON.stringify(essential)) - 600)).candidate_audit!;
  assert.equal(clipped.diff_truncated, true);
  assert(complete.diff.startsWith(clipped.diff));
  assert(clipped.diff.length > 0 && clipped.diff.length < complete.diff.length);
  assert.equal(clipped.changed_files_truncated, false);

  await writeFile(join(f.repo, 'receipt.txt'), 'verified password=synthetic-audit-value\n');
  const redacted = (await pack(await f.commit())).candidate_audit!;
  assert.equal(redacted.diff_truncated, true);
  assert.doesNotMatch(redacted.diff, /synthetic-audit-value/);

  await Promise.all(Array.from({ length: 65 }, (_, i) => writeFile(join(f.repo, 'added-' + i), 'x\n')));
  await writeFile(join(f.repo, 'receipt.txt'), 'verified ' + '字'.repeat(5_000) + '\n');
  const wide = (await pack(await f.commit())).candidate_audit!;
  assert.equal(wide.changed_files_total, 66);
  assert.equal(wide.changed_files.length, 64);
  assert.equal(wide.changed_files_truncated, true);
  assert.equal(wide.diff_truncated, true);
  assert(Buffer.byteLength(wide.diff) >= 13_997 && Buffer.byteLength(wide.diff) <= 14_000);
  assert(!Object.hasOwn(wide, 'diff_error'));
});

test('candidate audit independently records name-status and patch failures without raw diagnostics', async t => {
  const f = await fixture(t);
  const audit = async (candidateSha: string) =>
    (await assembleStageContext({ ...f, cwd: f.repo, stage: 'test', runId: 'audit', candidateSha })).candidate_audit!;
  const binary = join(f.repo, '.git', 'fixture-bin');
  await mkdir(binary);
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(join(binary, 'git'), '#!' + process.execPath + '\n' + [
    "import { spawnSync } from 'node:child_process';",
    "const args = process.argv.slice(2);",
    "if (args.includes('--name-status')) { console.error('internal fixture detail outside user-facing summary'); process.exit(1); }",
    "const result = spawnSync(" + JSON.stringify(gitPath) + ", args, { stdio: 'inherit' });",
    "process.exit(result.status ?? 1);",
  ].join('\n'), { mode: 0o755 });
  const path = process.env.PATH!;
  try {
    process.env.PATH = binary + delimiter + path;
    const missingNames = await audit(f.candidateSha);
    assert.deepEqual(missingNames.changed_files, []);
    assert.equal(missingNames.changed_files_total, null);
    assert.equal(missingNames.changed_files_truncated, false);
    assert.equal(missingNames.diff_truncated, false);
    assert.match(missingNames.diff, /verified receipt/);
    assert.equal(missingNames.diff_error, 'git diff --name-status failed');
  } finally { process.env.PATH = path; }

  // A text-classified blob with invalid UTF-8 has readable file metadata but an unreadable patch.
  await writeFile(join(f.repo, 'receipt.txt'), Buffer.from([0xff, 0x0a]));
  const invalidPatch = await audit(await f.commit());
  assert.equal(invalidPatch.changed_files_total, 1);
  assert.equal(invalidPatch.changed_files_truncated, false);
  assert.equal(invalidPatch.diff, '');
  assert.equal(invalidPatch.diff_truncated, true);
  assert.equal(invalidPatch.diff_error, 'git diff failed');

  const missingCommit = await audit('1'.repeat(40));
  assert.equal(missingCommit.changed_files_total, null);
  assert.equal(missingCommit.diff_truncated, true);
  assert.equal(missingCommit.diff_error, 'git diff --name-status failed; git diff failed');
  assert(Buffer.byteLength(missingCommit.diff_error) <= 512);
});

test('the 64 KiB prompt envelope marks a discarded diff', async t => {
  const f = await fixture(t, { description: 'x'.repeat(55_000) }, 'verified ' + 'x'.repeat(9_000) + '\n');
  withTimeoutEnv(t, '', '');
  const { config, config_hash } = await f.configure();
  const audit = (await assembleStageContext({ ...f, cwd: f.repo, stage: 'test', runId: 'audit' })).candidate_audit!;
  assert(audit.diff.length > 0);
  assert.equal(audit.diff_truncated, false);
  const state = await beginDelivery(f.repo, config, config_hash, f.recipe, { runId: 'envelope' });
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  const prompt = await readFile(f.capture, 'utf8');
  assert(Buffer.byteLength(prompt) <= 64 * 1024);
  assert.equal(parse(prompt).context_pack.candidate_audit.diff, '');
  assert.equal(parse(prompt).context_pack.candidate_audit.diff_truncated, true);
});

test('QA prompts describe the authentication of each execution target', async t => {
  const f = await fixture(t);
  withTimeoutEnv(t, '', '');
  const { api_base_url, project_id, token_env } = gitlab;
  const ci = { api_base_url, project_id, token_env, kind: 'gitlab-ci' as const, ref: 'main', job_name: 'verify', artifact_paths: [] };
  const ssh = { kind: 'ssh' as const, destination: 'fixture.invalid', binary_path: 'ssh',
    verify_path: '/fixture/verify', status_path: '/fixture/status' };
  for (const [label, target, disclosure, absent] of [
    ['local', f.config.execution_targets.qa, /environment identity checked via verify_identity/, /optional SSH|pipeline ref_sha/],
    ['ssh', ssh, /verify_identity; optional SSH receipt build_id is not compared against expected_build_id/, /pipeline ref_sha/],
    ['pinned', { ...ci, expected_ref_sha: f.baseSha }, /pipeline ref_sha and any job commit SHA are pinned, and receipt build_id is verified/, /were not enforced/],
    ['unpinned', ci, /expected_ref_sha is not pinned, so pipeline\/job commit SHA and expected receipt build_id were not enforced/, /commit SHA are pinned/],
  ] as const) {
    // Invoke the reporter with a synthetic evidence boundary. The transport is never contacted.
    const { config } = await f.configure({ ...f.config, execution_targets: { ...f.config.execution_targets, qa: target } });
    const { actions, input } = await deliveryRecipe(f.repo, config, f.recipe);
    const runId = 'prompt-' + label;
    await withLease(f.repo, runId, async lease => {
      const report = await actions.test({
        cwd: f.repo, candidateSha: f.candidateSha, requestId: runId, runId, task: input.task, approval: input.approval,
        stage: 'Testing', lease, buildId: input.expectedBuildId, sessionId: runId, handoff: developer, fixedEvidence: [],
        evidenceRoot: await f.store.artifactDirectory(runId), supplementCommands: [],
        async supplement() { assert.fail('No supplement is configured'); },
      });
      assert.equal((report as { status: string }).status, 'inconclusive');
    });
    const { instructions } = parse(await readFile(f.capture, 'utf8')).directives;
    assert.match(instructions, disclosure);
    assert.doesNotMatch(instructions, absent);
    if (label === 'unpinned') assert.match(instructions, /ref name matched; command receipts match candidate_sha\/client_request_id\/verify_command_id and job status/);
    assert.match(instructions, /authenticated the sealed evidence bindings.*exit_code === 0.*Check each receipt.*Report failed/);
    assert.match(instructions, /changed_files_truncated === true, diff_truncated === true, or diff_error is present/);
    assert.match(instructions, /deleted files or old lines.*status="inconclusive".*required baseline diff evidence/i);
    assert.match(instructions, /Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha\./);
    assert.match(instructions, /① 阻断缺陷.*→ ② 覆盖缺口与人工实测项 → ③ 结论/);
    assert.match(instructions, /single raw JSON object/);
    assert.match(instructions, /unexecuted AC use skipped or not_run and a null evidence_ref/);
  }
});
