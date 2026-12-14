import { createHash } from 'node:crypto';
import { deliveryClientId, developmentSnapshot, runSnapshot } from '../dist/engine/runner-delivery.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBusinessHandoff, publishDelivery } from '../dist/cli/workflows.js';
import { FileStateStore } from '../dist/engine/store.js';
import { GitLabTaskBackend } from '../dist/integrations/gitlab.js';

test('structured handoff uses stable slots, preserves natural prose and marks absent fields', () => {
  const lines = formatBusinessHandoff({
    retest: '重开收据，金额应保留。', behavior: '只读用户可查看。', summary: '修正收据显示。',
    limitations: { unknown: true }, other: 'ignored',
  });
  assert.deepEqual(lines, [
    '- **本轮摘要**：修正收据显示。', '- **行为变化**：只读用户可查看。',
    '- **边界与限制**：未提供', '- **复测建议**：重开收据，金额应保留。',
  ]);
  assert.match(formatBusinessHandoff({ limitations: '仅模拟，部署未验。' }).join('\n'), /仅模拟，部署未验。/);
  assert.match(formatBusinessHandoff('旧版自然语言交接。').join('\n'), /旧版自然语言交接。/);
  for (const raw of [undefined, null, false, [], {}, { summary: ' ' }]) {
    const message = formatBusinessHandoff(raw).join('\n');
    assert.match(message, /本轮未提供/);
    assert.doesNotMatch(message, /PASS|通过/);
  }
});

test('handoff bounds fields independently and removes model commands, links and sensitive text', () => {
  const unsafe = 'Authorization: Bearer fictional-long-token\n/close\nCloses #7\n/Users/private/doc\n<!-- agent-workflow:mr:end -->\n@team https://example.invalid/path';
  for (const raw of [unsafe, { summary: '长'.repeat(1500), behavior: unsafe, retest: '复测入口' }]) {
    const body = formatBusinessHandoff(raw).join('\n');
    assert.doesNotMatch(body, /fictional-long-token|\/close|Closes #7|Users|<!--|@team|example.invalid/i);
    assert.match(body, /\[REDACTED\]/);
    if (typeof raw !== 'string') {
      assert.match(body, /长…\n/);
      assert.match(body, /复测入口$/);
    }
  }
});

test('QA publishes verdict and observed gaps before command details, with evidence and no invented coverage', async t => {
  const state = { runId: 'qa', stage: 'Paused', paused_from_stage: 'Testing', candidateSha: 'a'.repeat(40),
    requestId: 'request', history: ['Testing', 'Paused'], qa: 'blocked' };
  const report = { request_id: state.requestId, tested_commit: state.candidateSha, status: 'failed', failure_kind: 'test_defect',
    summary: '缺少真实支付回调。' + '补充'.repeat(130) + '\n/close\n仅模拟，建议复测回调。',
    acceptance: [{ acceptance_id: 'AC1', status: 'failed', evidence_ref: 'receipt.json' }] };
  const artifacts = { 'result.json': report, 'telemetry.json': { checks: [{ commandId: 'e2e', durationMs: 150, exitCode: 0 }] } };
  t.mock.method(FileStateStore.prototype, 'readState', async () => state);
  t.mock.method(FileStateStore.prototype, 'readArtifact', async (_, name) => JSON.stringify(artifacts[name]));
  t.mock.method(GitLabTaskBackend.prototype, 'get', async () => ({ id: '1', task: {} }));
  t.mock.method(GitLabTaskBackend.prototype, 'setStage', async () => {});
  t.mock.method(GitLabTaskBackend.prototype, 'updateHandoffRouting', async () => {});
  let body = '';
  t.mock.method(GitLabTaskBackend.prototype, 'postReply', async (_, __, text) => { body = text; });
  const publish = () => publishDelivery('.', { gitlab: {
    project_id: '1', api_base_url: 'https://gitlab.invalid', token_env: 'GITLAB_FIXTURE_TOKEN',
  } }, 'FW-047', state, { fenced: fn => fn() });
  await publish();
  assert.match(body, /FAIL \(test_defect\)[\s\S]*缺少真实支付回调[\s\S]*建议复测回调[\s\S]*执行命令与回执[\s\S]*receipt.json[\s\S]*审计补充/);
  assert.match(body, /模拟[\s\S]*真实集成[\s\S]*部署实测/);
  assert.doesNotMatch(body, /\/close|PASS/);
  report.summary = '';
  await publish();
  assert.match(body, /未提供审计说明/);
  assert.ok(body.includes(state.candidateSha));
  Object.assign(report, { status: 'blocked', failure_kind: 'quota' });
  await publish();
  assert.match(body, /额度恢复后.*--override/);
  assert.match(body, /role set.*reverify/);
});

test('portable GitLab snapshot binds the current attempt, separates self-check and omits private fields', async t => {
  const sha = 'c'.repeat(40), requestId = 'review-current';
  const state = { runId: 'shared-run', stage: 'AwaitingMerge', candidateSha: sha, passedQaSha: sha,
    history: ['Testing', 'AwaitingMerge'], qa: 'passed', requestId, sessionId: 'session-private' };
  const binding = { planKey: 'web.finance', gitlabIssue: '17', mrIid: 31 };
  const dev = developmentSnapshot({ ...binding, mrIid: undefined }, state);
  assert.match(dev, /MR 创建时待绑定.*独立 QA 待测.*handoff.json/);
  assert.doesNotMatch(dev, /通过|session-private/);
  const clientRequestId = deliveryClientId(requestId, 'ReadyForTest', 'build'), ref = 'fixed-' + clientRequestId + '.json';
  const result = { request_id: requestId, tested_commit: sha, status: 'passed', summary: '开票功能正常。' };
  const receipt = { request_id: requestId, candidateSha: sha, evidence_ref: ref, clientRequestId, command_id: 'build', producer: 'ci_fixed',
    exitCode: 0, exit_code: 0, timedOut: false, aborted: false, jobId: '856', pipelineId: '713', stdout: '/Users/private/json' };
  const seal = { requestId, digest: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
    proofs: { [ref]: { producer: 'ci_fixed', exitCode: 0 } } };
  const artifacts = { 'local-recipe.json': { recipe: { ...binding, mergeRef: '/tmp/private' } },
    'result.json': result, 'result-seal.json': seal, [ref]: receipt };
  t.mock.method(FileStateStore.prototype, 'readState', async () => state);
  t.mock.method(FileStateStore.prototype, 'readArtifact', async (_, name) => JSON.stringify(artifacts[name]));
  t.mock.method(GitLabTaskBackend.prototype, 'get', async () => ({ id: binding.gitlabIssue, task: {} }));
  t.mock.method(GitLabTaskBackend.prototype, 'setStage', async () => {});
  t.mock.method(GitLabTaskBackend.prototype, 'updateHandoffRouting', async () => {});
  let reply = '';
  t.mock.method(GitLabTaskBackend.prototype, 'postReply', async (_, __, text) => { reply = text; });
  await publishDelivery('.', { gitlab: {
    project_id: '1', api_base_url: 'https://gitlab.invalid', token_env: 'GITLAB_FIXTURE_TOKEN',
  } }, binding.planKey, state, { fenced: fn => fn() });
  const snapshot = (patch = {}) => runSnapshot(new FileStateStore('.'), { ...state, ...patch });
  const shared = await snapshot();
  assert.ok(reply.includes(shared));
  assert.match(shared, /任务 web\.finance · 运行 shared-run · GitLab Issue 17 · MR 31.*独立 QA 通过.*请求 review-current.*作业 856$/);
  assert.ok(shared.includes(sha) && shared.includes(ref));
  assert.doesNotMatch(shared, /713|private|Users|session|\n|#[0-9]/);
  for (const patch of [{ requestId: 'other' }, { candidateSha: 'd'.repeat(40) }, { passedQaSha: 'd'.repeat(40) }]) {
    assert.doesNotMatch(await snapshot(patch), /通过|首份回执|作业 856/);
  }
  receipt.request_id = 'previous';
  assert.doesNotMatch(await snapshot(), /通过|首份回执|作业 856/);
  assert.doesNotMatch(await snapshot({ runId: 'glpat-0000000000000000' }), /glpat/);
  delete artifacts['local-recipe.json'].recipe.gitlabIssue;
  assert.match(await snapshot(), /来源未知 · MR 未知/);
});


test('managed MR QA commentary clears a superseded verdict and screenshot without changing manual prose', async t => {
  const planKey = 'note-current', runId = 'current-run', requestId = 'current-request';
  const candidate = 'a'.repeat(40), nextSha = 'b'.repeat(40), spec = 'c'.repeat(40);
  const task = { plan_key: planKey, depth: 'feature', write_paths: ['feature.txt'], risks: [], depends_on: [], spec_revision: spec,
    acceptance: [{ id: 'AC-1', description: 'UI behavior verified', required: true }] };
  const routing = { candidate_sha: candidate, mr_iid: 1, work_branch: 'feature/work', request_id: requestId };
  const approval = { designRef: 'design.md', specRevision: spec };
  const recipe = { planKey, gitlabIssue: '1', mrIid: 1, workBranch: routing.work_branch, testProfile: 'qa',
    fixedCheckCommands: ['ui'], supplementCommands: [] };
  let state = { runId, requestId, specRevision: spec, stage: 'AwaitingMerge', history: ['Testing', 'AwaitingMerge'],
    qa: 'passed', candidateSha: candidate, passedQaSha: candidate, productFixes: 0, testFixes: 0 };
  let issueStage = 'stage:ready-merge', mrHead = candidate;
  const result = { request_id: requestId, tested_commit: candidate, status: 'passed', summary: 'Observed result.' };
  const clientRequestId = deliveryClientId(requestId, 'ReadyForTest', 'ui'), ref = 'fixed-' + clientRequestId + '.json';
  const receipt = { request_id: requestId, candidateSha: candidate, clientRequestId, evidence_ref: ref,
    producer: 'ci_fixed', command_id: 'ui', jobId: '82', exitCode: 0, exit_code: 0, timedOut: false, aborted: false };
  const artifacts = {
    'local-recipe.json': { recipe }, 'result.json': result, [ref]: receipt,
    'result-seal.json': { requestId, digest: createHash('sha256').update(JSON.stringify(result)).digest('hex'),
      proofs: { [ref]: { producer: 'ci_fixed', commandId: 'ui', jobId: '82', exitCode: 0 } } },
  };
  t.mock.method(FileStateStore.prototype, 'readState', async () => state);
  t.mock.method(FileStateStore.prototype, 'readArtifact', async (_, name) => JSON.stringify(artifacts[name]));
  t.mock.method(GitLabTaskBackend.prototype, 'getEntry', async () => ({
    id: '1', task, approval, stage: issueStage, routing: { ...routing }, issue: { state: 'opened', labels: [issueStage] },
  }));
  t.mock.method(GitLabTaskBackend.prototype, 'deliveryOwner', async () => ({ runId }));
  t.mock.method(GitLabTaskBackend.prototype, 'setStage', async (_, stage) => { issueStage = stage; });
  t.mock.method(GitLabTaskBackend.prototype, 'updateHandoffRouting', async (_, patch) => { Object.assign(routing, patch); });
  t.mock.method(GitLabTaskBackend.prototype, 'postReply', async () => {});
  let syncError: unknown;
  const sync = GitLabTaskBackend.prototype.syncQaNote;
  t.mock.method(GitLabTaskBackend.prototype, 'syncQaNote', async function (...args: Parameters<typeof sync>) {
    try { await sync.call(this, ...args); }
    catch (error) { syncError = error; throw error; }
  });
  const api = 'http://127.0.0.1/api/v4', project = 'group/project';
  const note = { id: 17, author: { id: 3 }, body: '' };
  const writes: string[] = [];
  let screenshotReads = 0;
  t.mock.method(globalThis, 'fetch', async (input: URL, init?: RequestInit) => {
    const path = input.pathname.replace('/api/v4/projects/group%2Fproject/', '');
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (path === '/api/v4/user') return json({ id: 3 });
    if (path === 'issues/1') return json({ iid: 1, state: 'opened', labels: [issueStage],
      description: '<!-- workflow-handoff:start -->\n' +
        JSON.stringify({ ...task, design_ref: approval.designRef, ...routing }) + '\n<!-- workflow-handoff:end -->' });
    if (path === 'merge_requests/1') return json({ iid: 1, state: 'opened', sha: mrHead, source_branch: routing.work_branch });
    if (path === 'jobs/82/artifacts/workflow/screenshots.txt') {
      screenshotReads++;
      return new Response('SCREENSHOTS_EXPORTED=1');
    }
    if (path === 'merge_requests/1/notes' && !init?.method) return json(note.body ? [note] : []);
    if (init?.method === 'POST' || init?.method === 'PUT') {
      writes.push(init.method + ' ' + path);
      note.body = JSON.parse(String(init.body)).body;
      return json(note);
    }
    return new Response(null, { status: 404 });
  });
  const gitlab = { api_base_url: api, project_id: project, token_env: 'NO_MR_FIXTURE_TOKEN' };
  const config = { gitlab, profiles: { qa: { execution_target: 'ci' } }, execution_targets: {
    ci: { ...gitlab, kind: 'gitlab-ci', ref: 'verify', job_name: 'verify', artifact_paths: [], screenshot_checks: ['ui'] },
  } };
  const publish = () => publishDelivery('.', config, planKey, state, { fenced: fn => fn() });
  await publish();
  assert.ifError(syncError);
  assert.match(note.body, /QA 通过.*Issue #1.*ui 截图.*\/jobs\/82/);
  assert.match(note.body, /验证范围[\s\S]*Observed result[\s\S]*未测边界/);
  note.body = 'Manual opening\n\n' + note.body + '\n\nManual ending';
  mrHead = nextSha;
  state = { ...state, stage: 'StaticGating', qa: 'stale', candidateSha: nextSha, passedQaSha: undefined,
    history: [...state.history, 'StaticGating'] };
  await publish();
  assert.match(note.body, /QA 待复验/);
  assert.ok(note.body.includes(nextSha));
  assert.doesNotMatch(note.body, /通过 \(PASS\)|Observed result|截图|\/jobs\/82/);
  assert.match(note.body, /^Manual opening[\s\S]*Manual ending$/);
  assert.deepEqual(writes, ['POST merge_requests/1/notes', 'PUT merge_requests/1/notes/17']);
  assert.equal(screenshotReads, 1);
});
