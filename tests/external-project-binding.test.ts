import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const version = 'fw-v0.5.10';
const fakeKey = 'local-fixture-value-123';
const projectYaml = `# Preserve this comment
dev:
  model: project-dev # Team default
  effort: default
checks:
  test: [node, --version]
keep_skills: [acceptance-and-handoff]
`;

async function snapshot(root: string): Promise<unknown> {
  const entries = [];
  for (const name of (await readdir(root)).sort()) {
    const path = join(root, name), stat = await lstat(path);
    entries.push([name, stat.mode, stat.mtimeMs,
      stat.isDirectory() ? await snapshot(path) : stat.isSymbolicLink() ? await readlink(path) :
        createHash('sha256').update(await readFile(path)).digest('hex')]);
  }
  return entries;
}

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'external-project-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home'), repo = join(base, '中文 项目');
  const globalPath = join(home, '.config/agent-workflow/config.yaml');
  const projects = join(dirname(globalPath), 'projects'), from = join(base, 'project.yaml');
  const binaries = join(base, 'fixture-bin');
  await Promise.all([mkdir(home), mkdir(binaries)]);
  const gitCandidates = (process.env.PATH ?? '').split(delimiter).filter(Boolean).map(path => join(path, 'git'));
  const gitPaths = await Promise.all(gitCandidates.map(async path => await access(path, constants.X_OK).then(() => path, () => undefined)));
  const gitPath = gitPaths.find(Boolean);
  assert.ok(gitPath, 'Git is required for the local fixture');
  await symlink(await realpath(gitPath), join(binaries, 'git'));
  await symlink(process.execPath, join(binaries, 'node'));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), AGENT_WORKFLOW_ORCA: '0',
    PATH: binaries, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', FIXTURE_ACCESS_TOKEN: fakeKey };
  function run(args: string[], expected = 0, extraEnv: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: base, env: { ...env, ...extraEnv }, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, expected, `${args.slice(0, 2).join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result;
  }
  function git(root: string, ...args: string[]) {
    const result = spawnSync('git', ['-c', 'user.name=Local fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', ...args], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  async function createRepo(path: string, message = 'Fixture root') {
    await mkdir(path, { recursive: true });
    git(path, 'init', '-q', '-b', 'main');
    git(path, 'commit', '--allow-empty', '-qm', message);
  }
  await createRepo(repo);
  run(['setup', '--dev', 'mock:global-dev', '--qa', 'mock:global-qa']);
  await writeFile(from, projectYaml);
  const selected = (args: string[], expected = 0, root = repo) => run([...args, '--project', root, '--global', globalPath], expected);
  const show = (root = repo) => JSON.parse(selected(['project', 'show', '--json'], 0, root).stdout);
  const list = () => JSON.parse(run(['project', 'list', '--global', globalPath, '--json']).stdout);
  const bind = (...args: string[]) => JSON.parse(selected(['project', 'bind', '--json', ...args]).stdout);
  const entry = join(projects, createHash('sha256').update(repo).digest('hex'));
  return { base, home, repo, globalPath, projects, entry, from, run, selected, show, list, bind, git, createRepo };
}

test('binding and role default previews are read-only, and apply only changes the private registry', async t => {
  const f = await fixture(t);
  const global = await readFile(f.globalPath, 'utf8');
  const inherited = global.replace('model: global-dev\n', 'model: global-dev\n    effort: high\n');
  assert.notEqual(inherited, global);
  await writeFile(f.globalPath, inherited);
  f.git(f.repo, 'remote', 'add', 'http.fixture', 'https://sample-user:sample-http-pass@example.invalid/group/repo?ticket=sample-query');
  f.git(f.repo, 'remote', 'add', 'scp.fixture', 'sample-user:sample/scp-pass@example.invalid:group/repo');
  const beforeProject = await snapshot(f.repo), beforePrivate = await snapshot(f.home);
  assert.equal(f.run(['--version']).stdout.trim(), version);
  assert.deepEqual(f.list(), []);
  assert.equal(f.show().projectConfigSource.kind, 'none');
  assert.equal(f.bind('--from', f.from).applied, false);
  assert.equal(JSON.parse(f.selected(['role', 'show', '--json']).stdout).roles.dev.requestedEffort, 'high');
  assert.deepEqual(await snapshot(f.home), beforePrivate);
  assert.deepEqual(await snapshot(f.repo), beforeProject);

  const result = f.bind('--from', f.from, '--apply');
  assert.equal(result.applied, true);
  assert.deepEqual(result.identity.root_commits, [f.git(f.repo, 'rev-parse', 'HEAD')]);
  assert.deepEqual(result.identity.remotes, [
    { name: 'http.fixture', url: 'https://example.invalid/group/repo' },
    { name: 'scp.fixture', url: 'example.invalid:group/repo' },
  ]);
  for (const path of [f.projects, f.entry, join(f.projects, '.locks')]) {
    if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o700);
  }
  for (const file of ['binding.json', 'project.yaml']) {
    const path = join(f.entry, file);
    if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(path, 'utf8'), /sample-user|sample-http-pass|sample\/scp-pass|sample-query|local-fixture-value/);
  }
  assert.equal(await readFile(join(f.entry, 'project.yaml'), 'utf8'), projectYaml);
  assert.equal(f.list()[0].status, 'valid');
  assert.equal(f.show().projectConfigSource.kind, 'external');
  assert.match(f.run(['init', f.repo, '--minimal'], 1).stderr, /already uses an external binding/);
  assert.match(f.selected(['doctor']).stdout, /仓外绑定.*external/);
  const role = () => JSON.parse(f.selected(['role', 'show', '--json']).stdout);
  assert.equal(role().projectConfigSource.kind, 'external');
  assert.equal(role().roles.dev.requestedEffort, null);
  assert.equal(role().roles.dev.source.model, 'external-project');
  const privateBound = await snapshot(f.home);
  const roleDefault = ['role', 'default', '--role', 'dev', '--model', 'new-dev', '--effort', 'default', '--json'];
  assert.equal(JSON.parse(f.selected(roleDefault).stdout).roles.dev.model, 'new-dev');
  assert.equal(role().roles.dev.model, 'project-dev');
  assert.deepEqual(await snapshot(f.home), privateBound);
  assert.equal(JSON.parse(f.selected([...roleDefault, '--apply']).stdout).applied, true);
  assert.equal(role().roles.dev.model, 'new-dev');
  assert.match(await readFile(join(f.entry, 'project.yaml'), 'utf8'), /# Preserve this comment[\s\S]*new-dev # Team default/);
  assert.deepEqual(await readdir(join(f.projects, '.locks')), []);
  assert.deepEqual(await snapshot(f.repo), beforeProject);

  const privateUpdated = await snapshot(f.home);
  f.selected(['project', 'unbind']);
  assert.deepEqual(await snapshot(f.home), privateUpdated);
  f.selected(['project', 'unbind', '--apply']);
  assert.deepEqual(f.list(), []);
  assert.equal(f.show().projectConfigSource.kind, 'none');
  assert.deepEqual(await snapshot(f.repo), beforeProject);

  f.bind('--from', f.from, '--apply');
  f.selected(['role', 'set', '--plan-key', 'fixture-task', '--role', 'dev', '--model', 'task-dev']);
  const overridden = JSON.parse(f.selected(['role', 'show', '--plan-key', 'fixture-task', '--json']).stdout);
  assert.equal(overridden.roles.dev.model, 'task-dev');
  assert.equal(overridden.overrideSource, 'task');
  assert.equal(overridden.projectConfigSource.kind, 'external');
  const explicit = join(f.base, 'override.yaml');
  await writeFile(explicit, 'dev: { model: explicit-dev }\n');
  assert.equal(JSON.parse(f.selected(['role', 'show', '--plan-key', 'fixture-task', '--override', explicit, '--json']).stdout)
    .roles.dev.model, 'explicit-dev');

  const skill = join(f.repo, '.claude/skills/acceptance-and-handoff');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '# Fixture legacy skill\n');
  const beforeMigrate = await snapshot(f.repo);
  assert.match(f.selected(['migrate', '--cleanup-legacy', '--dry-run']).stdout,
    /acceptance-and-handoff\/ — agent-workflow 现役\/受管白名单/);
  assert.deepEqual(await snapshot(f.repo), beforeMigrate);
});

test('identity changes, conflicts and invalid targets fail closed and stale entries can be unbound', async t => {
  const f = await fixture(t);
  assert.match(f.run(['project', 'bind'], 1).stderr, /requires --project/);
  assert.match(f.run(['project', 'unbind'], 1).stderr, /requires --project/);
  assert.match(f.run(['project', 'bind', '--project', f.repo, '--global', join(f.repo, 'private/config.yaml')], 1).stderr,
    /must not contain each other/);
  const nested = join(f.projects, 'nested');
  assert.match(f.run(['project', 'bind', '--project', nested, '--global', f.globalPath], 1).stderr, /must not contain each other/);
  const sibling = join(f.base, 'sibling', basename(f.repo));
  await f.createRepo(sibling);
  f.git(f.repo, 'remote', 'add', 'origin', 'https://example.invalid/initial');
  f.bind('--from', f.from, '--apply');
  assert.equal(f.show(sibling).projectConfigSource.kind, 'none');
  assert.match(f.selected(['project', 'bind'], 1).stderr, /already externally bound/);
  const bindingPath = join(f.entry, 'binding.json');
  const binding = await readFile(bindingPath, 'utf8');
  await writeFile(bindingPath, JSON.stringify({ ...JSON.parse(binding), canonical_root: sibling }));
  assert.match(f.selected(['project', 'bind', '--force'], 1).stderr, /identity mismatch/);
  await writeFile(bindingPath, binding);
  const linked = join(f.base, 'linked checkout');
  f.git(f.repo, 'worktree', 'add', '--detach', linked);
  assert.match(f.selected(['project', 'bind'], 1, linked).stderr, /main checkout/);

  f.git(f.repo, 'remote', 'set-url', 'origin', 'https://reader:hidden-value@example.invalid/changed?ticket=hidden-query');
  for (const args of [['project', 'show'], ['doctor'], ['role', 'show'], ['migrate', '--cleanup-legacy', '--dry-run']]) {
    const result = f.selected(args, 1);
    assert.match(result.stderr, /External project binding identity mismatch/);
    assert.doesNotMatch(result.stderr, /hidden-value|hidden-query/);
  }
  assert.equal(f.list()[0].status, 'identity_mismatch');
  assert.equal(f.bind('--force', '--apply').identity.remotes[0].url, 'https://example.invalid/changed');
  assert.equal(await readFile(join(f.entry, 'project.yaml'), 'utf8'), projectYaml);
  await writeFile(f.from, '# Replacement\n{}\n');
  f.bind('--force', '--from', f.from, '--apply');
  assert.equal(await readFile(join(f.entry, 'project.yaml'), 'utf8'), '# Replacement\n{}\n');

  await mkdir(join(f.repo, '.workflow'));
  await writeFile(join(f.repo, '.workflow/agents.yaml'), '{}\n');
  assert.match(f.selected(['doctor'], 1).stderr, /Conflicting project configuration/);
  assert.match(f.selected(['project', 'bind', '--force'], 1).stderr, /Conflicting project configuration/);
  assert.equal(f.list()[0].status, 'in_repo_conflict');
  await rename(join(f.repo, '.workflow/agents.yaml'), join(f.repo, '.workflow/custom.yaml'));
  assert.match(f.selected(['project', 'show'], 1).stderr, /Conflicting project configuration/);
  f.selected(['project', 'unbind', '--apply']);
  await rm(join(f.repo, '.workflow'), { recursive: true });
  f.bind('--apply');

  const moved = join(f.base, 'moved');
  await rename(f.repo, moved);
  assert.equal(f.show(moved).projectConfigSource.kind, 'none');
  assert.equal(f.list()[0].status, 'missing_directory');
  await mkdir(f.repo);
  assert.match(f.selected(['project', 'show'], 1).stderr, /identity mismatch/);
  f.git(f.repo, 'init', '-q', '-b', 'main');
  assert.match(f.selected(['project', 'show'], 1).stderr, /identity mismatch/);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'Different root');
  assert.match(f.selected(['project', 'show'], 1).stderr, /identity mismatch/);
  await rm(f.repo, { recursive: true });
  const dangling = join(f.base, 'alias of removed checkout');
  await symlink(f.repo, dangling, 'dir');
  f.selected(['project', 'unbind', '--apply'], 0, dangling);
  assert.deepEqual(f.list(), []);
});

test('private files reject unsafe modes, links, partial records and credentials, and dead leases are recovered', async t => {
  const f = await fixture(t);
  const beforeHome = await snapshot(f.home);
  for (const raw of [`# ${fakeKey}\n{}\n`, '# https://name:secret@example.invalid/\n{}\n',
    '# https://example.invalid/?key=value\n{}\n', '# name:opaque-value@example.invalid:path\n{}\n']) {
    await writeFile(f.from, raw);
    assert.match(f.selected(['project', 'bind', '--from', f.from, '--apply'], 1).stderr, /credentials or sensitive/);
  }
  assert.deepEqual(await snapshot(f.home), beforeHome);
  const envRef = 'gitlab: { api_base_url: https://example.invalid/api/v4, project_id: example/demo, token_env: FIXTURE_ACCESS_TOKEN }\n';
  await writeFile(f.from, envRef);
  const alias = join(f.base, 'settings alias');
  await symlink(dirname(f.globalPath), alias, 'dir');
  f.run(['project', 'bind', '--project', f.repo, '--global', join(alias, 'config.yaml'), '--from', f.from, '--apply']);
  assert.equal(await readFile(join(f.entry, 'project.yaml'), 'utf8'), envRef);
  const lock = join(f.projects, '.locks', basename(f.entry)), token = randomUUID();
  await mkdir(lock, { mode: 0o700 });
  const owner = join(lock, `owner-${token}.json`);
  const exited = spawnSync(process.execPath, ['-e', ''], { env: process.env });
  assert.equal(exited.status, 0);
  await writeFile(owner, JSON.stringify({ host: hostname(), pid: process.pid, fencing_token: token }), { mode: 0o600 });
  assert.match(f.selected(['project', 'bind', '--force', '--apply'], 1).stderr, /lease is already held/);
  await writeFile(owner, JSON.stringify({ host: hostname(), pid: exited.pid, fencing_token: token }));
  f.bind('--force', '--apply');
  assert.deepEqual(await readdir(join(f.projects, '.locks')), []);

  const yaml = join(f.entry, 'project.yaml'), backup = join(f.base, 'configuration backup');
  if (process.platform !== 'win32') {
    await chmod(yaml, 0o644);
    assert.match(f.selected(['project', 'show'], 1).stderr, /Unsafe project configuration file/);
    await chmod(yaml, 0o600);
    await chmod(f.projects, 0o755);
    assert.match(f.run(['project', 'list'], 1).stderr, /Unsafe private project registry directory/);
    await chmod(f.projects, 0o700);
  }
  await rename(yaml, backup);
  assert.match(f.selected(['project', 'show'], 1).stderr, /Incomplete external project binding/);
  await link(backup, yaml);
  assert.match(f.selected(['project', 'show'], 1).stderr, /Unsafe project configuration file/);
  await rm(yaml);
  await symlink(backup, yaml);
  assert.match(f.selected(['project', 'show'], 1).stderr, /Unsafe project configuration file/);
  await rm(yaml);
  await rename(backup, yaml);
  await writeFile(yaml, '#'.repeat(65537));
  assert.match(f.selected(['project', 'show'], 1).stderr, /65536 bytes/);
  await writeFile(yaml, envRef);
  await symlink(f.entry, join(f.projects, '.staging-unexpected'), 'dir');
  assert.match(f.run(['project', 'list'], 1).stderr, /Unsafe private project registry directory/);
});

test('unbound config does not invoke Git and project sources and Bot state are reported read-only', async t => {
  const f = await fixture(t);
  const empty = f.show();
  assert.deepEqual(empty.managedAssets.counts, { 'framework-only': 36, 'in-repo-synced': 0, 'in-repo-drifted': 0 });
  assert.equal(empty.frameworkVersion, version);
  const bin = join(f.base, 'no-git');
  await mkdir(bin);
  const gitMarker = join(bin, 'called');
  await writeFile(join(bin, 'git'), '#!/bin/sh\n: > "$GIT_CALL_MARKER"\nexit 1\n', { mode: 0o700 });
  f.run(['role', 'show', '--project', f.repo, '--global', f.globalPath], 0, { PATH: bin, GIT_CALL_MARKER: gitMarker });
  await assert.rejects(lstat(gitMarker), { code: 'ENOENT' });

  f.run(['init', f.repo, '--minimal']);
  assert.equal(f.show().projectConfigSource.kind, 'in-repo');
  assert.equal(f.show().managedAssets.counts['in-repo-synced'], 36);
  await writeFile(join(f.repo, '.agents/skills/project-orchestrator/SKILL.md'), '# Custom skill\n');
  await writeFile(join(f.repo, 'AGENTS.md'), '# Business instructions\n');
  await rm(join(f.repo, 'CLAUDE.md'));
  await symlink('AGENTS.md', join(f.repo, 'CLAUDE.md'));
  const bot = join(f.home, '.orca/bots/fixture/SOUL.md');
  const inspectBot = (expected = 0, name = 'fixture') =>
    JSON.parse(f.selected(['project', 'show', '--orca-bot', name, '--json'], expected).stdout);
  assert.equal(inspectBot().orcaBot.status, 'missing');
  assert.match(f.selected(['project', 'show', '--orca-bot', '../fixture'], 1).stderr, /Invalid Orca bot name/);
  f.run(['setup', '--orca-bot', 'fixture']);
  const current = await readFile(bot, 'utf8');
  const beforeRepo = await snapshot(f.repo), beforeHome = await snapshot(f.home);
  const report = inspectBot();
  assert.equal(report.orcaBot.status, 'current');
  assert.equal(report.managedAssets.counts['in-repo-synced'], 35);
  assert.equal(report.managedAssets.counts['in-repo-drifted'], 1);
  assert.deepEqual(report.businessEntries.slice(0, 2), [
    { path: 'AGENTS.md', status: 'preserved' }, { path: 'CLAUDE.md', status: 'in-repo-drifted' },
  ]);
  const sourceLine = f.selected(['doctor']).stdout.split(/\r?\n/).find(line => line.startsWith('规则/技能来源 '));
  assert.equal(sourceLine, `规则/技能来源 ${version} · 框架回退 0 · 仓内一致 35 · 差异或软链遮蔽 1`);
  assert.deepEqual(await snapshot(f.repo), beforeRepo);
  assert.deepEqual(await snapshot(f.home), beforeHome);
  await writeFile(bot, current.replace('<!-- agent-workflow:orca-bot:end -->', 'Previous framework instructions\n<!-- agent-workflow:orca-bot:end -->'));
  assert.equal(inspectBot().orcaBot.status, 'outdated');
  await writeFile(bot, '# Custom only\n');
  assert.equal(inspectBot().orcaBot.status, 'unmanaged');
  const malformed = '<!-- agent-workflow:orca-bot:start -->\n';
  await writeFile(bot, malformed);
  assert.equal(inspectBot(1).orcaBot.status, 'malformed');
  assert.equal(await readFile(bot, 'utf8'), malformed);
});

test('a saved run rejects a changed external project fingerprint before resume or merge', async t => {
  const f = await fixture(t);
  f.bind('--from', f.from, '--apply');
  const task = join(f.base, 'task.json');
  await writeFile(task, JSON.stringify({ plan_key: 'local-run', depth: 'feature', risks: [], depends_on: [], write_paths: ['feature.ts'] }));
  const run = JSON.parse(f.selected(['run', '--task', task, '--check', 'test']).stdout);
  const artifacts = join(f.repo, '.agent-runtime/runs', run.run_id);
  const statePath = join(artifacts, 'state.json');
  const { config_hash: configHash } = JSON.parse(await readFile(statePath, 'utf8'));
  assert.match(configHash, /^[0-9a-f]{64}$/);
  // Seed the persisted recipe a delivery run would have written, with the CLI-produced fingerprint.
  await writeFile(join(artifacts, 'local-recipe.json'), JSON.stringify({ configHash, recipe: { planKey: 'local-run' } }));
  await writeFile(join(f.entry, 'project.yaml'), projectYaml.replace('project-dev', 'changed-dev'));
  const before = await snapshot(f.repo);
  for (const args of [['resume'], ['approve', '--merge']]) {
    assert.match(f.selected([...args, '--run', run.run_id], 1).stderr, /Run configuration changed/);
  }
  assert.deepEqual(await snapshot(f.repo), before);
});
