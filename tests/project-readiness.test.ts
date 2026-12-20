import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function snapshot(root: string) {
  const entries = (await readdir(root, { recursive: true, withFileTypes: true }))
    .map(entry => ({ path: join(entry.parentPath, entry.name), file: entry.isFile() }));
  return Promise.all(entries.sort((a, b) => a.path.localeCompare(b.path)).map(async ({ path, file }) =>
    [path, file ? await readFile(path) : null]));
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-readiness-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, '项目 主仓'), global = join(root, 'config.json'), trace = join(root, 'calls');
  const requests = join(root, 'issues.json'), preload = join(root, 'system.mjs'), agent = join(root, 'client.mjs');
  await mkdir(repo);
  const env = { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    READINESS_FIXTURE_TOKEN: 'offline-fixture-value' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const init = async () => {
    git('init', '-q', '-b', 'main');
    await writeFile(join(repo, 'design.md'), '# Approved fixture design\n');
    git('add', 'design.md');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=' + env.GIT_CONFIG_GLOBAL, 'commit', '-qm', 'Fixture baseline');
    return git('rev-parse', 'HEAD');
  };
  const config = {
    dev: { runtime: 'builder', model: 'builder' }, qa: { runtime: 'reviewer', model: 'reviewer' },
    fix: { runtime: 'repair', model: 'repair' }, auto_fix: false,
    runtimes: {
      builder: { kind: 'claude', node_script_path: agent, probe_args: ['--version'] },
      reviewer: { kind: 'claude', node_script_path: agent },
      repair: { kind: 'claude', binary_path: join(root, 'missing-repair') },
      spare: { kind: 'claude', binary_path: join(root, 'missing-spare') },
      mock: { kind: 'mock' },
    },
    allowed_trigger_users: [userInfo().username], dispatcher_host: hostname(),
    checks: { 'fixed-e2e': [process.execPath, '--version'] },
    gitlab: { api_base_url: 'https://gitlab.example.invalid/api/v4', project_id: 1, token_env: 'READINESS_FIXTURE_TOKEN' },
  };
  await writeFile(global, JSON.stringify(config));
  await writeFile(requests, '[]');

  // Substitute only process, filesystem and network boundaries in the CLI subprocess.
  await writeFile(preload, `
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
const mode = process.env.READINESS_FIXTURE_MODE;
const log = item => appendFileSync(${JSON.stringify(trace)}, item + '\\n');
let firstFinished = false;
const exec = promisify(cp.execFile);
cp.execFile = Object.assign(cp.execFile.bind(cp), { [promisify.custom]: async (file, args, options) => {
  if (file === 'git') {
    if (args.includes('push') || args.includes('fetch')) throw new Error('Unexpected Git network call');
    if (mode === 'no-git') throw Object.assign(new Error('missing Git'), { code: 'ENOENT' });
    if (args.includes('worktree') && args.includes('list')) {
      log('git:list');
      if (mode === 'no-option' || (mode === 'next-round' && firstFinished)) {
        log('git:unsupported');
        throw Object.assign(new Error('unsupported option'), { code: 129, stderr: Buffer.from('offline-fixture-value') });
      }
    }
  }
  return exec(file, args, options);
}});
const spawn = cp.spawn;
cp.spawn = (file, args, options) => {
  if (/^(?:codex|agy|claude|zcode)(?:\\.exe)?$/.test(file)) {
    return spawn(${JSON.stringify(join(root, 'missing-sample-tool'))}, args, options);
  }
  return spawn(file, args, options);
};
const lstat = fs.lstat;
fs.lstat = (path, ...options) => {
  if (mode === 'marker-denied' && path === ${JSON.stringify(join(repo, '.git'))}) {
    return Promise.reject(Object.assign(new Error('marker access denied'), { code: 'EACCES' }));
  }
  return lstat(path, ...options);
};
syncBuiltinESMExports();
const issues = JSON.parse(readFileSync(${JSON.stringify(requests)}, 'utf8'));
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  const prefix = '/api/v4/projects/1/';
  if (url.hostname !== 'gitlab.example.invalid' || !url.pathname.startsWith(prefix)) throw new Error('Unexpected remote target');
  const path = url.pathname.slice(prefix.length), method = init?.method ?? 'GET';
  log(method + ' ' + path);
  const body = init?.body && JSON.parse(init.body);
  if (path === 'issues' && method === 'GET') return Response.json(issues);
  const match = /^issues\\/(\\d+)(\\/notes)?$/.exec(path);
  const issue = issues.find(row => row.iid === Number(match?.[1]));
  if (issue && match[2] && method === 'POST') return Response.json({ id: 1 });
  if (issue && !match[2] && method === 'GET') return Response.json(issue);
  if (issue && !match[2] && method === 'PUT') {
    if (body.description !== undefined) issue.description = body.description;
    const removed = (body.remove_labels ?? '').split(',');
    const added = (body.add_labels ?? '').split(',').filter(Boolean);
    issue.labels = [...new Set([...issue.labels.filter(label => !removed.includes(label)), ...added])];
    if (added.includes('stage:ready-merge')) {
      firstFinished = true;
      log('first:ready-merge');
    }
    return Response.json(issue);
  }
  throw new Error('Unexpected fixture request ' + method + ' ' + path);
};
`);
  await writeFile(agent, `
import { appendFileSync, readFileSync } from 'node:fs';
const log = item => appendFileSync(${JSON.stringify(trace)}, item + '\\n');
if (process.argv.includes('--help') || process.argv.includes('--version')) {
  log('client:' + process.argv.at(-1));
  console.log('offline fixture client');
  process.exit(0);
}
const prompt = readFileSync(0, 'utf8');
let result;
if (prompt.startsWith('{')) {
  const request = JSON.parse(prompt);
  if (request.stage !== 'test') throw new Error('Unexpected edit');
  log('client:review:' + request.task.plan_key);
  const proof = request.directives.evidence.find(entry => entry.command_id === 'fixed-e2e');
  if (proof?.producer !== 'ci_fixed' || proof.exit_code !== 0) throw new Error('Missing passing fixed-check receipt');
  const { actual_host, actual_runtime, actual_model } = request.identity;
  result = { request_id: request.request_id, tested_commit: request.candidate_sha, build_id: request.directives.build_id,
    status: 'passed', summary: '合成本地检查通过', actual_host, actual_runtime, actual_model, acceptance: [{
      acceptance_id: 'AC-CHECK', executed: true, status: 'passed', producer: proof.producer,
      runner_host: actual_host, actual_runtime, actual_model, evidence_ref: proof.evidence_ref,
    }] };
} else {
  log('client:probe');
  const model = process.argv[process.argv.indexOf('--model') + 1];
  result = { value: model === 'wrong' ? 'wrong-value'
    : prompt.startsWith('Read only') ? readFileSync('probe.txt', 'utf8') : prompt.match(/contents: ([a-f0-9-]{36})/)[1] };
}
console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(result) }));
`);
  const run = (mode: string, args: string[], cwd = repo, configured = true) => {
    const project = cwd ? ['--project', cwd] : [];
    const result = spawnSync(process.execPath, ['--import', preload, cli, ...args, ...project,
      ...(configured ? ['--global', global] : [])], { cwd: cwd || repo, env: { ...env, READINESS_FIXTURE_MODE: mode },
      encoding: 'utf8', timeout: 30_000 });
    assert.ifError(result.error);
    return result;
  };
  const calls = async () => (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean);
  const clear = () => writeFile(trace, '');
  await clear();
  const issue = (iid: number, spec: string) => ({
    iid, title: 'Fixture verification', labels: ['stage:ready-test'], state: 'opened', author: { username: userInfo().username },
    description: '<!-- workflow-handoff:start -->\n' + JSON.stringify({
      plan_key: 'verify-' + iid, task_mode: 'test_only', depth: 'feature', risks: [], depends_on: [], write_paths: [],
      acceptance: [{ id: 'AC-CHECK', required: true, description: 'Check the candidate.', command: 'fixed-e2e' }],
      design_ref: 'design.md', spec_revision: spec, base_sha: spec, candidate_sha: spec,
    }) + '\n<!-- workflow-handoff:end -->',
  });
  return { root, repo, global, config, git, init, run, clear, calls, issue, requests };
}

test('doctor preserves ordinary directory diagnostics and gates enabled clients in Git projects', async t => {
  const h = await fixture(t);
  const diagnose = () => h.run('', ['doctor']);
  for (const cwd of ['', h.repo]) {
    const tools = h.run('no-git', ['doctor'], cwd, false);
    assert.equal(tools.status, 0, tools.stderr);
    assert.match(tools.stdout, /交付条件未验证/);
    if (cwd) assert.match(tools.stdout, /样例的工具清单/);
    assert.match(tools.stdout, /fixture/);
  }
  const plain = diagnose();
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /交付条件未验证/);
  await h.init();
  const baseline = await snapshot(h.repo);
  const ready = diagnose();
  assert.equal(ready.status, 0, ready.stdout + ready.stderr);
  assert.match(ready.stdout, /Git 工作树只读检查通过，创建权限未验证/);
  assert.match(ready.stdout, /spare: unavailable/);
  assert.match(ready.stdout, /repair: unavailable/);
  assert.match(ready.stdout, /自动返修已关闭/);
  assert.equal(h.run('', ['doctor'], h.repo, false).status, 0);
  await writeFile(h.global, JSON.stringify({ ...h.config, auto_fix: true }));
  assert.equal(diagnose().status, 1);
  await writeFile(h.global, JSON.stringify({ ...h.config, dev: { runtime: 'spare', model: 'builder' } }));
  const unavailable = diagnose();
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.stdout, /spare: unavailable .*当前启用角色需要/);
  const remote = h.run('', ['doctor', '--check-remote']);
  assert.equal(remote.status, 1);
  await writeFile(h.global, JSON.stringify({ ...h.config, dev: { runtime: 'mock', model: 'builder' } }));
  const mocked = diagnose();
  assert.equal(mocked.status, 0);
  assert.match(mocked.stdout, /当前角色使用模拟通道，真实交付能力未验证/);
  assert.ok((await h.calls()).every(call => call.startsWith('git:') || call.startsWith('client:--')));
  assert.deepEqual(await snapshot(h.repo), baseline);
});

test('doctor checks Git, the explicit QA probe and remote access in order and stops on failure', async t => {
  const h = await fixture(t);
  await h.init();
  const probe = (mode: string) => h.run(mode, ['doctor', '--probe-qa', '--check-remote']);
  for (const [mode, diagnostic, expectedCalls] of [
    ['no-git', /Git executable not found/, []],
    ['no-option', /worktree list --porcelain -z/, ['git:list', 'git:unsupported']],
    ['marker-denied', /Cannot inspect the project .git marker/, []],
  ] as const) {
    await h.clear();
    const rejected = probe(mode);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, diagnostic);
    assert.doesNotMatch(rejected.stderr, /offline-fixture-value/);
    assert.deepEqual(await h.calls(), expectedCalls);
  }
  await h.clear();
  const accepted = probe('');
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.match(accepted.stdout, /QA probe: OK/);
  assert.deepEqual(await h.calls(), ['git:list', 'client:probe', 'GET issues']);
  await writeFile(h.global, JSON.stringify({ ...h.config, qa: { runtime: 'reviewer', model: 'wrong' } }));
  await h.clear();
  assert.equal(probe('').status, 1);
  assert.deepEqual(await h.calls(), ['git:list', 'client:probe']);

  const linked = join(h.root, '另一个 检出');
  h.git('worktree', 'add', '--detach', linked);
  await h.clear();
  const nonMain = h.run('', ['doctor', '--probe-qa', '--check-remote'], linked);
  assert.equal(nonMain.status, 1);
  assert.match(nonMain.stderr, /cannot verify the main checkout root/);
  assert.deepEqual(await h.calls(), []);
});

test('execution preflight fences the first backend reads, claims and leases and preserves saved runs', async t => {
  const h = await fixture(t);
  const sha = await h.init();
  await writeFile(h.requests, JSON.stringify([h.issue(1, sha)]));
  const request = join(h.root, 'request.json');
  await writeFile(request, JSON.stringify({
    project: h.repo, issue: '1', request_id: 'qa-request', candidate_sha: sha, spec_revision: sha, profile: 'qa',
  }));
  const run = join(h.repo, '.agent-runtime', 'runs', 'retained');
  await mkdir(run, { recursive: true });
  await writeFile(join(run, 'state.json'), JSON.stringify({ stage: 'Paused', candidateSha: sha }));
  await writeFile(join(run, 'events.jsonl'), '{"stage":"Paused"}\n');
  await writeFile(join(run, 'local-recipe.json'), JSON.stringify({ recipe: { planKey: 'verify-1' } }));
  await writeFile(join(run, 'result.json'), JSON.stringify({ status: 'blocked', tested_commit: sha }));
  const before = await snapshot(h.repo);
  for (const args of [
    ['run', 'delivery', '--plan-key', 'verify-1', '--probe-qa'],
    ['gitlab', 'next', '--run'],
    ['gitlab', 'next', '--run', '--drain'],
    ['dispatch', '--once', '--plan-key', 'verify-1', '--probe-qa'],
    ['run', 'test', '--plan-key', 'verify-1', '--request', request],
    ['reverify', '--run', 'retained', '--probe-qa'],
    ['resume', '--run', 'retained'],
    ['submit', '--run', 'retained', '--commit', sha],
  ]) {
    await h.clear();
    const rejected = h.run('no-option', args);
    assert.equal(rejected.status, 1, args.join(' '));
    assert.match(rejected.stderr, /Git worktree preflight failed/, args.join(' '));
    assert.deepEqual(await h.calls(), ['git:list', 'git:unsupported'], args.join(' '));
    assert.deepEqual(await snapshot(h.repo), before, args.join(' '));
  }
  await h.clear();
  const missingArg = h.run('no-option', ['submit', '--run', 'retained']);
  assert.equal(missingArg.status, 1);
  assert.match(missingArg.stderr, /Submit requires a new --commit SHA/);
  const status = h.run('no-option', ['status', '--run', 'retained']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).candidateSha, sha);
  const logs = h.run('no-option', ['logs', '--run', 'retained'], h.repo, false);
  assert.equal(logs.status, 0, logs.stderr);
  assert.deepEqual(await h.calls(), []);
  assert.deepEqual(await snapshot(h.repo), before);
  const next = h.run('no-option', ['gitlab', 'next']);
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(JSON.parse(next.stdout).task.plan_key, 'verify-1');
  assert.deepEqual(await h.calls(), ['GET issues']);
  assert.ok((await readdir(join(h.repo, '.agent-runtime', 'runs'))).some(name => name.startsWith('gitlab-approval-')));
});

test('drain checks capability before selecting its second task and retains the first run evidence', async t => {
  const h = await fixture(t);
  const sha = await h.init();
  await writeFile(h.requests, JSON.stringify([h.issue(1, sha), h.issue(2, sha)]));
  const drained = h.run('next-round', ['gitlab', 'next', '--run', '--drain', '--max-tasks', '2']);
  assert.equal(drained.status, 1, drained.stdout + drained.stderr);
  assert.match(drained.stderr, /Git worktree preflight failed/, drained.stdout + drained.stderr);
  const calls = await h.calls();
  const firstFinished = calls.indexOf('first:ready-merge');
  assert.ok(firstFinished > 0);
  assert.deepEqual(calls.filter(call => call.startsWith('client:')), ['client:review:verify-1']);
  assert.ok(!calls.slice(firstFinished).includes('GET issues'), calls.join('\n'));
  assert.deepEqual(calls.slice(-2), ['git:list', 'git:unsupported']);
  const runs = join(h.repo, '.agent-runtime', 'runs');
  const ids = await readdir(runs);
  assert.equal(ids.filter(id => id.startsWith('gitlab-approval-')).length, 1);
  const completed = ids.filter(id => !id.startsWith('gitlab-'));
  assert.equal(completed.length, 1);
  const runDir = join(runs, completed[0]!);
  const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8'));
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.passedQaSha, sha);
  const result = JSON.parse(await readFile(join(runDir, 'result.json'), 'utf8'));
  assert.equal(result.status, 'passed');
  assert.equal(result.tested_commit, sha);
  const { producer, evidence_ref: evidenceRef } = result.acceptance[0];
  assert.equal(producer, 'ci_fixed');
  assert.match(evidenceRef, /^fixed-/);
  const seal = JSON.parse(await readFile(join(runDir, 'result-seal.json'), 'utf8'));
  assert.equal(seal.requestId, result.request_id);
  assert.equal(seal.proofs[evidenceRef].producer, producer);
  const receipt = JSON.parse(await readFile(join(runDir, evidenceRef), 'utf8'));
  assert.equal(receipt.request_id, result.request_id);
  assert.equal(receipt.candidateSha, sha);
  assert.equal(receipt.command_id, 'fixed-e2e');
  assert.equal(receipt.exit_code, 0);
});
