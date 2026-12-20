import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const source = '# Maintainer notes\r\ndev: { model: initial } # Keep this comment\r\n';

async function snapshot(root: string) {
  const entries = (await readdir(root, { recursive: true, withFileTypes: true }))
    .map(entry => ({ path: join(entry.parentPath, entry.name), file: entry.isFile() }));
  return Promise.all(entries.sort((a, b) => a.path.localeCompare(b.path)).map(async ({ path, file }) =>
    ({ path, mode: (await lstat(path)).mode, bytes: file ? await readFile(path) : undefined })));
}

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-preview-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'project'), global = join(root, 'config.yaml');
  await mkdir(repo);
  const dir = join(repo, '.workflow'), project = join(dir, 'project.yaml');
  await writeFile(global, 'dev: { runtime: codex, model: baseline }\nqa: { runtime: claude, model: reviewer }\nchecks: {}\n');
  const env = { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' };
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo, env });
  const run = (flags: string[] = [], nodeFlags: string[] = []) => {
    const result = spawnSync(process.execPath, [...nodeFlags, cli, 'role', 'default', '--project', repo, '--global', global,
      '--role', 'dev', '--model', 'proposed', '--json', ...flags], { cwd: repo, env, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    return result;
  };
  return { root, repo, dir, project, run };
}

test('role default preview leaves the complete project tree unchanged on success and error', async t => {
  const h = await fixture(t);
  const check = async (code: number, error?: RegExp) => {
    const before = await snapshot(h.repo);
    const result = h.run();
    assert.equal(result.status, code, result.stdout + result.stderr);
    if (error) assert.match(result.stderr, error);
    else {
      const preview = JSON.parse(result.stdout);
      assert.equal(preview.applied, false);
      assert.equal(preview.roles.dev.model, 'proposed');
      assert.equal(preview.roles.dev.source.model, 'project.yaml');
      assert.equal(preview.roles.qa.model, 'reviewer');
    }
    assert.deepEqual(await snapshot(h.repo), before);
  };

  await check(1, /Missing project configuration \.workflow\/project.yaml/);
  await mkdir(h.dir);
  await check(1, /Missing project configuration \.workflow\/project.yaml/);
  await writeFile(h.project, 'dev: [unclosed\n');
  await check(1, /Invalid project YAML/);
  await writeFile(h.project, source);
  await check(0);
  await chmod(h.project, 0o400);
  await chmod(h.dir, 0o500);
  await chmod(h.repo, 0o500);
  try { await check(0); }
  finally {
    await chmod(h.repo, 0o700);
    await chmod(h.dir, 0o700);
    await chmod(h.project, 0o600);
  }
});

test('role default apply rejects a concurrent edit and recomputes after independent previews', async t => {
  const h = await fixture(t);
  await mkdir(h.dir);
  await writeFile(h.project, source);
  const before = await snapshot(h.repo);
  assert.equal(h.run().status, 0);
  assert.deepEqual(await snapshot(h.repo), before);

  const independent = source.replace('initial', 'latest').replace('Maintainer notes', 'Updated after preview');
  await writeFile(h.project, independent);
  const applied = h.run(['--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).applied, true);
  assert.equal(await readFile(h.project, 'utf8'), independent.replace('latest', 'proposed'));

  const concurrent = independent.replace('latest', 'concurrent');
  const preload = join(h.root, 'concurrent-edit.mjs');
  const lease = join(h.repo, '.agent-runtime', 'leases', 'role-project-default');
  await writeFile(preload, `
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFile;
let changed = false;
fs.readFile = async (path, ...options) => {
  const original = await read(path, ...options);
  if (!changed && path === ${JSON.stringify(h.project)}) {
    assert.match((await fs.readdir(${JSON.stringify(lease)}))[0], /^owner-/);
    changed = true;
    await fs.writeFile(path, ${JSON.stringify(concurrent)});
  }
  return original;
};
syncBuiltinESMExports();
`);
  const conflict = h.run(['--apply'], ['--import', preload]);
  assert.equal(conflict.status, 1, conflict.stdout + conflict.stderr);
  assert.match(conflict.stderr, /Project configuration changed during apply/);
  assert.equal(await readFile(h.project, 'utf8'), concurrent);
  assert.deepEqual(await readdir(h.dir), ['project.yaml']);
  await assert.rejects(lstat(lease), { code: 'ENOENT' });
});
