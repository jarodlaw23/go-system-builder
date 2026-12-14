import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig, localEnvironment } from '../dist/config/loader.js';
import { validateContract } from '../dist/contracts/validator.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'target-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalPath = join(root, 'global.json');
  const api = { api_base_url: 'https://gitlab.example.invalid/api/v4', token_env: 'EXAMPLE_KEY' };
  const dev = { runtime: 'codex', model: 'create', agent_host: 'mac', tool_profile: 'write',
    execution_target: 'project-local', environment_target: 'local-env' };
  await writeFile(globalPath, JSON.stringify({
    default_profile: 'dev', dispatcher_host: 'dispatcher', allowed_trigger_users: ['maintainer'],
    profiles: { dev, fix: dev, qa: { ...dev, runtime: 'claude', model: 'inspect', effort: 'high', tool_profile: 'read' } },
    runtimes: { codex: { kind: 'codex', binary_path: 'node', probe_args: ['--version'] },
      claude: { kind: 'claude', binary_path: 'node', probe_args: ['--version'] } },
    agent_hosts: { mac: { kind: 'local' } }, tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: ['Read'] } },
    execution_targets: { 'project-local': { kind: 'local', commands: {} } },
    environment_targets: { 'local-env': localEnvironment('local') },
  }));
  return async (name: string) => {
    const projectRoot = join(root, name), dir = join(projectRoot, '.workflow');
    await mkdir(dir, { recursive: true });
    const project = {
      gitlab: { ...api, project_id: 'team/' + name, base_branch: 'integration', target_branch: 'review' },
      execution_targets: {
        'project-local': { environment_target: 'local-env' },
        lab: { kind: 'ssh', binary_path: 'ssh', destination: name + '-alias', verify_path: '/opt/verify',
          status_path: '/opt/status', environment_target: name + '-lab' },
        'gitlab-ci-isolated': { ...api, kind: 'gitlab-ci', project_id: 'team/verify', ref: 'protected',
          job_name: 'verify', artifact_paths: [], environment_target: 'ci-env' },
      },
      environment_targets: { [name + '-lab']: localEnvironment(name), 'ci-env': localEnvironment('ci') },
    };
    const overridePath = join(root, name + '.yaml');
    const set = (data: unknown) => writeFile(join(dir, 'project.yaml'), JSON.stringify(data));
    const load = async (spec?: string) => {
      if (spec) await writeFile(overridePath, spec);
      return loadConfig({ projectRoot, globalPath, overridePath: spec ? overridePath : undefined });
    };
    await set(project);
    return { projectRoot, project, globalPath, overridePath, set, load };
  };
}

test('target selection carries the registered environment across syntax and projects, without changing model or tools', async t => {
  const create = await fixture(t);
  for (const team of ['billing', 'orders']) {
    const { load, project, set } = await create(team);
    const base = await load();
    const short = await load('qa: { where: lab }');
    const long = await load('profiles: { qa: { execution_target: lab } }');
    assert.equal(short.config_hash, long.config_hash);
    const expected = structuredClone(base.config);
    Object.assign(expected.profiles.qa, { execution_target: 'lab', environment_target: team + '-lab' });
    assert.deepEqual(short.config, expected);
    assert.equal((await load('qa: { where: gitlab-ci }')).config.profiles.qa.environment_target, 'ci-env');
    assert.equal((await load('qa: { where: local }')).config_hash, base.config_hash);
    await set({ ...project, qa: { where: 'lab' }, checks: { unit: ['node', '--version'] } });
    const switched = await load('profiles: { qa: { execution_target: project-local } }');
    assert.equal(switched.config.profiles.qa.environment_target, 'local-env');
    assert.equal(switched.config.execution_targets['project-local'].environment_target, 'local-env');
  }
});

test('unregistered environments, incompatible overrides and unsafe bindings are rejected before running', async t => {
  const f = await (await fixture(t))('billing');
  await assert.rejects(f.load('qa: { where: absent }'), /unknown execution_target/);
  await assert.rejects(f.load('qa: { where: lab, build_id: fake }'), /conflicts/);
  await assert.rejects(f.load('profiles: { qa: { execution_target: lab, environment_target: local-env } }'), /conflicts/);
  await assert.rejects(f.load('execution_targets: { lab: { environment_target: isolated-project } }\nqa: { where: lab }'), /unknown environment_target/);
  await assert.rejects(f.load('environment_targets: { billing-lab: { kind: production } }'), /isolated_test/);
  const { config } = await f.load();
  config.execution_targets.lab.environment_target = 'missing';
  assert.throws(() => validateContract('agent-config', config), /environment_target/);
  await f.set({});
  const baseline = await f.load();
  assert.equal((await f.load('qa: { where: local }')).config_hash, baseline.config_hash);
  assert.equal((await f.load('execution_targets: { old: { kind: ssh, binary_path: ssh, destination: lab, verify_path: /v, status_path: /s } }\nqa: { where: old }')).config.profiles.qa.environment_target, 'local-env');
});

test('doctor distinguishes the business project, model host, selected target, registered options and real verification', async t => {
  const f = await (await fixture(t))('billing');
  await f.load('qa: { where: lab }\ngitlab: { target_branch: hidden-example }');
  const result = spawnSync(process.execPath, ['dist/cli/index.js', 'doctor', '--project', f.projectRoot, '--global', f.globalPath,
    '--override', f.overridePath], { encoding: 'utf8', env: { ...process.env, HOME: f.projectRoot, EXAMPLE_KEY: 'hidden-example' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /业务项目 team\/billing .*基线 integration .*目标分支/);
  assert.match(result.stdout, /qa: claude:inspect .*effort=high.*\n  模型主机 mac .*检查 lab \(ssh\) .*环境 billing-lab/);
  assert.match(result.stdout, /gitlab-ci-isolated .*验证项目 team\/verify .*验证分支 protected/);
  assert.match(result.stdout, /未运行测试/);
  assert.match(result.stdout, /--override FILE.*where/);
  assert.doesNotMatch(result.stdout + result.stderr, /hidden-example|billing-alias|\/opt\/verify|Remote check:/);
});
