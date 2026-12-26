import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { lifecycle } from '../dist/cli/lifecycle.js';
import { runWorkflowCommand } from '../dist/cli/workflows.js';
import { withLease } from '../dist/engine/lease.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';
import { withWorktree } from '../dist/integrations/worktree.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

test('role commands isolate pending switches by task and project and preserve inherited fix and QA permissions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-role-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const global = join(root, 'global.yaml');
  const config = [
    'dev: { runtime: codex, model: baseline, effort: medium }',
    'qa: { runtime: claude, model: reviewer, effort: max }',
    'runtimes: { agy: { kind: agy, binary_path: agy } }',
    'checks: { test: [node, --version] }',
    'execution_targets: { other: { kind: local, commands: {} } }',
    'tool_profiles: { qa-readonly: { allowed_tools: [Read, Glob, Grep] } }',
    'profiles:',
    '  alternate:',
    '    { runtime: agy, model: other-reviewer, agent_host: developer, tool_profile: qa-readonly, execution_target: project-local, environment_target: isolated-project }',
    '',
  ].join('\n');
  await writeFile(global, config);
  const project = join(root, 'project'), sibling = join(root, 'sibling');
  const yaml = join(project, '.workflow', 'project.yaml');
  await Promise.all([mkdir(join(project, '.workflow'), { recursive: true }), mkdir(sibling)]);
  const original = '# Project notes\ndev: { model: baseline } # Keep this\nqa: { model: reviewer }\n';
  await writeFile(yaml, original);
  const cliAt = (cwd: string, ...args: string[]) => exec(process.execPath,
    [cli, 'role', ...args, '--project', cwd, '--global', global, '--json'], { env: { ...process.env, HOME: root } });
  const run = async (...args: string[]) => JSON.parse((await cliAt(project, ...args)).stdout);
  const first = await run('show');
  assert.equal(first.temporaryOverride, false);
  assert.deepEqual(first.roles.qa.candidates.map((choice: { profile: string; verified: boolean }) =>
    [choice.profile, choice.verified]), [['alternate', false]]);
  await Promise.all([
    run('set', '--plan-key', 'one', '--role', 'dev', '--model', 'dev-only'),
    run('set', '--plan-key', 'two', '--role', 'fix', '--effort', 'low'),
  ]);
  const one = await run('show', '--plan-key', 'one');
  assert.equal(one.roles.dev.model, 'dev-only');
  assert.deepEqual({ ...one.roles.fix, source: first.roles.fix.source }, first.roles.fix);
  const two = await run('show', '--plan-key', 'two');
  assert.deepEqual(two.roles.dev, first.roles.dev);
  assert.equal(two.roles.fix.requestedEffort, 'low');
  assert.deepEqual(two.roles.qa, first.roles.qa);
  const alsoFix = await run('set', '--plan-key', 'two', '--role', 'dev', '--model', 'shared-switch', '--also-fix');
  assert.equal(alsoFix.roles.dev.model, 'shared-switch');
  assert.equal(alsoFix.roles.fix.model, 'shared-switch');
  assert.equal(alsoFix.roles.fix.requestedEffort, 'low');
  assert.deepEqual(alsoFix.roles.qa, first.roles.qa);
  assert.equal(JSON.parse((await cliAt(sibling, 'show', '--plan-key', 'one')).stdout).roles.dev.model, 'baseline');
  await run('set', '--plan-key', 'one', '--role', 'qa', '--runtime', 'agy', '--model', 'new-reviewer', '--effort', 'default', '--where', 'other');
  const taskDir = join(project, '.agent-runtime', 'overrides', 'tasks');
  const taskFile = join(taskDir, createHash('sha256').update('one').digest('hex') + '.json');
  assert.equal((await lstat(taskDir)).mode & 0o777, 0o700);
  assert.equal((await lstat(taskFile)).mode & 0o777, 0o600);
  const saved = await readFile(taskFile, 'utf8');
  assert.equal(JSON.parse(saved).qa.effort, null);
  const released = await run('show', '--plan-key', 'one');
  assert.equal(released.roles.qa.requestedEffort, null);
  assert.equal(released.roles.qa.where, 'other');
  await assert.rejects(run('set', '--plan-key', 'one', '--role', 'qa', '--effort', 'minimal'), /框架支持/);
  await assert.rejects(run('set', '--plan-key', 'one', '--role', 'qa', '--where', 'unknown'), /execution_target/);
  assert.equal(await readFile(taskFile, 'utf8'), saved);
  const explicit = join(root, 'explicit.yaml');
  await writeFile(explicit, 'dev: { model: explicit }\n');
  assert.equal((await run('show', '--plan-key', 'one', '--override', explicit)).roles.dev.model, 'explicit');
  await run('clear', '--plan-key', 'one', '--role', 'qa');
  assert.deepEqual((await run('show', '--plan-key', 'one')).roles.qa, first.roles.qa);
  await run('clear', '--plan-key', 'one');
  await assert.rejects(readFile(taskFile), { code: 'ENOENT' });
  await symlink(explicit, taskFile);
  await assert.rejects(run('show', '--plan-key', 'one'), /ELOOP/);
  assert.equal(await readFile(explicit, 'utf8'), 'dev: { model: explicit }\n');

  assert.equal((await run('default', '--role', 'dev', '--model', 'maintainer-choice')).applied, false);
  assert.equal(await readFile(yaml, 'utf8'), original);
  await run('default', '--role', 'dev', '--model', 'maintainer-choice', '--apply');
  assert.match(await readFile(yaml, 'utf8'), /# Project notes\ndev: \{ model: maintainer-choice \} # Keep this/);
  assert.equal((await run('show')).roles.dev.model, 'maintainer-choice');
  await writeFile(yaml, '# Profile style\nprofiles:\n  qa: { model: initial } # Keep profile comment\n');
  await run('default', '--role', 'qa', '--model', 'new-default', '--effort', 'default', '--apply');
  assert.match(await readFile(yaml, 'utf8'), /profiles:\n  qa: \{ model: new-default, effort: default \} # Keep profile comment/);
  assert.equal((await run('show')).roles.qa.requestedEffort, null);

  const block = '# Project notes\nprofiles:\n    qa:\n        model: initial # Keep model comment\n\n# Keep spacing\nchecks:   {}\n';
  await writeFile(yaml, block);
  await run('default', '--role', 'qa', '--model', 'block-reviewer', '--runtime', 'agy', '--where', 'other', '--apply');
  assert.equal(await readFile(yaml, 'utf8'), block.replace('model: initial # Keep model comment',
    'model: block-reviewer # Keep model comment\n        runtime: agy\n        execution_target: other'));
  const blockRole = (await run('show')).roles.qa;
  assert.equal(blockRole.runtime, 'agy');
  assert.equal(blockRole.where, 'other');
});

test('role show lists registered runtime candidates from both layers without exposing configuration directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-runtime-candidates-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const global = join(root, 'global.yaml');
  await mkdir(join(root, '.workflow'));
  await writeFile(global, `
qa: { runtime: primary, model: reviewer }
checks: {}
runtimes:
  primary: { kind: claude, binary_path: claude, config_dir: ~/private-primary }
  secondary: { kind: claude, binary_path: claude, config_dir: ~/private-secondary }
  fixture: { kind: mock }
`);
  await writeFile(join(root, '.workflow/project.yaml'), `
runtimes:
  codex-native: { kind: codex, binary_path: codex, config_dir: ~/private-codex }
  zcode-native: { kind: zcode, binary_path: zcode, args: ['{{model}}', '{{allowed_tools}}'] }
`);
  const { stdout } = await exec(process.execPath, [cli, 'role', 'show', '--project', root, '--global', global, '--json']);
  assert.doesNotMatch(stdout, /private-primary|private-secondary|private-codex|config_dir/);
  const { candidates } = JSON.parse(stdout).roles.qa;
  assert.deepEqual(candidates.map(({ runtime, verified }) => [runtime, verified]),
    [['secondary', false], ['codex-native', false], ['zcode-native', false]]);
});


test('QA preflight fences pipeline dispatch and reverify creates fresh evidence with a preserved candidate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-role-delivery-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repo = await realpath(root), store = new FileStateStore(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  const commit = (...args: string[]) => git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', ...args]);
  await writeFile(join(repo, 'design.md'), '# Approved\n');
  await git(repo, ['add', 'design.md']);
  await commit('-m', 'Design');
  const base = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await writeFile(join(repo, 'feature.txt'), 'Candidate\n');
  await git(repo, ['add', 'feature.txt']);
  await commit('-m', 'Candidate');
  const candidate = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  const planKey = 'qa-channel';
  const backend = new LocalTaskBackend(repo);
  const task = {
    plan_key: planKey, depth: 'feature' as const, risks: [], depends_on: [], write_paths: ['feature.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Candidate passes the fixed check', command: 'ci-verify' }],
  };
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: base }, [task]);

  const runs: { key: string; value: string }[][] = [];
  const expectedRef = 'a'.repeat(40);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), path = url.pathname.replace('/api/v4/projects/12/', '');
    const json = (value: unknown) => new Response(JSON.stringify(value));
    const pipeline = (id: number) => ({ id, ref: 'verify', sha: expectedRef, status: 'success' });
    if (path === 'repository/branches/verify') return json({ name: 'verify', commit: { id: expectedRef } });
    if (init?.method === 'POST' && path === 'pipeline') {
      const { variables } = JSON.parse(String(init.body));
      runs.push(variables);
      return json(pipeline(runs.length));
    }
    if (path === 'pipelines') return json(runs.map((_, i) => pipeline(i + 1)));
    const id = Number(path.split('/')[1]);
    const variables = Object.fromEntries((runs[id - 1] ?? []).map(({ key, value }) => [key, value]));
    if (path === 'pipelines/' + id) return json(pipeline(id));
    if (path === 'pipelines/' + id + '/variables') return json(runs[id - 1]);
    if (path === 'pipelines/' + id + '/jobs') return json([{ id, name: 'verify', status: 'success',
      pipeline: { id, sha: expectedRef } }]);
    if (path === 'jobs/' + id + '/artifacts/workflow/receipt.json') return json({
      candidate_sha: variables.CANDIDATE_SHA, client_request_id: variables.CLIENT_REQUEST_ID,
      verify_command_id: variables.VERIFY_COMMAND_ID, build_id: 'local-project', exit_code: 0,
    });
    return new Response(null, { status: 404 });
  });
  const trace = join(repo, 'qa-trace'), selfTrace = join(repo, 'self-trace');
  const script = join(repo, 'qa.mjs');
  await writeFile(script, [
    'import assert from "node:assert/strict";',
    'import { readFileSync, appendFileSync } from "node:fs";',
    'const prompt = readFileSync(0, "utf8"), args = process.argv.slice(2);',
    'const arg = key => args.includes(key) ? args[args.indexOf(key) + 1] : null;',
    'const model = arg("--model"), effort = arg("--effort");',
    'assert.ok(args.includes("--restricted") && args.includes("--no-session-persistence"));',
    'assert.deepEqual([arg("--tools"), effort], ["Read", model === "reverified-qa" ? null : "high"]);',
    'const probe = prompt.startsWith("Read only");',
    'appendFileSync(' + JSON.stringify(trace) + ', JSON.stringify({ model, effort, probe }) + "\\n");',
    'const emit = (value, extra = {}) => console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify(value), ...extra }));',
    'if (probe) { emit({ value: model === "probe-rejected" ? "wrong" : readFileSync("probe.txt", "utf8") }); }',
    'else {',
    '  const p = JSON.parse(prompt), proof = p.directives.evidence.find(item => item.producer === "ci_fixed");',
    '  assert.ok(proof && proof.exit_code === 0);',
    '  emit({ request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,',
    '    ...(model === "new-qa" ? { status: "blocked", failure_kind: "quota" } : { status: "passed" }),',
    '    summary: "Fixed check verified.", acceptance: [{ acceptance_id: "AC-1",',
    '      status: "passed", executed: true, producer: proof.producer, evidence_ref: proof.evidence_ref,',
    '      runner_host: p.identity.actual_host, actual_runtime: p.identity.actual_runtime, actual_model: p.identity.actual_model }] },',
    '    model === "reverified-qa" ? {} : { usage: { input_tokens: 16, output_tokens: 4, cache_read_input_tokens: 6 }, modelUsage: { "resolved-qa": {} } });',
    '}',
  ].join('\n'));
  const config = join(repo, 'global.json'), file = join(repo, 'delivery.json');
  const developer = { actual_runtime: 'manual', actual_model: 'developer', actual_host: 'dev-host' };
  await writeFile(config, JSON.stringify({
    dev: { runtime: 'codex', model: 'dev-default' },
    qa: { runtime: 'claude', model: 'qa-default', effort: 'high', where: 'via-ci' },
    runtimes: { claude: { kind: 'claude', node_script_path: script }, custom: {
      kind: 'generic-cli', binary_path: process.execPath, args: ['{{model}}', '{{effort}}', '{{allowed_tools}}'],
    } },
    checks: { 'self-check': [process.execPath, '-e',
      'require("node:fs").appendFileSync(' + JSON.stringify(selfTrace) + ', "self\\n")'] },
    tool_profiles: { 'qa-readonly': { allowed_tools: ['Read'] } },
    execution_targets: { 'via-ci': { kind: 'gitlab-ci', api_base_url: 'http://127.0.0.1/api/v4',
      project_id: 12, token_env: 'ROLE_FIXTURE_UNUSED_TOKEN', ref: 'verify', job_name: 'verify',
      expected_ref_sha: expectedRef, artifact_paths: [] } },
  }));
  await writeFile(file, JSON.stringify({ planKey, baseSha: base, candidateSha: candidate, developer,
    developProfile: 'dev', testProfile: 'qa', selfCheckCommand: 'self-check',
    fixedCheckCommands: ['ci-verify'], supplementCommands: [] }));
  const flags = ['--project', repo, '--global', config];
  const role = (...args: string[]) => exec(process.execPath, [cli, 'role', ...args, ...flags, '--json']);
  const setQa = (model: string, runtime = 'claude') =>
    role('set', '--plan-key', planKey, '--role', 'qa', '--runtime', runtime, '--model', model);
  const stdout: string[] = [];
  t.mock.method(console, 'log', (message: string) => stdout.push(message));
  const deliver = (...args: string[]) => runWorkflowCommand('delivery', [...flags, '--request', file, ...args]);
  await setQa('unverified', 'custom');
  await assert.rejects(deliver('--probe-qa'), /未经验证/);
  assert.equal(runs.length, 0);
  await setQa('probe-rejected');
  await assert.rejects(deliver('--probe-qa'), /QA probe failed/);
  assert.equal(runs.length, 0);
  const notes = join(repo, 'notes.json');
  await writeFile(notes, JSON.stringify([{ note_id: 'probe-note', actor: userInfo().username, body: '/agent test',
    request: { project: repo, issue: planKey, request_id: 'dispatch-probe', candidate_sha: candidate,
      spec_revision: base, profile: 'qa' } }]));
  await assert.rejects(lifecycle('dispatch', [...flags, '--once', '--recipe', file, '--notes', notes, '--probe-qa']), /QA probe failed/);
  assert.equal(runs.length, 0);
  assert.equal(await store.readState('dispatch-probe'), undefined);
  await assert.rejects(readFile(selfTrace), { code: 'ENOENT' });
  await setQa('new-qa');
  assert.equal(await deliver('--probe-qa'), 1);
  const original = JSON.parse(stdout.at(-1)!);
  assert.equal(original.stage, 'Paused');
  assert.equal(original.paused_from_stage, 'Testing');
  assert.equal(runs.length, 1);
  assert.equal(JSON.parse((await store.readArtifact(original.runId, 'override.json'))!).qa.model, 'new-qa');
  const manifest = await store.readArtifact(original.runId, 'delivery-input.json');
  const telemetry = JSON.parse((await store.readArtifact(original.runId, 'telemetry.json'))!);
  assert.deepEqual(telemetry.totals, { inputTokens: 16, outputTokens: 4, cachedInputTokens: 6 });
  assert.deepEqual(telemetry.stages.map(({ requestedEffort, inputTokens, outputTokens, cachedInputTokens, usageSource, observedModel }) =>
    ({ requestedEffort, inputTokens, outputTokens, cachedInputTokens, usageSource, observedModel })), [{
    requestedEffort: 'high', inputTokens: 16, outputTokens: 4, cachedInputTokens: 6, usageSource: 'claude:result.usage',
    observedModel: 'resolved-qa',
  }]);

  const reverify = (...args: string[]) => lifecycle('reverify', [...flags, '--run', original.runId, ...args]);
  await withLease(repo, original.runId, async () => {
    await assert.rejects(reverify('--probe-qa'), /Lease .* is already held/);
  });
  await role('set', '--plan-key', planKey, '--role', 'qa', '--model', 'reverified-qa', '--effort', 'default');
  await withWorktree(repo, original.runId, candidate, async cwd => {
    await writeFile(join(cwd, 'feature.txt'), 'Retained draft\n');
    await assert.rejects(lifecycle('reverify', [...flags, '--run', original.runId]), /unsubmitted work/);
    assert.equal(await readFile(join(cwd, 'feature.txt'), 'utf8'), 'Retained draft\n');
    assert.equal(runs.length, 1);
  });
  assert.equal(await lifecycle('reverify', [...flags, '--run', original.runId]), 0);
  const next = JSON.parse(stdout.at(-1)!);
  assert.equal(next.stage, 'AwaitingMerge');
  assert.notEqual(next.runId, original.runId);
  assert.notEqual(next.requestId, original.requestId);
  assert.equal(next.candidateSha, original.candidateSha);
  assert.deepEqual(next.developer, developer);
  assert.ok(!next.history.includes('Developing'));
  const nextTelemetry = JSON.parse((await store.readArtifact(next.runId, 'telemetry.json'))!);
  assert.deepEqual(nextTelemetry.totals, { inputTokens: null, outputTokens: null, cachedInputTokens: null });
  assert.deepEqual(nextTelemetry.stages.map(({ requestedEffort, inputTokens, outputTokens, cachedInputTokens, usageSource, observedModel }) =>
    ({ requestedEffort, inputTokens, outputTokens, cachedInputTokens, usageSource, observedModel })), [{
    requestedEffort: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, usageSource: 'unavailable',
    observedModel: null,
  }]);
  assert.equal(await store.readArtifact(original.runId, 'delivery-input.json'), manifest);
  assert.deepEqual(await store.readState(original.runId), original);
  assert.equal(await readFile(selfTrace, 'utf8'), 'self\n');
  assert.equal(runs.length, 2);
  const ids = runs.map(vars => vars.find(item => item.key === 'CLIENT_REQUEST_ID')?.value);
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  const calls = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(calls.map(({ model, probe }) => [model, probe]), [
    ['probe-rejected', true], ['probe-rejected', true], ['new-qa', true], ['new-qa', false], ['reverified-qa', false],
  ]);
  assert.equal(calls.at(-1).effort, null);

  await role('set', '--plan-key', planKey, '--role', 'qa', '--model', 'probe-rejected', '--effort', 'high');
  await assert.rejects(reverify('--probe-qa'), /QA probe failed/);
  assert.equal(runs.length, 2);
  assert.equal(await store.readArtifact(original.runId, 'delivery-input.json'), manifest);
  assert.deepEqual(await store.readState(original.runId), original);

  const historicalStage = { stage: 'develop', runtime: 'codex', model: 'legacy', host: 'dev-host',
    durationMs: 100, surface: 'headless' };
  await store.writeArtifact(original.runId, 'telemetry.json',
    JSON.stringify({ stages: [historicalStage, ...telemetry.stages], checks: telemetry.checks }));
  assert.equal(await lifecycle('resume', [...flags, '--run', original.runId]), 1);
  const resumed = JSON.parse(stdout.at(-1)!);
  assert.equal(resumed.stage, 'Paused');
  assert.equal(resumed.paused_from_stage, 'Testing');
  const accumulated = JSON.parse((await store.readArtifact(original.runId, 'telemetry.json'))!);
  assert.deepEqual(accumulated.stages[0], historicalStage);
  assert.deepEqual(accumulated.stages.map(({ inputTokens }) => inputTokens), [undefined, 16, 16]);
  assert.deepEqual(accumulated.totals, { inputTokens: 32, outputTokens: 8, cachedInputTokens: 12 });
  assert.equal(JSON.parse((await role('show', '--run', original.runId)).stdout).roles.qa.model, 'new-qa');
  assert.equal(await lifecycle('approve', [...flags, '--merge', '--run', next.runId]), 0);
  assert.equal(JSON.parse((await role('show', '--plan-key', planKey)).stdout).roles.qa.model, 'qa-default');
  assert.equal(JSON.parse((await role('show', '--run', next.runId)).stdout).roles.qa.model, 'reverified-qa');
  await writeFile(join(repo, 'design.md'), '# Changed approved design\n');
  await git(repo, ['add', 'design.md']);
  await commit('-m', 'Change approved design');
  const updatedSpec = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await backend.syncPlanByKey({ designRef: 'design.md', specRevision: updatedSpec }, [task]);
  const pipelineCount = runs.length;
  const priorTrace = await readFile(trace, 'utf8');
  await assert.rejects(reverify('--probe-qa'), /Approved design or task changed/);
  assert.equal(runs.length, pipelineCount);
  assert.equal(await readFile(trace, 'utf8'), priorTrace);
});

async function localRoleCheckFixture(t: import('node:test').TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-local-role-check-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const repo = join(root, 'project'), store = new FileStateStore(repo);
  await mkdir(join(repo, '.workflow'), { recursive: true });
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Approved review fixture\n');
  await writeFile(join(repo, 'feature.txt'), 'Before development\n');
  await git(repo, ['add', 'design.md', 'feature.txt']);
  const tree = (await git(repo, ['write-tree'])).trim();
  const base = (await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-m', 'Approved design'])).trim();
  await git(repo, ['update-ref', 'refs/heads/main', base]);
  const planKey = 'local-qa-switch';
  await new LocalTaskBackend(repo).syncPlanByKey({ designRef: 'design.md', specRevision: base }, [{
    plan_key: planKey, depth: 'feature', risks: [], depends_on: [], write_paths: ['feature.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify the development handoff', command: 'fixed-e2e' }],
  }]);

  const release = join(root, 'release-development'), trace = join(root, 'runtime-events');
  const script = join(root, 'agent.mjs');
  await writeFile(script, `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
const raw = readFileSync(0, 'utf8');
const trace = ${JSON.stringify(trace)};
if (!raw.startsWith('{')) {
  appendFileSync(trace, 'probe\\n');
  throw new Error('Unexpected probe');
}
const p = JSON.parse(raw);
const { actual_runtime, actual_model, actual_host: runner_host } = p.identity;
appendFileSync(trace, p.stage + ':' + actual_model + '\\n');
if (p.stage === 'develop') {
  while (!existsSync(${JSON.stringify(release)})) await setTimeout(25);
  writeFileSync('feature.txt', 'Candidate from developer\\n');
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], '{"completed":true}');
} else {
  const proof = p.directives.evidence.find(item => item.command_id === 'fixed-e2e' && item.exit_code === 0);
  const result = { request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,
    status: 'passed', summary: 'The fixed check passed', acceptance: [{ acceptance_id: 'AC-1',
      status: 'passed', executed: true, producer: proof.producer, evidence_ref: proof.evidence_ref,
      runner_host, actual_runtime, actual_model }] };
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(result) }));
}
`);
  const localActor = userInfo().username, global = join(root, 'global.json');
  const fixedCheck = [process.execPath, '-e',
    'require("node:fs").appendFileSync(process.argv[1], "fixed-check\\n")', trace];
  await writeFile(global, JSON.stringify({
    dev: { runtime: 'codex', model: 'fixture-developer' },
    qa: { runtime: 'claude', model: 'default-reviewer', effort: 'high' },
    runtimes: { codex: { kind: 'codex', node_script_path: script }, claude: { kind: 'claude', node_script_path: script },
      secondary: { kind: 'claude', node_script_path: script } },
    checks: { 'self-check': [process.execPath, '--version'], 'fixed-e2e': fixedCheck },
    execution_targets: { 'second-test-location': { kind: 'local', commands: {
      'fixed-e2e': { binary_path: fixedCheck[0], args: fixedCheck.slice(1) },
    } } },
  }));
  const setConfig = (patch: object = {}) => writeFile(join(repo, '.workflow/project.yaml'), JSON.stringify({
    allowed_trigger_users: [localActor], max_reverify: 1, ...patch,
  }));
  await setConfig();
  const run = (...args: string[]) => exec(process.execPath, [cli, ...args, '--project', repo, '--global', global], {
    env: { ...process.env, HOME: root, AGENT_WORKFLOW_ORCA: '0', AGENT_WORKFLOW_PROGRESS: '0' },
    timeout: 25_000,
  });
  const setQa = (model: string) => run('role', 'set', '--plan-key', planKey, '--role', 'qa', '--model', model, '--json');
  await setQa('original-reviewer');
  const start = () => run('run', 'delivery', '--plan-key', planKey).then(({ stdout }) => JSON.parse(stdout));
  const check = (id: string, ...args: string[]) => run('role', 'check', '--run', id, '--role', 'qa', '--json', ...args);
  const releaseDevelopment = () => writeFile(release, 'go\n');
  return { root, repo, store, planKey, localActor, trace, run, setQa, setConfig, start, check, releaseDevelopment };
}

async function roleCheckSnapshot(root: string) {
  const { readdir } = await import('node:fs/promises');
  const entries = await readdir(root, { recursive: true });
  return Promise.all(entries.sort().map(async entry => {
    const path = join(root, entry), stat = await lstat(path);
    const digest = stat.isFile() ? createHash('sha256').update(await readFile(path)).digest('hex') : undefined;
    return [entry, stat.ino, stat.mode, stat.mtimeMs, digest];
  }));
}

test('local role check previews the stored QA and pending choice during active development and after handoff', async t => {
  const f = await localRoleCheckFixture(t);
  const delivery = f.start();
  let deliveryFailure: unknown;
  void delivery.catch(error => { deliveryFailure = error; });
  const { setTimeout: delay } = await import('node:timers/promises');
  try {
    const started = Date.now();
    while (!(await readFile(f.trace, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    })).includes('develop:fixture-developer')) {
      if (deliveryFailure) throw deliveryFailure;
      if (Date.now() - started > 10_000) assert.fail('Fixture developer did not start');
      await delay(25);
    }
    const [runId] = await f.store.listRunIds();
    assert.ok(runId);
    const active = await f.store.readState<{ stage: string }>(runId);
    assert.equal(active?.stage, 'Developing');
    assert.equal(await f.store.readArtifact(runId, 'handoff.json'), undefined);
    await f.setQa('pending-reviewer');
    const before = await roleCheckSnapshot(f.root);
    const pending = JSON.parse((await f.check(runId)).stdout);
    assert.equal(pending.originalQa.model, 'original-reviewer');
    assert.equal(pending.proposedQa.model, 'pending-reviewer');
    assert.deepEqual([pending.authorization.source, pending.authorization.actor, pending.authorization.allowed],
      ['local', f.localActor, true]);
    assert.equal(pending.handoff.status, 'waiting');
    const preview = JSON.parse((await f.check(runId, '--runtime', 'secondary', '--where', 'second-test-location',
      '--effort', 'default')).stdout);
    assert.deepEqual([preview.proposedQa.runtime, preview.proposedQa.model, preview.proposedQa.where,
      preview.proposedQa.requestedEffort], ['secondary', 'pending-reviewer', 'second-test-location', null]);
    assert.equal(preview.handoff.status, 'waiting');
    await assert.rejects(f.check(runId, '--effort', 'minimal'), /框架支持/);
    await assert.rejects(f.check(runId, '--where', 'unknown-location'), /execution_target/);
    await assert.rejects(f.check(runId, '--model', 'invalid\nmodel'));
    await assert.rejects(f.check(runId, '--plan-key', f.planKey));
    await assert.rejects(f.check(runId, '--apply'));
    await assert.rejects(f.check('../invalid'));
    await assert.rejects(f.check('missing-run'));
    assert.deepEqual(await roleCheckSnapshot(f.root), before);
  } finally {
    await f.releaseDevelopment();
    await delivery.catch(() => {});
  }

  const original = await delivery;
  assert.equal(original.stage, 'AwaitingMerge');
  const before = await roleCheckSnapshot(f.root);
  const ready = JSON.parse((await f.check(original.runId, '--model', 'proposed-reviewer')).stdout);
  assert.deepEqual([ready.originalQa.model, ready.proposedQa.model, ready.handoff.status],
    ['original-reviewer', 'proposed-reviewer', 'ready']);
  assert.deepEqual([ready.budget.usedAttempts, ready.budget.limit], [0, 1]);
  assert.match(await readFile(f.trace, 'utf8'), /test:original-reviewer/);
  assert.deepEqual(await roleCheckSnapshot(f.root), before);

  const draftRef = `refs/agent-workflow/drafts/${original.runId}`;
  await git(f.repo, ['update-ref', draftRef, original.candidateSha]);
  const beforeDraftCheck = await roleCheckSnapshot(f.root);
  try {
    await assert.rejects(f.check(original.runId), (error: { code: number; stdout: string }) => {
      assert.equal(error.code, 1);
      assert.match(JSON.parse(error.stdout).handoff.detail, /unsubmitted work/);
      return true;
    });
    assert.deepEqual(await roleCheckSnapshot(f.root), beforeDraftCheck);
    await assert.rejects(f.run('reverify', '--run', original.runId, '--probe-qa'), /unsubmitted work/);
    assert.equal(await git(f.repo, ['rev-parse', draftRef]), original.candidateSha + '\n');
  } finally {
    await git(f.repo, ['update-ref', '-d', draftRef]);
  }

  const handoff = await f.store.readArtifact(original.runId, 'handoff.json');
  assert.ok(handoff);
  await f.store.writeArtifact(original.runId, 'handoff.json', JSON.stringify({
    ...JSON.parse(handoff), candidate_sha: 'f'.repeat(40),
  }));
  const beforeInvalid = await roleCheckSnapshot(f.root);
  await assert.rejects(f.check(original.runId), (error: { code: number; stdout: string }) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).handoff.status, 'invalid');
    return true;
  });
  assert.deepEqual(await roleCheckSnapshot(f.root), beforeInvalid);
});

test('local role check rejects unapproved system accounts and exhausted candidates without reserving evidence', async t => {
  const f = await localRoleCheckFixture(t);
  await f.releaseDevelopment();
  const original = await f.start();
  assert.equal(original.stage, 'AwaitingMerge');
  const runId = original.runId;
  const runs = join(f.repo, '.agent-runtime', 'runs');
  const originalTrace = await readFile(f.trace, 'utf8');
  const priorEvidence = await roleCheckSnapshot(runs);
  const rejected = async (command: Promise<{ stdout: string; stderr: string }>) => {
    try { await command; } catch (error) {
      const result = error as { code: number; stdout: string; stderr: string };
      assert.equal(result.code, 1, result.stderr);
      return result;
    }
    assert.fail('Expected the command to reject the switch');
  };

  await f.setConfig({ allowed_trigger_users: [f.localActor + '-other'] });
  const readonly = await roleCheckSnapshot(f.root);
  const unauthorized = JSON.parse((await rejected(f.check(runId))).stdout);
  assert.deepEqual([unauthorized.authorization.source, unauthorized.authorization.actor, unauthorized.authorization.allowed],
    ['local', f.localActor, false]);
  assert.deepEqual(await roleCheckSnapshot(f.root), readonly);
  assert.match((await rejected(f.run('reverify', '--run', runId, '--force-reverify', '--probe-qa'))).stderr,
    /authorized trigger user/);
  assert.deepEqual(await roleCheckSnapshot(runs), priorEvidence);
  assert.equal(await readFile(f.trace, 'utf8'), originalTrace);

  await f.setConfig({ qa: { effort: 'low' } });
  await f.setQa('next-reviewer');
  const stale = JSON.parse((await f.check(runId)).stdout);
  assert.equal(stale.originalQa, null);
  assert.equal(stale.proposedQa.model, 'next-reviewer');
  await assert.rejects(f.run('approve', '--merge', '--run', runId), /Run configuration changed/);
  await f.setConfig();
  const fresh = JSON.parse((await f.run('reverify', '--run', runId)).stdout);
  assert.equal(fresh.stage, 'AwaitingMerge');
  assert.equal(fresh.candidateSha, original.candidateSha);
  assert.equal(fresh.reverifyAttempts, 1);
  assert.notEqual(fresh.requestId, original.requestId);
  const beforeLimit = await roleCheckSnapshot(f.root);
  const limited = JSON.parse((await rejected(f.check(runId))).stdout);
  assert.equal(limited.authorization.allowed, true);
  assert.equal(limited.handoff.status, 'limit');
  assert.deepEqual([limited.budget.usedAttempts, limited.budget.limit], [1, 1]);
  assert.deepEqual(await roleCheckSnapshot(f.root), beforeLimit);
  const beforeExecution = await roleCheckSnapshot(runs);
  assert.match((await rejected(f.run('reverify', '--run', runId, '--probe-qa'))).stderr, /\[AW_REVERIFY_LIMIT\]/);
  assert.deepEqual(await roleCheckSnapshot(runs), beforeExecution);
  assert.equal(await readFile(f.trace, 'utf8'), originalTrace + 'fixed-check\ntest:next-reviewer\n');
});
