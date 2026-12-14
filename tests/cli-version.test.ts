import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const api = { api_base_url: 'https://gitlab.example.invalid/team/api/v4/', project_id: 'team/app', token_env: 'CI_TEST_TOKEN' };
const target = { ...api, api_base_url: 'https://gitlab.example.invalid/team', project_id: 'team%2Fapp',
  kind: 'gitlab-ci', job_name: 'verify', ref: 'workflow/verify', artifact_paths: [] };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, '.workflow'), { recursive: true });
  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: root, USERPROFILE: root },
  }).trim();
  const configure = (data: unknown) => writeFile(join(repo, '.workflow/project.yaml'), JSON.stringify(data));
  return { root, repo, run, configure };
}

test('version and doctor report package version and selected QA check concurrency', async t => {
  const { root, run, configure } = await fixture(t);
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(run('--version'), 'fw-v' + pkg.version);
  await configure({
    gitlab: api, dev: { runtime: 'codex', model: 'build' }, qa: { runtime: 'claude', model: 'review', where: 'ci' },
    checks: { unit: ['node', '--version'] },
    runtimes: { codex: { kind: 'codex', binary_path: 'node', probe_args: ['--version'] },
      claude: { kind: 'claude', binary_path: 'node', probe_args: ['--version'] } },
    execution_targets: { ci: { ...target, parallel_checks: ['build', 'unit'] } },
  });
  const output = run('doctor', '--project', '.');
  assert.ok(output.includes('fw-v' + pkg.version));
  assert.match(output, /--drain 顺序处理.*--max-tasks/);
  assert.match(output, /QA 固定检查.*2 路并行.*parallel_checks build, unit/);
  const overlay = join(root, 'local.yaml');
  await writeFile(overlay, 'qa: { where: local }');
  const local = run('doctor', '--project', '.', '--override', overlay);
  assert.match(local, /QA 固定检查.*串行/);
  assert.doesNotMatch(local, /parallel_checks/);
});

test('branch cleanup keeps configured same-project refs and explicit protections without model settings', async t => {
  const { root, repo, run, configure } = await fixture(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const remote = join(root, 'bare.git');
  git('init', '-q', '--bare', remote);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '-qm', 'baseline', '--allow-empty');
  git('remote', 'add', 'origin', remote);
  const kept = ['main', 'workflow/verify', 'stable', 'keep', 'integration'];
  git('push', '-q', 'origin', ...[...kept, 'other-project', 'other-site'].map(name => 'HEAD:refs/heads/' + name));
  await configure({
    gitlab: { ...api, target_branch: 'integration', post_merge_stage: 'stage:verify',
      deployment_job: { name: 'publish', ref: 'stable', environment: 'staging' } },
    execution_targets: { ci: target, other: { ...target, project_id: 'team/lib', ref: 'other-project' },
      mirror: { ...target, api_base_url: 'https://other.example.invalid/team', ref: 'other-site' } },
  });
  const args = ['gitlab', 'branches', '--targets', 'main', '--protect', 'keep', '--delete-merged', '--json'];
  const dry = JSON.parse(run(...args));
  assert.deepEqual(dry.protected.map((entry: { branch: string }) => entry.branch).sort(), kept.sort());
  assert.deepEqual(dry.deleted, []);
  assert.deepEqual(JSON.parse(run(...args, '--confirm')).deleted.sort(), ['other-project', 'other-site']);
  assert.deepEqual(git('--git-dir', remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/').trim().split('\n').sort(), kept);
});
