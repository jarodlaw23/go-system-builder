import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import yaml from 'yaml';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { publishDelivery } from '../dist/cli/workflows.js';
import { loadConfig, readData } from '../dist/config/loader.js';
import { dispatchOnce } from '../dist/engine/dispatcher.js';
import { mergeHeadGate } from '../dist/engine/gates.js';
import { designConflict, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { GitLabClient, GitLabTaskBackend, parseIssueHandoffHeader } from '../dist/integrations/gitlab.js';
import { fixtureHead } from './fixture-head.ts';

const issueTime = '2026-01-01T00:00:00.000Z';
const noteTime = '2026-01-01T00:01:00.000Z';

async function fixture(t) {
  const repo = await mkdtemp(join(tmpdir(), 'gitlab-backend-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(repo, 'design.md'), '# Approved receipts\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Design');
  const approval = { specRevision: git('rev-parse', 'HEAD'), designRef: 'design.md#approved-receipts' };
  const task = (key, depends_on = []) => ({ plan_key: key, title: key, description: 'Receipt work', depth: 'feature',
    risks: ['money'], depends_on, write_paths: ['src/'], acceptance: [{ id: 'AC-1', description: 'Preserve balance', required: true }] });
  const issues = [];
  const notes = [];
  const calls = [];
  const merge = { head: approval.specRevision, sha: approval.specRevision, state: 'opened' };
  const authorizationHeaders: unknown[] = [];
  const server = createServer(async (req, res) => {
    const route = new URL(req.url, 'http://127.0.0.1');
    const prefix = '/api/v4/projects/qa%2Freceipts/';
    if (!route.pathname.startsWith(prefix)) { res.writeHead(404).end(); return; }
    const path = route.pathname.slice(prefix.length);
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = body ? JSON.parse(body) : undefined;
    authorizationHeaders.push(req.headers['private-token']);
    calls.push({ method: req.method, path, input });
    const json = data => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
    const method = req.method;
    const issueId = /^issues\/(\d+)(?:\/notes)?$/.exec(path)?.[1];
    const issue = issues.find(row => row.iid === Number(issueId));
    if (path === 'issues' && method === 'GET') return json(issues);
    if (path === 'issues' && method === 'POST') {
      const created = { iid: issues.length + 1, title: input.title, description: input.description, labels: input.labels.split(','),
        updated_at: issueTime };
      issues.push(created);
      return json(created);
    }
    if (issue && path.endsWith('/notes')) {
      if (method === 'GET') return json(notes);
      const reply = { id: notes.length + 100, author: { username: 'allowed' }, created_at: noteTime, body: input.body };
      notes.push(reply);
      return json(reply);
    }
    if (issue && method === 'GET') return json(issue);
    if (issue && method === 'PUT') {
      Object.assign(issue, Object.fromEntries(Object.entries(input).filter(([key]) => !key.endsWith('_labels'))));
      const removed = input.remove_labels?.split(',') ?? [];
      issue.labels = [...new Set([...issue.labels.filter(label => !removed.includes(label)), ...(input.add_labels?.split(',') ?? [])])];
      return json(issue);
    }
    if (path === 'merge_requests/7') return json({ diff_refs: { head_sha: merge.head }, sha: merge.sha, state: merge.state });
    if (path === 'oversize') { res.write('x'.repeat(800_000)); return res.end('x'.repeat(800_000)); }
    if (path === 'redirect') return res.writeHead(302, { location: prefix + 'merge_requests/7' }).end();
    if (path === 'slow') return;
    if (path === 'error') return res.writeHead(403).end(String(req.headers['private-token']));
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const port = server.address().port;
  const config = { api_base_url: `http://127.0.0.1:${port}/api/v4`, project_id: 'qa%2Freceipts',
    token_env: 'WORKFLOW_MOCK_GITLAB_ACCESS', timeout_ms: 2_000 };
  return { repo, git, task, approval, issues, notes, calls, merge, authorizationHeaders, config,
    backend: new GitLabTaskBackend(repo, config) };
}

test('GitLab publishes approved plan_key once, validates the graph, and preserves business labels', async t => {
  const { task, approval, backend, issues, calls } = await fixture(t);
  const a = task('receipt.prepare');
  const b = task('receipt.verify', [a.plan_key]);
  await assert.rejects(backend.syncPlanByKey({ ...approval, designRef: 'does-not-exist' }, [a]), /Git|design/i);
  await assert.rejects(backend.syncPlanByKey(approval, [b]), /Unknown dependency/);
  await assert.rejects(backend.syncPlanByKey(approval, [{ ...a, depends_on: [b.plan_key] }, b]), /Cyclic depends_on/);
  assert.equal(issues.length, 0);
  const published = await backend.syncPlanByKey(approval, [a, b]);
  assert.equal(issues.length, 2);
  assert.deepEqual(await backend.syncPlanByKey(approval, [a, b]), published);
  assert.equal(calls.filter(call => call.method !== 'GET').length, 2);
  const publishedDescription = issues[0].description;
  issues[0].description = issues[0].description.replace('src/', 'config/');
  await assert.rejects(backend.assertReady(a.plan_key), /locally approved publication/);
  issues[0].description = publishedDescription;
  const payload = parseIssueHandoffHeader(issues[1].description);
  assert.equal(payload?.plan_key, b.plan_key);
  assert.equal(payload?.spec_revision, approval.specRevision);
  assert.equal(payload?.design_ref, approval.designRef);
  assert.deepEqual(payload?.depends_on, b.depends_on);
  assert.deepEqual(payload?.write_paths, b.write_paths);
  assert.match(issues[1].description, /^---\n[\s\S]+\n---\n/);
  assert.match(issues[1].description, /## 任务目标[\s\S]*## 范围与约束[\s\S]*## 执行与测试环境[\s\S]*## 验收条件/);
  await assert.rejects(backend.assertReady(b.plan_key), /waiting on/);
  issues[0].labels.push('feature', 'stage:backlog');
  assert.deepEqual(await backend.syncPlanByKey(approval, [a]), [published[0]]);
  assert.deepEqual(issues[0].labels, ['stage:ready-dev', 'feature']);
  await backend.markDone(a.plan_key);
  assert.deepEqual(issues[0].labels, ['feature', 'stage:done']);
  assert.equal((await backend.assertReady(b.plan_key)).id, '2');
  const revised = await backend.syncPlanByKey(approval, [{ ...a, title: 'Revised' }]);
  assert.equal(revised[0].id, '1');
  assert.deepEqual(issues[0].labels, ['feature', 'stage:ready-dev']);
  assert.equal(issues[0].title, 'Revised');
  assert.equal(issues.length, 2);
});

test('GitLab notes feed the fenced dispatcher and redacted design replies cannot self-trigger', async t => {
  const { backend, task, approval, repo, issues, notes, git } = await fixture(t);
  await backend.syncPlanByKey(approval, [task('receipt.verify')]);
  issues[0].description = issues[0].description.replace('candidate_sha: ""',
    `candidate_sha: ${approval.specRevision}\nrequest_id: req-approved\nprofile: verify`);
  notes.push(
    { id: 1, author: { username: 'allowed' }, created_at: noteTime, body: '/agent test profile=verify' },
    { id: 2, author: { username: 'denied' }, created_at: noteTime, body: '/agent test' },
    { id: 3, author: { username: 'allowed' }, created_at: noteTime, body: '\x60\x60\x60\n/agent test\n\x60\x60\x60' },
  );
  const secret = 'fictional-gitlab-credential';
  const report = designConflict(approval.designRef, 'Authorization: Bearer ' + secret);
  await backend.postReply(1, 'design_defect', report + '\n/agent test');
  const reply = notes.at(-1).body;
  assert.equal(reply.match(/workflow-dispatcher:reply/g)?.length, 1);
  for (let line = 1; line <= 4; line++) assert.match(reply, new RegExp(`^${line}\\. `, 'm'));
  assert.doesNotMatch(reply, new RegExp(secret));
  assert.match(reply, /\[REDACTED\]/);
  const options = { repo, project: 'receipt-test', dispatcherHost: hostname(),
    allowedActors: ['allowed'], allowedProfiles: ['verify'] };
  let runs = 0;
  let expectedRequest = 'req-approved';
  const poll = async () => dispatchOnce(options, await backend.fetchTestNotes(1, { project: options.project, profile: 'verify' }),
    async (request, ctx) => {
      assert.equal(request.request_id, expectedRequest);
      assert.equal(request.spec_revision, approval.specRevision);
      assert.equal(await fixtureHead(ctx.cwd), request.candidate_sha);
      runs++;
    });
  assert.deepEqual((await poll()).map(item => item.state), ['consumed', 'rejected', 'ignored', 'ignored']);
  assert.deepEqual((await poll()).map(item => item.state), ['duplicate', 'rejected', 'ignored', 'ignored']);
  assert.equal(runs, 1);

  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-qm', 'New candidate');
  issues[0].updated_at = '2026-01-01T00:03:00.000Z';
  issues[0].description = issues[0].description.replace(`candidate_sha: ${approval.specRevision}`, `candidate_sha: ${git('rev-parse', 'HEAD')}`)
    .replace('request_id: req-approved', 'request_id: req-new');
  expectedRequest = 'req-new';
  notes.push({ id: 4, author: { username: 'allowed' }, created_at: noteTime, body: '/agent test' },
    { id: 5, author: { username: 'allowed' }, created_at: '2026-01-01T00:04:00.000Z', body: '/agent test' });
  assert.deepEqual((await poll()).map(item => item.state), ['ignored', 'ignored', 'ignored', 'ignored', 'ignored', 'consumed']);
  assert.equal(runs, 2);

  // Backward compatibility: legacy <!-- workflow-handoff:start --> issues continue to parse cleanly.
  const legacyTask = task('receipt.verify');
  issues[0].description = `<!-- workflow-handoff:start -->\n${yaml.stringify({
    ...legacyTask, spec_revision: approval.specRevision, design_ref: approval.designRef,
    candidate_sha: git('rev-parse', 'HEAD'), request_id: 'req-legacy', profile: 'verify',
  })}<!-- workflow-handoff:end -->\n\nLegacy note`;
  issues[0].updated_at = '2026-01-01T00:05:00.000Z';
  assert.equal((await backend.get('receipt.verify'))?.task.plan_key, 'receipt.verify');
});

test('GitLab MR HEAD passes only on the QA SHA and returns new pushes to StaticGating', async t => {
  const { backend, repo, task, approval, merge, config, issues } = await fixture(t);
  const plan = task('receipt.merge');
  await backend.syncPlanByKey(approval, [plan]);
  await backend.setStage(1, 'stage:ready-merge');
  const example = name => readData(fileURLToPath(new URL(`../config/${name}.example.yaml`, import.meta.url)));
  const configPath = join(repo, 'fixture-config.json');
  await writeFile(configPath, JSON.stringify({ ...await example('agents'), ...await example('project'), gitlab: config,
    execution_targets: { 'deterministic-mock': { kind: 'local', commands: {} } },
  }));
  const { config_hash: configHash } = await loadConfig({ projectRoot: repo, globalPath: configPath });
  const { specRevision } = approval;
  const store = new FileStateStore(repo);
  const seed = async runId => {
    await store.writeState(runId, {
      runId, stage: 'AwaitingMerge', history: ['Testing', 'AwaitingMerge'], productFixes: 0, testFixes: 0, selfFixes: 0,
      candidateSha: specRevision, passedQaSha: specRevision, specRevision, qa: 'passed', exitCode: 0,
    });
    await store.writeArtifact(runId, 'delivery-input.json', JSON.stringify({ task: (await backend.get(plan.plan_key))?.task }));
    await store.writeArtifact(runId, 'local-recipe.json', JSON.stringify({ configHash, recipe: {
      planKey: plan.plan_key, developProfile: 'demo', testProfile: 'demo', baseSha: specRevision, mrIid: 7,
      selfCheckCommand: 'self', supplementCommands: [],
    } }));
  };
  const approve = runId => lifecycle('approve', ['--merge', '--project', repo, '--run', runId, '--global', configPath]);
  t.mock.method(console, 'log', () => {});
  assert.deepEqual(mergeHeadGate(await backend.getMergeRequestHeadSha(7), approval.specRevision),
    { status: 'passed', nextStage: 'AwaitingMerge' });
  merge.sha = '9'.repeat(40);
  assert.deepEqual(mergeHeadGate(await backend.getMergeRequestHeadSha(7), approval.specRevision),
    { status: 'stale', nextStage: 'StaticGating' });
  await seed('stale-mr');
  assert.equal(await approve('stale-mr'), 1);
  const stale = await store.readState('stale-mr');
  assert.equal(stale.stage, 'StaticGating');
  assert.equal(stale.qa, 'stale');
  assert.equal(stale.passedQaSha, undefined);
  assert.equal(stale.candidateSha, merge.sha);
  assert.deepEqual(issues[0].labels, ['stage:rework']);
  delete merge.sha;
  assert.equal(await backend.getMergeRequestHeadSha(7), approval.specRevision);
  merge.head = 'A'.repeat(40);
  await assert.rejects(backend.getMergeRequestHeadSha(7), /Invalid GitLab merge request head SHA/);
  await assert.rejects(backend.getMergeRequestHeadSha('7/../8'), /Invalid GitLab ID/);
  merge.head = specRevision;
  merge.state = 'merged';
  await seed('passed-mr');
  assert.equal(await approve('passed-mr'), 0);
  assert.equal((await store.readState('passed-mr')).stage, 'Done');
  assert.deepEqual(issues[0].labels, ['stage:done']);
});

test('GitLab CLI publishes QA details and unlocks dependent work only after the MR is merged', async t => {
  const { backend, repo, task, approval, merge, config, issues, notes, git, calls } = await fixture(t);
  const plan = task('receipt.merge');
  const next = task('receipt.follow-up', [plan.plan_key]);
  await backend.syncPlanByKey(approval, [plan, next]);
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'Candidate');
  const candidate = git('rev-parse', 'HEAD');
  merge.head = merge.sha = candidate;
  const qaPath = join(repo, 'qa-fixture.mjs');
  await writeFile(qaPath, `import { readFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
if (prompt.stage !== 'test') throw new Error('Unexpected workflow stage');
const evidence = prompt.directives.evidence[0];
console.log(JSON.stringify({request_id: prompt.request_id, tested_commit: prompt.candidate_sha,
  build_id: prompt.directives.build_id, status: 'passed', summary: '① 回执核对：固定测试通过；② 边界审计：未触碰禁改区；③ 断言质量：Balance verified', acceptance: [{
    acceptance_id: 'AC-1', executed: true, status: 'passed', producer: evidence.producer,
    evidence_ref: evidence.evidence_ref, runner_host: prompt.identity.actual_host,
    actual_runtime: prompt.identity.actual_runtime, actual_model: prompt.identity.actual_model,
  }]}));`);
  const configPath = join(repo, 'fixture-config.json');
  const noop = { command: process.execPath, args: ['--version'] };
  await writeFile(configPath, JSON.stringify({
    gitlab: config, default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [],
    profiles: { qa: { model: 'fixture-qa-model', runtime: 'qa', agent_host: 'local', tool_profile: 'readonly',
      execution_target: 'local', environment_target: 'isolated' } },
    runtimes: { qa: { kind: 'generic-cli', node_script_path: qaPath, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { readonly: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: { verify: { binary_path: noop.command, args: noop.args } } } },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: 'fixture-build',
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: { command: process.execPath, args: ['-e',
        `console.log(${JSON.stringify(JSON.stringify({ candidate_sha: candidate, build_id: 'fixture-build' }))})`] } } },
  }));
  const recipe = join(repo, 'delivery.json');
  await writeFile(recipe, JSON.stringify({ planKey: plan.plan_key, candidateSha: candidate, baseSha: approval.specRevision, mrIid: 7,
    developer: { actual_host: hostname(), actual_runtime: 'generic-cli', actual_model: 'fixture-dev' },
    developProfile: 'qa', testProfile: 'qa', selfCheckCommand: 'verify', fixedCheckCommands: ['verify'], supplementCommands: [],
  }));
  const home = await mkdtemp(join(repo, 'home-'));
  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  const run = async (...args) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath,
      [cli, ...args, '--project', repo, '--global', configPath],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 40_000 });
    assert.equal(stderr, '');
    return JSON.parse(stdout);
  };
  const delivery = await run('run', 'delivery', '--request', recipe);
  assert.equal(delivery.stage, 'AwaitingMerge');
  const store = new FileStateStore(repo);
  const before = await store.readState(delivery.runId);
  const approve = () => run('approve', '--merge', '--run', delivery.runId);
  const beforeApproval = calls.length;
  const opened = await approve();
  assert.equal(opened.merge_check, 'ready_to_merge');
  assert.equal(opened.mr_state, 'opened');
  assert.equal(opened.stage, 'AwaitingMerge');
  assert(calls.slice(beforeApproval).every(call => call.method === 'GET'));
  assert.deepEqual(await store.readState(delivery.runId), before);
  assert.deepEqual(issues[0].labels, ['stage:ready-merge']);
  await assert.rejects(backend.assertReady(next.plan_key), /waiting on/);
  merge.state = 'merged';
  assert.equal((await approve()).stage, 'Done');
  assert.equal((await store.readState(delivery.runId)).stage, 'Done');
  assert.deepEqual(issues[0].labels, ['stage:done']);
  assert.equal((await backend.assertReady(next.plan_key)).id, '2');
  const reply = notes.at(-1).body;
  assert.match(reply, /^<!-- workflow-dispatcher:reply kind=passed -->/);
  assert.match(reply, /generic-cli \/ fixture-qa-model/);
  assert.match(reply, /AC-1: passed \(ci_fixed\)/);
  assert.match(reply, /#### 代码与测试审计结论[\s\S]*- ① 回执核对：固定测试通过[\s\S]*- ③ 断言质量：Balance verified/);
});

test('GitLab delivery comments bound and redact failed QA details and show a missing report reason', async t => {
  const { backend, repo, task, approval, config, notes } = await fixture(t);
  const plan = task('receipt.qa-failure');
  await backend.syncPlanByKey(approval, [plan]);
  const candidate = approval.specRevision;
  const store = new FileStateStore(repo);
  const state: DeliveryState = { runId: 'failed-report', candidateSha: candidate, stage: 'Paused', history: ['Testing', 'Paused'],
    requestId: 'request-qa', qa: 'blocked', paused_from_stage: 'Testing', reason: 'No QA result', exitCode: 1,
    productFixes: 0, testFixes: 0, selfFixes: 0 };
  await store.writeState(state.runId, state);
  await publishDelivery(repo, { gitlab: config }, plan.plan_key, state);
  assert.match(notes.at(-1).body, /^<!-- workflow-dispatcher:reply kind=blocked -->[\s\S]*No QA result/);

  const secret = 'fictional-private-credential';
  await store.writeArtifact(state.runId, 'result.json', JSON.stringify({ request_id: state.requestId,
    tested_commit: candidate, status: 'failed', failure_kind: 'test_defect', actual_runtime: 'generic-cli',
    actual_host: hostname(), actual_model: 'fixture-qa-model',
    summary: '① 回执核对：Authorization: Bearer ' + secret + '；② 边界审计：无越界；③ 断言质量：' + 'word '.repeat(260),
    acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'failed', producer: 'qa_supplement',
      runner_host: hostname(), actual_runtime: 'generic-cli', actual_model: 'fixture-qa-model', evidence_ref: 'supplement-check.json' }],
  }));
  await publishDelivery(repo, { gitlab: config }, plan.plan_key, state);
  const reply = notes.at(-1).body;
  assert.match(reply, /^<!-- workflow-dispatcher:reply kind=test_defect -->/);
  assert.match(reply, /generic-cli \/ fixture-qa-model/);
  assert.match(reply, /AC-1: failed \(qa_supplement\)/);
  assert.match(reply, /#### 代码与测试审计结论/);
  assert.match(reply, /- ① 回执核对：.*\[REDACTED\]/);
  assert.match(reply, /word…$/);
  assert.doesNotMatch(reply, new RegExp(secret));
  assert(reply.length < 4096);
});

test('GitLab HTTP bounds responses, refuses unsafe URL and redirects, and never surfaces token text', async t => {
  const { config, authorizationHeaders } = await fixture(t);
  const client = new GitLabClient(config);
  assert.throws(() => new GitLabClient({ ...config, api_base_url: 'http://example.invalid' }), /Invalid GitLab configuration/);
  assert.throws(() => new GitLabClient({ ...config, project_id: 'qa%2F..%2Freceipts' }), /Invalid GitLab configuration/);
  await assert.rejects(client.request('../issues'), /Invalid GitLab API path/);
  await assert.rejects(client.request('redirect'), /interrupted|unavailable/);
  assert.equal(authorizationHeaders.length, 1, 'Refused redirect without a second request');
  await assert.rejects(client.text('oversize'), { status: 413 });
  process.env[config.token_env] = 'synthetic-fixture-value-1234';
  t.after(() => { delete process.env[config.token_env]; });
  await assert.rejects(client.request('error'), { message: 'GitLab request failed (HTTP 403)' });
  assert.equal(authorizationHeaders.at(-1), process.env[config.token_env]);
  assert.equal(client.redact(process.env[config.token_env]), '[REDACTED]');
  const controller = new AbortController();
  const pending = client.request('slow', { signal: controller.signal });
  controller.abort(new Error('sensitive cancellation reason'));
  await assert.rejects(pending, { message: 'GitLab request interrupted or unavailable' });
});

test('publishDelivery deduplicates stage telemetry and approve validates AC check commands', async t => {
  const { backend, repo, task, approval, config, notes } = await fixture(t);
  const plan = task('receipt.telemetry');
  await backend.syncPlanByKey(approval, [plan]);
  const store = new FileStateStore(repo);
  const runId = 'telemetry-dedupe-run';
  const state: DeliveryState = {
    runId, candidateSha: approval.specRevision, stage: 'AwaitingMerge',
    history: ['Developing', 'StaticGating', 'SelfChecking', 'ReadyForTest', 'Testing', 'AwaitingMerge'],
    requestId: 'req-dedupe', qa: 'passed', passedQaSha: approval.specRevision, exitCode: 0,
    productFixes: 0, testFixes: 0, selfFixes: 0,
    developer: { actual_runtime: 'codex', actual_model: 'gpt-6.2-sol', actual_host: hostname() },
  };
  await store.writeState(runId, state);
  await store.writeArtifact(runId, 'telemetry.json', JSON.stringify({
    stages: [
      { stage: 'develop', runtime: 'codex', model: 'gpt-6.2-sol', host: hostname(), durationMs: 1000, surface: 'orca-chat' },
      { stage: 'test', runtime: 'claude', model: 'sonnet', host: hostname(), durationMs: 4300, surface: 'headless' },
      { stage: 'test', runtime: 'claude', model: 'sonnet', host: hostname(), durationMs: 1200, surface: 'orca-chat' },
    ],
    checks: [
      { commandId: 'verify', commandLine: 'node --version', stage: 'SelfChecking', exitCode: 0, durationMs: 300 },
      { commandId: 'verify', commandLine: 'node --version', stage: 'SelfChecking', exitCode: 0, durationMs: 400 },
    ],
  }));
  await store.writeArtifact(runId, 'result.json', JSON.stringify({
    request_id: 'req-dedupe', tested_commit: approval.specRevision, status: 'passed',
    actual_runtime: 'claude', actual_model: 'sonnet', actual_host: hostname(),
    summary: '①回执核对：通过；②边界审计：通过；③断言质量：通过',
    acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: 'ci_fixed',
      runner_host: hostname(), actual_runtime: 'claude', actual_model: 'sonnet', evidence_ref: 'fixed-check.json' }],
  }));
  await publishDelivery(repo, { gitlab: config }, plan.plan_key, state);
  const body = notes.at(-1).body;
  assert.match(body, /开发 1\.0s \(orca-chat\) \/ 独立验收 1\.2s \(orca-chat\)/);
  assert.doesNotMatch(body, /4\.3s/);
  assert.equal((body.match(/\| `verify` \|/g) ?? []).length, 1);

  const globalCfg = join(repo, 'global-approve.json');
  const noop = { command: process.execPath, args: ['--version'] };
  await writeFile(globalCfg, JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: ['tester'],
    profiles: { qa: { model: 'm', runtime: 'r', agent_host: 'local', tool_profile: 'ro', execution_target: 'local', environment_target: 'iso' } },
    runtimes: { r: { kind: 'generic-cli', node_script_path: fileURLToPath(new URL('../dist/cli/index.js', import.meta.url)) } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { ro: { allowed_tools: ['Read'] } },
    execution_targets: { local: { kind: 'local', commands: { verify: { binary_path: noop.command, args: noop.args } } } },
    environment_targets: { iso: { kind: 'isolated_test', expected_build_id: 'b', prepare: noop, reset_data: noop, teardown: noop, verify_identity: noop } },
  }));
  const badDesign = join(repo, 'bad-design.json');
  await writeFile(badDesign, JSON.stringify({
    approval,
    tasks: [{
      ...plan,
      acceptance: [{ id: 'AC-1', description: 'Bad cmd', required: true, command: 'missing-cmd' }],
    }],
  }));
  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, 'approve', '--project', repo, '--global', globalCfg, '--request', badDesign]),
    err => /references unknown check command "missing-cmd"/.test(String((err as { stderr?: string }).stderr ?? err)),
  );
});
