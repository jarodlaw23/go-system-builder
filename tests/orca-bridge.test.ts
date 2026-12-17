import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { shouldReuseOrcaDevSession } from '../dist/cli/workflows.js';
import { runDelivery, type DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { OrcaBridge } from '../dist/integrations/orca.js';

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
  if (process.env.MOCK_REJECT_EFFORT && opt('--effort') === process.env.MOCK_REJECT_EFFORT) {
    console.log(JSON.stringify({ ok: false, error: 'unsupported model_reasoning_effort opaque-data' }));
    process.exit(1);
  }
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
      ...(options.chatMode ? { AGENT_WORKFLOW_ORCA_CHAT_TEST: '1', AGENT_WORKFLOW_ORCA_QA_STRICT: '0' } : {}),
      ...(options.failFirstQaChat ? { MOCK_HEADLESS_QA_FAIL: '1' } : {}),
    },
  });
  const runCliEnv = (extraEnv: Record<string, string>, ...args: string[]) =>
    exec(process.execPath, [cli, ...args, '--project', repo, '--global', configPath], {
      cwd: root,
      env: { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '1', AGENT_WORKFLOW_ORCA_BIN: mockOrca,
        ...(options.chatMode ? { AGENT_WORKFLOW_ORCA_QA_STRICT: '0' } : {}), ...extraEnv },
    });
  return { root, repo, taskWt, logPath, runCli, runCliEnv };
}

test('Orca comments label GitLab references independently of structured links', async t => {
  const { root, repo, logPath } = await orcaFixture(t, { registered: true });
  for (const key of ['AGENT_WORKFLOW_ORCA', 'AGENT_WORKFLOW_ORCA_BIN', 'AGENT_WORKFLOW_ORCA_GITLAB_LINKS']) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  process.env.AGENT_WORKFLOW_ORCA = '1';
  process.env.AGENT_WORKFLOW_ORCA_BIN = join(root, 'mock-orca.mjs');
  const bridge = new OrcaBridge({ repo, runId: 'run-links', planKey: 'ORCA-01', store: new FileStateStore(repo) });
  delete process.env.AGENT_WORKFLOW_ORCA_GITLAB_LINKS;
  await bridge.onWorktreeActive(repo, 'dev', 'model', '54', '133');
  process.env.AGENT_WORKFLOW_ORCA_GITLAB_LINKS = '1';
  await bridge.onWorktreeActive(repo, 'dev', 'model', '54', '133');
  await bridge.onWorktreeActive(repo, 'dev', 'model', '54');
  await bridge.onWorktreeActive(repo, 'dev', 'model', undefined, '133');
  await bridge.onWorktreeActive(repo, 'dev', 'model');

  const calls = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const comments = calls.filter(a => a[0] === 'worktree' && a[1] === 'set')
    .map(a => a.slice(a.indexOf('--comment') + 1, a.indexOf('--json')));
  assert.deepEqual(comments, [
    ['[GitLab Issue 54 · MR 133 · ORCA-01] 隔离开发 (model)'],
    ['[GitLab Issue 54 · MR 133 · ORCA-01] 隔离开发 (model)', '--gitlab-issue', '54', '--gitlab-mr', '133'],
    ['[GitLab Issue 54 · ORCA-01] 隔离开发 (model)', '--gitlab-issue', '54'],
    ['[GitLab MR 133 · ORCA-01] 隔离开发 (model)', '--gitlab-mr', '133'],
    ['[ORCA-01] 隔离开发 (model)'],
  ]);
});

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
  await writeFile(join(f.repo, '.workflow/project.yaml'), 'dev: { effort: high }\nqa: { effort: low }');
  await f.runCli('approve');
  const delivery = await f.runCli('run', 'delivery');
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.qa, 'passed');

  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  assert.ok(calls.some(a => a[0] === 'agent' && a[1] === 'launch' && a.includes('codex') && a.includes('--surface') && a.includes('chat')));
  assert.ok(calls.some(a => a[0] === 'agent' && a[1] === 'launch' && a.includes('claude') && a.includes('--surface') && a.includes('chat')));
  const launches = calls.filter(a => a[0] === 'agent' && a[1] === 'launch');
  const prompts = calls.filter(a => a[0] === 'agent' && a[1] === 'send').map(a => a[a.indexOf('--text') + 1]!);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.equal(prompt.split('Updated').length - 1, 1);
    assert.match(prompt, /"description":"Updated"/);
    assert.match(prompt, /允许写入/);
  }
  assert.deepEqual(launches.map(a => a[a.indexOf('--effort') + 1]), ['high', 'low']);
  assert.equal(launches[1]![launches[1]!.indexOf('--tools') + 1], 'Read,Glob,Grep');
  const diff = execFileSync('git', ['show', '--format=', state.candidateSha], { cwd: f.repo, encoding: 'utf8' });
  assert.match(diff, /updated-via-orca-chat/);

  await f.runCli('approve', '--merge', '--run', state.runId);
});

test('Orca routes QA to the restricted headless adapter by default even when chat is available', async t => {
  const f = await orcaFixture(t, { registered: true });
  await f.runCli('approve');
  const { stdout } = await f.runCliEnv({ AGENT_WORKFLOW_ORCA_CHAT_TEST: '1' }, 'run', 'delivery');
  assert.equal(JSON.parse(stdout).qa, 'passed');
  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const launches = calls.filter(a => a[0] === 'agent' && a[1] === 'launch');
  assert.deepEqual(launches.map(a => a[a.indexOf('--agent') + 1]), ['codex']);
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

test('Orca chat persistSession handles >128 KiB transcripts and rolling 100-entry windows without false fallback', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-roll-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const target = join(root, 'sandbox');
  const taskWt = join(root, 'task-wt');
  await mkdir(join(repo, 'src'), { recursive: true });
  const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  g(repo, 'init', '-q', '--initial-branch=main');
  await writeFile(join(repo, 'src', 'app.txt'), 'v1\n');
  g(repo, 'add', '.');
  g(repo, ...gitAuthor, 'commit', '-qm', 'init');
  const sha = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'worktree', 'add', '-q', '-B', 'workflow/roll', taskWt, sha);
  g(repo, 'worktree', 'add', '-q', '--detach', target, sha);

  // Seed 105 prior entries totaling > 150 KiB (exceeds old 128 KiB stdout cap and 100-entry rolling limit)
  const prior = Array.from({ length: 105 }, (_, i) => ({
    kind: 'message', role: i % 2 === 0 ? 'assistant' : 'user',
    text: `prior-entry-${i}-` + 'x'.repeat(1600),
  }));
  const statePath = join(root, 'roll-state.json');
  await writeFile(statePath, JSON.stringify({ entries: prior }));
  const mockOrca = join(root, 'mock-roll-orca.mjs');
  await writeFile(mockOrca, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const opt = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const s = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
if (args[0] === 'worktree' && args[1] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { worktree: { path: ${JSON.stringify(repo)} } } }));
} else if (args[0] === 'agent' && args[1] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { orcaSessionId: 'sess-roll-1', state: 'done' } }));
} else if (args[0] === 'agent' && args[1] === 'send') {
  writeFileSync(${JSON.stringify(join(taskWt, 'src', 'app.txt'))}, 'fixed-in-rolling-window\\n');
  for (let i = 0; i < 20; i++) s.entries.push({ kind: 'tool', name: 'step-' + i });
  s.entries.push({ kind: 'message', role: 'assistant', text: ${JSON.stringify('修复完成。\n\n```json\n{"completed":true}\n```')} });
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
  console.log(JSON.stringify({ ok: true, result: { requestId: 'req-roll-2' } }));
} else if (args[0] === 'agent' && args[1] === 'wait') {
  console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
} else if (args[0] === 'agent' && args[1] === 'read') {
  const limit = Number(opt('--limit') || '20');
  console.log(JSON.stringify({ ok: true, result: { entries: s.entries.slice(-limit) } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`, { mode: 0o755 });

  const prevEnabled = process.env.AGENT_WORKFLOW_ORCA;
  const prevBin = process.env.AGENT_WORKFLOW_ORCA_BIN;
  const prevMode = process.env.AGENT_WORKFLOW_ORCA_MODE;
  process.env.AGENT_WORKFLOW_ORCA = '1';
  process.env.AGENT_WORKFLOW_ORCA_BIN = mockOrca;
  delete process.env.AGENT_WORKFLOW_ORCA_MODE;
  t.after(() => {
    if (prevEnabled === undefined) delete process.env.AGENT_WORKFLOW_ORCA; else process.env.AGENT_WORKFLOW_ORCA = prevEnabled;
    if (prevBin === undefined) delete process.env.AGENT_WORKFLOW_ORCA_BIN; else process.env.AGENT_WORKFLOW_ORCA_BIN = prevBin;
    if (prevMode === undefined) delete process.env.AGENT_WORKFLOW_ORCA_MODE; else process.env.AGENT_WORKFLOW_ORCA_MODE = prevMode;
  });

  const runDir = join(repo, '.agent-runtime', 'runs', 'run-roll');
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'orca-bridge.json'), JSON.stringify({
    taskWorktreePath: taskWt, taskBranch: 'workflow/roll', devSessionId: 'sess-roll-1',
  }));

  const bridge = new OrcaBridge({ repo, runId: 'run-roll', planKey: 'ORCA-ROLL-01', store: new FileStateStore(repo) });
  // Seed cached worktree path from persisted bridge state via restore/private cache check
  Object.assign(bridge as unknown as { cached: Record<string, unknown> }, {
    cached: { taskWorktreePath: taskWt, taskBranch: 'workflow/roll', devSessionId: 'sess-roll-1' },
  });
  const transcripts: string[] = [];
  const res = await bridge.tryRunStageInOrcaChat({
    stage: 'fix', runtimeKind: 'codex', model: 'gpt-6.2-sol', candidateSha: sha,
    approval: { designRef: 'design.md', specRevision: sha },
    targetCwd: target, allowedPaths: ['src/app.txt'], promptPayload: '{"stage":"fix"}',
    timeoutMs: 30_000, persistSession: true,
    task: {
      id: 'local:1', plan_key: 'ORCA-ROLL-01', title: 'Rolling window fix', depth: 'bug_fix',
      risks: [], depends_on: [], write_paths: ['src/app.txt'],
      acceptance: [{ id: 'AC-1', required: true, description: 'Fix cleanly.' }],
    },
    onTranscript: e => { if (e.text) transcripts.push(e.text); },
  });
  assert.ok(res, 'Expected Orca chat fix turn to succeed without falling back');
  assert.equal(res.sessionId, 'orca:sess-roll-1');
  assert.equal(transcripts.filter(x => x.startsWith('prior-entry-')).length, 0);
  assert.equal(transcripts.filter(x => x.startsWith('step-')).length, 20);
  assert.equal(await readFile(join(target, 'src', 'app.txt'), 'utf8'), 'fixed-in-rolling-window\n');
});

async function setupWaitLoopFixture(t: TestContext, waitScriptBody: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'orca-wait-loop-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const target = join(root, 'sandbox');
  const taskWt = join(root, 'task-wt');
  await mkdir(join(repo, 'src'), { recursive: true });
  const g = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  g(repo, 'init', '-q', '--initial-branch=main');
  await writeFile(join(repo, 'src', 'app.txt'), 'v1\n');
  g(repo, 'add', '.');
  g(repo, ...gitAuthor, 'commit', '-qm', 'init');
  const sha = g(repo, 'rev-parse', 'HEAD');
  g(repo, 'worktree', 'add', '-q', '-B', 'workflow/wait', taskWt, sha);
  g(repo, 'worktree', 'add', '-q', '--detach', target, sha);

  const statePath = join(root, 'wait-state.json');
  await writeFile(statePath, JSON.stringify({ agents: [], waitTimeouts: [], entries: [] }));
  const mockOrca = join(root, 'mock-wait-orca.mjs');
  await writeFile(mockOrca, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const opt = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const s = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'));
const save = () => writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
if (args[0] === 'worktree' && args[1] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { worktree: { path: ${JSON.stringify(repo)} } } }));
} else if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: s.agents } }));
} else if (args[0] === 'agent' && args[1] === 'launch') {
  const id = 'sess-wait-' + (s.agents.length + 1);
  s.agents.push({ orcaSessionId: id, kind: 'chat', agent: opt('--agent') });
  save();
  console.log(JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', sessionId: id, handle: 'structured-agent-session-' + id } } }));
} else if (args[0] === 'agent' && args[1] === 'show') {
  console.log(JSON.stringify({ ok: true, result: { orcaSessionId: 'sess-wait-1', state: 'done' } }));
} else if (args[0] === 'agent' && args[1] === 'send') {
  writeFileSync(${JSON.stringify(join(taskWt, 'src', 'app.txt'))}, 'updated-after-wait-loop\\n');
  s.entries.push({ kind: 'message', role: 'assistant', text: 'turn ' + (s.entries.length + 1) + ': ' + ${JSON.stringify('完成。\n\n```json\n{"completed":true}\n```')} });
  save();
  console.log(JSON.stringify({ ok: true, result: { requestId: 'req-wait-1' } }));
} else if (args[0] === 'agent' && args[1] === 'wait') {
  s.waitTimeouts.push(Number(opt('--timeout') || '0'));
  save();
  ${waitScriptBody}
} else if (args[0] === 'agent' && args[1] === 'read') {
  console.log(JSON.stringify({ ok: true, result: { entries: s.entries } }));
} else {
  console.log(JSON.stringify({ ok: true, result: {} }));
}
`, { mode: 0o755 });

  const prev = {
    enabled: process.env.AGENT_WORKFLOW_ORCA,
    bin: process.env.AGENT_WORKFLOW_ORCA_BIN,
    mode: process.env.AGENT_WORKFLOW_ORCA_MODE,
  };
  process.env.AGENT_WORKFLOW_ORCA = '1';
  process.env.AGENT_WORKFLOW_ORCA_BIN = mockOrca;
  delete process.env.AGENT_WORKFLOW_ORCA_MODE;
  t.after(() => {
    if (prev.enabled === undefined) delete process.env.AGENT_WORKFLOW_ORCA; else process.env.AGENT_WORKFLOW_ORCA = prev.enabled;
    if (prev.bin === undefined) delete process.env.AGENT_WORKFLOW_ORCA_BIN; else process.env.AGENT_WORKFLOW_ORCA_BIN = prev.bin;
    if (prev.mode === undefined) delete process.env.AGENT_WORKFLOW_ORCA_MODE; else process.env.AGENT_WORKFLOW_ORCA_MODE = prev.mode;
  });

  const runDir = join(repo, '.agent-runtime', 'runs', 'run-wait');
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, 'orca-bridge.json'), JSON.stringify({
    taskWorktreePath: taskWt, taskBranch: 'workflow/wait',
  }));
  const bridge = new OrcaBridge({ repo, runId: 'run-wait', planKey: 'ORCA-WAIT-01', store: new FileStateStore(repo) });
  Object.assign(bridge as unknown as { cached: Record<string, unknown> }, {
    cached: { taskWorktreePath: taskWt, taskBranch: 'workflow/wait' },
  });
  const transcripts: string[] = [];
  const runStage = (timeoutMs: number, stage: 'develop' | 'fix' = 'develop', persistSession = true) => bridge.tryRunStageInOrcaChat({
    stage, runtimeKind: 'codex', model: 'gpt-6.2-sol', candidateSha: sha,
    approval: { designRef: 'design.md', specRevision: sha },
    targetCwd: target, allowedPaths: ['src/app.txt'], promptPayload: JSON.stringify({ stage }),
    timeoutMs, persistSession,
    task: {
      id: 'local:1', plan_key: 'ORCA-WAIT-01', title: 'Wait chunk loop', depth: 'feature',
      risks: [], depends_on: [], write_paths: ['src/app.txt'],
      acceptance: [{ id: 'AC-1', required: true, description: 'Loop wait cleanly.' }],
    },
    onTranscript: e => { if (e.text) transcripts.push(e.text); },
  });
  return { target, taskWt, statePath, runDir, transcripts, runStage, bridge, sha };
}

async function assertDevSessionCleared(f: Awaited<ReturnType<typeof setupWaitLoopFixture>>) {
  const persisted = JSON.parse(await readFile(join(f.runDir, 'orca-bridge.json'), 'utf8'));
  const { cached } = f.bridge as unknown as { cached: Record<string, unknown> };
  for (const state of [persisted, cached]) {
    assert.equal(state.devSessionId, undefined);
    assert.equal(state.devSettings, undefined);
    assert.equal(state.taskWorktreePath, f.taskWt);
  }
}

test('Orca chat loops agent wait across 600s chunks when exit code is 2 without rollback or fallback', async t => {
  const f = await setupWaitLoopFixture(t, `
    if (s.waitTimeouts.length < 3) {
      console.log(JSON.stringify({ ok: true, result: { state: 'timed_out' } }));
      process.exit(2);
    }
    console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
    process.exit(0);
  `);
  const res = await f.runStage(1_800_000);
  assert.ok(res && !res.timedOut, 'Expected wait loop to complete without timing out');
  assert.equal(res.sessionId, 'orca:sess-wait-1');
  const waitState = JSON.parse(await readFile(f.statePath, 'utf8')) as { waitTimeouts: number[] };
  assert.equal(waitState.waitTimeouts.length, 3);
  assert.ok(waitState.waitTimeouts.every(secs => secs > 0 && secs <= 600));
  assert.equal(await readFile(join(f.target, 'src', 'app.txt'), 'utf8'), 'updated-after-wait-loop\n');
  assert.ok(!f.transcripts.some(text => text.includes('fallback')));
});

test('Orca chat reports timedOut after exhausting total timeout budget without headless fallback', async t => {
  const f = await setupWaitLoopFixture(t, `
    await new Promise(resolve => setTimeout(resolve, 300));
    console.log(JSON.stringify({ ok: true, result: { state: 'timed_out' } }));
    process.exit(2);
  `);
  const res = await f.runStage(1_100);
  assert.ok(res?.timedOut === true, 'Expected timedOut receipt when budget is exhausted');
  assert.equal(res.sessionId, 'orca:sess-wait-1');
  const waitState = JSON.parse(await readFile(f.statePath, 'utf8')) as { waitTimeouts: number[] };
  assert.ok(waitState.waitTimeouts.length >= 2);
  const bridgeState = JSON.parse(await readFile(join(f.runDir, 'orca-bridge.json'), 'utf8')) as { lastFallbackReason?: string };
  assert.equal(bridgeState.lastFallbackReason, 'Orca agent turn timed out');
  assert.equal(await readFile(join(f.target, 'src', 'app.txt'), 'utf8'), 'v1\n');
  assert.equal(await readFile(join(f.taskWt, 'src', 'app.txt'), 'utf8'), 'v1\n');
  assert.ok(f.transcripts.some(text => text.includes('pausing without headless fallback')));
  assert.ok(!f.transcripts.some(text => text.includes('fallback to headless sandbox')));
  await assertDevSessionCleared(f);
});

test('Orca discards a reused development session when a fix times out', async t => {
  const f = await setupWaitLoopFixture(t, `
    if (s.entries.length === 2) process.exit(2);
    console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
  `);
  const dev = await f.runStage(10_000);
  assert.equal(dev?.sessionId, 'orca:sess-wait-1');
  const timedOut = await f.runStage(1_000, 'fix');
  assert.deepEqual(timedOut, { timedOut: true, sessionId: dev?.sessionId });
  await assertDevSessionCleared(f);
  assert.equal((await f.runStage(10_000, 'fix'))?.sessionId, 'orca:sess-wait-2');
});

for (const stage of ['develop', 'fix'] as const) {
  test(`Orca clears ${stage} session state before falling back to headless`, async t => {
    const f = await setupWaitLoopFixture(t, `
      if (s.entries.length === 1) process.exit(1);
      console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
    `);
    assert.equal(await f.runStage(10_000, stage), undefined);
    assert.ok(f.transcripts.some(text => text.includes('fallback to headless sandbox')));
    await assertDevSessionCleared(f);
    assert.equal((await f.runStage(10_000, 'fix'))?.sessionId, 'orca:sess-wait-2');
  });
}

test('Orca clears dev and QA session references when a run pauses', async t => {
  const f = await setupWaitLoopFixture(t, `
    console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
  `);
  const statePath = join(f.runDir, 'orca-bridge.json');
  const initial = JSON.parse(await readFile(statePath, 'utf8'));
  await writeFile(statePath, JSON.stringify({ ...initial, qaSessionId: 'qa-session', qaSessionCandidateSha: f.sha }));
  assert.equal((await f.runStage(10_000))?.sessionId, 'orca:sess-wait-1');
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).qaSessionId, 'qa-session');

  await f.bridge.onRunSettled({ stage: 'Paused', candidateSha: f.sha });

  await assertDevSessionCleared(f);
  const persisted = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(persisted.qaSessionId, undefined);
  assert.equal(persisted.qaSessionCandidateSha, undefined);
  assert.equal((await f.runStage(10_000, 'fix'))?.sessionId, 'orca:sess-wait-2');
});

test('Orca reuses the dev session for self-check and the first QA fix only', async t => {
  const f = await setupWaitLoopFixture(t, `
    console.log(JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }));
  `);
  assert.equal((await f.runStage(10_000))?.sessionId, 'orca:sess-wait-1');
  for (const [failure, attempt, expectedReuse, expectedSession] of [
    ['self_check', 0, true, 'orca:sess-wait-1'],
    ['product_defect', 1, true, 'orca:sess-wait-1'],
    ['test_defect', 2, false, 'orca:sess-wait-2'],
    ['product_defect', 3, false, 'orca:sess-wait-3'],
  ] as const) {
    const persistSession = shouldReuseOrcaDevSession(true, 'fix', failure, attempt);
    assert.equal(persistSession, expectedReuse);
    assert.equal((await f.runStage(10_000, 'fix', persistSession))?.sessionId, expectedSession);
  }
  assert.equal(shouldReuseOrcaDevSession(false, 'fix', 'self_check', 0), false);
  assert.equal(shouldReuseOrcaDevSession(undefined, 'fix', 'product_defect', 1), false);
  assert.equal(shouldReuseOrcaDevSession(true, 'test'), false);
  assert.equal(shouldReuseOrcaDevSession(true, 'develop'), true);
});

test('delivery passes self-check and QA repair attempt numbers to the fix action', async t => {
  const { repo } = await orcaFixture(t, { registered: false });
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  const repairAttempts: [string, number | undefined][] = [];
  const developer = { actual_runtime: 'fixture', actual_model: 'developer', actual_host: 'fixture-host' };
  const qa = { ...developer, actual_model: 'independent-qa' };
  const change = async (cwd: string, path: string, content: string) => {
    await writeFile(join(cwd, path), content + '\n');
    git(cwd, 'add', path);
    git(cwd, ...gitAuthor, 'commit', '-qm', 'Fixture candidate');
    return developer;
  };
  const state = await runDelivery({
    repo, baseSha, approval: { designRef: 'design.md', specRevision: baseSha },
    task: {
      plan_key: 'REPAIR-ATTEMPTS', depth: 'feature', risks: [], depends_on: [], write_paths: ['src/app.txt', 'tests/fixture.txt'],
      acceptance: [{ id: 'AC-1', description: 'Count QA repairs independently of self-check', required: true }],
    },
    selfCheckCommand: 'self', supplementCommands: [], expectedBuildId: 'fixture-build',
  }, {
    develop: ctx => change(ctx.cwd, 'src/app.txt', 'developed'),
    async fix(ctx, kind) {
      repairAttempts.push([kind, ctx.qaRepairAttempt]);
      if (kind === 'test_defect') {
        await mkdir(join(ctx.cwd, 'tests'));
        return change(ctx.cwd, 'tests/fixture.txt', 'repaired test fixture');
      }
      return change(ctx.cwd, 'src/app.txt', 'repaired ' + repairAttempts.length);
    },
    async check(ctx, commandId, clientRequestId) {
      return {
        candidateSha: ctx.candidateSha, clientRequestId,
        exitCode: commandId === 'self' && repairAttempts.length === 0 ? 1 : 0,
        timedOut: false, aborted: false, stdout: '', stderr: '',
      };
    },
    async inspectEnvironment(ctx) {
      return { candidateSha: git(ctx.cwd, 'rev-parse', 'HEAD'), buildId: 'fixture-build' };
    },
    async test(ctx) {
      return {
        ...qa, tested_commit: ctx.candidateSha, request_id: ctx.requestId, build_id: ctx.buildId, acceptance: [],
        ...(repairAttempts.length < 3
          ? { status: 'failed', failure_kind: repairAttempts.length === 1 ? 'product_defect' : 'test_defect' }
          : { status: 'blocked', failure_kind: 'environment' }),
      };
    },
    async mergeHead(candidateSha) { return candidateSha; },
  });

  assert.equal(state.stage, 'Paused');
  assert.equal(state.qa, 'blocked', state.reason);
  assert.deepEqual(repairAttempts, [['self_check', 0], ['product_defect', 1], ['test_defect', 2]]);
});

test('Orca receives the requested Codex effort and stops on an explicit model rejection', async t => {
  const f = await orcaFixture(t, { registered: true, chatMode: true });
  await writeFile(join(f.repo, '.workflow/project.yaml'), 'dev: { model: gpt-6.2-sol, effort: ultra }');
  await f.runCli('approve');
  const delivery = await f.runCliEnv({ AGENT_WORKFLOW_ORCA_CHAT_TEST: '1', MOCK_REJECT_EFFORT: 'ultra' },
    'run', 'delivery').catch(error => error as { stdout: string });
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'Paused');
  assert.match(state.reason!, /effort/);
  assert.doesNotMatch(state.reason!, /opaque-data/);
  const calls = (await readFile(f.logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[]);
  const launch = calls.find(a => a[0] === 'agent' && a[1] === 'launch')!;
  assert.equal(launch[launch.indexOf('--model') + 1], 'gpt-6.2-sol');
  assert.equal(launch[launch.indexOf('--effort') + 1], 'ultra');
  assert.equal(calls.filter(a => a[0] === 'agent' && a[1] === 'send').length, 0);
});
