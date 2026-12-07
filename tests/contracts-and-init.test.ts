import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processEnvironment } from '../dist/adapters/process-tree.js';
import { initProject } from '../dist/cli/init.js';
import { isAllowedTrigger, loadConfig, loadTaskBackendConfig, readData } from '../dist/config/loader.js';
import { validateAcceptance, validateContract, validateGitLabTarget, type ContractName } from '../dist/contracts/validator.js';
import { buildPrompt } from '../dist/engine/prompt-builder.js';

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
  for (const invalid of [
    { kind: 'gitlab-ci' },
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
  for (const path of ['AGENTS.md', 'CLAUDE.md', '.workflow/agents.yaml', '.workflow/project.yaml',
    '.agents/skills/project-design/SKILL.md', '.claude/skills/project-compound/SKILL.md',
    '.agents/references/security-review.md', 'templates/implementation-plan.md']) {
    assert((await readFile(join(root, path), 'utf8')).length > 0);
  }
  assert.match(await readFile(join(root, '.gitignore'), 'utf8'), /\/\.agent-runtime\//);
  const [ops, metadata, claude] = await Promise.all(opsPaths.map(path => readFile(join(root, path), 'utf8')));
  assert.match(ops, /^name: project-ops$/m);
  assert.match(metadata, /^  allow_implicit_invocation: false$/m);
  assert.match(claude, /^disable-model-invocation: true$/m);
  assert.match(claude, /\.agents\/skills\/project-ops\/SKILL\.md/);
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
  await Promise.all(opsPaths.map(path => writeFile(join(root, path), 'ops drift')));
  await initProject(root, { mode: 'sync' });
  for (const [path, value] of Object.entries(entries)) assert.equal(await readFile(join(root, path), 'utf8'), value);
  assert.notEqual(await readFile(managed, 'utf8'), 'drift');
  for (const path of opsPaths) {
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
