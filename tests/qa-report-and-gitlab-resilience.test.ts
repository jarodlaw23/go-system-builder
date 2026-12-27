import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { redactText } from '../dist/adapters/process-tree.js';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { publishDelivery, runWorkflowCommand } from '../dist/cli/workflows.js';
import { checkTestTamperingGate } from '../dist/engine/gates.js';
import { assembleStageContext } from '../dist/engine/prompt-builder.js';
import { designConflict, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, gitNetwork, headSha, readBlob } from '../dist/integrations/git.js';
import { GitLabClient, GitLabTaskBackend, parseIssueHandoffHeader } from '../dist/integrations/gitlab.js';
import type { TaskSpec } from '../dist/integrations/task-backend.js';

const secret = 'fictional-qa-credential';
const longSummary = [
  '① 阻断缺陷\nsrc/amount.ts:12 重复入账。' + '第一次提交后再次按录入键。'.repeat(25) + 'Authorization: Bearer ' + secret,
  'src/roles.ts:28 只读用户仍可编辑。' + '以只读身份打开已有记录。'.repeat(25),
  'src/history.ts:46 回退后历史状态漂移。' + '撤销后重新打开历史记录。'.repeat(28),
  '② 覆盖缺口与人工实测项\n核对部署环境角色配置。',
  '③ 结论\n' + '需要重新验证边界和历史数据。'.repeat(90),
].join('\n');
const locations = ['src/amount.ts:12', 'src/roles.ts:28', 'src/history.ts:46'];

async function repository(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qa-resilience-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'tests'), { recursive: true });
  const runGit = (...args: string[]) => git(repo, args);
  await runGit('init', '-q', '--initial-branch=main');
  const write = (name: string, body: string) => writeFile(join(repo, name), body);
  const commit = async (label: string) => {
    await runGit('add', '-A');
    await runGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', label);
    return headSha(repo);
  };
  await write('.gitignore', '/.workflow/\n/.agent-runtime/\n');
  await write('design.md', '# Approved design\n');
  const testSource = "test('renders balance', () => assert.equal(balance, 1));\n";
  const legacy = 'tests/balance-issue-46.test.ts';
  await write(legacy, testSource);
  const base = await commit('Approved fixture');
  const store = new FileStateStore(repo);
  const artifact = async (run: string, name: string) => JSON.parse((await store.readArtifact(run, name))!);
  return { root, repo, runGit, write, commit, base, legacy, testSource, store, artifact };
}

test('naming applies to additions and historical tests retain the assertion and suppression gates', async t => {
  const f = await repository(t);
  await f.write(f.legacy, f.testSource + "test('formats zero', () => assert.equal(zero, '0'));\n");
  const edited = await f.commit('Extend historical coverage');
  assert.deepEqual(await checkTestTamperingGate(f.repo, f.base, edited), { exitCode: 0, reasons: [] });
  await f.write('tests/balance-ticket-58.test.ts', f.testSource);
  const added = await f.commit('Add test with a ticket name');
  const invalidName = await checkTestTamperingGate(f.repo, f.base, added);
  assert.equal(invalidName.exitCode, 1);
  assert.match(invalidName.reasons.join('\n'), /Invalid test filename: tests\/balance-ticket-58/);
  for (const [body, reason] of [
    [f.testSource.replace('test(', 'test.skip('), /Added skip\/only/],
    [f.testSource.replace('test(', 'test.only('), /Added skip\/only/],
    [f.testSource.replace('equal(balance, 1)', 'ok(balance)'), /Removed or changed an existing assertion/],
  ] as const) {
    await f.write(f.legacy, body);
    const result = await checkTestTamperingGate(f.repo, f.base, await f.commit('Change test coverage'));
    assert.equal(result.exitCode, 2);
    assert.match(result.reasons.join('\n'), reason);
  }
  await rm(join(f.repo, f.legacy));
  const deleted = await checkTestTamperingGate(f.repo, f.base, await f.commit('Delete historical test'));
  assert.equal(deleted.exitCode, 2);
  assert.match(deleted.reasons.join('\n'), /Removed or replaced existing test file/);
});

test('the failure dossier and design conflict retain three findings within UTF-8 budgets', async t => {
  const f = await repository(t);
  const approval = { designRef: 'design.md', specRevision: f.base };
  const runId = 'qa-dossier', requestId = 'qa-request';
  const options = { repo: f.repo, cwd: f.repo, runId, candidateSha: f.base, baseSha: f.base, approval,
    stage: 'fix' as const, task: { plan_key: 'BALANCE', depth: 'feature', write_paths: ['app.txt'], depends_on: [], risks: [] },
    store: f.store };
  await f.store.writeState(runId, { candidateSha: f.base, requestId });
  const writeResult = (summary: string, bound = requestId) => f.store.writeArtifact(runId, 'result.json', JSON.stringify({
    request_id: bound, tested_commit: f.base, status: 'failed', failure_kind: 'product_defect', summary,
  }));
  await writeResult(longSummary);
  const full = (await assembleStageContext(options)).failure_dossier!.previous_result!.summary!;
  assert.ok(Buffer.byteLength(longSummary) > 4_096);
  assert.ok(Buffer.byteLength(full) >= 4_093 && Buffer.byteLength(full) <= 4_096);
  for (const location of locations) assert.ok(full.includes(location));
  assert.ok(full.includes('[REDACTED]') && !full.includes(secret));

  const labelAtCut = '描述'.repeat(248) + 'xxxxx token:';
  assert.equal(Buffer.byteLength(labelAtCut), 1_500);
  await writeResult(labelAtCut + ', ' + '说明'.repeat(800));
  const tight = await assembleStageContext({ ...options, maxPackBytes: 1_750 });
  const summary = tight.failure_dossier!.previous_result!.summary!;
  assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= 1_750);
  assert.equal(tight.design_excerpt, '# Approved design\n');
  // The budget cliff is safe to re-parse as JSON without a partial credential.
  assert.equal(summary, labelAtCut.slice(0, -1));
  assert.equal(redactText(JSON.stringify(tight)), JSON.stringify(tight));
  await writeResult(longSummary, 'unrelated-request');
  assert.equal((await assembleStageContext(options)).failure_dossier, undefined);

  const note = designConflict('设'.repeat(1_000), longSummary);
  assert.ok(note.includes(locations[2]) && !note.includes(secret));
  const lines = note.split('\n');
  assert.equal(Buffer.byteLength(lines[2]!.split('：')[1]!), 1_023);
  const conflictText = lines[4]!.slice(lines[4]!.indexOf('：') + 1);
  assert.ok(Buffer.byteLength(conflictText) >= 4_093 && Buffer.byteLength(conflictText) <= 4_096);
  const emoji = designConflict('design.md', 'x'.repeat(4_094) + '😀尾');
  assert.doesNotMatch(emoji, /😀|尾|\uFFFD|[\uD800-\uDBFF]/u);
});

type Issue = { iid: number; title: string; description: string; labels: string[]; state: string; updated_at: string };
type Note = { id: number; body: string; author: { id: number; username: string }; created_at: string };
type MergeRequest = { iid: number; description: string; state: string; source_branch: string; target_branch: string; sha?: string };
type Page = { path: string; page: number; size: number };

async function gitlabFixture(t: TestContext) {
  const f = await repository(t);
  const remote = join(f.root, 'remote.git');
  await git(f.repo, ['init', '--bare', '-q', remote]);
  await f.runGit('remote', 'add', 'origin', remote);
  const pushMain = () => gitNetwork(f.repo, ['push', '-q', 'origin', 'main']);
  await pushMain();
  const remoteHead = async (branch: string) => (await f.runGit('--git-dir', remote, 'rev-parse', 'refs/heads/' + branch)).trim();
  const issues: Issue[] = [], mrs: MergeRequest[] = [], pages: Page[] = [];
  const issueNotes = new Map<number, Note[]>(), mrNotes = new Map<number, Note[]>();
  const writes: string[] = [];
  const time = '2026-12-23T00:00:00Z';
  const newNote = (id: number, body: string, authorId = 101): Note =>
    ({ id, body, author: { id: authorId, username: 'fixture' }, created_at: time });
  const newIssue = (iid: number, labels = ['stage:backlog']): Issue =>
    ({ iid, labels, title: 'Fixture', description: '', updated_at: time, state: 'opened' });
  const notesFor = (notes: Map<number, Note[]>, iid: number) => {
    if (!notes.has(iid)) notes.set(iid, []);
    return notes.get(iid)!;
  };
  const prefix = '/api/v4/projects/42/';
  const respond = async (url: URL, method: string, raw: string) => {
    if (url.pathname === '/api/v4/user') return Response.json({ id: 101, username: userInfo().username });
    if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 404 });
    const path = url.pathname.slice(prefix.length);
    const input = raw ? JSON.parse(raw) : {};
    if (method !== 'GET') writes.push(method + ' ' + path);
    const list = (rows: unknown[], withNextHeader = true) => {
      const size = Number(url.searchParams.get('per_page')), page = Number(url.searchParams.get('page'));
      pages.push({ path, page, size });
      if (!size || !page) return new Response(null, { status: 400 });
      return Response.json(rows.slice((page - 1) * size, page * size), { headers: withNextHeader
        ? { 'x-next-page': rows.length > page * size ? String(page + 1) : '' } : {} });
    };
    if (path === 'paged') return list(Array.from({ length: 1_021 }, (_, i) => i), false);
    if (path === 'oversized-page') return Response.json(Array(21).fill(null));
    if (path === 'invalid-next') return Response.json([], { headers: { 'x-next-page': '3' } });
    if (path === 'issues') {
      if (method === 'GET') return list(issues);
      const created = { ...newIssue(issues.length + 1), ...input, labels: input.labels.split(',') };
      issues.push(created);
      return Response.json(created);
    }
    if (path === 'merge_requests') {
      if (method === 'GET') {
        return list(mrs.filter(mr => ['state', 'source_branch', 'target_branch'].every(key =>
          !url.searchParams.has(key) || url.searchParams.get(key) === mr[key as keyof MergeRequest])));
      }
      const created = { iid: mrs.length + 1, state: 'opened', ...input };
      mrs.push(created);
      return Response.json(created);
    }
    const target = /^(issues|merge_requests)\/(\d+)(?:\/(notes)(?:\/(\d+))?)?$/.exec(path);
    if (!target) return new Response(null, { status: 404 });
    const [, collection, id, notes, noteId] = target;
    const iid = Number(id), issue = collection === 'issues';
    if (notes) {
      const items = notesFor(issue ? issueNotes : mrNotes, iid);
      if (method === 'GET') return list(items, issue);
      if (method === 'POST') {
        const note = newNote(items.length + 1, input.body);
        items.push(note);
        return Response.json(note);
      }
      const note = items.find(n => n.id === Number(noteId))!;
      note.body = input.body;
      return Response.json(note);
    }
    if (issue) {
      const item = issues.find(row => row.iid === iid)!;
      if (method === 'PUT') {
        const { add_labels, remove_labels, ...fields } = input;
        Object.assign(item, fields, { labels: [...new Set([...item.labels.filter(l => !remove_labels?.split(',').includes(l)),
          ...(add_labels?.split(',').filter(Boolean) ?? [])])] });
      }
      return Response.json(item);
    }
    const mr = mrs.find(row => row.iid === iid)!;
    if (method === 'PUT') Object.assign(mr, input);
    return Response.json({ ...mr, sha: mr.sha ?? await remoteHead(mr.source_branch) });
  };
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const reply = await respond(new URL(req.url!, 'http://127.0.0.1'), req.method!, raw);
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
    } catch (error) {
      t.diagnostic(String(error));
      res.writeHead(500).end();
    }
  });
  let port = 1;
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
    port = (server.address() as { port: number }).port;
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    t.diagnostic('Loopback listen is restricted. Using the same GitLab fixture at the Fetch boundary.');
    t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) => respond(url, init.method ?? 'GET', String(init.body ?? '')));
  }
  const config = { api_base_url: `http://127.0.0.1:${port}/api/v4`, project_id: 42,
    token_env: 'WORKFLOW_RESILIENCE_FIXTURE_TOKEN', base_branch: 'main', target_branch: 'main', host_label: 'fixture' };
  return { ...f, config, backend: new GitLabTaskBackend(f.repo, config), remoteHead, pushMain, issues, mrs, pages, writes, newIssue,
    newNote, issueNotes, mrNotes };
}

const task = (key: string, overrides: Partial<TaskSpec> = {}): TaskSpec => ({
  plan_key: key, title: key, depth: 'feature', write_paths: [key.toLowerCase() + '.txt'],
  depends_on: [], risks: [], acceptance: [{ id: 'AC-1', description: 'Check fixed behavior', required: true, command: 'fixed-e2e' }],
  ...overrides,
});

test('GitLab pages through large Issue and Notes collections and rejects invalid pagination', async t => {
  const f = await gitlabFixture(t);
  f.issues.push(...Array.from({ length: 20 }, (_, i) => ({
    ...f.newIssue(i + 1), description: 'Issue content '.repeat(3_000),
  })));
  const published = task('PAGED');
  const approval = { designRef: 'design.md', specRevision: f.base };
  await f.backend.syncPlanByKey(approval, [published]);
  assert.equal((await f.backend.getEntry(published.plan_key))?.id, '21');
  assert.ok(f.pages.some(page => page.path === 'issues' && page.page === 2));
  assert.ok(f.pages.filter(page => page.path === 'issues').every(page => page.size === 20));

  const notes = Array.from({ length: 21 }, (_, i) => f.newNote(i + 1, 'note ' + (i + 1)));
  f.issueNotes.set(21, notes);
  const fetched = await f.backend.fetchTestNotes(21, { project: 'fixture', candidateSha: f.base, profile: 'qa' });
  assert.deepEqual(fetched.map(note => note.body), notes.map(note => note.body));
  assert.deepEqual(f.pages.filter(page => page.path === 'issues/21/notes').map(({ page, size }) => [page, size]), [[1, 20], [2, 20]]);

  const client = new GitLabClient(f.config);
  const pagesBefore = f.pages.length;
  for (const size of [0, -1, 1.5, 101, Infinity, NaN, '20']) {
    await assert.rejects(client.pages('paged', undefined, size as number), /Invalid GitLab perPage/);
  }
  assert.equal(f.pages.length, pagesBefore);
  const items = await client.pages<number>('paged', undefined, 20);
  assert.deepEqual(items, Array.from({ length: 1_021 }, (_, i) => i));
  assert.ok(f.pages.some(page => page.path === 'paged' && page.page === 52));
  assert.equal((await client.pages('paged')).length, 1_021);
  await assert.rejects(client.pages('oversized-page', undefined, 20), /Invalid GitLab pagination response/);
  await assert.rejects(client.pages('invalid-next', undefined, 20), /Invalid GitLab pagination response/);
});

async function deliveryFixture(t: TestContext) {
  const f = await gitlabFixture(t);
  const paths = {
    agent: join(f.root, 'agent.cjs'), global: join(f.root, 'global.json'),
    prompts: join(f.root, 'prompts.jsonl'), controls: join(f.root, 'controls.json'),
  };
  await mkdir(join(f.repo, '.workflow'));
  const control = (value: object) => writeFile(paths.controls, JSON.stringify(value));
  await control({});
  const display = t.mock.method(console, 'log', () => {});
  const flags = ['--project', f.repo, '--global', paths.global];
  const approve = async (specRevision: string, tasks: TaskSpec[]) => {
    await f.write('.workflow/design.json', JSON.stringify({ approval: { designRef: 'design.md', specRevision }, tasks }));
    assert.equal(await lifecycle('approve', flags), 0);
  };
  const run = async (command: 'start' | 'resume', id: string, ...more: string[]) => {
    const code = command === 'start'
      ? await runWorkflowCommand('delivery', [...flags, '--plan-key', id, ...more])
      : await lifecycle('resume', [...flags, '--run', id, ...more]);
    const state = JSON.parse(String(display.mock.calls.at(-1)!.arguments[0])) as DeliveryState;
    assert.equal(code, state.exitCode);
    return state;
  };
  await writeFile(paths.agent, `const fs = require('node:fs');
const controls = ${JSON.stringify(paths.controls)};
const p = JSON.parse(fs.readFileSync(0, 'utf8'));
const mode = JSON.parse(fs.readFileSync(controls, 'utf8'));
fs.appendFileSync(${JSON.stringify(paths.prompts)}, JSON.stringify(p) + '\\n');
if (p.stage !== 'test') {
  if (mode.pauseDevelop && p.directives.design_resume) process.exit(7);
  if (mode.pauseFix && p.directives.failure_kind === 'self_check') process.exit(7);
  const path = p.task.write_paths[0];
  fs.appendFileSync(path, p.stage === 'fix' ? 'repair\\n' : 'develop\\n');
  if (mode.redline && p.directives.design_resume) {
    const legacy = ${JSON.stringify(f.legacy)};
    fs.writeFileSync(legacy, fs.readFileSync(legacy, 'utf8').replace('equal(balance, 1)', 'equal(balance, 2)'));
  }
  const output = process.argv[process.argv.indexOf('--output-last-message') + 1];
  fs.writeFileSync(output, JSON.stringify({ completed: true }));
} else {
  const e = p.directives.evidence.find(item => item.command_id === 'fixed-e2e');
  const path = p.task.write_paths[0];
  const failure = p.task.risks.includes('design conflict') ? 'design_defect'
    : p.task.risks.includes('product issue') && !fs.readFileSync(path, 'utf8').includes('repair') ? 'product_defect' : undefined;
  const reply = { ...p.identity, request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,
    status: failure ? 'failed' : 'passed', ...(failure ? { failure_kind: failure } : {}),
    summary: failure ? ${JSON.stringify(longSummary.replace('Authorization: Bearer ' + secret, '录入后余额错误。'))} : '② 已执行固定检查。③ 验收通过。',
    acceptance: failure ? [] : [{ ...p.identity, runner_host: p.identity.actual_host,
      acceptance_id: 'AC-1', status: 'passed', executed: true, producer: e.producer, evidence_ref: e.evidence_ref }] };
  if (reply.acceptance[0]) delete reply.acceptance[0].actual_host;
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(reply) }));
}`);
  const command = (args: string[]) => ({ binary_path: process.execPath, args });
  const noop = { command: process.execPath, args: ['--version'] };
  const profile = { model: 'fixture', agent_host: 'local', execution_target: 'local', environment_target: 'fixture' };
  await writeFile(paths.global, JSON.stringify({
    gitlab: f.config, default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username], auto_fix: true,
    profiles: {
      dev: { ...profile, runtime: 'codex', tool_profile: 'write' }, fix: { ...profile, runtime: 'codex', tool_profile: 'write' },
      qa: { ...profile, runtime: 'claude', tool_profile: 'read' },
    },
    runtimes: { codex: { kind: 'codex', node_script_path: paths.agent }, claude: { kind: 'claude', node_script_path: paths.agent } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      'fixed-e2e': command(['--version']),
      'self-check': command(['-e', "const fs = require('node:fs'); const settings = JSON.parse(fs.readFileSync(process.argv[1]));" +
        "if (settings.retrySelf) process.exit(fs.readFileSync('child.txt', 'utf8').includes('repair') ? 69 : 1);", paths.controls]),
    } } },
    environment_targets: { fixture: { kind: 'isolated_test', expected_build_id: 'qa-build',
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: 'qa-build'}));",
      ] },
    } },
  }));
  const prompts = async () => (await readFile(paths.prompts, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const review = async (id: string) => {
    const args = [...flags, '--run', id];
    assert.equal(await lifecycle('review-qa', args), 0);
    const { review_id } = JSON.parse(String(display.mock.calls.at(-1)!.arguments[0]));
    const file = join(f.root, 'decision.json');
    await writeFile(file, JSON.stringify({ review_id, decision: 'fix', scope: 'Only the reported issue',
      evidence: 'Reproduced on the original candidate', reason: 'Required by approved design' }));
    assert.equal(await lifecycle('review-qa', [...args, '--request', file]), 0);
  };
  return { ...f, flags, approve, run, control, prompts, review };
}

test('QA prompt retains hard receipt checks and the tight envelope keeps the redacted repair dossier', async t => {
  const f = await deliveryFixture(t);
  const previous = process.env.WORKFLOW_RESILIENCE_FIXTURE_TOKEN;
  process.env.WORKFLOW_RESILIENCE_FIXTURE_TOKEN = 'synthetic-fake-local-api-credential';
  t.after(() => {
    if (previous === undefined) delete process.env.WORKFLOW_RESILIENCE_FIXTURE_TOKEN;
    else process.env.WORKFLOW_RESILIENCE_FIXTURE_TOKEN = previous;
  });
  const description = 'observed behavior '.repeat(3_345);
  const item = task('BUDGET', { risks: ['product issue'], description });
  await f.approve(f.base, [item]);
  const paused = await f.run('start', item.plan_key);
  assert.ok(paused.reviewPending);
  await f.review(paused.runId);
  const run = await f.run('resume', paused.runId);
  assert.equal(run.stage, 'AwaitingMerge', run.reason + '\n' + await f.store.readArtifact(run.runId, 'transcript.jsonl'));
  const prompts = await f.prompts();
  const qa = prompts.find(p => p.stage === 'test');
  assert.match(qa.directives.instructions, /authenticated the sealed evidence bindings.*exit_code === 0.*Check each receipt.*Report failed/);
  assert.match(qa.directives.instructions, /Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha/);
  assert.match(qa.directives.instructions, /① 阻断缺陷.*→ ② 覆盖缺口与人工实测项 → ③ 结论/);
  assert.match(qa.directives.instructions, /single raw JSON object/);
  assert.match(qa.directives.instructions, /fail overall even if checks pass.*Never invent qa_supplement/);
  assert.ok(Buffer.byteLength(JSON.stringify(qa)) <= 65_536);
  assert.match(qa.directives.instructions, /unexecuted AC use skipped or not_run and a null evidence_ref/);
  const fix = prompts.find(p => p.stage === 'fix');
  assert.ok(Buffer.byteLength(JSON.stringify(fix)) <= 65_536);
  const summary = fix.context_pack.failure_dossier.previous_result.summary;
  assert.ok(Buffer.byteLength(summary) > 1_400 && Buffer.byteLength(summary) <= 1_500);
  assert.ok(summary.includes(locations[0]) && !summary.includes(secret));
  assert.equal(redactText(JSON.stringify(fix)), JSON.stringify(fix));
});

test('Issue keeps the audit findings and bounded tables while the MR summary updates a note on page two', async t => {
  const f = await deliveryFixture(t);
  const item = task('REPORT');
  await f.approve(f.base, [item]);
  const state = await f.run('start', item.plan_key);
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  const report = await f.artifact(state.runId, 'result.json');
  const publish = async (summary: string, acceptance = report.acceptance) => {
    const raw = JSON.stringify({ ...report, summary, acceptance });
    await f.store.writeArtifact(state.runId, 'result.json', raw);
    await f.store.writeArtifact(state.runId, 'result-seal.json', JSON.stringify({
      requestId: state.requestId, digest: createHash('sha256').update(raw).digest('hex'),
    }));
    await publishDelivery(f.repo, { gitlab: f.config }, item.plan_key, state);
    return f.issueNotes.get(1)!.at(-1)!.body;
  };
  const managed = f.mrNotes.get(1)!.find(note => note.body.includes('qa-issue-1:start'))!;
  assert.ok(managed);
  const cleanNote = managed.body;
  const filler = Array.from({ length: 20 }, (_, i) => f.newNote(i + 2, 'human review ' + i, 202));
  f.mrNotes.set(1, [...filler, managed]);
  const table = Array.from({ length: 32 }, (_, i) => ({
    acceptance_id: 'AC-' + i, status: 'passed', producer: 'ci_fixed', runner_host: 'host'.repeat(32),
    actual_runtime: 'fixture', actual_model: 'model'.repeat(25), evidence_ref: 'receipt'.repeat(17),
  }));
  const body = await publish(longSummary, table);
  for (const location of locations) assert.ok(body.includes(location), location);
  assert.match(body, /#### 审计补充/);
  assert.match(body, /部分明细已省略/);
  assert.ok(body.length > 5_000 && body.length <= 6_000, String(body.length));
  assert.ok(!body.includes(secret));
  const issueAudit = [body.match(/#### 代码与测试审计结论\n((?:- [^\n]*\n)+)/)?.[1]?.split('\n- **')[0],
    body.split('#### 审计补充\n')[1]].join('').split('\n').filter(line => line.startsWith('- '));
  assert.ok(issueAudit.length > 0 && issueAudit.join('').replace(/- |…/g, '').length <= 1_800);
  const mrDetail = () => managed.body.match(/^- 关键结论 (.+)$/m)?.[1] ?? '';
  assert.ok(mrDetail().length > 240 && mrDetail().length <= 600);
  assert.match(mrDetail(), /[。；.;]…$/);
  assert.ok(!managed.body.includes(secret));
  assert.deepEqual(f.mrNotes.get(1), [...filler, managed]);
  assert.ok(f.writes.includes('PUT merge_requests/1/notes/' + managed.id));
  assert.deepEqual(f.pages.filter(page => page.path === 'merge_requests/1/notes').slice(-2).map(({ page, size }) => [page, size]), [[1, 20], [2, 20]]);

  const eleven = Array.from({ length: 11 }, (_, i) => 'Finding ' + (i + 1)).join('\n');
  const capped = await publish(eleven);
  assert.match(capped, /- Finding 10\n/);
  assert.doesNotMatch(capped, /- Finding 11\n/);
  assert.match(managed.body, /\[REDACTED\]/);
  managed.body = cleanNote;
  await publish('x'.repeat(1_900));
  assert.equal(mrDetail(), 'x'.repeat(599) + '…');
  await publish('word '.repeat(145));
  assert.match(mrDetail(), /word…$/);
  assert.ok(mrDetail().length <= 600);
  await publish('x'.repeat(589) + ' token: ' + secret);
  assert.ok(mrDetail().length <= 600 && !mrDetail().includes(secret));
});

test('a stacked GitLab run resumes an approved design through development, static gates, and interrupted self-check repair', async t => {
  const f = await deliveryFixture(t);
  const upstream = task('PARENT');
  const child = task('CHILD', { depends_on: [upstream.plan_key], risks: ['design conflict'], write_paths: ['child.txt', f.legacy] });
  await f.approve(f.base, [upstream, child]);
  const parent = await f.run('start', upstream.plan_key);
  assert.equal(parent.stage, 'AwaitingMerge', parent.reason);
  const paused = await f.run('start', child.plan_key);
  assert.equal(paused.stage, 'PausedDesign', paused.reason + '\n' + await f.store.readArtifact(paused.runId, 'transcript.jsonl'));
  const runId = paused.runId;
  const mr = f.mrs[1]!;
  assert.equal(mr.target_branch, f.mrs[0]!.source_branch);
  assert.equal(await f.remoteHead(mr.source_branch), paused.candidateSha);
  const conflict = (await f.store.readArtifact(runId, 'design-conflict.md'))!;
  assert.ok(Buffer.byteLength(conflict) > 4_096 && Buffer.byteLength(conflict) <= 4_608);
  assert.ok(conflict.includes(locations[2]) && !conflict.includes(secret));

  await f.runGit('merge', '--ff-only', parent.candidateSha);
  await f.pushMain();
  f.mrs[0]!.state = 'merged';
  assert.equal(await lifecycle('approve', [...f.flags, '--merge', '--run', parent.runId]), 0);
  await f.write('design.md', '# Revised approved design\n\nExpected balance is 2.\n');
  const newBase = await f.commit('Revise the approved design');
  await f.pushMain();
  const revised = { ...child, risks: [] };
  await f.approve(newBase, [revised]);

  await f.control({ pauseDevelop: true });
  const developing = await f.run('resume', runId);
  assert.equal(developing.paused_from_stage, 'Developing', developing.reason);
  assert.equal(developing.candidateSha, newBase);
  assert.equal(mr.target_branch, 'main');
  assert.equal(await f.remoteHead(mr.source_branch), paused.candidateSha);
  const journal = await f.artifact(runId, 'design-resume.json');
  assert.equal(journal.oldCandidateSha, paused.candidateSha);
  assert.equal(journal.newBaseSha, newBase);
  assert.equal(journal.conflictSummary, conflict);
  const resumedPrompt = (await f.prompts()).at(-1)!;
  assert.equal(resumedPrompt.directives.design_resume.conflict_summary, conflict);
  assert.equal(resumedPrompt.directives.design_resume.carried_over, true);

  const binding = { planKey: child.plan_key, gitlabIssue: '2', mrIid: mr.iid, workBranch: mr.source_branch };
  await f.store.writeState(runId, { ...developing, stage: 'ReadyForDev', paused_from_stage: undefined });
  await f.backend.withDeliveryLease(binding, runId, true, async () => {
    assert.equal(await f.remoteHead(mr.source_branch), paused.candidateSha);
  });
  await f.store.writeState(runId, developing);
  const writesBefore = f.writes.length;
  const saveJournal = (body: object) => f.store.writeArtifact(runId, 'design-resume.json', JSON.stringify(body));
  await saveJournal({ ...journal, oldCandidateSha: 'f'.repeat(40) });
  await assert.rejects(lifecycle('resume', [...f.flags, '--run', runId]), /handoff is stale|candidate is stale/);
  // The current approval matches newBaseSha, but the stopped local candidate does not.
  await saveJournal(journal);
  await f.store.writeState(runId, { ...developing, candidateSha: f.base });
  await assert.rejects(lifecycle('resume', [...f.flags, '--run', runId]), /handoff is stale|candidate is stale/);
  await f.store.writeState(runId, developing);
  mr.sha = parent.candidateSha;
  await assert.rejects(lifecycle('resume', [...f.flags, '--run', runId]), /candidate is stale/);
  delete mr.sha;
  assert.equal(f.writes.length, writesBefore);

  await f.control({ redline: true });
  const redline = await f.run('resume', runId);
  assert.equal(redline.stage, 'PausedRedline', redline.reason);
  assert.equal(redline.exitCode, 2);
  assert.deepEqual(await f.artifact(runId, 'design-resume.json'), {});
  const handoffName = (sha: string) => 'edit-handoff-' + sha + '.json';
  const firstEdit = await f.artifact(runId, handoffName(redline.candidateSha));
  assert.equal(firstEdit.previousSha, paused.candidateSha);
  await assert.rejects(lifecycle('resume', [...f.flags, '--run', runId]), /explicit human-reviewed resume/);

  // Simulate the durable state just before the static gate observed the redline.
  await f.store.writeState(runId, { ...redline, stage: 'StaticGating', history: redline.history.slice(0, -1) });
  const replayed = await f.run('resume', runId);
  assert.equal(replayed.stage, 'PausedRedline', replayed.reason);
  assert.equal(replayed.candidateSha, redline.candidateSha);
  await f.store.writeArtifact(runId, handoffName(redline.candidateSha), '{"incomplete"');
  await assert.rejects(f.backend.withDeliveryLease(binding, runId, true, async () => assert.fail()), /handoff is stale|candidate is stale/);
  await f.store.writeArtifact(runId, handoffName(redline.candidateSha), JSON.stringify(firstEdit));

  await f.approve(newBase, [{ ...revised, test_diff_justification: {
    spec_revision: newBase, design_ref: 'design.md', reason: 'The revised design sets the expected balance to 2.',
  } }]);
  await f.control({ retrySelf: true, pauseFix: true });
  const interruptedFix = await f.run('resume', runId, '--redline-reviewed');
  assert.equal(interruptedFix.paused_from_stage, 'Developing', interruptedFix.reason);
  assert.equal(interruptedFix.editKind, 'self_check');
  assert.equal(interruptedFix.candidateSha, redline.candidateSha);
  assert.equal(await f.remoteHead(mr.source_branch), paused.candidateSha);

  await f.control({ retrySelf: true });
  const selfChecking = await f.run('resume', runId);
  assert.equal(selfChecking.paused_from_stage, 'SelfChecking', selfChecking.reason);
  assert.notEqual(selfChecking.candidateSha, interruptedFix.candidateSha);
  assert.equal((await f.artifact(runId, handoffName(selfChecking.candidateSha))).previousSha, paused.candidateSha);
  assert.equal(await f.remoteHead(mr.source_branch), paused.candidateSha);
  await f.control({});
  const finished = await f.run('resume', runId);
  assert.equal(finished.stage, 'AwaitingMerge', finished.reason);
  assert.equal(finished.passedQaSha, selfChecking.candidateSha);
  assert.equal(await f.remoteHead(mr.source_branch), finished.candidateSha);
  assert.equal(f.mrs.length, 2);
  assert.equal(await readBlob(f.repo, finished.candidateSha, 'child.txt'), 'develop\ndevelop\nrepair\n');
  assert.match(await readBlob(f.repo, finished.candidateSha, f.legacy), /equal\(balance, 2\)/);
  assert.equal(parseIssueHandoffHeader(f.issues[1]!.description)?.candidate_sha, finished.candidateSha);
});
