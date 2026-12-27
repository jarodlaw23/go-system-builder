import { approveFixtureFix } from './review-helper.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { deliveryRecipe, formatExecutionTopology, formatTopologySummary, MAX_QA_SUPPLEMENT_ROUNDS, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { validateContract } from '../dist/contracts/validator.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha, resolveCommit } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const runRef = (id: string) => 'refs/agent-workflow/runs/' + id;
const build = 'offline-build';
const upstream = 'receipt.record';
const downstream = 'receipt.acknowledge';
const gitAuthor = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];

async function fixture(t: TestContext, reply = 'fenced') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-ux-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const workflow = join(repo, '.workflow');
  const designPath = join(workflow, 'design.json');
  const recipePath = join(workflow, 'delivery.json');
  const yamlPath = join(workflow, 'delivery-recipe.yaml');
  const supplementFailure = reply === 'test_defect';
  const repair = reply.endsWith('-fix');
  const failsCheck = repair || ['product_defect', 'test_defect', 'design_defect', 'failed-pass'].includes(reply);
  const checkFile = supplementFailure ? 'tests/receipt-check.txt' : 'receipt.txt';
  await mkdir(workflow, { recursive: true });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const designRef = 'design.md';
  await writeFile(join(repo, designRef), '# Receipt workflow\n');
  await writeFile(join(repo, 'receipt.txt'), 'pending\n');
  if (supplementFailure) {
    await mkdir(join(repo, 'tests'));
    await writeFile(join(repo, checkFile), 'pending\n');
  }
  await git(repo, ['add', '.']);
  await git(repo, [...gitAuthor, 'commit', '-qm', 'Approve design']);
  const baseSha = await headSha(repo);
  const task = {
    plan_key: upstream, depth: 'feature', risks: [], depends_on: [],
    write_paths: supplementFailure ? ['receipt.txt', 'tests'] : ['receipt.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify the recorded receipt.' }],
  } satisfies TaskSpec;
  if (reply === 'optional') task.acceptance.push({
    id: 'AC-2', required: false, description: 'Verify the optional receipt note.',
  });
  await writeFile(designPath, JSON.stringify({
    approval: { designRef, specRevision: baseSha },
    tasks: [task, { ...task, plan_key: downstream, depends_on: [upstream] }],
  }));
  const recipe = {
    planKey: upstream, baseSha, developProfile: 'dev', testProfile: 'qa',
    selfCheckCommand: 'self', supplementCommands: supplementFailure ? ['receipt'] : [],
    fixedCheckCommands: supplementFailure ? [] : ['receipt'],
    ...(repair || ['product_defect', 'test_defect'].includes(reply) ? { fixProfile: 'dev' } : {}),
  } satisfies DeliveryRecipe;
  await writeFile(recipePath, JSON.stringify(recipe));

  const capture = join(root, 'qa-prompt.json');
  const runtime = join(root, 'agent.mjs');
  await writeFile(runtime, 'const reply = ' + JSON.stringify(reply) + '\nconst capture = ' + JSON.stringify(capture) + '\n' + [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "const prompt = JSON.parse(readFileSync(0, 'utf8'));",
    "const emit = value => console.log(JSON.stringify({type: 'result', is_error: false, result: value}));",
    "if (prompt.stage === 'develop' || prompt.stage === 'fix') {",
    "  if (prompt.stage === 'fix') writeFileSync(capture + '.fix', JSON.stringify(prompt));",
    "  if (prompt.stage === 'fix' && reply.endsWith('-fix')) {",
    "    const reason = 'Requires another authorized file.\\n/private/example/draft';",
    "    const result = reply === 'blocked-fix' ? {completed: false, blocked_reason: reason + ' ' + 'x'.repeat(400)}",
    "      : {completed: true, handoff: reply === 'legacy-fix' ? reason : {summary: reason}};",
    "    writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify(result));",
    "    process.exit(0);",
    "  }",
    "  const path = prompt.stage === 'fix' && reply === 'test_defect' ? 'tests/receipt-check.txt' : 'receipt.txt';",
    "  appendFileSync(path, prompt.stage === 'develop' ? 'recorded\\n' : 'approved\\n');",
    "  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], '{\"completed\":true}');",
    "} else {",
    "  if (prompt.stage !== 'test') throw Error('Unexpected fixture stage');",
    "  const firstQa = !existsSync(capture);",
    "  writeFileSync(capture, JSON.stringify(prompt));",
    "  const proof = prompt.directives.evidence.find(entry => Object.hasOwn(entry, 'exit_code'));",
    "  if (!proof) { emit(JSON.stringify({supplement_commands: ['receipt']})); process.exit(0); }",
    "  const { producer, evidence_ref, exit_code } = proof;",
    "  const { actual_runtime, actual_model, actual_host: runner_host } = prompt.identity;",
    "  const result = { request_id: prompt.request_id, tested_commit: prompt.candidate_sha,",
    "    build_id: prompt.directives.build_id, status: 'passed', summary: 'Receipt verified.', acceptance: [{",
    "      acceptance_id: 'AC-1', executed: true, status: 'passed', producer, evidence_ref, runner_host, actual_runtime, actual_model,",
    "    }] };",
    "  if (exit_code === 1 && (reply.endsWith('_defect') || reply.endsWith('-fix'))) {",
    "    result.status = result.acceptance[0].status = 'failed'; result.failure_kind = reply.endsWith('-fix') ? 'product_defect' : reply;",
    "    result.summary = 'Independent receipt check failed.';",
    "  }",
    "  if (reply === 'optional') result.acceptance.push({ ...result.acceptance[0],",
    "    acceptance_id: 'AC-2', executed: false, status: 'not_run', evidence_ref: null });",
    "  if (reply === 'extra-key') result.unexpected = true;",
    "  if (reply.startsWith('echo-')) {",
    "    if (reply !== 'echo-session') result.route = prompt.directives.route;",
    "    if (reply !== 'echo-route') result.session_id = prompt.directives.session_id;",
    "    if (reply === 'echo-bad-route') result.route.evidenceLevel = 999;",
    "    if (reply === 'echo-bad-session' || (reply === 'echo-retry' && firstQa)) result.session_id = 'not-this-session';",
    "    if (reply === 'echo-extra') result.unexpected = 'never print this value';",
    "    if (reply === 'echo-nested') result.acceptance[0].route = result.route;",
    "    if (reply === 'echo-missing') delete result.acceptance[0].executed;",
    "    if (reply === 'echo-invalid') result.status = 'approved';",
    "    if (reply === 'echo-commit') result.tested_commit = prompt.candidate_sha.slice(0, 8);",
    "    if (reply === 'echo-request') result.request_id += 'a';",
    "    if (reply === 'echo-evidence') result.acceptance[0].evidence_ref = evidence_ref.replace(/([a-f0-9])\\.json$/, (_, x) => (x === 'f' ? '0' : 'f') + '.json');",
    "    if (reply === 'echo-duplicate') result.acceptance.push(result.acceptance[0]);",
    "    if (reply === 'echo-unexecuted') Object.assign(result.acceptance[0], { executed:false, status:'not_run', evidence_ref:null });",
    "    if (reply === 'echo-empty') result.acceptance = [];",
    "    if (reply === 'echo-failed') Object.assign(result, {status:'failed',failure_kind:'test_defect'});",
    "    if (reply === 'echo-blocked') Object.assign(result, {status:'blocked',failure_kind:'quota'});",
    "    if (reply === 'echo-inconclusive') Object.assign(result, {status:'inconclusive',failure_kind:'insufficient_evidence'});",
    "  }",
    "  if (reply === 'wrong-build') result.build_id = 'unrelated-build';",
    "  if (reply === 'wrong-request' || (reply === 'retry-qa' && firstQa)) result.request_id = 'other-request';",
    "  const sha = prompt.candidate_sha;",
    "  if (reply.startsWith('typo-')) {",
    "    const count = Number(reply.at(-1));",
    "    result.tested_commit = [...sha.slice(0, count)].map(c => c === '0' ? '1' : '0').join('') + sha.slice(count);",
    "  }",
    "  if (reply === 'prefix') result.tested_commit = sha.slice(0, 7);",
    "  if (reply === 'short-prefix') result.tested_commit = sha.slice(0, 6);",
    `  if (reply === 'base-commit') result.tested_commit = ${JSON.stringify(baseSha)};`,
    "  if (reply === 'wrong-producer') result.acceptance[0].producer = 'qa_supplement';",
    "  const delimiter = String.fromCharCode(96).repeat(3);",
    "  const fence = delimiter + 'json\\r\\n' + JSON.stringify(result) + '\\r\\n' + delimiter;",
    "  const resultText = reply === 'plain' ? 'The receipt appears correct.'",
    "    : reply === 'multiple' ? fence + '\\n\\n' + fence",
    "    : reply === 'mixed' ? fence + '\\n\\n' + delimiter + 'python\\npass\\n' + delimiter",
    "    : 'Receipt evaluation complete.\\r\\n' + fence;",
    "  emit(resultText);",
    "}",
  ].join('\n'));
  const profile = { model: 'offline-fixture', agent_host: 'local', execution_target: 'local', environment_target: 'isolated' };
  const noop = { command: process.execPath, args: ['--version'] };
  const config = {
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: { ...profile, runtime: 'codex', tool_profile: 'write' }, qa: { ...profile, runtime: 'claude', tool_profile: 'read' } },
    runtimes: { codex: { kind: 'codex', node_script_path: runtime }, claude: { kind: 'claude', node_script_path: runtime } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      receipt: failsCheck ? { binary_path: process.execPath, args: ['-e',
        "require('node:assert/strict').match(require('node:fs').readFileSync(process.argv[1], 'utf8'), /approved/)",
        checkFile] } : { binary_path: 'git', args: ['grep', '-q', 'recorded', '--', 'receipt.txt'] },
    } } },
    environment_targets: { isolated: {
      kind: 'isolated_test', expected_build_id: build, prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: 'offline-build'}));",
      ] },
    } },
  };
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  const run = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await exec(process.execPath, [cli, ...args, '--global', configPath, '--project', repo],
        { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root } });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      if (typeof failure.code !== 'number') throw error;
      return failure;
    }
  };
  const approve = async () => {
    const result = await run('approve');
    assert.equal(result.code, 0, result.stderr);
  };
  return {
    root, repo, baseSha, recipe, recipePath, designPath, yamlPath, config, configPath, capture, run, approve,
    store: new FileStateStore(repo), backend: new LocalTaskBackend(repo),
  };
}

test('default design and delivery requests support fenced QA and explicit approval of the pinned local candidate', async t => {
  const f = await fixture(t);
  const design = await f.run('run', 'design');
  assert.equal(design.code, 0, design.stderr);
  assert.equal(JSON.parse(design.stdout).routes[0].plan_key, upstream);
  assert.equal(await f.backend.get(upstream), undefined);
  await f.approve();
  await assert.rejects(f.backend.assertReady(downstream), /waiting on receipt\.record/);

  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.notEqual(state.candidateSha, f.baseSha);
  assert.equal(state.passedQaSha, state.candidateSha);
  assert.equal(await resolveCommit(f.repo, runRef(state.runId)), state.candidateSha);
  assert.equal(await headSha(f.repo), f.baseSha);

  const prompt = JSON.parse(await readFile(f.capture, 'utf8'));
  assert.equal(prompt.stage, 'test');
  assert.match(prompt.directives.instructions, /single raw JSON object/);
  assert.match(prompt.directives.instructions, /unexecuted AC use skipped or not_run and a null evidence_ref/);
  const shape = prompt.directives.required_result_shape;
  assert.deepEqual(Object.keys(shape).sort(), [
    'acceptance', 'actual_host', 'actual_model', 'actual_runtime', 'build_id', 'failure_kind',
    'request_id', 'status', 'summary', 'tested_commit',
  ]);
  assert.deepEqual(Object.keys(shape.acceptance[0]).sort(),
    ['acceptance_id', 'actual_model', 'actual_runtime', 'evidence_ref', 'executed', 'producer', 'runner_host', 'status']);
  assert.equal(shape.request_id, state.requestId);
  assert.equal(shape.tested_commit, state.candidateSha);
  assert.equal(shape.build_id, build);
  assert.match(shape.failure_kind, /failed: product_defect \| test_defect \| design_defect/);
  const result = JSON.parse((await f.store.readArtifact(state.runId, 'result.json'))!);
  validateContract('result', result);
  const [proof] = prompt.directives.evidence;
  assert.equal(result.acceptance[0].producer, proof.producer);
  assert.equal(result.acceptance[0].evidence_ref, proof.evidence_ref);
  assert.equal(result.status, 'passed');
  assert.ok(!Object.hasOwn(result, 'failure_kind'));

  const merged = await f.run('approve', '--merge', '--run', state.runId);
  assert.equal(merged.code, 0, merged.stderr);
  assert.equal(JSON.parse(merged.stdout).stage, 'Done');
  assert.equal((await f.backend.assertReady(downstream)).task.plan_key, downstream);
  assert.equal(await headSha(f.repo), f.baseSha);
});

for (const [mode, expected] of [
  ['multiple', /exactly one JSON code fence/],
  ['mixed', /exactly one JSON code fence/],
  ['plain', /exactly one JSON code fence/],
  ['extra-key', /additional properties/],
  ['wrong-build', /identity drift/],
  ['wrong-request', /QA report identity drift: request_id .*got other-request/],
  ['typo-3', /QA report identity drift: tested_commit/],
  ['short-prefix', /QA report identity drift: tested_commit/],
  ['base-commit', /QA report identity drift: tested_commit/],
  ['wrong-producer', /mismatched producer/],
] as const) {
  test('QA fails closed for ' + mode + ' output', async t => {
    const f = await fixture(t, mode);
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
    const state = JSON.parse(delivery.stdout) as DeliveryState;
    assert.equal(state.stage, 'Paused');
    assert.equal(state.paused_from_stage, 'Testing');
    assert.match(state.reason!, expected);
    assert.equal(await f.store.readArtifact(state.runId, 'result.json'), undefined);
  });
}

for (const mode of ['route','session','both','retry','failed','blocked','inconclusive']) {
  test('QA input echo preserves verdict, proof and request: ' + mode, async t => {
    const f = await fixture(t, 'echo-' + mode);
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    let state: DeliveryState = JSON.parse(delivery.stdout);
    if (mode === 'retry') {
      assert.equal(state.stage, 'Paused');
      assert.match(state.reason!, /session_id/);
      const resumed = await f.run('resume', '--run', state.runId);
      const next = JSON.parse(resumed.stdout);
      assert.equal(next.requestId, state.requestId);
      state = next;
    }
    const verdict = ['failed','blocked','inconclusive'].includes(mode) ? mode : 'passed';
    assert.equal(state.stage, verdict === 'passed' ? 'AwaitingMerge' : 'Paused', state.reason);
    const report = JSON.parse((await f.store.readArtifact(state.runId, 'result.json'))!);
    assert.equal(report.status, verdict);
    assert.equal(report.route, undefined);
    assert.equal(report.session_id, undefined);
    assert.equal(JSON.parse((await f.store.readArtifact(state.runId, 'result-seal.json'))!).requestId, state.requestId);
    assert.match((await f.store.readArtifact(state.runId, 'transcript.jsonl'))!, /QA input echo removed/);
  });
}

for (const [mode, reason] of [
  ['bad-route', /\/route/], ['bad-session', /\/session_id/], ['extra', /\/unexpected/],
  ['nested', /\/acceptance\/0\/route/], ['missing', /\/acceptance\/0\/executed/],
  ['invalid', /Invalid result/], ['commit', /identity drift/], ['request', /identity drift/],
  ['evidence', /evidence/i], ['duplicate', /acceptance|duplicate/i], ['empty', /Invalid result/],
  ['unexecuted', /acceptance|required/i],
] as const) {
  test('QA echoed context cannot excuse ' + mode, async t => {
    const f = await fixture(t, 'echo-' + mode);
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    const state = JSON.parse(delivery.stdout);
    assert.equal(state.stage, 'Paused');
    assert.match(state.reason, reason);
    assert.doesNotMatch(state.reason, /never print this value/);
    assert.equal(await f.store.readArtifact(state.runId, 'result-seal.json'), undefined);
  });
}

for (const mode of ['typo-1', 'typo-2', 'prefix']) {
  test(`synchronous QA records commit normalization for ${mode}`, async t => {
    const f = await fixture(t, mode);
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
    const state = JSON.parse(delivery.stdout) as DeliveryState;
    assert.equal(state.stage, 'AwaitingMerge');
    const result = JSON.parse((await f.store.readArtifact(state.runId, 'result.json'))!);
    assert.equal(result.tested_commit, state.candidateSha);
    const transcript = (await f.store.readArtifact(state.runId, 'transcript.jsonl'))!.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(transcript.filter(entry => entry.type === 'workflow' &&
      entry.text.startsWith('QA tested_commit normalized:') && entry.text.endsWith(state.candidateSha)).length, 1);
  });
}

test('retrying the same QA request keeps one telemetry entry for the fixed receipt', async t => {
  const f = await fixture(t, 'retry-qa');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
  const paused = JSON.parse(delivery.stdout) as DeliveryState;
  const resumed = await f.run('resume', '--run', paused.runId);
  assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
  const state = JSON.parse(resumed.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.requestId, paused.requestId);
  const telemetry = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  assert.equal(telemetry.checks.filter(check => check.commandId === 'receipt' && check.evidenceRef?.startsWith('fixed-')).length, 1);
});

for (const mode of ['blocked-fix', 'noop-fix', 'legacy-fix']) {
  test(`a ${mode} reply reports a sanitized reason and preserves the development handoff`, async t => {
    const f = await fixture(t, mode);
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
    const state = JSON.parse(delivery.stdout) as DeliveryState;
    assert.equal(state.paused_from_stage, 'FixingProduct');
    const prefix = mode === 'blocked-fix' ? 'Fix blocked: ' : 'Fix must produce a new candidate SHA: ';
    assert.ok(state.reason?.startsWith(prefix + 'Requires another authorized file. [本机路径]'), state.reason);
    assert.doesNotMatch(state.reason!, /[\r\n]|\/private\//);
    assert.ok(state.reason!.slice(prefix.length).length <= 300);
    const handoff = JSON.parse((await f.store.readArtifact(state.runId, `edit-handoff-${state.candidateSha}.json`))!);
    assert.deepEqual(handoff, { stage: 'develop', candidateSha: state.candidateSha, previousSha: f.baseSha, handoff: {} });
  });
}

for (const [kind, producer, repairStage] of [
  ['product_defect', 'ci_fixed', 'FixingProduct'],
  ['test_defect', 'qa_supplement', 'FixingTest'],
] as const) {
  test(`${producer} assertion failure reaches independent QA and routes to ${repairStage}`, async t => {
    const f = await fixture(t, kind);
    if (producer === 'ci_fixed') await writeFile(f.configPath, JSON.stringify({ ...f.config, fast_fix_on_check_failure: false }));
    await f.approve();
    const first = await f.run('run', 'delivery');
    assert.equal(first.code, 1, first.stderr);
    const pending = JSON.parse(first.stdout);
    await approveFixtureFix(f.root, pending, f.run);
    const delivery = await f.run('resume', '--run', pending.runId);
    assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
    const state = JSON.parse(delivery.stdout) as DeliveryState;
    assert.equal(state.stage, 'AwaitingMerge');
    assert.equal(state.passedQaSha, state.candidateSha);
    const fix = JSON.parse(await readFile(f.capture + '.fix', 'utf8'));
    assert.equal(fix.directives.qa_review.scope, 'Only the reported fixture regression');
    assert.doesNotMatch(fix.directives.instructions, /Resolve every issue/);
    const repair = state.history.indexOf(repairStage);
    assert(repair > state.history.indexOf('Testing'));
    assert.equal(state.history[repair + 1], 'StaticGating');
    assert.equal(state[kind === 'product_defect' ? 'productFixes' : 'testFixes'], 1);

    const directory = await f.store.artifactDirectory(state.runId);
    const names = (await readdir(directory)).filter(name => /^(fixed|supplement)-.*\.json$/.test(name));
    const receipts = await Promise.all(names.map(async name => JSON.parse(await readFile(join(directory, name), 'utf8'))));
    assert.equal(receipts.length, 2);
    const [failed] = receipts.filter(receipt => receipt.exit_code === 1);
    assert.equal(failed.producer, producer);
    assert.equal(failed.candidateSha, (await git(f.repo, ['rev-parse', state.candidateSha + '^'])).trim());
    assert.match(failed.stderr, /AssertionError/);
    assert(receipts.some(receipt => receipt.exit_code === 0 && receipt.candidateSha === state.candidateSha));
  });
}

test('delivery rejects a passing verdict backed by a failed fixed check', async t => {
  const f = await fixture(t, 'failed-pass');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'Paused');
  assert.equal(state.qa, 'inconclusive');
  assert.match(state.reason!, /Failed QA evidence cannot support a passing result/);
  const prompt = JSON.parse(await readFile(f.capture, 'utf8'));
  assert.equal(prompt.directives.evidence[0].exit_code, 1);
  assert.equal(await f.store.readArtifact(state.runId, 'result.json'), undefined);
});

test('test repair compacts oversized path hints and retains the current failure dossier', async t => {
  const f = await fixture(t, 'test_defect');
  const allowedFiles = Array.from({ length: 480 }, (_, i) => `tests/${'fixture-'.repeat(20)}${i}.txt`);
  allowedFiles.push('receipt.txt', 'tests/receipt-check.txt');
  await writeFile(f.recipePath, JSON.stringify({ ...f.recipe, allowedFiles }));
  await f.approve();
  const first = await f.run('run', 'delivery');
  assert.equal(first.code, 1, first.stderr);
  const pending = JSON.parse(first.stdout);
  await approveFixtureFix(f.root, pending, f.run);
  const delivery = await f.run('resume', '--run', pending.runId);
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  const body = await readFile(f.capture + '.fix', 'utf8');
  assert(Buffer.byteLength(body) <= 65_536);
  const prompt = JSON.parse(body);
  assert.equal(prompt.directives.qa_review.scope, 'Only the reported fixture regression');
  assert.deepEqual(prompt.directives.allowed_paths, [
    ...allowedFiles.slice(0, 32), '... (449 more authorized paths; enforced by git static gate)',
  ]);
  assert.equal(prompt.context_pack.failure_dossier.previous_result.failure_kind, 'test_defect');
  assert.equal(prompt.context_pack.failure_dossier.failed_checks[0].command_id, 'receipt');
  const saved = JSON.parse((await f.store.readArtifact(state.runId, 'delivery-input.json'))!);
  assert.deepEqual(saved.allowedFiles, allowedFiles);
});

for (const [label, description, expected] of [
  ['sensitive data', 'Fixture Bearer sample-opaque-value', /^Stage envelope contains potentially sensitive data$/],
  ['UTF-8 size', '测'.repeat(22_000), /^Stage envelope exceeds 64 KiB limit \((\d+) bytes\)$/],
] as const) {
  test(`delivery reports ${label} errors before editing the candidate`, async t => {
    const f = await fixture(t);
    const design = JSON.parse(await readFile(f.designPath, 'utf8'));
    design.tasks[0].description = description;
    await writeFile(f.designPath, JSON.stringify(design));
    await f.approve();
    const delivery = await f.run('run', 'delivery');
    assert.equal(delivery.code, 1);
    const state = JSON.parse(delivery.stdout) as DeliveryState;
    assert.equal(state.stage, 'Paused');
    assert.equal(state.candidateSha, f.baseSha);
    assert.match(state.reason!, expected);
    if (label === 'UTF-8 size') assert(Number(expected.exec(state.reason!)?.[1]) > 65_536);
  });
}

test('delivery accepts passing required evidence with an unexecuted optional criterion', async t => {
  const f = await fixture(t, 'optional');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  const result = JSON.parse((await f.store.readArtifact(state.runId, 'result.json'))!);
  assert.equal(result.status, 'passed');
  assert.equal(result.acceptance[0].status, 'passed');
  assert.deepEqual(result.acceptance[1], { ...result.acceptance[0],
    acceptance_id: 'AC-2', executed: false, status: 'not_run', evidence_ref: null });
});

test('CLI resume reuses a durable defect report but rejects passing claims backed by either seal format', async t => {
  const f = await fixture(t, 'design_defect');
  await f.approve();
  const runId = 'qa-checkpoint';
  const checkpoint = join(f.root, 'qa-checkpoint.mjs');
  await writeFile(checkpoint, [
    `import { loadConfig, readData } from ${JSON.stringify(new URL('../dist/config/loader.js', import.meta.url).href)};`,
    `import { deliveryRecipe } from ${JSON.stringify(new URL('../dist/cli/workflows.js', import.meta.url).href)};`,
    `import { runDelivery } from ${JSON.stringify(new URL('../dist/engine/runner-delivery.js', import.meta.url).href)};`,
    "const [repo, globalPath, recipePath, runId] = process.argv.slice(2);",
    "const recipe = await readData(recipePath);",
    "const { config, config_hash: configHash } = await loadConfig({ projectRoot: repo, globalPath });",
    "const { input, actions } = await deliveryRecipe(repo, config, recipe);",
    "await runDelivery({ ...input, runId, configHash, recipe }, { ...actions, async afterReport() { process.exit(73); } });",
  ].join('\n'));
  await assert.rejects(exec(process.execPath, [checkpoint, f.repo, f.configPath, f.recipePath, runId],
    { cwd: f.root, env: { ...process.env, HOME: f.root, USERPROFILE: f.root } }), { code: 73 });
  const interrupted = await f.store.readState<DeliveryState>(runId);
  assert.equal(interrupted?.stage, 'Testing');
  const report = JSON.parse((await f.store.readArtifact(runId, 'result.json'))!);
  const seal = JSON.parse((await f.store.readArtifact(runId, 'result-seal.json'))!);
  const [{ evidence_ref: ref, producer }] = report.acceptance;
  assert.equal(report.failure_kind, 'design_defect');
  assert.deepEqual(seal.proofs, { [ref]: { producer, exitCode: 1 } });
  await rm(f.capture);
  const defect = await f.run('resume', '--run', runId);
  assert.equal(defect.code, 1, defect.stderr || defect.stdout);
  assert.equal(JSON.parse(defect.stdout).stage, 'PausedDesign');
  await assert.rejects(readFile(f.capture, 'utf8'), { code: 'ENOENT' });

  report.status = report.acceptance[0].status = 'passed';
  delete report.failure_kind;
  const body = JSON.stringify(report);
  const digest = createHash('sha256').update(body).digest('hex');
  for (const proofs of [seal.proofs, { [ref]: producer }]) {
    await f.store.writeState(runId, interrupted);
    await f.store.writeArtifact(runId, 'result.json', body);
    await f.store.writeArtifact(runId, 'result-seal.json', JSON.stringify({ ...seal, digest, proofs }));
    const resume = await f.run('resume', '--run', runId);
    assert.equal(resume.code, 1, resume.stderr || resume.stdout);
    const state = JSON.parse(resume.stdout) as DeliveryState;
    assert.equal(state.stage, 'Paused');
    assert.equal(state.qa, 'inconclusive');
    assert.match(state.reason!, /Failed QA evidence cannot support a passing result/);
    assert.equal(state.passedQaSha, undefined);
    await assert.rejects(readFile(f.capture, 'utf8'), { code: 'ENOENT' });
  }
});

test('merge approval sends an altered pinned candidate back to static gates', async t => {
  const f = await fixture(t);
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  const tree = (await git(f.repo, ['rev-parse', state.candidateSha + '^{tree}'])).trim();
  const changed = (await git(f.repo, [...gitAuthor, 'commit-tree', tree, '-p', state.candidateSha, '-m', 'New candidate'])).trim();
  await git(f.repo, ['update-ref', runRef(state.runId), changed]);
  const approval = await f.run('approve', '--merge', '--run', state.runId);
  assert.equal(approval.code, 1, approval.stderr || approval.stdout);
  const stale = JSON.parse(approval.stdout) as DeliveryState;
  assert.equal(stale.stage, 'StaticGating');
  assert.equal(stale.qa, 'stale');
  assert.equal(stale.candidateSha, changed);
  assert.equal(stale.passedQaSha, undefined);
  assert.equal(await headSha(f.repo), f.baseSha);
  await assert.rejects(f.backend.assertReady(downstream), /waiting on receipt\.record/);
});

test('delivery enforces explicit local branch refs and requires a GitLab MR IID even with a local ref', async t => {
  const f = await fixture(t);
  await f.approve();
  const explicit = join(f.root, 'explicit.json');
  await writeFile(explicit, JSON.stringify({ ...f.recipe, mergeRef: 'refs/tags/latest' }));
  const invalid = await f.run('run', 'delivery', '--request', 'explicit.json');
  assert.equal(invalid.code, 1);
  assert.match(invalid.stderr, /mergeRef must start with refs\/heads\//);
  await writeFile(explicit, JSON.stringify({ ...f.recipe, mergeRef: 'refs/heads/main' }));
  const delivery = await f.run('run', 'delivery', '--request', 'explicit.json');
  assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'StaticGating');
  assert.equal(state.qa, 'stale');
  assert.equal(state.candidateSha, f.baseSha);
  await writeFile(f.configPath, JSON.stringify({ ...f.config, gitlab: {
    api_base_url: 'http://127.0.0.1:1/api/v4', project_id: 1, token_env: 'WORKFLOW_UNUSED_GITLAB_AUTH',
  } }));
  const missingMr = await f.run('run', 'delivery', '--request', 'explicit.json');
  assert.equal(missingMr.code, 1);
  assert.match(missingMr.stderr, /GitLab MR IID is required/);
});

test('delivery and dispatch fall back to the project YAML recipe when delivery.json is absent', async t => {
  const f = await fixture(t);
  await f.approve();
  await rm(f.recipePath);
  const developer = { actual_runtime: 'codex', actual_model: 'offline-fixture', actual_host: hostname() };
  await writeFile(f.yamlPath, YAML.stringify({ ...f.recipe, developer }));
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  const notes = join(f.root, 'notes.json');
  const requestId = 'yaml-dispatch';
  await writeFile(notes, JSON.stringify([{
    note_id: 'offline-note', actor: userInfo().username, body: '/agent test profile=qa',
    request: { project: f.repo, issue: upstream, request_id: requestId, candidate_sha: state.candidateSha,
      spec_revision: f.baseSha, profile: 'qa' },
  }]));
  const dispatch = await f.run('dispatch', '--once', '--notes', notes);
  assert.equal(dispatch.code, 0, dispatch.stderr || dispatch.stdout);
  assert.deepEqual(JSON.parse(dispatch.stdout), [{ state: 'consumed', requestId, noteId: 'offline-note' }]);
  assert.equal((await f.store.readState<DeliveryState>(requestId))?.stage, 'AwaitingMerge');
});

test('missing project request paths explain the file flags, while malformed preferred files fail closed', async t => {
  const f = await fixture(t);
  await rm(f.designPath);
  await rm(f.recipePath);
  const approval = await f.run('approve');
  assert.equal(approval.code, 1);
  assert.match(approval.stderr, /\.workflow\/design\.json.*--request FILE/);
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 1);
  assert.match(delivery.stderr, /\.workflow\/delivery\.json.*\.workflow\/delivery-recipe\.yaml.*--request FILE/);
  const dispatch = await f.run('dispatch', '--once');
  assert.equal(dispatch.code, 1);
  assert.match(dispatch.stderr, /\.workflow\/delivery\.json.*\.workflow\/delivery-recipe\.yaml.*--recipe FILE/);
  await writeFile(f.recipePath, '{');
  await writeFile(f.yamlPath, YAML.stringify(f.recipe));
  const malformed = await f.run('run', 'delivery');
  assert.equal(malformed.code, 1);
  assert.match(malformed.stderr, /JSON/);
});

test('dispatch resumes an interrupted claim before run state is written and skips subsequent replays', async t => {
  const f = await fixture(t);
  await f.approve();
  await writeFile(join(f.repo, 'receipt.txt'), 'recorded\n');
  await git(f.repo, ['add', '--', 'receipt.txt']);
  await git(f.repo, [...gitAuthor, 'commit', '-qm', 'Record the receipt']);
  const candidateSha = await headSha(f.repo);
  const developer = { actual_runtime: 'codex', actual_model: 'offline-fixture', actual_host: hostname() };
  await writeFile(f.recipePath, JSON.stringify({ ...f.recipe, developer }));

  const requestId = 'interrupted-receipt';
  const noteId = 'receipt-note';
  const request = { project: f.repo, issue: upstream, request_id: requestId, candidate_sha: candidateSha,
    spec_revision: f.baseSha, profile: 'qa' };
  const notes = join(f.root, 'notes.json');
  await writeFile(notes, JSON.stringify([{ note_id: noteId, actor: userInfo().username, body: '/agent test', request }]));
  const args = ['dispatch', '--once', '--notes', notes];
  const crash = join(f.root, 'crash-before-state.mjs');
  const statePath = join(f.repo, '.agent-runtime', 'runs', requestId, 'state.json');
  await writeFile(crash, [
    "import fs from 'node:fs/promises';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const rename = fs.rename;",
    "fs.rename = async (from, to) => {",
    "  if (to === " + JSON.stringify(statePath) + ") process.exit(73);",
    "  return rename(from, to);",
    "};",
    "syncBuiltinESMExports();",
  ].join('\n'));
  await assert.rejects(exec(process.execPath, ['--import', crash, cli, ...args, '--global', f.configPath, '--project', f.repo], {
    cwd: f.root, env: { ...process.env, HOME: f.root, USERPROFILE: f.root },
  }), { code: 73 });
  assert.equal(await f.store.readState(requestId), undefined);
  assert.match(await git(f.repo, ['worktree', 'list', '--porcelain']), /\/worktrees\/interrupted-receipt\r?\n/);

  const recovered = await f.run(...args);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.deepEqual(JSON.parse(recovered.stdout), [{ state: 'consumed', requestId, noteId }]);
  const state = await f.store.readState<DeliveryState>(requestId);
  assert.equal(state?.stage, 'AwaitingMerge');
  assert.equal(state?.passedQaSha, candidateSha);
  assert.doesNotMatch(await git(f.repo, ['worktree', 'list', '--porcelain']), /\/worktrees\//);

  const replay = await f.run(...args);
  assert.equal(replay.code, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), [{ state: 'duplicate', requestId, noteId }]);
  const direct = join(f.root, 'request.json');
  await writeFile(direct, JSON.stringify(request));
  const directReplay = await f.run('run', 'test', '--request', direct, '--recipe', f.recipePath);
  assert.equal(directReplay.code, 0, directReplay.stderr);
  assert.deepEqual(JSON.parse(directReplay.stdout), { state: 'duplicate', requestId });
  assert.deepEqual(await f.store.readState(requestId), state);
});

test('mixed dev local and qa ssh profiles split executors across self-check, QA, cancelRemote, and toggle back to local', async t => {
  const f = await fixture(t);
  const eventsPath = join(f.root, 'events.jsonl');
  const pauseFlag = join(f.root, 'pause-ssh.flag');
  const selfScript = join(f.root, 'local-self.mjs');
  const sshStub = join(f.root, 'ssh-stub.mjs');
  await writeFile(selfScript, [
    "import { appendFileSync, readFileSync } from 'node:fs';",
    "import assert from 'node:assert/strict';",
    `appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ kind: 'local', stage: 'self' }) + '\\n');`,
    "assert.match(readFileSync('receipt.txt', 'utf8'), /recorded/);",
  ].join('\n'));
  await writeFile(sshStub, [
    `#!${process.execPath}`,
    "import { appendFileSync, existsSync } from 'node:fs';",
    "const [dest, scriptPath, sha, reqId, cmdId, jobId] = process.argv.slice(process.argv.indexOf('--') + 1);",
    `appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ kind: 'ssh', dest, scriptPath, sha, reqId, cmdId, jobId }) + '\\n');`,
    "if (scriptPath === '/opt/workflow/bin/verify') {",
    `  if (existsSync(${JSON.stringify(pauseFlag)})) process.exit(255);`,
    "  console.log(JSON.stringify({ candidate_sha: sha, client_request_id: reqId, verify_command_id: cmdId, exit_code: 0, build_id: 'offline-build' }));",
    "} else if (scriptPath === '/opt/workflow/bin/status') {",
    "  console.log(JSON.stringify({ candidate_sha: sha, client_request_id: reqId, state: 'not_found' }));",
    "}",
  ].join('\n'));
  await chmod(sshStub, 0o755);

  const mixedTask = (planKey: string) => ({
    plan_key: planKey, depth: 'feature' as const, risks: [], depends_on: [],
    write_paths: ['receipt.txt'], acceptance: [{ id: 'AC-1', required: true, description: 'Verify split execution.' }],
  });
  await writeFile(f.designPath, JSON.stringify({
    approval: { designRef: 'design.md', specRevision: f.baseSha },
    tasks: [mixedTask('receipt.mixed'), mixedTask('receipt.cancel'), mixedTask('receipt.local_back')],
  }));
  await rm(f.recipePath);

  const mixedConfig = {
    ...f.config,
    profiles: {
      ...f.config.profiles,
      qa: { ...f.config.profiles.qa, execution_target: 'ssh-qa' },
    },
    execution_targets: {
      local: {
        kind: 'local' as const,
        commands: {
          self: { binary_path: process.execPath, args: [selfScript] },
          receipt: f.config.execution_targets.local.commands.receipt,
        },
      },
      'ssh-qa': {
        kind: 'ssh' as const,
        binary_path: sshStub,
        destination: 'qa@215.invalid',
        verify_path: '/opt/workflow/bin/verify',
        status_path: '/opt/workflow/bin/status',
        cancel_path: '/opt/workflow/bin/cancel',
      },
    },
  };
  await writeFile(f.configPath, JSON.stringify(mixedConfig));
  assert.match(formatExecutionTopology(mixedConfig as never, 'dev'), /`local`/);
  assert.match(formatExecutionTopology(mixedConfig as never, 'qa'), /`ssh`.*qa@215\.invalid/);
  assert.match(formatTopologySummary(mixedConfig as never), /^dev: `local`.*｜ qa: `ssh`/);

  await f.approve();
  const mixed = await f.run('run', 'delivery', '--plan-key', 'receipt.mixed');
  assert.equal(mixed.code, 0, mixed.stderr || mixed.stdout);
  const mixedState = JSON.parse(mixed.stdout) as DeliveryState;
  assert.equal(mixedState.stage, 'AwaitingMerge');

  const events1 = (await readFile(eventsPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(events1.map(e => ({ kind: e.kind, target: e.kind === 'local' ? e.stage : `${e.scriptPath}:${e.cmdId}` })), [
    { kind: 'local', target: 'self' },
    { kind: 'ssh', target: '/opt/workflow/bin/verify:fixed-e2e' },
  ]);
  const mixedTel = JSON.parse((await f.store.readArtifact(mixedState.runId, 'telemetry.json'))!);
  const selfCheckTel = mixedTel.checks.find((c: { stage: string }) => c.stage === 'SelfChecking');
  const qaCheckTel = mixedTel.checks.find((c: { stage: string }) => c.stage === 'ReadyForTest');
  assert.doesNotMatch(selfCheckTel.commandLine, /^ssh /);
  assert.equal(qaCheckTel.commandLine, 'ssh qa@215.invalid /opt/workflow/bin/verify (fixed-e2e)');
  const mixedSummary = (await f.store.readArtifact(mixedState.runId, 'run-summary.md'))!;
  assert.match(mixedSummary, /- Topology: dev: `local`.*｜ qa: `ssh`/);

  await writeFile(pauseFlag, 'pause');
  const paused = await f.run('run', 'delivery', '--plan-key', 'receipt.cancel');
  assert.equal(paused.code, 1);
  const pausedState = JSON.parse(paused.stdout) as DeliveryState;
  assert.equal(pausedState.stage, 'Paused');
  await rm(pauseFlag);
  const cancelled = await f.run('cancel', '--run', pausedState.runId);
  assert.equal(cancelled.code, 0, cancelled.stderr || cancelled.stdout);
  const events2 = (await readFile(eventsPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(
    events2.filter(e => e.kind === 'ssh' && e.scriptPath === '/opt/workflow/bin/cancel').map(e => e.cmdId),
    ['fixed-e2e'],
  );

  const sshCountBeforeLocal = events2.filter(e => e.kind === 'ssh').length;
  const localConfig = { ...mixedConfig, profiles: { ...mixedConfig.profiles, qa: { ...mixedConfig.profiles.qa, execution_target: 'local' } } };
  await writeFile(f.configPath, JSON.stringify(localConfig));
  const localBack = await f.run('run', 'delivery', '--plan-key', 'receipt.local_back');
  assert.equal(localBack.code, 0, localBack.stderr || localBack.stdout);
  const localState = JSON.parse(localBack.stdout) as DeliveryState;
  assert.equal(localState.stage, 'AwaitingMerge');
  const events3 = (await readFile(eventsPath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(events3.filter(e => e.kind === 'ssh').length, sshCountBeforeLocal);
  assert.equal(events3.at(-1)?.kind, 'local');
  const localTel = JSON.parse((await f.store.readArtifact(localState.runId, 'telemetry.json'))!);
  assert.ok(localTel.checks.every((c: { commandLine: string }) => !c.commandLine.startsWith('ssh ')));
});

test('only the trusted GitLab CI target can authorize parallel checks', async t => {
  const f = await fixture(t);
  await f.approve();
  const ids = ['unit', 'build'];
  const ci = { kind: 'gitlab-ci', api_base_url: 'https://gitlab.example.invalid/api/v4', token_env: 'CI_FIXTURE_TOKEN',
    project_id: 1, ref: 'qa', job_name: 'verify', artifact_paths: [], parallel_checks: ids };
  const config = { ...f.config, execution_targets: { ...f.config.execution_targets, ci } };
  const validate = (target: object) => validateContract('agent-config', { ...config,
    execution_targets: { ...config.execution_targets, ci: target } });
  validate(ci);
  for (const parallel_checks of [true, [], ['build'], ['unit', 'unit'], ['unit', 'preflight'], ['unit', 'bad;cmd'], ['unit', 'build\n']]) {
    assert.throws(() => validate({ ...ci, parallel_checks }), /Invalid agent-config/);
  }
  const ssh = { kind: 'ssh', binary_path: 'ssh', destination: 'test', verify_path: '/check', status_path: '/status' };
  validate(ssh);
  for (const target of [ssh, config.execution_targets.local]) {
    assert.throws(() => validate({ ...target, parallel_checks: ids }), /Invalid agent-config/);
  }
  const recipe = { ...f.recipe, parallelChecks: ['forged', 'build'], parallel_checks: ['forged', 'build'] };
  assert.equal((await deliveryRecipe(f.repo, config, recipe)).actions.parallelChecks, undefined);
  config.profiles.qa.execution_target = 'ci';
  assert.deepEqual((await deliveryRecipe(f.repo, config, recipe)).actions.parallelChecks, ids);
});

async function setupSupplementRoundFixture(t: TestContext, mode: 'multi-pass' | 'exhausted' | 'repeat') {
  const f = await fixture(t);
  const promptsLog = join(f.root, 'qa-prompts.jsonl');
  const qaRuntime = join(f.root, 'qa-multi.mjs');
  const noopCmd = { binary_path: process.execPath, args: ['-e', 'process.exit(0)'] };
  await writeFile(f.configPath, JSON.stringify({
    ...f.config,
    runtimes: {
      ...f.config.runtimes,
      claude: { ...f.config.runtimes.claude, node_script_path: qaRuntime },
    },
    execution_targets: {
      local: {
        kind: 'local',
        commands: {
          ...f.config.execution_targets.local.commands,
          extra: noopCmd,
          s1: noopCmd,
          s2: noopCmd,
          s3: noopCmd,
          s4: noopCmd,
        },
      },
    },
  }));
  await writeFile(f.recipePath, JSON.stringify({
    ...f.recipe,
    fixedCheckCommands: [],
    supplementCommands: mode === 'multi-pass' ? ['receipt', 'extra'] : ['s1', 's2', 's3', 's4'],
  }));
  await writeFile(qaRuntime, `const mode = ${JSON.stringify(mode)};\nconst promptsLog = ${JSON.stringify(promptsLog)};\n` + [
    "import { appendFileSync, existsSync, readFileSync } from 'node:fs';",
    "const calls = existsSync(promptsLog) ? readFileSync(promptsLog, 'utf8').trim().split('\\n').filter(Boolean).length : 0;",
    "const prompt = JSON.parse(readFileSync(0, 'utf8'));",
    "appendFileSync(promptsLog, JSON.stringify(prompt) + '\\n');",
    "const emit = value => console.log(JSON.stringify({ type: 'result', is_error: false, result: value }));",
    "const proofs = prompt.directives.evidence.filter(entry => Object.hasOwn(entry, 'exit_code'));",
    "if (mode === 'exhausted' || mode === 'repeat') {",
    "  const nextCmd = mode === 'repeat' ? 's1' : ['s1', 's2', 's3', 's4'][calls] ?? 's4';",
    "  emit(JSON.stringify({ supplement_commands: [nextCmd] }));",
    "  process.exit(0);",
    "}",
    "if (calls === 0) {",
    "  if (proofs.length !== 0) throw new Error('Expected empty proofs on initial QA call');",
    "  emit(JSON.stringify({ supplement_commands: ['receipt'] }));",
    "  process.exit(0);",
    "}",
    "if (calls === 1) {",
    "  if (!proofs.some(p => p.command_id === 'receipt') || proofs.some(p => p.command_id === 'extra')) {",
    "    throw new Error('Expected only receipt proof on second QA call');",
    "  }",
    "  emit(JSON.stringify({ supplement_commands: ['extra'] }));",
    "  process.exit(0);",
    "}",
    "const receiptProof = proofs.find(p => p.command_id === 'receipt');",
    "const extraProof = proofs.find(p => p.command_id === 'extra');",
    "if (!receiptProof || !extraProof) throw new Error('Expected both receipt and extra proofs on final QA call');",
    "const { actual_runtime, actual_model, actual_host: runner_host } = prompt.identity;",
    "const result = {",
    "  request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,",
    "  status: 'passed', summary: 'Multi-round supplement verified.', actual_runtime, actual_model, actual_host: runner_host,",
    "  acceptance: [{",
    "    acceptance_id: 'AC-1', executed: true, status: 'passed', producer: receiptProof.producer,",
    "    evidence_ref: receiptProof.evidence_ref, runner_host, actual_runtime, actual_model,",
    "  }],",
    "};",
    "const delimiter = String.fromCharCode(96).repeat(3);",
    "emit('Multi-round QA complete.\\r\\n' + delimiter + 'json\\r\\n' + JSON.stringify(result) + '\\r\\n' + delimiter);",
  ].join('\n'));
  return { f, promptsLog };
}

test('a duplicate-only supplement request goes directly to a final verdict without rerunning checks', async t => {
  const { f, promptsLog } = await setupSupplementRoundFixture(t, 'repeat');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'Paused');
  assert.equal(state.qa, 'inconclusive');
  const prompts = (await readFile(promptsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(prompts.length, 3);
  assert.match(prompts[2].directives.instructions, /Supplement rounds are exhausted/);
  const tel = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  assert.deepEqual(tel.checks.map((c: { commandId: string }) => c.commandId), ['self', 's1']);
});

test('multi-round QA supplement_commands accumulates receipts across rounds and passes', async t => {
  const { f, promptsLog } = await setupSupplementRoundFixture(t, 'multi-pass');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 0, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.qa, 'passed');

  const prompts = (await readFile(promptsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(prompts.length, 3);
  assert.match(prompts[0].directives.instructions, /return ONLY \{"supplement_commands":\[\.\.\.\]\}/);
  assert.match(prompts[1].directives.instructions, /return ONLY \{"supplement_commands":\[\.\.\.\]\}/);
  assert.match(prompts[2].directives.instructions, /Supplement rounds are exhausted; do NOT return \{"supplement_commands":\.\.\.\}\./);

  const tel = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  const qaChecks = tel.checks.filter((c: { stage: string }) => c.stage === 'Testing').map((c: { commandId: string }) => c.commandId);
  assert.deepEqual(qaChecks, ['receipt', 'extra']);
});

test('QA supplement rounds cap at MAX_QA_SUPPLEMENT_ROUNDS (3) and enforce final verdict prompt', async t => {
  assert.equal(MAX_QA_SUPPLEMENT_ROUNDS, 3);
  const { f, promptsLog } = await setupSupplementRoundFixture(t, 'exhausted');
  await f.approve();
  const delivery = await f.run('run', 'delivery');
  assert.equal(delivery.code, 1, delivery.stderr || delivery.stdout);
  const state = JSON.parse(delivery.stdout) as DeliveryState;
  assert.equal(state.stage, 'Paused');
  assert.equal(state.paused_from_stage, 'Testing');
  assert.equal(state.qa, 'inconclusive');

  const prompts = (await readFile(promptsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(prompts.length, 4);
  for (let i = 0; i < 3; i++) {
    assert.match(prompts[i].directives.instructions, /return ONLY \{"supplement_commands":\[\.\.\.\]\}/);
  }
  assert.match(prompts[3].directives.instructions, /Supplement rounds are exhausted; do NOT return \{"supplement_commands":\.\.\.\}\./);

  const tel = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  const qaChecks = tel.checks.filter((c: { stage: string }) => c.stage === 'Testing').map((c: { commandId: string }) => c.commandId);
  assert.deepEqual(qaChecks, ['s1', 's2', 's3']);
});
