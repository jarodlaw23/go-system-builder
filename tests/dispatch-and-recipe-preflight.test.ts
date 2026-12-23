import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { beginDelivery, deliveryRecipe, deriveDeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig, loadGitLabDispatchAuthority, loadMinFreeDiskMb } from '../dist/config/loader.js';
import { checkTestTamperingGate, checkWriteScopeGate } from '../dist/engine/gates.js';
import { assertDispatcherHost } from '../dist/engine/lease.js';
import { runDesign } from '../dist/engine/runner-design.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const backendUrl = new URL('../dist/integrations/gitlab.js', import.meta.url).href;
const gitlab = { api_base_url: 'https://dispatch.example.invalid', project_id: '17', token_env: 'PREFLIGHT_FAKE_TOKEN' };
const wrongHost = hostname() + '-other';
const role = { runtime: 'mock', model: 'fixture' };
const localConfig = { dev: role, qa: role, checks: {
  'self-check': [process.execPath, '--version'], 'fixed-e2e': [process.execPath, '--version'],
  'receipt-test': [process.execPath, '--version'],
} };
const ciTarget = { kind: 'gitlab-ci' as const, ...gitlab, ref: 'main', job_name: 'verify', artifact_paths: [],
  known_commands: ['ci-smoke', 'receipt-test'] };
const sshTarget = { kind: 'ssh' as const, binary_path: 'ssh', destination: 'qa@example.invalid',
  verify_path: '/fixture/verify', status_path: '/fixture/status', known_commands: ['ssh-smoke'] };
const task = (plan_key = 'receipt', acceptance: TaskSpec['acceptance'] = []): TaskSpec => ({
  plan_key, depth: 'feature', risks: [], depends_on: [], write_paths: ['receipt.txt'], acceptance,
});
const ac = (command: string, required = true) => ({ id: 'AC-1', description: 'Verify receipt', required, command });
const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
const directoryLayout = async (path: string) => (await readdir(path, { recursive: true, withFileTypes: true }))
  .map(entry => relative(path, join(entry.parentPath, entry.name))).sort();

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dispatch-preflight-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), home = join(root, 'home'), workflow = join(repo, '.workflow');
  const bin = join(root, 'bin');
  await mkdir(workflow, { recursive: true });
  await mkdir(home);
  await mkdir(bin);
  for (const client of ['codex', 'agy', 'claude', 'zcode']) {
    await writeFile(join(bin, client), '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = "--help" ]\n', { mode: 0o700 });
  }
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Approved design\n');
  const snapshot = async (parent?: string) => {
    await git(repo, ['add', '-A']);
    const tree = (await git(repo, ['write-tree'])).trim();
    return (await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Fixture snapshot'])).trim();
  };
  const specRevision = await snapshot();
  await git(repo, ['update-ref', 'refs/heads/main', specRevision]);
  const configPath = join(workflow, 'project.yaml'), request = join(root, 'design.json');
  const globalPath = join(root, 'empty-global.json');
  await json(globalPath, {});
  const approval = { specRevision, designRef: 'design.md' };
  const preload = join(root, 'preload.mjs'), capture = join(root, 'calls.txt');
  const gitlabFetch = `
    import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      appendFileSync(${JSON.stringify(capture)}, (init.method ?? 'GET') + ' ' + path + '\\n');
      if (path.endsWith('/issues/41')) return Response.json({
        id: 141, iid: 41, project_id: 17, state: 'opened', title: 'Receipt',
        description: 'Record the receipt', labels: ['stage:backlog'], updated_at: '2025-01-01T00:00:00Z',
      });
      if (path.endsWith('/issues')) return Response.json([]);
      throw new Error('Unexpected simulated GitLab endpoint: ' + path);
    };`;
  const run = (command: string | string[], args: string[] = [], inject = false) => {
    const result = spawnSync(process.execPath,
      [...(inject ? ['--import', preload] : []), cli, ...[command].flat(), '--project', repo, ...args], {
        encoding: 'utf8', env: { ...process.env, PATH: bin + delimiter + process.env.PATH, HOME: home,
          AGENT_WORKFLOW_ORCA: '0', PREFLIGHT_FAKE_TOKEN: 'fixture-only' },
      });
    if (result.error) throw result.error;
    return result;
  };
  const plan = (...tasks: TaskSpec[]) => json(request, { tasks, approval });
  return { root, repo, configPath, request, approval, preload, capture, gitlabFetch, run, plan, snapshot,
    opts: { projectRoot: repo, globalPath } };
}

test('automatic dispatch refuses a different authority before requests and writes, including override attempts', async t => {
  const f = await fixture(t);
  await json(f.configPath, { gitlab, dispatcher_host: wrongHost });
  const override = join(f.root, 'override.json');
  await json(override, { dispatcher_host: hostname() });
  await writeFile(f.preload, f.gitlabFetch);
  await writeFile(f.capture, '');
  const before = await directoryLayout(f.repo);
  for (const args of [['--run'], ['--run', '--drain'], ['--run', '--override', override],
    ['--run', '--drain', '--override', override]]) {
    const result = f.run(['gitlab', 'next'], args, true);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /\[AW_WRONG_DISPATCHER_HOST\] Automatic dispatch requires the configured dispatcher_host/);
    assert.equal(await readFile(f.capture, 'utf8'), '');
    assert.deepEqual(await directoryLayout(f.repo), before);
  }
  const preview = f.run(['gitlab', 'next'], [], true);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout), null);
  assert.match(await readFile(f.capture, 'utf8'), /^GET .*\/issues/m);
  assert.deepEqual(await directoryLayout(f.repo), before);

  const opts = { ...f.opts, overridePath: join(f.root, 'missing.json'),
    override: { dispatcher_host: hostname() }, planKey: 'receipt', runId: '../invalid' };
  assert.equal(await loadGitLabDispatchAuthority(opts), wrongHost);
  for (const invalid of [null, 17, '', '  ']) {
    await json(f.configPath, { gitlab, dispatcher_host: invalid });
    await assert.rejects(loadGitLabDispatchAuthority(opts), /Invalid agent-config: dispatcher_host must be a non-empty string/);
  }
  await json(f.configPath, { gitlab });
  assert.equal(await loadGitLabDispatchAuthority(opts), hostname());
  const globalPath = join(f.root, 'global.json');
  await json(globalPath, { dispatcher_host: wrongHost });
  assert.equal(await loadGitLabDispatchAuthority({ ...opts, globalPath }), wrongHost);
});

test('derivation validates ACs, uses the development target for self-check and selects an allowed remote baseline', async t => {
  const f = await fixture(t);
  await json(f.configPath, { ...localConfig, execution_targets: {
    ci: ciTarget, ssh: sshTarget, legacy: { ...ciTarget, known_commands: undefined }, empty: { kind: 'local', commands: {} },
  } });
  const { config } = await loadConfig(f.opts);
  const derive = (acceptance: TaskSpec['acceptance'] = [], skipSelfCheck = false) =>
    deriveDeliveryRecipe(config, 'receipt', { task: task('receipt', acceptance) }, undefined, { skipSelfCheck });
  assert.deepEqual(derive([ac('preflight', false)]).fixedCheckCommands, ['fixed-e2e']);
  assert.throws(() => derive([ac('missing', false)]), /\[AW_UNKNOWN_CHECK_COMMAND\].*receipt AC AC-1/);
  assert.throws(() => derive([ac('preflight')]), /\[AW_UNKNOWN_CHECK_COMMAND\].*"preflight"/);

  config.profiles.dev.execution_target = 'ssh';
  assert.equal(derive().selfCheckCommand, 'ssh-smoke');
  config.profiles.qa.execution_target = 'ci';
  assert.deepEqual(derive().fixedCheckCommands, ['ci-smoke']);
  assert.deepEqual(derive([ac('receipt-test')]).fixedCheckCommands, ['receipt-test']);
  assert.deepEqual(derive([ac('ci-smoke', false)]).fixedCheckCommands, ['receipt-test']);
  assert.throws(() => derive([ac('ci-verify')]), /\[AW_UNKNOWN_CHECK_COMMAND\].*"ci-verify"/);
  assert.throws(() => derive([ac('preflight')]), /Task receipt AC AC-1 requires a valid remote check ID/);
  assert.throws(() => derive([ac('ci-smoke', false), { ...ac('receipt-test', false), id: 'AC-2' }]),
    /\[AW_INVALID_CHECK_RECIPE\] Remote delivery requires at least one non-optional check command/);
  config.profiles.dev.execution_target = 'legacy';
  config.profiles.qa.execution_target = 'ssh';
  assert.equal(derive().selfCheckCommand, 'ci-verify');
  assert.deepEqual(derive().fixedCheckCommands, ['ssh-smoke']);
  config.profiles.qa.execution_target = 'legacy';
  assert.deepEqual(derive([ac('trusted-remote-command')]).fixedCheckCommands, ['ci-verify', 'trusted-remote-command']);
  config.profiles.dev.execution_target = 'empty';
  assert.throws(() => derive(), /\[AW_UNKNOWN_CHECK_COMMAND\].*self-check/);
  assert.deepEqual(derive([], true).fixedCheckCommands, ['ci-verify']);
  assert.throws(() => deriveDeliveryRecipe(config, 'receipt',
    { task: { ...task(), task_mode: 'test_only' } }, f.approval.specRevision), /\[AW_UNKNOWN_CHECK_COMMAND\].*self-check/);
});

test('remote known_commands cover every configured check group and follow schema limits', async t => {
  const f = await fixture(t);
  for (const [target, checks] of [
    [ciTarget, { build_checks: { 'ci-smoke': ['project'] }, parallel_checks: ['ci-smoke', 'receipt-test'],
      screenshot_checks: ['receipt-test'] }],
    [sshTarget, { build_checks: { 'ssh-smoke': ['project'] } }],
  ] as const) {
    const configure = (executionTarget: object) => json(f.configPath, {
      ...localConfig, execution_targets: { remote: executionTarget },
    });
    await configure({ ...target, ...checks });
    assert.ok((await loadConfig(f.opts)).config.execution_targets.remote);
    for (const field of Object.keys(checks)) {
      const bad = field === 'build_checks' ? { absent: ['project'] }
        : field === 'parallel_checks' ? [target.known_commands[0], 'absent'] : ['absent'];
      await configure({ ...target, ...checks, [field]: bad });
      await assert.rejects(loadConfig(f.opts), new RegExp(`unknown ${field} command absent for remote \\(not in known_commands\\)`));
      await configure({ ...target, ...checks, [field]: bad, known_commands: undefined });
      assert.ok((await loadConfig(f.opts)).config.execution_targets.remote);
    }
    for (const known_commands of [[], ['duplicate', 'duplicate'], ['preflight'], ['a/b'],
      Array.from({ length: 129 }, (_, i) => 'check-' + i)]) {
      await configure({ ...target, known_commands });
      await assert.rejects(loadConfig(f.opts), /known_commands/);
    }
  }
});

test('explicit recipe fails before probe and owner writes, enforces coverage only for starting runs and still cancels history', async t => {
  const f = await fixture(t);
  await json(f.configPath, localConfig);
  const { config, config_hash } = await loadConfig(f.opts);
  const recipe = { ...deriveDeliveryRecipe(config, 'receipt'), fixedCheckCommands: ['fixed-e2e'], supplementCommands: [] };
  const request = join(f.root, 'delivery.json');
  await json(request, { ...recipe, fixedCheckCommands: ['missing'] });
  await json(f.configPath, { ...localConfig, gitlab });
  await writeFile(f.preload, f.gitlabFetch);
  await writeFile(f.capture, '');
  const before = await directoryLayout(f.repo);
  const invalid = f.run(['run', 'delivery'], ['--request', request, '--probe-qa'], true);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /\[AW_UNKNOWN_CHECK_COMMAND\].*missing.*fixedCheckCommands/);
  assert.equal(await readFile(f.capture, 'utf8'), '');
  assert.deepEqual(await directoryLayout(f.repo), before);
  let probed = false;
  await assert.rejects(beginDelivery(f.repo, config, config_hash, { ...recipe, supplementCommands: ['preflight'] },
    { probe: async () => { probed = true; } }), /\[AW_UNKNOWN_CHECK_COMMAND\].*supplementCommands/);
  assert.equal(probed, false);

  await json(f.configPath, localConfig);
  await new LocalTaskBackend(f.repo).syncPlanByKey(f.approval, [task('receipt', [ac('receipt-test')])]);
  await assert.rejects(deliveryRecipe(f.repo, config, recipe, true),
    /\[AW_INVALID_CHECK_RECIPE\] Task receipt AC AC-1 requires command "receipt-test" which is not scheduled in the delivery recipe/);
  await deliveryRecipe(f.repo, config, { ...recipe, fixedCheckCommands: ['receipt-test'] }, true);
  await deliveryRecipe(f.repo, config, { ...recipe, fixedCheckCommands: [], supplementCommands: ['receipt-test'] }, true);
  const qaTarget = config.execution_targets[config.profiles.qa.execution_target];
  qaTarget.build_checks = { 'receipt-test': ['project'] };
  await deliveryRecipe(f.repo, config, recipe, true);

  const run = 'historic-run', store = new FileStateStore(f.repo);
  await store.writeState(run, { runId: run, stage: 'ReadyForDev', history: [], candidateSha: f.approval.specRevision,
    productFixes: 0, testFixes: 0, selfFixes: 0 });
  await store.writeArtifact(run, 'local-recipe.json', JSON.stringify({
    recipe: { ...recipe, selfCheckCommand: 'legacy-command' }, configHash: config_hash,
  }));
  await json(f.configPath, { ...localConfig, min_free_disk_mb: 1 });
  const cancelled = f.run('cancel', ['--run', run]);
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal((await store.readState<{ stage: string }>(run))?.stage, 'Cancelled');
});

test('reverify refreshes QA on the original candidate after the development command is removed', async t => {
  const f = await fixture(t);
  const plan = task('receipt', [ac('fixed-e2e')]);
  await writeFile(join(f.repo, 'receipt.txt'), 'Recorded receipt\n');
  const candidateSha = await f.snapshot(f.approval.specRevision);
  await git(f.repo, ['update-ref', 'refs/heads/main', candidateSha]);
  await new LocalTaskBackend(f.repo).syncPlanByKey(f.approval, [plan]);

  const qaScript = join(f.root, 'qa.mjs'), selfLog = join(f.root, 'self-check.txt');
  await writeFile(qaScript, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    const prompt = JSON.parse(readFileSync(0, 'utf8'));
    assert.equal(prompt.stage, 'test');
    assert.equal(readFileSync('receipt.txt', 'utf8'), 'Recorded receipt\\n');
    const proof = prompt.directives.evidence.find(entry => entry.command_id === 'fixed-e2e' && entry.exit_code === 0);
    assert.ok(proof);
    const { actual_runtime, actual_model, actual_host: runner_host } = prompt.identity;
    console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({
      request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
      status: 'passed', summary: 'Receipt verified', acceptance: [{ acceptance_id: 'AC-1', executed: true,
        status: 'passed', producer: proof.producer, evidence_ref: proof.evidence_ref, actual_runtime, actual_model, runner_host }],
    }) }));
  `);
  const settings = {
    ...localConfig, allowed_trigger_users: [userInfo().username], dev: { ...role, where: 'dev-only' },
    qa: { runtime: 'claude', model: 'fixture' }, runtimes: { claude: { kind: 'claude', node_script_path: qaScript } },
    execution_targets: { 'dev-only': { kind: 'local', commands: { 'self-check': { binary_path: process.execPath,
      args: ['-e', `require('node:fs').appendFileSync(${JSON.stringify(selfLog)}, 'self-check\\n')`],
    } } } },
  };
  await json(f.configPath, settings);
  const developer = { actual_runtime: 'manual', actual_model: 'fixture', actual_host: hostname() };
  const request = join(f.root, 'delivery.json');
  await json(request, { planKey: plan.plan_key, developProfile: 'dev', testProfile: 'qa', candidateSha,
    baseSha: f.approval.specRevision, verificationOnly: true, developer, selfCheckCommand: 'self-check',
    fixedCheckCommands: ['fixed-e2e'], supplementCommands: [] });
  const initial = f.run(['run', 'delivery'], ['--request', request]);
  assert.equal(initial.status, 0, initial.stderr || initial.stdout);
  const previous = JSON.parse(initial.stdout);
  assert.equal(previous.stage, 'AwaitingMerge');
  assert.ok(previous.history.includes('SelfChecking'));

  await json(f.configPath, { ...settings, execution_targets: { 'dev-only': { kind: 'local', commands: {} } } });
  const { config } = await loadConfig(f.opts);
  assert.throws(() => deriveDeliveryRecipe(config, plan.plan_key, { task: plan }), /\[AW_UNKNOWN_CHECK_COMMAND\].*self-check/);
  const reverify = f.run('reverify', ['--run', previous.runId]);
  assert.equal(reverify.status, 0, reverify.stderr || reverify.stdout);
  const verified = JSON.parse(reverify.stdout);
  assert.equal(verified.stage, 'AwaitingMerge');
  assert.equal(verified.qa, 'passed');
  assert.equal(verified.candidateSha, candidateSha);
  assert.notEqual(verified.requestId, previous.requestId);
  const store = new FileStateStore(f.repo);
  const telemetry = JSON.parse((await store.readArtifact(verified.runId, 'telemetry.json'))!);
  assert.deepEqual(telemetry.checks.map((check: { commandId: string }) => check.commandId), ['fixed-e2e']);
  assert.deepEqual(await store.readState(previous.runId), previous);
  assert.equal(await readFile(selfLog, 'utf8'), 'self-check\n');
});

test('doctor reports deterministic bigint disk capacity read-only, with strict runtime path and threshold handling', async t => {
  const f = await fixture(t);
  const rt = join(f.repo, '.agent-runtime');
  const runDisk = async (mode: string, config: object, status: number) => {
    await json(f.configPath, config);
    await writeFile(f.capture, '');
    await writeFile(f.preload, `
      import assert from 'node:assert/strict';
      import { appendFileSync, promises as fs } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      const runtime = ${JSON.stringify(rt)}, root = ${JSON.stringify(f.repo)}, mode = ${JSON.stringify(mode)};
      const savedLstat = fs.lstat;
      fs.lstat = async (path, ...args) => {
        if (path === runtime && mode === 'denied') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return savedLstat(path, ...args);
      };
      fs.statfs = async (path, options) => {
        assert.deepEqual(options, { bigint: true });
        const target = path === tmpdir() ? 'tmp' : path === runtime ? 'runtime' : path === root ? 'root' : 'unexpected';
        assert.notEqual(target, 'unexpected');
        appendFileSync(${JSON.stringify(f.capture)}, target + '\\n');
        if (mode === 'tmp-error' && target === 'tmp') throw Object.assign(new Error('unavailable'), { code: 'EIO' });
        return { bavail: target === 'tmp' ? 8192n : target === 'runtime' ? 4096n : 6144n, bsize: 4096n };
      };
      syncBuiltinESMExports();
    `);
    const before = await directoryLayout(f.repo);
    const result = f.run('doctor', [], true);
    assert.equal(result.status, status, result.stderr || result.stdout);
    assert.deepEqual(await directoryLayout(f.repo), before);
    const paths = (await readFile(f.capture, 'utf8')).trim().split('\n').sort();
    return { stdout: result.stdout, paths };
  };
  const root = await runDisk('ok', {}, 0);
  assert.match(root.stdout, /磁盘可用空间 · 工作区 24 MiB · 临时目录 32 MiB/);
  assert.deepEqual(root.paths, ['root', 'tmp']);
  assert.match((await runDisk('ok', { min_free_disk_mb: 25 }, 1)).stdout, /\[AW_LOW_DISK_SPACE\].*min_free_disk_mb=25 MiB/);
  const global = join(f.root, 'doctor-global.json');
  await json(f.configPath, {});
  await json(global, { min_free_disk_mb: 25 });
  const globalOnly = f.run('doctor', ['--global', global], true);
  assert.equal(globalOnly.status, 1, globalOnly.stderr);
  assert.match(globalOnly.stdout, /\[AW_LOW_DISK_SPACE\]/);
  assert.doesNotMatch((await runDisk('ok', { min_free_disk_mb: 24 }, 0)).stdout, /AW_LOW_DISK_SPACE/);
  assert.match((await runDisk('tmp-error', { min_free_disk_mb: 24 }, 1)).stdout, /\[AW_DISK_CHECK_UNAVAILABLE\].*临时目录/);
  assert.doesNotMatch((await runDisk('tmp-error', {}, 0)).stdout, /AW_DISK_CHECK_UNAVAILABLE/);

  const unavailable = async (mode: string) => {
    const result = await runDisk(mode, { min_free_disk_mb: 1 }, 1);
    assert.match(result.stdout, /工作区 不可读取 · 临时目录 32 MiB/);
    assert.match(result.stdout, /\[AW_DISK_CHECK_UNAVAILABLE\].*\.agent-runtime/);
    assert.deepEqual(result.paths, ['tmp']);
    return result.stdout;
  };
  assert.match(await unavailable('denied'), /EACCES/);
  const linkTarget = join(f.root, 'linked-runtime');
  await mkdir(linkTarget);
  await symlink(linkTarget, rt);
  await unavailable('symlink');
  assert.deepEqual(await directoryLayout(linkTarget), []);
  await rm(rt);
  await writeFile(rt, 'fixture');
  await unavailable('file');
  await rm(rt);
  await mkdir(rt);
  const runtime = await runDisk('ok', { ...localConfig, min_free_disk_mb: 16 }, 0);
  assert.deepEqual(runtime.paths, ['runtime', 'tmp']);
  assert.match(runtime.stdout, /工作区 16 MiB · 临时目录 32 MiB/);

  const first = await loadConfig(f.opts);
  await json(f.configPath, { ...localConfig, min_free_disk_mb: 1048576 });
  assert.equal(await loadMinFreeDiskMb(f.opts), 1048576);
  assert.equal((await loadConfig(f.opts)).config_hash, first.config_hash);
  await json(f.configPath, localConfig);
  assert.equal((await loadConfig(f.opts)).config_hash, first.config_hash);
  for (const min_free_disk_mb of [0, 1048577, 1.5, '16', null]) {
    await json(f.configPath, { ...localConfig, min_free_disk_mb });
    await assert.rejects(loadConfig(f.opts), /min_free_disk_mb/);
    await assert.rejects(loadMinFreeDiskMb(f.opts), /min_free_disk_mb/);
  }
});

test('static gate diagnostics retain compact reasons for every long path', async t => {
  const f = await fixture(t);
  const removed = 'tests/removed.test.ts', modified = 'tests/modified.test.ts';
  await mkdir(join(f.repo, 'tests'));
  await writeFile(join(f.repo, removed), 'assert.ok(true);\n');
  await writeFile(join(f.repo, modified), 'assert.equal(a, b);\n');
  const base = await f.snapshot();
  await rm(join(f.repo, removed));
  await writeFile(join(f.repo, modified), 'test.skip("demo", () => {});\n');
  const invalidName = 'tests/issue-234.test.ts';
  await writeFile(join(f.repo, invalidName), 'assert.ok(true);\n');
  const outside = [`outside-${'a'.repeat(205)}.txt`, `outside-${'b'.repeat(205)}.txt`];
  for (const path of outside) await writeFile(join(f.repo, path), 'fixture');
  const head = await f.snapshot();
  const checks = await checkTestTamperingGate(f.repo, base, head);
  const writes = await checkWriteScopeGate(f.repo, base, head, {
    kind: 'development', write_paths: ['tests'], forbidden_paths: [outside[0]],
  });
  assert.equal(checks.exitCode, 2);
  assert.equal(writes.exitCode, 2);
  const reasons = [...checks.reasons, ...writes.reasons];
  assert.deepEqual(new Set(reasons), new Set([
    `[AW_TEST_REDLINE] Removed or replaced existing test file: ${removed}`,
    `[AW_TEST_REDLINE] Added skip/only: ${modified}`,
    `[AW_TEST_REDLINE] Removed or changed an existing assertion: ${modified}`,
    `[AW_INVALID_TEST_FILENAME] Invalid test filename: ${invalidName}`,
    `[AW_FORBIDDEN_PATH] Touched forbidden path: ${outside[0]}`,
    `[AW_WRITE_SCOPE] Write outside development scope: ${outside[1]}`,
  ]));
  assert.ok(Buffer.byteLength(reasons.join('\n')) < 1024);
  assert.throws(() => assertDispatcherHost(wrongHost),
    /\[AW_WRONG_DISPATCHER_HOST\] Automatic dispatch requires the configured dispatcher_host/);
});

test('drain uses a fresh backend and authority each round and rechecks authority before starting a selected task', async t => {
  const f = await fixture(t);
  const initial = { ...localConfig, gitlab, dispatcher_host: hostname(), allowed_trigger_users: ['first'] };
  const changed = { ...initial, gitlab: { ...gitlab, project_id: '18' }, allowed_trigger_users: ['second'] };
  const next = { id: '1', stage: 'stage:ready-dev', task: task(), approval: f.approval, routing: {} };
  for (const change of ['backend', 'between-rounds', 'after-selection']) {
    await json(f.configPath, initial);
    await writeFile(f.capture, '');
    const config = change === 'backend' ? changed : { ...changed, dispatcher_host: wrongHost };
    await writeFile(f.preload, `
      import { appendFileSync, writeFileSync } from 'node:fs';
      import { GitLabTaskBackend } from ${JSON.stringify(backendUrl)};
      globalThis.fetch = () => { throw new Error('Unexpected HTTP request'); };
      const record = line => appendFileSync(${JSON.stringify(f.capture)}, line + '\\n');
      const switchConfig = () => writeFileSync(${JSON.stringify(f.configPath)}, ${JSON.stringify(JSON.stringify(config))});
      let selected = false;
      GitLabTaskBackend.prototype.nextBoardTask = async function () {
        record(this.config.project_id + ' ' + this.allowedActors.join(','));
        if (selected) return undefined;
        selected = true;
        if (${change === 'after-selection'}) switchConfig();
        return ${JSON.stringify(next)};
      };
      GitLabTaskBackend.prototype.withDeliveryLease = async function (recipe, runId) {
        record('start');
        switchConfig();
        return { runId, stage: 'Done', exitCode: 0 };
      };
    `);
    const result = f.run(['gitlab', 'next'], ['--run', '--drain'], true);
    const calls = await readFile(f.capture, 'utf8');
    if (change === 'backend') {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).drained, 1);
      assert.equal(calls, '17 first\nstart\n18 second\n');
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /\[AW_WRONG_DISPATCHER_HOST\]/);
      assert.equal(calls, change === 'between-rounds' ? '17 first\nstart\n' : '17 first\n');
    }
  }
});

test('approve supports bare, empty and GitLab-only config and keeps brief output stable', async t => {
  const f = await fixture(t);
  const missing = { id: 'AC-1', required: true, description: 'Unbound acceptance' };
  const input = task('receipt', [missing, { ...missing, id: 'AC-2', required: false },
    { ...missing, id: 'AC-3', evidence: 'report.json' }]);
  await f.plan(input);
  for (const config of [undefined, {}]) {
    if (config) await json(f.configPath, config);
    const result = f.run('approve', ['--request', f.request, '--brief']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(Object.keys(JSON.parse(result.stdout)).sort(), ['published', 'routes']);
    assert.equal(JSON.parse(result.stdout).published.length, 1);
  }
  const result = await runDesign(f.repo, { tasks: [input] });
  assert.equal(result.warnings?.length, 1);
  assert.match(result.warnings![0], /receipt.*AC-1.*no check command or evidence/);
  assert.equal(Object.hasOwn(await runDesign(f.repo, { tasks: [task()] }), 'warnings'), false);

  await json(f.configPath, { gitlab });
  await writeFile(f.preload, f.gitlabFetch);
  const preview = f.run('approve', ['--request', f.request, '--issue', '41', '--preview'], true);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.stderr, '');
  const body = JSON.parse(preview.stdout);
  assert.match(body.issue_digest, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(body, 'warnings'), false);
  assert.ok((await readFile(f.capture, 'utf8')).trim().split('\n').every(line => line.startsWith('GET ')));
});

test('approve exposes invalid config and validates commands against each task’s selected QA target', async t => {
  const f = await fixture(t);
  await f.plan(task());
  for (const [source, expected] of [
    ['qa: [', /Invalid YAML/],
    ['qa: broken', /Expected object for shorthand qa/],
    ['min_free_disk_mb: 0', /Invalid agent-config:/],
    ['unknown_key: true', /Invalid agent-config:/],
  ] as const) {
    await writeFile(f.configPath, source);
    const result = f.run('approve', ['--request', f.request]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  const missing = f.run('approve', ['--request', f.request, '--override', join(f.root, 'missing.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENOENT/);
  assert.ok(!(await readdir(f.repo)).includes('.agent-runtime'));

  await json(f.configPath, { ...localConfig, execution_targets: { remote: ciTarget } });
  const first = task('first', [ac('fixed-e2e')]);
  const second = (command: string) => task('second', [ac(command)]);
  await f.plan(first, second('ci-smoke'));
  const override = f.run(['role', 'set'], ['--plan-key', 'second', '--role', 'qa', '--where', 'remote']);
  assert.equal(override.status, 0, override.stderr);
  const approve = () => f.run('approve', ['--request', f.request]);
  const valid = approve();
  assert.equal(valid.status, 0, valid.stderr);
  for (const command of ['fixed-e2e', 'missing']) {
    await f.plan(first, second(command));
    const result = approve();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`\\[AW_UNKNOWN_CHECK_COMMAND\\] Task second AC AC-1 references unknown check command "${command}"`));
  }
  for (const command of ['ci-smoke', 'preflight']) {
    await f.plan(task('first', [ac(command, false)]), second('ci-smoke'));
    const result = approve();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[AW_UNKNOWN_CHECK_COMMAND\] Task first AC AC-1 references unknown check command/);
  }
});
