import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const gitAuthor = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];

async function orcaFixture(t: TestContext, options: { registered: boolean; chatMode?: boolean; failFirstQaChat?: boolean }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-bridge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, '.workflow'), { recursive: true });
  await mkdir(join(repo, 'src'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '--initial-branch=main');
  await writeFile(join(repo, 'design.md'), '# Design\n');
  await writeFile(join(repo, 'src', 'app.txt'), 'base\n');
  git('add', '.');
  git(...gitAuthor, 'commit', '-qm', 'Init');
  const baseSha = git('rev-parse', 'HEAD');

  const logPath = join(root, 'orca-calls.jsonl');
  const statePath = join(root, 'orca-mock-state.json');
  await writeFile(statePath, JSON.stringify({ worktrees: [], agents: [], turns: {} }));
  const taskWt = join(root, 'task-wt');
  const mockOrca = join(root, 'mock-orca.mjs');
  await writeFile(mockOrca, `#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const s = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const save = () => writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
const opt = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === 'worktree' && args[1] === 'show') {
  console.log(JSON.stringify(${options.registered} ? { ok: true, result: { worktree: { path: ${JSON.stringify(repo)} } } } : { ok: false, error: { code: 'selector_not_found' } }));
  process.exit(${options.registered ? 0 : 1});
}
if (args[0] === 'worktree' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { worktrees: s.worktrees } }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'create') {
  const branch = opt('--branch') || 'workflow/orca-01';
  const base = opt('--base-branch') || 'HEAD';
  execFileSync('git', ['worktree', 'add', '-q', '-B', branch, ${JSON.stringify(taskWt)}, base], { cwd: ${JSON.stringify(repo)} });
  s.worktrees.push({ id: 'r1::' + ${JSON.stringify(taskWt)}, path: ${JSON.stringify(taskWt)}, branch: 'refs/heads/' + branch });
  save();
  console.log(JSON.stringify({ ok: true, result: { worktree: { id: 'r1::' + ${JSON.stringify(taskWt)}, path: ${JSON.stringify(taskWt)}, branch: 'refs/heads/' + branch } } }));
  process.exit(0);
}
if (args[0] === 'worktree' && args[1] === 'rm') {
  try { execFileSync('git', ['worktree', 'remove', '--force', ${JSON.stringify(taskWt)}], { cwd: ${JSON.stringify(repo)} }); } catch {}
  s.worktrees = []; save();
  console.log(JSON.stringify({ ok: true, result: {} }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: s.agents } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'launch') {
  const id = 'chat-sess-' + (s.agents.length + 1);
  s.agents.push({ orcaSessionId: id, kind: 'chat', agent: opt('--agent') });
  save();
  console.log(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', sessionId: id, handle: 'structured-agent-session-' + id } } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'send') {
  const sid = (opt('--id') || '').replace(/^orca_session_id:/, '');
  const text = opt('--text') || '';
  const m = /\\\`\\\`\\\`json\\n([\\s\\S]+?)\\n\\\`\\\`\\\`/.exec(text);
  const p = JSON.parse(m[1]);
  const reqId = 'req-' + (Object.keys(s.turns).length + 1);
  if (p.stage === 'develop') {
    writeFileSync(${JSON.stringify(join(taskWt, 'src', 'app.txt'))}, 'updated-via-orca-chat\\n');
    s.turns[sid] = [
      { kind: 'tool', name: 'write_file' },
      { kind: 'message', role: 'assistant', text: 'Done.\\n\\n\\\`\\\`\\\`json\\n{"completed":true}\\n\\\`\\\`\\\`' },
    ];
  } else {
    if (${Boolean(options.failFirstQaChat)} && p.stage === 'test' && !s.qaFailedOnce) {
      s.qaFailedOnce = true; s.failWait = true; save();
      console.log(JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: reqId }, mutation: { requestId: reqId } } }));
      process.exit(0);
    }
    const proof = p.directives.evidence[0];
    const reply = JSON.stringify({
      request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,
      status: 'passed', summary: 'Verified via Orca chat.',
      acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer,
        evidence_ref: proof.evidence_ref, runner_host: p.identity.actual_host,
        actual_runtime: p.identity.actual_runtime, actual_model: p.identity.actual_model }],
    });
    s.turns[sid] = [{ kind: 'message', role: 'assistant', text: '已完成三段式只读审计：\\n- 封印回执与边界核对通过\\n\\n\\\`\\\`\\\`json\\n' + reply + '\\n\\\`\\\`\\\`' }];
  }
  save();
  console.log(JSON.stringify({ ok: true, result: { status: 'accepted', receipt: { requestId: reqId }, mutation: { requestId: reqId } } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'wait') {
  if (s.failWait) {
    s.failWait = false; save();
    console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'failed' } }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'read') {
  const sid = args[2].replace(/^orca_session_id:/, '');
  console.log(JSON.stringify({ ok: true, result: { orcaSessionId: sid, state: 'done', entries: s.turns[sid] ?? [] } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true, result: {} }));
`, { mode: 0o755 });

  const agent = join(root, 'agent.mjs');
  await writeFile(agent, `import { readFileSync, writeFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
const emit = v => console.log(JSON.stringify({ type: 'result', is_error: false, result: v }));
if (prompt.stage === 'develop') {
  writeFileSync('src/app.txt', 'updated\\n');
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify({ completed: true }));
} else if (process.env.MOCK_HEADLESS_QA_FAIL === '1') {
  process.exit(1);
} else {
  const proof = prompt.directives.evidence[0];
  emit(JSON.stringify({
    request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
    status: 'passed', summary: 'Verified.',
    acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer,
      evidence_ref: proof.evidence_ref, runner_host: prompt.identity.actual_host,
      actual_runtime: prompt.identity.actual_runtime, actual_model: prompt.identity.actual_model }],
  }));
}`);

  const noop = { command: process.execPath, args: ['--version'] };
  const configPath = join(root, 'global.json');
  await writeFile(configPath, JSON.stringify({
    default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username], auto_fix: true,
    profiles: {
      dev: { model: 'codex-m', runtime: 'codex', agent_host: 'local', tool_profile: 'write', execution_target: 'local', environment_target: 'iso' },
      qa: { model: 'claude-m', runtime: 'claude', agent_host: 'local', tool_profile: 'read', execution_target: 'local', environment_target: 'iso' },
    },
    runtimes: { codex: { kind: 'codex', node_script_path: agent }, claude: { kind: 'claude', node_script_path: agent } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: ['Read', 'Glob', 'Grep'] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      e2e: { binary_path: 'git', args: ['grep', '-q', options.chatMode ? 'updated-via-orca-chat' : 'updated', '--', 'src/app.txt'] },
    } } },
    environment_targets: { iso: {
      kind: 'isolated_test', expected_build_id: 'b1', prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: 'b1'}));",
      ] },
    } },
  }));
  await writeFile(join(repo, '.workflow', 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: baseSha },
    tasks: [{ plan_key: 'ORCA-01', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt'],
      acceptance: [{ id: 'AC-1', description: 'Updated', required: true }] }],
  }));
  await writeFile(join(repo, '.workflow', 'delivery.json'), JSON.stringify({
    planKey: 'ORCA-01', baseSha, developProfile: 'dev', testProfile: 'qa',
    selfCheckCommand: 'self', fixedCheckCommands: ['e2e'], supplementCommands: [],
  }));

  const runCli = async (...args: string[]) => exec(process.execPath, [cli, ...args, '--project', repo, '--global', configPath], {
    cwd: root,
    env: {
      ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '1', AGENT_WORKFLOW_ORCA_BIN: mockOrca,
      ...(options.chatMode ? { AGENT_WORKFLOW_ORCA_CHAT_TEST: '1' } : {}),
      ...(options.failFirstQaChat ? { MOCK_HEADLESS_QA_FAIL: '1' } : {}),
    },
  });
  const runCliEnv = (extraEnv: Record<string, string>, ...args: string[]) =>
    exec(process.execPath, [cli, ...args, '--project', repo, '--global', configPath], {
      cwd: root,
      env: { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '1', AGENT_WORKFLOW_ORCA_BIN: mockOrca, ...extraEnv },
    });
  return { root, repo, taskWt, logPath, runCli, runCliEnv };
}

test('Orca bridge creates canonical task child worktree at run start, clears MR spinner, puts terminal in child worktree, and cleans up on merge', async t => {
  const f = await orcaFixture(t, { registered: true });
  assert.equal((await f.runCli('approve')).stderr, '');
  const delivery = await f.runCli('run', 'delivery');
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');

  await f.runCli('approve', '--merge', '--run', state.runId);
  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(calls.some(a => a[0] === 'repo' && a[1] === 'set' && a.includes('--external-worktree-visibility') && a.includes('show')));
  const created = calls.find(a => a[0] === 'worktree' && a[1] === 'create');
  assert.ok(created && created.includes('--branch') && created.includes('workflow/orca-01'));
  assert.ok(!calls.some(a => a[0] === 'worktree' && a[1] === 'create' && a.some(v => v.includes('workflow/review-'))));
  assert.ok(calls.some(a => a[0] === 'terminal' && a[1] === 'create' && a.includes(`path:${f.taskWt}`)));
  assert.ok(calls.some(a => a[0] === 'worktree' && a[1] === 'set' && a.includes('--gitlab-mr') && a.includes('null')));
  assert.ok(calls.some(a => a[0] === 'worktree' && a[1] === 'set' && a.includes('in-review') && a.includes('--unread')));
  assert.ok(calls.some(a => a[0] === 'file' && a[1] === 'open' && a[2] === 'src/app.txt' && a.includes(`path:${f.taskWt}`) && !a.includes('--focus')));
  assert.ok(calls.some(a => a[0] === 'worktree' && a[1] === 'rm' && a.includes('--force') && a.includes('--delete-branch')));
  assert.ok(calls.some(a => a[0] === 'worktree' && a[1] === 'set' && a.includes('completed')));
});

test('Orca native chat mode runs visible codex & claude sessions inside canonical child worktree with deterministic tree sync', async t => {
  const f = await orcaFixture(t, { registered: true, chatMode: true });
  await f.runCli('approve');
  const delivery = await f.runCli('run', 'delivery');
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.qa, 'passed');

  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(calls.some(a => a[0] === 'agent' && a[1] === 'launch' && a.includes('codex') && a.includes('--surface') && a.includes('chat')));
  assert.ok(calls.some(a => a[0] === 'agent' && a[1] === 'launch' && a.includes('claude') && a.includes('--surface') && a.includes('chat')));
  const diff = execFileSync('git', ['show', '--format=', state.candidateSha], { cwd: f.repo, encoding: 'utf8' });
  assert.match(diff, /updated-via-orca-chat/);

  await f.runCli('approve', '--merge', '--run', state.runId);
});

test('Orca bridge stays silently inactive when repo is not registered in Orca', async t => {
  const f = await orcaFixture(t, { registered: false });
  await f.runCli('approve');
  const delivery = await f.runCli('run', 'delivery');
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(calls.every(a => a[0] === 'worktree' && a[1] === 'show'));
});

test('Orca chat QA failure clears stale qaSessionId so resume launches a fresh QA session', async t => {
  const f = await orcaFixture(t, { registered: true, chatMode: true, failFirstQaChat: true });
  await f.runCli('approve');
  const pausedRes = await f.runCli('run', 'delivery').catch(err => err as { stdout: string; code: number });
  const paused = JSON.parse(pausedRes.stdout) as DeliveryState;
  assert.equal(paused.stage, 'Paused');
  const bridgeBefore = JSON.parse(await readFile(join(f.repo, '.agent-runtime', 'runs', paused.runId, 'orca-bridge.json'), 'utf8'));
  assert.equal(bridgeBefore.qaSessionId, undefined);
  assert.equal(bridgeBefore.qaSessionCandidateSha, undefined);
  assert.match(bridgeBefore.lastFallbackReason, /did not finish cleanly/);

  const resumed = await f.runCliEnv({ AGENT_WORKFLOW_ORCA_CHAT_TEST: '1' }, 'resume', '--run', paused.runId);
  const done = JSON.parse(resumed.stdout) as DeliveryState;
  assert.equal(done.stage, 'AwaitingMerge');
  assert.equal(done.qa, 'passed');
  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const claudeLaunches = calls.filter(a => a[0] === 'agent' && a[1] === 'launch' && a.includes('claude'));
  assert.equal(claudeLaunches.length, 2);
});
