import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, open, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { processEnvironment } from '../dist/adapters/process-tree.js';
import { initProject } from '../dist/cli/init.js';
import { isAllowedTrigger, loadConfig, loadTaskBackendConfig, localEnvironment, readData } from '../dist/config/loader.js';
import { validateAcceptance, validateContract, validateGitLabTarget, type ContractName } from '../dist/contracts/validator.js';
import { assembleStageContext, buildPrompt } from '../dist/engine/prompt-builder.js';
import { FileStateStore } from '../dist/engine/store.js';
import { LocalExecutor } from '../dist/executors/local.js';
import { git, headSha } from '../dist/integrations/git.js';

const sha = 'a'.repeat(40);
const task = { depth: 'feature', plan_key: 'receipt.register', risks: [], depends_on: [], write_paths: ['src/receipt.ts'] };
const command = { command: 'node', args: ['--version'] };
const environment = {
  kind: 'isolated_test', expected_build_id: 'fixture-build',
  prepare: command, verify_identity: command, reset_data: command, teardown: command,
};
const result = {
  request_id: 'fixture-request', tested_commit: sha, status: 'passed', build_id: 'fixture-build',
  actual_runtime: 'mock', actual_model: 'fixture', actual_host: 'local',
  acceptance: [{
    acceptance_id: 'AC-1', executed: true, status: 'passed', producer: 'qa_supplement',
    runner_host: 'local', actual_runtime: 'mock', actual_model: 'fixture', evidence_ref: 'evidence.txt',
  }],
};
const agentExamples = await readData('config/agents.example.yaml') as Record<string, unknown>;
const projectExamples = await readData('config/project.example.yaml') as Record<string, unknown>;
const { budgets } = await readData('config/defaults.yaml') as { budgets: Record<string, number> };
const config = { ...agentExamples, ...projectExamples };
const opsPaths = ['.agents/skills/project-ops/SKILL.md', '.agents/skills/project-ops/agents/openai.yaml',
  '.claude/skills/project-ops/SKILL.md'];
const orchestratorPaths = ['.agents/skills/project-orchestrator/SKILL.md',
  '.agents/skills/project-orchestrator/agents/openai.yaml', '.claude/skills/project-orchestrator/SKILL.md'];

const cases: [ContractName, unknown, unknown][] = [
  ['task', { ...task, test_diff_justification: { spec_revision: sha, design_ref: 'docs/design.md', reason: 'Approved correction' } },
    { ...task, write_paths: ['../outside.ts'] }],
  ['agent-config', config, { ...config, profiles: { demo: { model: 'incomplete' } } }],
  ['workflow', { stages: [{ name: 'test', profile: 'demo' }], budgets, status: 'Paused', paused_from_stage: 'Testing' },
    { stages: [{ name: 'test', profile: 'demo' }], budgets, status: 'Paused' }],
  ['handoff', { request_id: 'fixture', commit_sha: sha, spec_revision: sha,
    actual_runtime: 'mock', actual_model: 'fixture', actual_host: 'local', pipeline_id: 42 },
    { request_id: 'invalid space', commit_sha: sha, spec_revision: 'short' }],
  ['environment', environment, { ...environment, verify_identity: { command: 'node', args: 'not-an-array' } }],
  ['result', result, { ...result, acceptance: [{ ...result.acceptance[0], status: 'skipped' }] }],
];
for (const [name, valid, invalid] of cases) {
  test(`${name} accepts valid data and rejects an invalid contract`, () => {
    assert.doesNotThrow(() => validateContract(name, valid));
    assert.throws(() => validateContract(name, invalid), new RegExp(`Invalid ${name}`));
  });
}

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'agent-workflow-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const gitlabSettings = {
  api_base_url: 'http://127.0.0.1:8000/api/v4', project_id: 'example%2Fproject',
  token_env: 'WORKFLOW_GATE_TEST_MAIN', timeout_ms: 5000,
};
const gitlabTarget = {
  ...gitlabSettings, kind: 'gitlab-ci', token_env: 'WORKFLOW_GATE_TEST_CI',
  ref: 'fixtures/workflow', job_name: 'test:verify',
  artifact_paths: [{ path: 'workflow/receipt.json', level: 1 }, { path: 'workflow/trace.txt', level: 3 }],
};

test('the GitLab CI and backend contracts require safe endpoints, identifiers and layered artifact paths', () => {
  const effective = {
    ...config, gitlab: gitlabSettings, auto_fix: false,
    execution_targets: { ...projectExamples.execution_targets as object, ci: gitlabTarget },
  };
  validateContract('agent-config', effective);
  validateGitLabTarget({ ...gitlabTarget, api_base_url: 'https://gitlab.example.invalid/api/v4', project_id: 21 });
  validateGitLabTarget({ ...gitlabTarget, api_base_url: 'http://172.16.0.10:9999/api/v4', allow_insecure_http: true });
  validateContract('agent-config', {
    ...effective, gitlab: { ...gitlabSettings, api_base_url: 'http://172.16.0.10:9999/api/v4', allow_insecure_http: true },
  });
  for (const invalid of [
    { kind: 'gitlab-ci' },
    { ...gitlabTarget, api_base_url: 'http://172.16.0.10:9999/api/v4' },
    { ...gitlabTarget, api_base_url: 'http://gitlab.example.invalid/api/v4', allow_insecure_http: true },
    { ...gitlabTarget, api_base_url: 'http://localhost.example.invalid/api/v4' },
    { ...gitlabTarget, api_base_url: 'https://user:password@gitlab.example.invalid/api/v4' },
    { ...gitlabTarget, project_id: 'example%2F..%2Fproject' },
    { ...gitlabTarget, api_base_url: 'https://gitlab.example.invalid/api/../v4' },
    { ...gitlabTarget, ref: '../main' },
    { ...gitlabTarget, job_name: 'unsafe/job' },
    { ...gitlabTarget, artifact_paths: [{ path: 'workflow/../receipt.json', level: 1 }] },
    { ...gitlabTarget, artifact_paths: [{ path: 'workflow/receipt.json', level: 4 }] },
    { ...gitlabTarget, token_env: 'WRONG-VAR-NAME' },
    { ...gitlabTarget, token: 'plain-value' },
  ]) assert.throws(() => validateGitLabTarget(invalid), /Invalid GitLab CI target configuration/);
  assert.throws(() => validateContract('agent-config', { ...effective, auto_fix: 'false' }), /Invalid agent-config/);
  assert.throws(() => validateContract('agent-config', {
    ...effective, gitlab: { ...gitlabSettings, timeout_ms: 120_001 },
  }), /Invalid agent-config/);
});

test('GitLab config loading keeps local approval compatible and protects credentials by environment name', async t => {
  const projectRoot = await fixture(t);
  const globalPath = join(projectRoot, 'global.json');
  const paths = { projectRoot, globalPath };
  await writeFile(globalPath, '{}');
  assert.deepEqual(await loadTaskBackendConfig(paths), {});
  await writeFile(globalPath, JSON.stringify({ gitlab: gitlabSettings }));
  assert.deepEqual(await loadTaskBackendConfig(paths), { gitlab: gitlabSettings });
  await assert.rejects(loadConfig(paths), /Invalid agent-config/);
  await writeFile(globalPath, JSON.stringify({
    ...config, gitlab: gitlabSettings, auto_fix: false,
    execution_targets: { ...projectExamples.execution_targets as object, ci: gitlabTarget },
  }));
  const loaded = await loadConfig(paths);
  assert.equal(loaded.config.auto_fix, false);
  assert.deepEqual(processEnvironment({
    WORKFLOW_GATE_TEST_MAIN: 'first', WORKFLOW_GATE_TEST_CI: 'second', UNRELATED: 'preserved',
  }), { UNRELATED: 'preserved' });
});

test('passed acceptance requires the approved SHA, existing evidence and an independent producer', async t => {
  const root = await fixture(t);
  const opts = { candidateSha: sha, expectedBuildId: 'fixture-build', requiredAcceptanceIds: ['AC-1'], evidenceRoot: root };
  await assert.rejects(validateAcceptance(result, opts), /missing evidence/);
  await writeFile(join(root, 'evidence.txt'), 'actual fixture evidence');
  await validateAcceptance(result, opts);
  await assert.rejects(validateAcceptance(result, { ...opts, candidateSha: 'b'.repeat(40) }), /SHA mismatch/);
  await assert.rejects(validateAcceptance({
    ...result, acceptance: [{ ...result.acceptance[0], producer: 'dev_self_check' }],
  }, opts), /independent evidence/);
});

test('init dry-run is read-only and init fills missing business and framework files', async t => {
  const root = join(await fixture(t), 'empty');
  const preview = await initProject(root, { mode: 'init', dryRun: true });
  assert(preview.some(action => action.path === 'AGENTS.md' && action.action === 'create'));
  for (const path of opsPaths) assert(preview.some(action => action.path === path && action.action === 'create'));
  await assert.rejects(readFile(join(root, 'AGENTS.md')), { code: 'ENOENT' });
  await initProject(root, { mode: 'init' });
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'docs/README.md', '.workflow/agents.yaml', '.workflow/project.yaml',
    '.agents/skills/project-design/SKILL.md', '.claude/skills/project-compound/SKILL.md',
    '.agents/references/security-review.md', 'templates/implementation-plan.md']) {
    assert((await readFile(join(root, path), 'utf8')).length > 0);
  }
  const docsReadme = await readFile(join(root, 'docs/README.md'), 'utf8');
  assert.match(docsReadme, /docs\/plans\//);
  assert.match(docsReadme, /docs\/solutions\//);
  assert.match(docsReadme, /\.agent-runtime\//);
  assert.match(await readFile(join(root, '.gitignore'), 'utf8'), /\/\.agent-runtime\//);
  const [ops, metadata, claude] = await Promise.all(opsPaths.map(path => readFile(join(root, path), 'utf8')));
  assert.match(ops, /^name: project-ops$/m);
  assert.match(metadata, /^  allow_implicit_invocation: false$/m);
  assert.match(claude, /^disable-model-invocation: true$/m);
  assert.match(claude, /\.agents\/skills\/project-ops\/SKILL\.md/);
  const [orch, orchMeta, orchClaude] = await Promise.all(orchestratorPaths.map(path => readFile(join(root, path), 'utf8')));
  assert.match(orch, /^name: project-orchestrator$/m);
  assert.match(orchMeta, /^  allow_implicit_invocation: false$/m);
  assert.match(orchClaude, /^disable-model-invocation: true$/m);
  assert.match(orchClaude, /\.agents\/skills\/project-orchestrator\/SKILL\.md/);
  const globalPath = join(root, 'global.json');
  await writeFile(globalPath, '{}');
  assert.equal((await loadConfig({ projectRoot: root, globalPath })).config.default_profile, 'demo');
});

test('init and sync preserve existing business configuration while replacing only synchronized files', async t => {
  const root = await fixture(t);
  await initProject(root, { mode: 'init' });
  const entries: Record<string, string> = {
    'AGENTS.md': 'project rules\n',
    'CLAUDE.md': 'project Claude rules\n',
    'docs/README.md': 'custom docs navigation\n',
    '.workflow/agents.yaml': 'custom agents bytes\n',
    '.workflow/project.yaml': 'custom project bytes\n',
    '.workflow/local.pem': 'private unmanaged fixture\n',
    '.gitignore': '# project ignores\r\nignored\r\n',
    '.agents/skills/custom/SKILL.md': 'unmanaged skill\n',
  };
  await mkdir(join(root, '.agents/skills/custom'));
  for (const [path, value] of Object.entries(entries)) await writeFile(join(root, path), value);
  const managed = join(root, '.agents/skills/project-dev/SKILL.md');
  await writeFile(managed, 'drift');
  await Promise.all([...opsPaths, ...orchestratorPaths].map(path => writeFile(join(root, path), 'ops drift')));
  await initProject(root, { mode: 'sync' });
  for (const [path, value] of Object.entries(entries)) assert.equal(await readFile(join(root, path), 'utf8'), value);
  assert.notEqual(await readFile(managed, 'utf8'), 'drift');
  for (const path of [...opsPaths, ...orchestratorPaths]) {
    assert.equal(await readFile(join(root, path), 'utf8'), await readFile(path, 'utf8'));
  }

  await writeFile(managed, 'drift again');
  await initProject(root, { mode: 'init' });
  for (const [path, value] of Object.entries(entries)) {
    const body = await readFile(join(root, path), 'utf8');
    if (path === '.gitignore') {
      assert(body.startsWith(value));
      assert.match(body, /\/\.agent-runtime\//);
    } else assert.equal(body, value);
  }
  assert.notEqual(await readFile(managed, 'utf8'), 'drift again');
  const withRule = await readFile(join(root, '.gitignore'), 'utf8');
  await initProject(root, { mode: 'init' });
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), withRule);
});

function configCli(home: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, ...env },
  });
}

test('setup writes a validated private config and atomically replaces it only with force', async t => {
  const home = await fixture(t);
  const bin = join(home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o600 });
  const dir = join(home, 'global');
  const path = join(dir, 'agent.yaml');
  const secret = 'fixture-sk-plain-credential-should-not-be-written';
  const env = { PATH: bin, OPENAI_API_KEY: secret, ANTHROPIC_AUTH_TOKEN: secret };
  const args = ['setup', '--path', path];
  const create = configCli(home, args, env);
  assert.equal(create.status, 0, create.stderr);
  assert(create.stdout.includes(path));
  assert(create.stdout.includes('agent-workflow init <dir> --minimal'));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const generated = await readFile(path, 'utf8');
  assert(!generated.includes(secret));
  assert.doesNotMatch(generated, /token|api_key/i);
  assert.match(generated, /verified choices/);
  const data = await readData(path) as Record<string, unknown>;
  validateContract('agent-config', data);
  assert.equal(data.dispatcher_host, hostname());
  assert.deepEqual(data.allowed_trigger_users, [userInfo().username]);
  assert.deepEqual(data.runtimes, { mock: { kind: 'mock' }, codex: { kind: 'codex', binary_path: 'codex' } });
  assert.deepEqual(data.agent_hosts, { developer: { kind: 'local' } });
  assert.deepEqual(data.tool_profiles, {
    'dev-write': { allowed_tools: ['workspace-write'] }, 'qa-readonly': { allowed_tools: [] }, 'no-tools': { allowed_tools: [] },
  });
  const original = 'original configuration bytes\n';
  await writeFile(path, original);
  const decline = configCli(home, args, env);
  assert.equal(decline.status, 1);
  assert.match(decline.stderr, /already exists.*--force/);
  assert.equal(await readFile(path, 'utf8'), original);
  const existing = await open(path, 'r');
  try {
    const replace = configCli(home, [...args, '--force'], env);
    assert.equal(replace.status, 0, replace.stderr);
    assert.equal(await existing.readFile('utf8'), original);
    assert.equal(await readFile(path, 'utf8'), generated);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await existing.close();
  }
});

test('setup rejects symlink targets and managed parent links even with force', async t => {
  const home = await fixture(t);
  const outside = join(home, 'outside');
  await mkdir(outside);
  const file = join(outside, 'target.yaml');
  await writeFile(file, 'original');
  const symlinkFile = join(home, 'entry.yaml');
  await symlink(file, symlinkFile);
  const target = configCli(home, ['setup', '--force', '--path', symlinkFile]);
  assert.equal(target.status, 1);
  assert.match(target.stderr, /Expected an ordinary file/);
  assert.equal(await readFile(file, 'utf8'), 'original');
  await symlink(outside, join(home, '.config'));
  const parent = configCli(home, ['setup', '--force']);
  assert.equal(parent.status, 1);
  assert.match(parent.stderr, /Unsafe managed directory/);
  await assert.rejects(stat(join(outside, 'agent-workflow')), { code: 'ENOENT' });
});

for (const stack of [
  { manifest: 'go.mod', source: 'module example.invalid/fixture\n', binary_path: 'go', args: ['test', './...'] },
  { manifest: 'package.json', source: '{}\n', binary_path: 'npm', args: ['test'] },
]) {
  test(`minimal init detects ${stack.manifest} and loads the project with global setup`, async t => {
    const home = await fixture(t);
    const projectRoot = join(home, 'project');
    await mkdir(projectRoot);
    await writeFile(join(projectRoot, stack.manifest), stack.source);
    const setup = configCli(home, ['setup']);
    assert.equal(setup.status, 0, setup.stderr);
    const globalPath = join(home, '.config/agent-workflow/config.yaml');
    assert(setup.stdout.includes(globalPath));
    const init = configCli(home, ['init', projectRoot, '--minimal']);
    assert.equal(init.status, 0, init.stderr);
    await assert.rejects(stat(join(projectRoot, '.workflow/agents.yaml')), { code: 'ENOENT' });
    const projectPath = join(projectRoot, '.workflow/project.yaml');
    const project = await readFile(projectPath, 'utf8');
    assert(project.trimEnd().split('\n').length <= 15);
    assert.match(project, /^# gitlab:$/m);
    const { binary_path, args } = stack;
    assert.deepEqual(await readData(projectPath), { checks: { test: [binary_path, ...args] } });
    const { config: loaded, config_hash } = await loadConfig({ projectRoot, globalPath });
    assert.deepEqual(loaded.execution_targets['project-local'], { kind: 'local', commands: { test: { binary_path, args } } });
    // Existing expanded configurations must survive init unchanged and resolve to the same identity.
    const legacy = JSON.stringify({
      execution_targets: { 'project-local': { kind: 'local', commands: { test: { binary_path, args } } } },
      environment_targets: { 'isolated-project': localEnvironment('local-project') },
    });
    await writeFile(projectPath, legacy);
    await initProject(projectRoot, { mode: 'init', minimal: true });
    assert.equal(await readFile(projectPath, 'utf8'), legacy);
    assert.deepEqual(Object.keys(await readData(projectPath) as object).sort(), ['environment_targets', 'execution_targets']);
    assert.equal((await loadConfig({ projectRoot, globalPath })).config_hash, config_hash);
    const local = loaded.environment_targets['isolated-project'];
    assert.equal(local.kind, 'isolated_test');
    await git(projectRoot, ['init', '--quiet']);
    await git(projectRoot, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Fixture']);
    const candidateSha = await headSha(projectRoot);
    const identity = await new LocalExecutor({ kind: 'local', commands: {
      verify: { binary_path: local.verify_identity.command, args: local.verify_identity.args },
    } }).execute({ projectRoot, commandId: 'verify', candidateSha, clientRequestId: 'verify', timeoutMs: 5000 });
    assert.equal(identity.exitCode, 0, identity.stderr);
    assert.deepEqual(JSON.parse(identity.stdout), { candidate_sha: candidateSha, build_id: local.expected_build_id });
    for (const path of ['AGENTS.md', 'CLAUDE.md', '.agents/skills/project-design/SKILL.md', ...opsPaths, ...orchestratorPaths,
      '.agents/references/security-review.md', 'templates/implementation-plan.md']) {
      assert.equal(await readFile(join(projectRoot, path), 'utf8'), await readFile(path, 'utf8'));
    }
    assert.match(await readFile(join(projectRoot, '.gitignore'), 'utf8'), /^\/\.agent-runtime\/$/m);
  });
}

test('minimal init preserves existing agents and project instructions', async t => {
  const root = await fixture(t);
  await mkdir(join(root, '.workflow'));
  const entries = { 'CLAUDE.md': 'existing Claude rules', '.workflow/agents.yaml': 'dev: { runtime: mock, model: fixture }' };
  for (const [path, body] of Object.entries(entries)) await writeFile(join(root, path), body);
  const args = ['init', root, '--minimal'];
  const preview = configCli(root, [...args, '--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /^preserve \.workflow\/agents\.yaml$/m);
  await assert.rejects(stat(join(root, '.workflow/project.yaml')), { code: 'ENOENT' });
  const init = configCli(root, args);
  assert.equal(init.status, 0, init.stderr);
  for (const [path, body] of Object.entries(entries)) assert.equal(await readFile(join(root, path), 'utf8'), body);
  const globalPath = join(root, 'global.json');
  await writeFile(globalPath, '{}');
  const { config: project } = await loadConfig({ projectRoot: root, globalPath });
  const generated = await readData(join(root, '.workflow/project.yaml')) as { checks: { test: string[] } };
  assert.deepEqual(generated.checks.test.slice(0, 2), ['node', '-e']);
  const local = project.execution_targets['project-local'];
  assert.ok(local?.kind === 'local');
  const check = await new LocalExecutor(local).execute({
    projectRoot: root, commandId: 'test', candidateSha: sha, clientRequestId: 'placeholder', timeoutMs: 5000,
  });
  assert.equal(check.exitCode, 1);
  assert.match(check.stderr, /Configure the project test command/);
});

test('six dimensions can be overridden by project and task, with a stable effective hash and whitelist', async t => {
  const root = await fixture(t);
  await mkdir(join(root, '.workflow'));
  const globalPath = join(root, 'global.json');
  const overridePath = join(root, 'override.yaml');
  await writeFile(globalPath, JSON.stringify(config));
  await writeFile(join(root, '.workflow/project.yaml'), [
    'dispatcher_host: project-host',
    'allowed_trigger_users: [qa-user]',
    'agent_hosts: { approved: { kind: remote-approved, host: selected-host } }',
    'tool_profiles: { qa: { allowed_tools: [Read] } }',
    'execution_targets: { qa-local: { kind: local, commands: {} } }',
    'profiles: { demo: { model: project-model, agent_host: approved, tool_profile: qa, execution_target: qa-local } }',
  ].join('\n'));
  const a = await loadConfig({ projectRoot: root, globalPath });
  assert.equal(a.config.profiles.demo.model, 'project-model');
  assert.equal(a.config.dispatcher_host, 'project-host');
  assert(isAllowedTrigger(a.config, 'qa-user'));
  assert(!isAllowedTrigger(a.config, 'other-user'));
  const taskOverrides = {
    profiles: { demo: { model: '任意模型/fixture-v2', runtime: 'claude', environment_target: 'qa-env' } },
    environment_targets: { 'qa-env': { ...environment, expected_build_id: 'testing-v2' } },
  };
  await writeFile(overridePath, JSON.stringify(taskOverrides));
  const b = await loadConfig({ projectRoot: root, globalPath, overridePath });
  assert.deepEqual(b.config.profiles.demo, {
    model: '任意模型/fixture-v2', runtime: 'claude', agent_host: 'approved', tool_profile: 'qa',
    execution_target: 'qa-local', environment_target: 'qa-env',
  });
  assert.notEqual(a.config_hash, b.config_hash);
  await writeFile(overridePath, JSON.stringify({
    environment_targets: taskOverrides.environment_targets, profiles: taskOverrides.profiles,
  }));
  assert.equal((await loadConfig({ projectRoot: root, globalPath, overridePath })).config_hash, b.config_hash);
  await writeFile(overridePath, 'profiles: { demo: { runtime: nonexistent } }');
  await assert.rejects(loadConfig({ projectRoot: root, globalPath, overridePath }), /unknown runtime/);
  await writeFile(overridePath, '{"__proto__":{"profiles":{}}}');
  await assert.rejects(loadConfig({ projectRoot: root, globalPath, overridePath }), /Reserved configuration key/);
});

test('prompt builder refuses probable secrets before the runtime sees them', () => {
  assert.throws(() => buildPrompt({
    task: { ...task, acceptance: [{ id: 'AC-1', required: true, description: 'password: fictitious-leak' }] },
    outputPath: join(tmpdir(), 'file-out.json'), requestId: 'fixture', candidateSha: sha,
    configHash: 'b'.repeat(64), runtime: 'mock', model: 'fixture', host: 'local',
    allowedTools: [], expectedBuildId: 'synthetic',
  }), /sensitive data/);
});

test('shorthand config expands a 10-line project file into a validated six-dimensional config', async t => {
  const root = await fixture(t);
  await mkdir(join(root, '.workflow'));
  const globalPath = join(root, 'global.yaml');
  await writeFile(globalPath, '{}\n');
  await writeFile(join(root, '.workflow/project.yaml'), [
    'dev: { runtime: codex, model: gpt-6.2-sol, where: local }',
    'qa:  { runtime: claude, model: sonnet, where: local }',
    'auto_fix: true',
    'checks:',
    '  self-check: ["npm", "test"]',
    '  fixed-e2e: ["node", "--test", "tests/e2e.test.ts"]',
  ].join('\n'));
  const { config: expanded } = await loadConfig({ projectRoot: root, globalPath });
  assert.equal(expanded.default_profile, 'dev');
  assert.equal(expanded.auto_fix, true);
  assert.equal(expanded.dispatcher_host, hostname());
  assert.deepEqual(expanded.allowed_trigger_users, [userInfo().username]);
  assert.deepEqual(expanded.profiles.dev, {
    model: 'gpt-6.2-sol', runtime: 'codex', agent_host: 'developer', tool_profile: 'dev-write',
    execution_target: 'project-local', environment_target: 'isolated-project',
  });
  assert.deepEqual(expanded.profiles.fix, expanded.profiles.dev);
  assert.deepEqual(expanded.profiles.qa, {
    model: 'sonnet', runtime: 'claude', agent_host: 'developer', tool_profile: 'qa-readonly',
    execution_target: 'project-local', environment_target: 'isolated-project',
  });
  assert.deepEqual(expanded.tool_profiles['qa-readonly'], { allowed_tools: ['Read', 'Glob', 'Grep'] });
  assert.deepEqual(expanded.tool_profiles['dev-write'], { allowed_tools: ['workspace-write'] });
  const localEnv = expanded.environment_targets['isolated-project'];
  assert.equal(localEnv.kind, 'isolated_test');
  await git(root, ['init', '--quiet']);
  await git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'Fixture']);
  const candidateSha = await headSha(root);
  const identity = await new LocalExecutor({ kind: 'local', commands: {
    verify: { binary_path: localEnv.verify_identity.command, args: localEnv.verify_identity.args },
  } }).execute({ projectRoot: root, commandId: 'verify', candidateSha, clientRequestId: 'verify', timeoutMs: 5000 });
  assert.equal(identity.exitCode, 0, identity.stderr);
  assert.deepEqual(JSON.parse(identity.stdout), { candidate_sha: candidateSha, build_id: localEnv.expected_build_id });
});

test('full profiles fill only referenced built-in defaults and preserve explicit definitions and identity', async t => {
  const root = await fixture(t);
  const globalPath = join(root, 'global.yaml');
  const profile = { runtime: 'claude', model: 'local-reviewer', agent_host: 'developer',
    execution_target: 'project-local', environment_target: 'isolated-project' };
  await writeFile(globalPath, JSON.stringify({
    default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [],
    runtimes: { claude: { kind: 'claude', binary_path: 'claude' } },
    profiles: {
      dev: { ...profile, tool_profile: 'dev-write' },
      qa: { ...profile, tool_profile: 'qa-readonly' },
      probe: { ...profile, tool_profile: 'no-tools' },
    },
    execution_targets: { 'project-local': { kind: 'local', commands: {}, environment_target: 'isolated-project' } },
  }));
  const opts = { projectRoot: root, globalPath };
  const { config: loaded, config_hash } = await loadConfig(opts);
  assert.deepEqual(loaded.agent_hosts, { developer: { kind: 'local' } });
  assert.deepEqual(loaded.tool_profiles, {
    'dev-write': { allowed_tools: ['workspace-write'] },
    'qa-readonly': { allowed_tools: ['Read', 'Glob', 'Grep'] },
    'no-tools': { allowed_tools: [] },
  });
  assert.deepEqual(loaded.environment_targets, { 'isolated-project': localEnvironment('local-project') });
  const same = await loadConfig({ ...opts, projectConfig: {
    agent_hosts: loaded.agent_hosts, tool_profiles: loaded.tool_profiles, environment_targets: loaded.environment_targets,
  } });
  assert.equal(same.config_hash, config_hash);
  const explicit = await loadConfig({ ...opts, projectConfig: {
    agent_hosts: { developer: { kind: 'local', host: 'registered-host' } },
    tool_profiles: { 'qa-readonly': { allowed_tools: [] } },
    environment_targets: { 'isolated-project': localEnvironment('explicit-build') },
  } });
  assert.deepEqual(explicit.config.agent_hosts.developer, { kind: 'local', host: 'registered-host' });
  assert.deepEqual(explicit.config.tool_profiles['qa-readonly'], { allowed_tools: [] });
  assert.deepEqual(explicit.config.environment_targets['isolated-project'], localEnvironment('explicit-build'));
  assert.notEqual(explicit.config_hash, config_hash);
});

test('isolated config directories are validated for every registered runtime and bound to the config fingerprint', async t => {
  const root = await fixture(t), globalPath = join(root, 'global.yaml');
  await writeFile(globalPath, JSON.stringify(config));
  const opts = { projectRoot: root, globalPath };
  for (const kind of ['mock', 'agy', 'zcode', 'generic-cli']) {
    const entry = { kind, ...(kind === 'mock' ? {} : { binary_path: 'native' }), config_dir: 'isolated' };
    assert.throws(() => validateContract('agent-config', { ...config, runtimes: { ...config.runtimes, extra: entry } }),
      /Invalid agent-config/);
    await assert.rejects(loadConfig({ ...opts, projectConfig: { runtimes: { extra: entry } } }), /Invalid agent-config/);
  }
  for (const dir of ['', '  ', 'bad\npath', 'bad\u0085path', 'https://name:opaque@example.invalid']) {
    await assert.rejects(loadConfig({ ...opts, projectConfig: { runtimes: { claude: { config_dir: dir } } } }),
      error => error instanceof Error && /Invalid agent-config/.test(error.message) && !error.message.includes('opaque'));
  }
  const loadDir = (dir: string) => loadConfig({ ...opts, projectConfig: { runtimes: { codex: { config_dir: dir } } } });
  const relative = await loadDir('isolated');
  assert.equal(relative.config.runtimes.codex.config_dir, join(root, 'isolated'));
  assert.equal(relative.config_hash, (await loadDir(join(root, 'isolated'))).config_hash);
  assert.notEqual(relative.config_hash, (await loadDir('other')).config_hash);
});

test('shorthand config merges global defaults with project overrides and updates config_hash', async t => {
  const root = await fixture(t);
  await mkdir(join(root, '.workflow'));
  const globalPath = join(root, 'global.yaml');
  await writeFile(globalPath, [
    'dev: { runtime: codex, model: gpt-6.2-sol, where: local }',
    'qa:  { runtime: claude, model: sonnet, where: local }',
    'execution_targets:',
    '  ssh-isolated:',
    '    kind: ssh',
    '    binary_path: ssh',
    '    destination: tester@215.example.invalid',
    '    verify_path: /opt/workflow/verify.sh',
    '    status_path: /opt/workflow/status.sh',
  ].join('\n'));
  await writeFile(join(root, '.workflow/project.yaml'), 'checks: { test: ["npm", "test"] }\n');
  const localLoaded = await loadConfig({ projectRoot: root, globalPath });
  assert.equal(localLoaded.config.profiles.dev.execution_target, 'project-local');
  assert.equal(localLoaded.config.profiles.qa.execution_target, 'project-local');

  await writeFile(join(root, '.workflow/project.yaml'), [
    'qa: { where: ssh }',
    'checks: { test: ["npm", "test"] }',
  ].join('\n'));
  const sshLoaded = await loadConfig({ projectRoot: root, globalPath });
  assert.equal(sshLoaded.config.profiles.dev.execution_target, 'project-local');
  assert.equal(sshLoaded.config.profiles.qa.execution_target, 'ssh-isolated');
  assert.equal(sshLoaded.config.profiles.qa.model, 'sonnet');
  assert.notEqual(sshLoaded.config_hash, localLoaded.config_hash);
});

test('shorthand config enforces security and schema rejections', async t => {
  const root = await fixture(t);
  await mkdir(join(root, '.workflow'));
  const globalPath = join(root, 'global.yaml');
  await writeFile(globalPath, '{}\n');
  const cases: [string, RegExp][] = [
    ['qa: { runtime: claude, model: sonnet, persist_session: true }\nchecks: { test: ["npm", "test"] }\n',
      /Independent QA cannot enable persist_session/],
    ['dev: { runtime: codex, model: gpt-6.2-sol, modle: typo }\nchecks: { test: ["npm", "test"] }\n',
      /Unknown shorthand key in dev: modle/],
    ['dev: { runtime: codex, model: gpt-6.2-sol }\nchecks: { test: [] }\n',
      /Invalid checks\.test/],
    ['dev: { runtime: codex, model: gpt-6.2-sol, where: local }\n',
      /requires checks or execution_targets\.project-local/],
    ['qa: { runtime: claude, model: sonnet, where: ssh }\nchecks: { test: ["npm", "test"] }\n',
      /unknown execution_target/],
  ];
  for (const [body, expected] of cases) {
    await writeFile(join(root, '.workflow/project.yaml'), body);
    await assert.rejects(loadConfig({ projectRoot: root, globalPath }), expected);
  }
});

test('setup --dev --qa --auto-fix works zero-edit with init --minimal and 1-line overrides', async t => {
  const home = await fixture(t);
  const globalPath = join(home, '.config/agent-workflow/config.yaml');
  const setup = configCli(home, [
    'setup', '--path', globalPath, '--dev', 'codex:gpt-6.2-sol', '--qa', 'claude:sonnet', '--auto-fix',
  ]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal((await stat(globalPath)).mode & 0o777, 0o600);
  const data = await readData(globalPath) as Record<string, unknown>;
  validateContract('agent-config', data);
  assert.equal(data.default_profile, 'dev');
  assert.equal(data.auto_fix, true);
  const profiles = data.profiles as Record<string, Record<string, unknown>>;
  assert.deepEqual(profiles.dev, {
    model: 'gpt-6.2-sol', runtime: 'codex', agent_host: 'developer', tool_profile: 'dev-write',
    execution_target: 'project-local', environment_target: 'isolated-project',
  });
  assert.deepEqual(profiles.fix, profiles.dev);
  assert.deepEqual(profiles.qa, {
    model: 'sonnet', runtime: 'claude', agent_host: 'developer', tool_profile: 'qa-readonly',
    execution_target: 'project-local', environment_target: 'isolated-project',
  });

  // 1) Works zero-edit with fresh init --minimal project
  const minimalRoot = join(home, 'minimal-app');
  await mkdir(minimalRoot);
  await writeFile(join(minimalRoot, 'package.json'), '{}\n');
  const minimalInit = configCli(home, ['init', minimalRoot, '--minimal']);
  assert.equal(minimalInit.status, 0, minimalInit.stderr);
  const loadedMinimal = await loadConfig({ projectRoot: minimalRoot, globalPath });
  assert.equal(loadedMinimal.config.profiles.dev.runtime, 'codex');
  assert.equal(loadedMinimal.config.profiles.qa.runtime, 'claude');
  assert.deepEqual(loadedMinimal.config.execution_targets['project-local'], {
    kind: 'local', commands: { test: { binary_path: 'npm', args: ['test'] } },
  });

  // 2) Works with 1-line shorthand override inheriting global runtime/model
  await writeFile(join(minimalRoot, '.workflow/project.yaml'), [
    'qa: { where: ssh }',
    'execution_targets:',
    '  ssh-isolated:',
    '    kind: ssh',
    '    binary_path: ssh',
    '    destination: tester@215.example.invalid',
    '    verify_path: /opt/workflow/verify.sh',
    '    status_path: /opt/workflow/status.sh',
  ].join('\n'));
  const loadedOverride = await loadConfig({ projectRoot: minimalRoot, globalPath });
  assert.equal(loadedOverride.config.profiles.qa.runtime, 'claude');
  assert.equal(loadedOverride.config.profiles.qa.model, 'sonnet');
  assert.equal(loadedOverride.config.profiles.qa.execution_target, 'ssh-isolated');
  assert.equal(loadedOverride.config.profiles.dev.execution_target, 'project-local');

  // 3) Legacy explicit full config still loads cleanly alongside populated global config
  const legacyRoot = join(home, 'legacy-app');
  await mkdir(join(legacyRoot, '.workflow'), { recursive: true });
  await writeFile(join(legacyRoot, '.workflow/project.yaml'), [
    'profiles:',
    '  dev: { model: gpt-6.2-sol, runtime: codex, agent_host: developer, tool_profile: dev-write, execution_target: local-demo, environment_target: isolated-project }',
    '  qa: { model: sonnet, runtime: claude, agent_host: developer, tool_profile: qa-readonly, execution_target: local-demo, environment_target: isolated-project }',
    'execution_targets:',
    '  local-demo: { kind: local, commands: { test: { binary_path: npm, args: [test] } } }',
  ].join('\n'));
  const loadedLegacy = await loadConfig({ projectRoot: legacyRoot, globalPath });
  assert.equal(loadedLegacy.config.profiles.dev.execution_target, 'local-demo');
  assert.equal(loadedLegacy.config.profiles.qa.execution_target, 'local-demo');

  // 4) Rejects malformed --dev spec
  const bad = configCli(home, ['setup', '--force', '--path', globalPath, '--dev', 'invalid-no-colon']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /RUNTIME:MODEL/);
});

test('the Bot authorization guidance includes the preflight, review and escalation rules in each entry point', async () => {
  for (const path of [
    'templates/orca/bot-soul.md', '.agents/skills/project-orchestrator/SKILL.md',
    'docs/guides/orca-bot-playbook.md', 'README.md', 'docs/README.md',
  ]) {
    const doc = await readFile(new URL('../' + path, import.meta.url), 'utf8');
    assert.match(doc, /git grep.*write_paths.*test_diff_justification.*SHA/, path);
    assert.match(doc, /wc -c.*魔数.*%PDF-.*PK.*PNG.*JPEG/, path);
    assert.match(doc, /黄灯.*总控按已批准设计复核，交独立 QA 二次校验.*resume --run ID --redline-reviewed/, path);
    assert.match(doc, /红灯.*design_defect.*受保护分支.*人工决定/, path);
    assert.match(doc, /①.*②.*③.*A\/B.*推荐/, path);
    assert.match(doc, /绿灯.*按推荐自动推进/, path);
    assert.match(doc, /approve --merge --execute --run ID/, path);
    assert.match(doc, /一命令一 AC.*acceptance.*command/, path);
    assert.doesNotMatch(doc, /sample-business|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+|\/(?:Users|home)\//, path);
    assertPlanReviewGuidance(doc, path);
  }
});

function assertPlanReviewGuidance(doc: string, path: string) {
  assert.match(doc, /拍板前.*全新上下文.*最多 1 轮物理只读方案审查/, path);
  assert.match(doc, /不进入交付 QA.*不触发远端 CI.*不建交付工单/, path);
  assert.match(doc, /跨模型物理只读通道.*只读沙盒须保留查文件能力.*git status/, path);
  assert.match(doc, /纯内部实现/, path);
  assert.match(doc, /界面或前端可见.*须请主人拍板.*Needs you/, path);
}

test('design and development skills retain the review and write boundaries', async () => {
  const designPath = '.agents/skills/project-design/SKILL.md';
  const devPath = '.agents/skills/project-dev/SKILL.md';
  const [design, dev] = await Promise.all([designPath, devPath].map(path =>
    readFile(new URL('../' + path, import.meta.url), 'utf8')));
  assertPlanReviewGuidance(design, designPath);
  assert.match(design, /`feature`.*`arch`.*`module`.*`system`.*`risks`.*表结构.*`bug_fix`.*`quick_change`.*默认跳过/);
  assert.match(dev, /只读子 Agent 并行查证.*正式写入由主 Agent 单线收口/);
});

test('gitlab.auto_merge is optional and accepts only booleans', () => {
  for (const gitlab of [gitlabSettings, { ...gitlabSettings, auto_merge: true }, { ...gitlabSettings, auto_merge: false }]) {
    assert.doesNotThrow(() => validateContract('agent-config', { ...config, gitlab }));
  }
  assert.throws(() => validateContract('agent-config', {
    ...config, gitlab: { ...gitlabSettings, auto_merge: 'false' },
  }), /Invalid agent-config/);
});

test('setup --orca-bot safely creates, appends, updates idempotently, combines with config, and rejects unsafe targets', async t => {
  const home = await fixture(t);
  const template = await readFile(new URL('../templates/orca/bot-soul.md', import.meta.url), 'utf8');
  assert(!template.includes('sample-business') && !template.includes('172.16.') && !template.includes('/Users/'));

  // 1) Standalone --orca-bot creates SOUL.md without touching or failing on existing config.yaml
  const cfgPath = join(home, '.config/agent-workflow/config.yaml');
  await mkdir(join(home, '.config/agent-workflow'), { recursive: true });
  await writeFile(cfgPath, 'existing-sentinel\n');
  const createBot = configCli(home, ['setup', '--orca-bot', 'helper-bot']);
  assert.equal(createBot.status, 0, createBot.stderr);
  assert.match(createBot.stdout, /^create /);
  assert.equal(await readFile(cfgPath, 'utf8'), 'existing-sentinel\n');
  const createdSoul = await readFile(join(home, '.orca/bots/helper-bot/SOUL.md'), 'utf8');
  assert.match(createdSoul, /^# helper-bot\n/);
  assert.match(createdSoul, /## 受管项目与设计期原型偏好（自定义保留区）/);
  assert(createdSoul.includes(template.trim()));
  assert.match(createdSoul, /单次选择用 `role set --plan-key KEY --role qa --where 目标名`/);
  assert.doesNotMatch(createdSoul, /qa: \{ where:|once\.yaml/);

  // 1b) --orca-bot with --project scaffolds a dedicated single-project header and stays idempotent
  const projDir = join(home, 'demo-erp');
  await mkdir(projDir, { recursive: true });
  const scopedBot = configCli(home, ['setup', '--orca-bot', 'erp-bot', '--project', projDir]);
  assert.equal(scopedBot.status, 0, scopedBot.stderr);
  assert.match(scopedBot.stdout, /^create /);
  assert.equal(await readFile(cfgPath, 'utf8'), 'existing-sentinel\n');
  const scopedSoul = await readFile(join(home, '.orca/bots/erp-bot/SOUL.md'), 'utf8');
  assert.match(scopedSoul, /^# erp-bot\n/);
  assert.match(scopedSoul, /## 唯一受管项目（自定义保留区）/);
  assert(scopedSoul.includes(`\`demo-erp\` → \`${projDir}\``));
  assert.match(scopedSoul, /## 设计期原型偏好（自定义保留区）/);
  assert(scopedSoul.includes(template.trim()));
  const scopedAgain = configCli(home, ['setup', '--orca-bot', 'erp-bot', '--project', join(home, 'other-ignored')]);
  assert.equal(scopedAgain.status, 0, scopedAgain.stderr);
  assert.match(scopedAgain.stdout, /^unchanged /);
  assert.equal(await readFile(join(home, '.orca/bots/erp-bot/SOUL.md'), 'utf8'), scopedSoul);

  // 2) Append preserves existing custom SOUL.md text and is idempotent on subsequent runs
  const customSoulPath = join(home, '.orca/bots/custom-bot/SOUL.md');
  await mkdir(join(home, '.orca/bots/custom-bot'), { recursive: true });
  await writeFile(customSoulPath, '# custom-bot\n\n- demo -> /path/to/demo\n');
  const appended = configCli(home, ['setup', '--orca-bot', 'custom-bot']);
  assert.equal(appended.status, 0, appended.stderr);
  assert.match(appended.stdout, /^append /);
  const afterAppend = await readFile(customSoulPath, 'utf8');
  assert(afterAppend.startsWith('# custom-bot\n\n- demo -> /path/to/demo\n\n<!-- agent-workflow:orca-bot:start -->'));
  assert.equal((await stat(customSoulPath)).mode & 0o777, 0o600);

  const unchanged = configCli(home, ['setup', '--orca-bot', 'custom-bot']);
  assert.equal(unchanged.status, 0, unchanged.stderr);
  assert.match(unchanged.stdout, /^unchanged /);

  // 3) Outdated managed block refreshes in-place while preserving content both before and after markers
  await writeFile(
    customSoulPath,
    '# custom-bot\nKeep top.\n<!-- agent-workflow:orca-bot:start -->\nstale block\n<!-- agent-workflow:orca-bot:end -->\nKeep tail.\n',
  );
  const updated = configCli(home, ['setup', '--orca-bot', 'custom-bot']);
  assert.equal(updated.status, 0, updated.stderr);
  assert.match(updated.stdout, /^update /);
  const afterUpdate = await readFile(customSoulPath, 'utf8');
  assert(afterUpdate.startsWith('# custom-bot\nKeep top.\n<!-- agent-workflow:orca-bot:start -->'));
  assert(afterUpdate.endsWith('<!-- agent-workflow:orca-bot:end -->\nKeep tail.\n'));
  assert(!afterUpdate.includes('stale block'));

  // 4) Combined setup configures both config.yaml and SOUL.md together
  const comboCfg = join(home, 'combo.yaml');
  const combo = configCli(home, ['setup', '--path', comboCfg, '--dev', 'codex:gpt-6.2-sol', '--qa', 'claude:sonnet', '--orca-bot', 'combo-bot']);
  assert.equal(combo.status, 0, combo.stderr);
  assert.match(combo.stdout, /Created .*combo\.yaml/);
  assert.match(combo.stdout, /create .*combo-bot\/SOUL\.md/);
  assert(await readData(comboCfg));
  assert((await readFile(join(home, '.orca/bots/combo-bot/SOUL.md'), 'utf8')).includes(template.trim()));

  // 5) Security, flag pairing & malformed marker rejections
  const projectOnly = configCli(home, ['setup', '--project', projDir]);
  assert.equal(projectOnly.status, 1);
  assert.match(projectOnly.stderr, /--project requires --orca-bot/);
  for (const badProj of ['', '   ', '/tmp/a\nb', '/tmp/`bad`']) {
    const r = configCli(home, ['setup', '--orca-bot', 'bad-proj-bot', '--project', badProj]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Invalid Orca bot project path/);
  }
  for (const badName of ['../escape', 'a/b', '']) {
    const r = configCli(home, ['setup', '--orca-bot', badName]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Invalid Orca bot name/);
  }
  const outside = join(home, 'outside-bot');
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'secret.md'), 'keep');
  await mkdir(join(home, '.orca/bots/sym-file'), { recursive: true });
  await symlink(join(outside, 'secret.md'), join(home, '.orca/bots/sym-file/SOUL.md'));
  const symTarget = configCli(home, ['setup', '--orca-bot', 'sym-file']);
  assert.equal(symTarget.status, 1);
  assert.match(symTarget.stderr, /Expected an ordinary file/);
  assert.equal(await readFile(join(outside, 'secret.md'), 'utf8'), 'keep');

  await symlink(outside, join(home, '.orca/bots/sym-parent'));
  const symParent = configCli(home, ['setup', '--orca-bot', 'sym-parent']);
  assert.equal(symParent.status, 1);
  assert.match(symParent.stderr, /Unsafe managed directory/);

  await mkdir(join(home, '.orca/bots/half-marker'), { recursive: true });
  await writeFile(join(home, '.orca/bots/half-marker/SOUL.md'), '<!-- agent-workflow:orca-bot:start -->\nunclosed\n');
  const malformed = configCli(home, ['setup', '--orca-bot', 'half-marker']);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /Malformed agent-workflow Orca bot markers/);
});

test('assembleStageContext preserves 10 KiB design docs verbatim, marks oversized truncation, and protects design_excerpt during budget trimming', async t => {
  const repo = await fixture(t);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await mkdir(join(repo, 'docs', 'plans'), { recursive: true });
  await mkdir(join(repo, 'docs', 'solutions'), { recursive: true });
  await writeFile(join(repo, 'docs', 'solutions', 'ledger.md'), '# Ledger Pitfall\n' + 'solution-line '.repeat(180));

  const mediumBody = `# Medium Plan\n${'需求条款A-保留行为-'.repeat(350)}\nTAIL_MARKER_10K`;
  assert(Buffer.byteLength(mediumBody) > 8_000 && Buffer.byteLength(mediumBody) < 16_000);
  await writeFile(join(repo, 'docs', 'plans', 'medium.md'), mediumBody);

  const bigBody = `# Oversized Plan\n${'详细规格条款-'.repeat(1_200)}\nTAIL_MARKER_BIG`;
  assert(Buffer.byteLength(bigBody) > 16_000);
  await writeFile(join(repo, 'docs', 'plans', 'big.md'), bigBody);

  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'freeze design docs']);
  const specRevision = await headSha(repo);

  const store = new FileStateStore(repo);
  const baseTask = {
    id: 'local:1', plan_key: 'design.fidelity', title: 'Ledger fidelity', depth: 'feature' as const,
    risks: ['money', 'ledger'], depends_on: [], write_paths: ['src/ledger.ts'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Preserve full design spec.' }],
  };

  // 1) Medium design doc (> 5 KiB, <= 16 KiB) must be kept verbatim with no truncation flag
  const medPack = await assembleStageContext({
    repo, cwd: repo, stage: 'develop', task: baseTask,
    approval: { designRef: 'docs/plans/medium.md#sec-1', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-med', store,
  });
  assert.equal(medPack.design_truncated, undefined);
  assert.equal(medPack.design_excerpt, mediumBody);
  assert(medPack.design_excerpt?.includes('TAIL_MARKER_10K'));

  // 2) Oversized design doc (> 16 KiB) must clip cleanly with explicit designRef notice and design_truncated=true
  const bigPack = await assembleStageContext({
    repo, cwd: repo, stage: 'test', task: baseTask,
    approval: { designRef: 'docs/plans/big.md#overview', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-big', store,
  });
  assert.equal(bigPack.design_truncated, true);
  assert(bigPack.design_excerpt && Buffer.byteLength(bigPack.design_excerpt) <= 16_000);
  assert.match(bigPack.design_excerpt, /\.\.\.\[TRUNCATED: read full frozen design doc docs\/plans\/big\.md\]$/);
  assert(!bigPack.design_excerpt.includes('TAIL_MARKER_BIG'));

  // 3) Under tight pack budget, boilerplate (matched_references, compound_solutions, skill_guide) is shed BEFORE design_excerpt
  const tightPack = await assembleStageContext({
    repo, cwd: repo, stage: 'develop', task: baseTask,
    approval: { designRef: 'docs/plans/medium.md', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-tight', store,
    maxPackBytes: Buffer.byteLength(JSON.stringify({ design_excerpt: mediumBody })) + 512,
  });
  assert.equal(tightPack.matched_references, undefined);
  assert.equal(tightPack.compound_solutions, undefined);
  assert.equal(tightPack.skill_guide, undefined);
  assert.equal(tightPack.design_excerpt, mediumBody);
  assert.equal(tightPack.design_truncated, undefined);

  // 4) When even design_excerpt alone exceeds tight budget, it shrinks cleanly with a single truncation notice (no duplicate markers)
  const ultraTightPack = await assembleStageContext({
    repo, cwd: repo, stage: 'develop', task: baseTask,
    approval: { designRef: 'docs/plans/big.md', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-ultra', store,
    maxPackBytes: 4_000,
  });
  assert.equal(ultraTightPack.design_truncated, true);
  assert(ultraTightPack.design_excerpt);
  assert(Buffer.byteLength(JSON.stringify(ultraTightPack)) <= 4_000);
  assert.equal((ultraTightPack.design_excerpt.match(/\[TRUNCATED:/g) ?? []).length, 1);

  // 5) When maxPackBytes cannot even hold the minimum excerpt, design_excerpt is omitted while design_truncated stays true
  const droppedPack = await assembleStageContext({
    repo, cwd: repo, stage: 'develop', task: baseTask,
    approval: { designRef: 'docs/plans/big.md', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-drop', store,
    maxPackBytes: 256,
  });
  assert.equal(droppedPack.design_excerpt, undefined);
  assert.equal(droppedPack.design_truncated, true);
});

test('assembleStageContext omits unrelated solutions even in a small library or without useful keywords', async t => {
  const repo = await fixture(t);
  await mkdir(join(repo, 'docs', 'solutions'), { recursive: true });
  for (const file of ['billing', 'cookies']) {
    await writeFile(join(repo, 'docs', 'solutions', file + '.md'), '# Unrelated historical notes');
  }
  for (const path of ['src/index.ts', 'src/shipping.ts']) {
    const pack = await assembleStageContext({
      repo, cwd: repo, stage: 'develop',
      task: { plan_key: 'ship', depth: 'feature', risks: [], depends_on: [], write_paths: [path] },
      approval: { designRef: 'design.md', specRevision: 'a'.repeat(40) },
      baseSha: 'a'.repeat(40), candidateSha: 'a'.repeat(40), runId: 'no-solutions', store: new FileStateStore(repo),
    });
    assert.equal(pack.compound_solutions, undefined);
  }
});

test('assembleStageContext discovers categorized 1-level docs/solutions and matches via write_paths for Chinese-titled tasks', async t => {
  const repo = await fixture(t);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Test User']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await mkdir(join(repo, 'docs', 'plans'), { recursive: true });
  await mkdir(join(repo, 'docs', 'solutions', 'runtime-errors'), { recursive: true });
  await mkdir(join(repo, 'docs', 'solutions', 'database-issues'), { recursive: true });
  await writeFile(join(repo, 'docs', 'plans', 'inv.md'), '# 定期开票方案\n');
  await writeFile(join(repo, 'docs', 'solutions', 'auth-cookie.md'), '# Auth Cookie Pitfall\nSameSite rules.\n');
  await writeFile(join(repo, 'docs', 'solutions', 'database-issues', 'migration-lock.md'), '# DB Lock\nAvoid long locks.\n');
  await writeFile(join(repo, 'docs', 'solutions', 'runtime-errors', 'invoice-recurring-idempotency.md'), '# Invoice Recurring Idempotency\nUse unique billing_period key.\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'seed categorized solutions']);
  const specRevision = await headSha(repo);

  const pack = await assembleStageContext({
    repo, cwd: repo, stage: 'develop',
    task: {
      id: 'local:2', plan_key: 'inv.recurring', title: '修复定期开票重复生成草稿问题', depth: 'bug_fix',
      risks: [], depends_on: [], write_paths: ['src/invoice/recurring.ts'],
      acceptance: [{ id: 'AC-1', required: true, description: 'Prevent duplicate recurring draft.' }],
    },
    approval: { designRef: 'docs/plans/inv.md', specRevision },
    baseSha: specRevision, candidateSha: specRevision, runId: 'run-sol', store: new FileStateStore(repo),
  });
  assert.equal(pack.compound_solutions?.length, 1);
  assert.equal(pack.compound_solutions?.[0]?.path, 'docs/solutions/runtime-errors/invoice-recurring-idempotency.md');
  assert.match(pack.compound_solutions?.[0]?.content ?? '', /billing_period/);
});

test('doctor --check-remote verifies GitLab, SSH, and GitLab CI targets read-only without leaking secrets', async t => {
  const execAsync = promisify(execFile);
  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  const runAsync = async (homeDir: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
    try {
      const { stdout, stderr } = await execAsync(process.execPath, [cli, ...args], {
        encoding: 'utf8', env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, ...env },
      });
      return { status: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { status: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };
  const home = await fixture(t);
  const project = join(await fixture(t), 'remote-app');
  await mkdir(project, { recursive: true });
  assert.equal((await runAsync(home, ['setup'])).status, 0);
  await initProject(project, { mode: 'init', minimal: true });

  // 1) Local-only project: reports no remote targets configured and exits 0
  const localOnly = await runAsync(home, ['doctor', '--project', project, '--check-remote']);
  assert.equal(localOnly.status, 0, localOnly.stderr);
  assert.match(localOnly.stdout, /Remote check: no GitLab or SSH targets configured\./);

  // 2) Healthy GitLab + SSH + GitLab CI targets all return OK and exit 0
  let gitlabStatus = 200;
  const seenPaths: string[] = [];
  const server = createServer((req, res) => {
    seenPaths.push(req.url ?? '');
    res.writeHead(gitlabStatus, { 'Content-Type': 'application/json' });
    res.end(gitlabStatus === 200 ? '[]' : '{"message":"401 Unauthorized"}');
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const mockSsh = join(home, 'mock-ssh.mjs');
  await writeFile(mockSsh, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.env.MOCK_SSH_MODE === 'auth-fail') { console.error('Permission denied (publickey).'); process.exit(255); }
if (process.env.MOCK_SSH_MODE === 'missing-script') { process.exit(1); }
const joined = args.join(' ');
if (!joined.includes('BatchMode=yes') || !joined.includes('StrictHostKeyChecking=yes') || !joined.includes('test -x /opt/verify && test -x /opt/status')) {
  console.error('unexpected ssh probe args: ' + joined); process.exit(2);
}
process.exit(0);
`, { mode: 0o755 });

  await writeFile(join(project, '.workflow/project.yaml'), `gitlab:
  api_base_url: http://127.0.0.1:${port}/api/v4
  project_id: 55
  token_env: DOCTOR_TEST_GL_TOKEN
execution_targets:
  ssh-isolated:
    kind: ssh
    binary_path: ${JSON.stringify(mockSsh)}
    destination: tester@172.16.0.20
    verify_path: /opt/verify
    status_path: /opt/status
  gitlab-ci-isolated:
    kind: gitlab-ci
    api_base_url: http://127.0.0.1:${port}/api/v4
    project_id: 55
    token_env: DOCTOR_TEST_GL_TOKEN
    ref: main
    job_name: verify
    artifact_paths: []
`);
  const secretToken = 'glpat-doctor-secret-never-leak-999';
  const okRes = await runAsync(home, ['doctor', '--project', project, '--check-remote'], { DOCTOR_TEST_GL_TOKEN: secretToken });
  assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
  assert.match(okRes.stdout, /gitlab \(http:\/\/127\.0\.0\.1:\d+\/api\/v4 · project 55\): OK \(env DOCTOR_TEST_GL_TOKEN set; issues API reachable\)/);
  assert.match(okRes.stdout, /ssh\[ssh-isolated\] \(tester@172\.16\.0\.20\): OK \(ssh connected; scripts executable \(\/opt\/verify, \/opt\/status\)\)/);
  assert.match(okRes.stdout, /gitlab-ci\[gitlab-ci-isolated\] \(http:\/\/127\.0\.0\.1:\d+\/api\/v4 · project 55\): OK \(env DOCTOR_TEST_GL_TOKEN set; pipelines API reachable\)/);
  assert.ok(seenPaths.includes('/api/v4/projects/55/issues?per_page=1'));
  assert.ok(seenPaths.includes('/api/v4/projects/55/pipelines?per_page=1'));
  assert.ok(!okRes.stdout.includes(secretToken) && !okRes.stderr.includes(secretToken));

  // 3) Unauthorized GitLab + SSH auth failure -> distinct FAIL messages, exit 1, zero secret leak
  gitlabStatus = 401;
  const failAuth = await runAsync(home, ['doctor', '--project', project, '--check-remote'], {
    DOCTOR_TEST_GL_TOKEN: secretToken, MOCK_SSH_MODE: 'auth-fail',
  });
  assert.equal(failAuth.status, 1);
  assert.match(failAuth.stdout, /gitlab \(.*\): FAIL \(GitLab request failed \(HTTP 401\)\)/);
  assert.match(failAuth.stdout, /ssh\[ssh-isolated\].*: FAIL \(SSH connection\/auth\/host-key failed \(exit=255 \| Permission denied \(publickey\)\.\)\)/);
  assert.ok(!failAuth.stdout.includes(secretToken) && !failAuth.stderr.includes(secretToken));

  // 4) Missing non-loopback token_env + SSH missing script -> distinct FAIL messages without network call
  await writeFile(join(project, '.workflow/project.yaml'), `gitlab:
  api_base_url: http://10.0.0.5:9999/api/v4
  project_id: 55
  token_env: DOCTOR_MISSING_TOKEN_XYZ
  allow_insecure_http: true
execution_targets:
  ssh-isolated:
    kind: ssh
    binary_path: ${JSON.stringify(mockSsh)}
    destination: tester@172.16.0.20
    verify_path: /opt/verify
    status_path: /opt/status
`);
  const failEnv = await runAsync(home, ['doctor', '--project', project, '--check-remote'], { MOCK_SSH_MODE: 'missing-script' });
  assert.equal(failEnv.status, 1);
  assert.match(failEnv.stdout, /gitlab \(.*\): FAIL \(env DOCTOR_MISSING_TOKEN_XYZ is not set\)/);
  assert.match(failEnv.stdout, /ssh\[ssh-isolated\].*: FAIL \(SSH connected, but remote script is missing or not executable/);
});
