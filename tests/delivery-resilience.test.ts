import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizeQaReportIdentity } from '../dist/cli/workflows.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { OrcaBridge } from '../dist/integrations/orca.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];
const draftRef = (id: string) => 'refs/agent-workflow/drafts/' + id;
const build = 'resilience-build';
const planKey = 'delivery.resilience';

async function fixture(t: TestContext, scenario: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'delivery-resilience-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), taskWt = join(root, 'visible'), workflow = join(repo, '.workflow');
  const runtime = join(root, 'agent.mjs'), orca = join(root, 'orca.mjs'), configPath = join(root, 'config.json');
  const countPath = join(root, 'orca-turns'), capture = join(root, 'headless-prompt.json');
  await mkdir(workflow, { recursive: true });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Delivery resilience\n');
  await writeFile(join(repo, 'receipt.txt'), 'pending\n');
  await writeFile(join(repo, '.gitignore'), 'node_modules\n');
  await git(repo, ['add', '.']);
  await git(repo, [...author, 'commit', '-qm', 'Design baseline']);
  const baseSha = await headSha(repo);
  const task = {
    plan_key: planKey, depth: 'bug_fix', risks: [], depends_on: [],
    write_paths: ['receipt.txt', 'scratch'],
    acceptance: [{ id: 'AC-1', required: true, command: 'receipt', description: 'Verify recorded content.' }],
  };
  await writeFile(join(workflow, 'design.json'), JSON.stringify({
    approval: { designRef: 'design.md', specRevision: baseSha }, tasks: [task],
  }));
  await writeFile(join(workflow, 'delivery.json'), JSON.stringify({
    planKey, baseSha, developProfile: 'dev', testProfile: 'qa', selfCheckCommand: 'self',
    fixedCheckCommands: ['receipt'], supplementCommands: [],
  }));

  await writeFile(runtime, `
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
const scenario = ${JSON.stringify(scenario)};
const prompt = JSON.parse(readFileSync(0, 'utf8'));
if (prompt.stage === 'develop') {
  writeFileSync(${JSON.stringify(capture)}, JSON.stringify(prompt));
  if (['submit', 'orca-exhausted', 'orca-timeout'].includes(scenario)) process.exit(1);
  if (['orca-fallback', 'orca-headless-timeout'].includes(scenario)) {
    assert.equal(readFileSync('receipt.txt', 'utf8'), 'orca draft\\n');
    assert.match(prompt.directives.worktree_wip_summary, /scratch/);
    if (scenario === 'orca-headless-timeout') await new Promise(resolve => setTimeout(resolve, 8_000));
    rmSync('scratch', { recursive: true });
  }
  writeFileSync('receipt.txt', 'recorded\\n');
  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], '{"completed":true}');
} else {
  const { evidence_ref, producer } = prompt.directives.evidence.find(entry => Object.hasOwn(entry, 'exit_code'));
  const result = { ...prompt.identity, request_id: prompt.request_id, tested_commit: prompt.candidate_sha,
    build_id: prompt.directives.build_id, status: 'passed', summary: 'Receipt verified.',
    acceptance: [{ ...prompt.identity, runner_host: prompt.identity.actual_host, acceptance_id: 'AC-1',
      executed: true, status: 'passed', producer, evidence_ref }] };
  delete result.acceptance[0].actual_host;
  const ac = result.acceptance[0];
  const substitute = (s, n) => [...s.slice(0,n)].map(c => c === '0' ? '1' : '0').join('') + s.slice(n);
  const evidenceTypo = n => evidence_ref.replace(/client-([a-f0-9]+)/, (_, hash) => 'client-' + substitute(hash, n));
  if (scenario === 'qa-typo') {
    result.request_id = substitute(result.request_id, 2);
    result.tested_commit = result.tested_commit.slice(0, 11) + result.tested_commit.slice(12);
    ac.evidence_ref = evidence_ref.replace(/client-./, 'client-');
  }
  if (scenario === 'qa-substitute') ac.evidence_ref = evidenceTypo(2);
  if (scenario === 'qa-other-request') result.request_id = 'other-request';
  if (scenario === 'qa-three-sha-typos') result.tested_commit = substitute(result.tested_commit, 3);
  if (scenario === 'qa-three-evidence-typos') ac.evidence_ref = evidenceTypo(3);
  if (scenario === 'qa-made-up') ac.evidence_ref = 'receipt-from-elsewhere.json';
  if (scenario === 'qa-wrong-producer') ac.producer = 'qa_supplement';
  if (scenario === 'qa-wrong-producer' || scenario === 'qa-failed-receipt') ac.evidence_ref = evidenceTypo(1);
  console.log(JSON.stringify({type: 'result', is_error: false, result: JSON.stringify(result)}));
}
`);

  const usesOrca = scenario.startsWith('orca-');
  if (usesOrca) {
    await git(repo, ['worktree', 'add', '-qb', 'workflow/delivery-resilience', taskWt, baseSha]);
    await writeFile(orca, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const countPath = ${JSON.stringify(countPath)};
const scenario = ${JSON.stringify(scenario)};
const count = existsSync(countPath) ? Number(readFileSync(countPath, 'utf8')) : 0;
const [group, op] = process.argv.slice(2);
let result = {};
if (group === 'worktree' && op === 'list') result.worktrees = [{ path: ${JSON.stringify(taskWt)}, branch: 'workflow/delivery-resilience' }];
if (group === 'agent' && op === 'list') result.agents = [];
if (group === 'agent' && op === 'launch') result.sessionId = 'fixture-session';
if (group === 'agent' && op === 'send') {
  writeFileSync(countPath, String(count + 1));
  if (count === 0) {
    mkdirSync('scratch');
    writeFileSync('scratch/obsolete.txt', 'temporary\\n');
    writeFileSync('scratch/.DS_Store', 'noise');
    writeFileSync('receipt.txt', 'orca draft\\n');
    if (scenario === 'orca-exhausted') {
      await new Promise(resolve => setTimeout(resolve, 9_200));
      process.exit(1);
    }
  } else {
    assert.equal(readFileSync('receipt.txt', 'utf8'), 'orca draft\\n');
    assert.equal(readFileSync('scratch/obsolete.txt', 'utf8'), 'temporary\\n');
    assert.equal(existsSync('scratch/.DS_Store'), false);
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' }), '');
    assert.match(process.argv[process.argv.indexOf('--text') + 1], /worktree_wip_summary.*scratch/s);
    rmSync('scratch', { recursive: true });
    writeFileSync('receipt.txt', 'recorded\\n');
  }
  result.requestId = 'fixture-request';
}
if (group === 'agent' && op === 'wait' && count === 1) {
  if (scenario === 'orca-fallback') process.exit(1);
  if (scenario === 'orca-headless-timeout') {
    await new Promise(resolve => setTimeout(resolve, 4_000));
    process.exit(1);
  }
  if (scenario === 'orca-timeout') {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    console.log(JSON.stringify({ok: true, result: {state: 'timed_out'}}));
    process.exit(2);
  }
}
if (group === 'agent' && op === 'read') result.entries = [{kind: 'message', role: 'assistant', text: '{"completed":true}'}];
console.log(JSON.stringify({ok: true, result}));
`, { mode: 0o755 });
  }
  const profile = { agent_host: 'local', execution_target: 'local', environment_target: 'isolated' };
  const noop = { command: process.execPath, args: ['--version'] };
  await writeFile(configPath, JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: { ...profile, runtime: 'codex', model: 'dev-model', tool_profile: 'write' },
      qa: { ...profile, runtime: 'claude', model: 'qa-model', tool_profile: 'read' } },
    runtimes: { codex: { kind: 'codex', node_script_path: runtime }, claude: { kind: 'claude', node_script_path: runtime } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      receipt: { binary_path: 'git', args: ['grep', '-q', scenario === 'qa-failed-receipt' ? 'unrecorded' : 'recorded', '--', 'receipt.txt'] },
    } } },
    environment_targets: { isolated: {
      kind: 'isolated_test', expected_build_id: build, prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();" +
        `console.log(JSON.stringify({candidate_sha: sha, build_id: ${JSON.stringify(build)}}));` ] },
    } },
  }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, AGENT_WORKFLOW_ORCA: usesOrca ? '1' : '0',
    AGENT_WORKFLOW_ORCA_BIN: usesOrca ? orca : '', AGENT_WORKFLOW_ORCA_MODE: '', AGENT_WORKFLOW_ORCA_CHAT_TEST: '1',
    AGENT_WORKFLOW_ORCA_QA_STRICT: '1', AGENT_WORKFLOW_STAGE_TIMEOUT_MS: '10000' };
  const run = async (...args: string[]) => {
    try {
      return { code: 0, ...(await exec(process.execPath, [cli, ...args, '--global', configPath, '--project', repo], { cwd: root, env })) };
    } catch (error) {
      const failure = error as { code: number; stdout: string; stderr: string };
      if (typeof failure.code !== 'number') throw error;
      return failure;
    }
  };
  const approve = await run('approve');
  assert.equal(approve.code, 0, approve.stderr);
  return { repo, taskWt, baseSha, store: new FileStateStore(repo), run, capture };
}

async function runState(f: Awaited<ReturnType<typeof fixture>>, expectedCode: number, ...args: string[]) {
  const result = await f.run(...args);
  assert.equal(result.code, expectedCode, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as DeliveryState;
}

for (const scenario of ['qa-typo', 'qa-substitute']) {
  test(`sealed QA receipts normalize ${scenario} through delivery`, async t => {
    const f = await fixture(t, scenario);
    const state = await runState(f, 0, 'run', 'delivery');
    assert.equal(state.stage, 'AwaitingMerge');
    const log = (await f.store.readTranscript(state.runId)).map(entry => entry.text ?? '');
    assert.ok(log.some(line => line.startsWith('QA evidence_ref normalized (AC-1):')));
    if (scenario === 'qa-typo') {
      assert.ok(log.some(line => line.startsWith('QA request_id normalized:')));
      assert.ok(log.some(line => line.startsWith('QA tested_commit normalized:')));
    }
  });
}

test('submit from paused development attributes the external commit and reaches independent QA', async t => {
  const f = await fixture(t, 'submit');
  const paused = await runState(f, 1, 'run', 'delivery');
  assert.equal(paused.stage, 'Paused');
  assert.equal(paused.paused_from_stage, 'Developing');
  assert.equal(paused.developer, undefined);
  await writeFile(join(f.repo, 'receipt.txt'), 'recorded\n');
  await git(f.repo, ['add', 'receipt.txt']);
  await git(f.repo, [...author, 'commit', '-qm', 'Manual candidate']);
  const commit = await headSha(f.repo);
  const state = await runState(f, 0, 'submit', '--run', paused.runId, '--commit', commit);
  assert.equal(state.stage, 'AwaitingMerge');
  assert.equal(state.passedQaSha, commit);
  assert.ok(['StaticGating', 'SelfChecking', 'Testing'].every(stage => state.history.includes(stage)));
  const identity = { actual_runtime: 'manual', actual_model: 'external', actual_host: hostname() };
  assert.deepEqual(state.developer, identity);
  const handoff = JSON.parse((await f.store.readArtifact(state.runId, 'handoff.json'))!);
  for (const [key, value] of Object.entries(identity)) assert.equal(handoff[key], value);
  // An interrupted cleanup may leave a pinned draft until terminal settlement.
  await git(f.repo, ['update-ref', draftRef(state.runId), f.baseSha]);
  await f.store.writeArtifact(state.runId, 'orca-draft.json', JSON.stringify({ baseSha: f.baseSha }));
  assert.equal((await runState(f, 0, 'approve', '--merge', '--run', state.runId)).stage, 'Done');
  await assertDraftCleared(f, state.runId);
});

test('Orca timeout preserves a draft across a clean rollback and resume', async t => {
  const f = await fixture(t, 'orca-timeout');
  const state = await runState(f, 1, 'run', 'delivery');
  assert.equal(state.stage, 'Paused');
  assert.match(state.reason ?? '', /develop runtime timed out/);
  assert.equal(await git(f.taskWt, ['status', '--porcelain']), '');
  const saved = JSON.parse((await f.store.readArtifact(state.runId, 'orca-draft.json'))!);
  assert.equal(saved.baseSha, f.baseSha);
  assert.equal(saved.stage, 'develop');
  assert.equal(saved.draftSha, (await git(f.repo, ['rev-parse', draftRef(state.runId)])).trim());
  assert.equal(saved.treeSha, (await git(f.repo, ['rev-parse', saved.draftSha + '^{tree}'])).trim());
  assert.equal(await git(f.repo, ['show', saved.draftSha + ':scratch/obsolete.txt']), 'temporary\n');
  await assert.rejects(git(f.repo, ['show', saved.draftSha + ':scratch/.DS_Store']));
  const resumed = await runState(f, 0, 'resume', '--run', state.runId);
  assert.equal(resumed.stage, 'AwaitingMerge');
  assert.equal(await git(f.repo, ['ls-tree', '-r', resumed.candidateSha, '--', 'scratch']), '');
  await assertDraftCleared(f, state.runId);
});

for (const [scenario, reason] of [
  ['qa-other-request', /QA report identity drift: request_id/],
  ['qa-three-sha-typos', /QA report identity drift: tested_commit/],
  ['qa-three-evidence-typos', /Invalid or missing evidence|Unissued QA evidence/],
  ['qa-made-up', /Invalid or missing evidence|Unissued QA evidence/],
  ['qa-wrong-producer', /Invalid or missing evidence|mismatched producer/],
  ['qa-failed-receipt', /Failed QA evidence|Invalid or missing evidence/],
] as const) {
  test(`delivery rejects ${scenario} without promoting the candidate`, async t => {
    const f = await fixture(t, scenario);
    const state = await runState(f, 1, 'run', 'delivery');
    assert.equal(state.stage, 'Paused');
    assert.equal(state.passedQaSha, undefined);
    assert.match(state.reason ?? '', reason);
    assert.ok(!(await f.store.readTranscript(state.runId)).some(entry => entry.text?.startsWith('QA evidence_ref normalized')));
  });
}

test('Orca fallback restores the snapshot and completes using the headless adapter', async t => {
  const f = await fixture(t, 'orca-fallback');
  const state = await runState(f, 0, 'run', 'delivery');
  assert.equal(state.stage, 'AwaitingMerge');
  const transcript = (await f.store.readTranscript(state.runId)).map(entry => entry.text).join('\n');
  assert.match(transcript, /preserved draft snapshot/);
  assert.match(transcript, /fallback to headless sandbox/);
  const telemetry = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  assert.equal(telemetry.stages.find(entry => entry.stage === 'develop').surface, 'headless');
  assert.equal(await git(f.repo, ['ls-tree', '-r', state.candidateSha, '--', 'scratch']), '');
  await assertDraftCleared(f, state.runId);
});

test('Orca fallback hands headless development only the remaining stage budget', async t => {
  const f = await fixture(t, 'orca-headless-timeout');
  const state = await runState(f, 1, 'run', 'delivery');
  assert.equal(state.stage, 'Paused');
  assert.match(state.reason ?? '', /develop runtime timed out/);
  await access(f.capture);
  const telemetry = JSON.parse((await f.store.readArtifact(state.runId, 'telemetry.json'))!);
  assert.equal(telemetry.stages.find(entry => entry.stage === 'develop').surface, 'headless');
});

test('Orca flash failure within the last second pauses without starting headless, and cancel clears its draft', async t => {
  const f = await fixture(t, 'orca-exhausted');
  const state = await runState(f, 1, 'run', 'delivery');
  assert.equal(state.stage, 'Paused');
  assert.match(state.reason ?? '', /develop runtime timed out/);
  await assert.rejects(access(f.capture), { code: 'ENOENT' });
  assert.equal(await git(f.taskWt, ['status', '--porcelain']), '');
  assert.match(await git(f.repo, ['rev-parse', '--verify', draftRef(state.runId)]), /^[0-9a-f]{40}/);
  assert.equal((await f.run('cancel', '--run', state.runId)).code, 0);
  assert.equal((await f.store.readState<DeliveryState>(state.runId))?.stage, 'Cancelled');
  await assertDraftCleared(f, state.runId);
});

test('settlement clears draft state even with Orca disabled', async t => {
  const f = await fixture(t, 'submit');
  const previous = process.env.AGENT_WORKFLOW_ORCA;
  process.env.AGENT_WORKFLOW_ORCA = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_WORKFLOW_ORCA;
    else process.env.AGENT_WORKFLOW_ORCA = previous;
  });
  for (const stage of ['Done', 'Cancelled']) {
    const runId = 'settled-' + stage;
    const bridge = new OrcaBridge({ repo: f.repo, runId, planKey, store: f.store });
    await git(f.repo, ['update-ref', draftRef(runId), f.baseSha]);
    await f.store.writeArtifact(runId, 'orca-draft.json', JSON.stringify({ baseSha: f.baseSha }));
    await bridge.onRunSettled({ stage, candidateSha: f.baseSha });
    await assertDraftCleared(f, runId);
  }
});

const candidateSha = 'abc' + '0123456789'.repeat(4).slice(0, 37);
const requestId = '63ec951d-7c25-4be7-ab01-348109ba2266';
const evidenceHash = '2ffdf24e' + 'a'.repeat(24);
const reference = (hash: string) => `fixed-client-${hash}.json`;
const receipt = { evidence_ref: reference(evidenceHash), producer: 'ci_fixed', exit_code: 0, command_id: 'receipt' };
const expected = {
  requestId, candidateSha, baseSha: 'f'.repeat(40), buildId: build, receipts: [receipt],
  acceptance: [{ id: 'AC-1', required: true, description: 'Verify receipt.', command: 'receipt' }],
};
const verdict = {
  request_id: requestId, tested_commit: candidateSha, build_id: build, status: 'passed',
  acceptance: [{ acceptance_id: 'AC-1', executed: true, evidence_ref: receipt.evidence_ref, producer: receipt.producer }],
};

test('pure normalization accepts candidate prefixes and bounded identity and receipt typos', () => {
  for (const tested of [
    candidateSha.slice(0, 7), 'ef' + candidateSha.slice(2), 'a' + candidateSha.slice(3),
    candidateSha + 'ff', candidateSha.slice(0, 13) + candidateSha.slice(14),
  ]) {
    const input = { ...verdict, tested_commit: tested };
    const result = normalizeQaReportIdentity(input, expected);
    assert.deepEqual(result.body, verdict, tested);
    assert.deepEqual(result.notes, [`QA tested_commit normalized: ${tested} -> ${candidateSha}`]);
    assert.equal(input.tested_commit, tested);
  }
  for (const prefix of ['2fdf24e', '2ffdf24a', '2ffdf2aa', '2ffdf24eff']) {
    const ref = reference(prefix + evidenceHash.slice(8));
    const input = { ...verdict, request_id: requestId.slice(1), acceptance: [{ ...verdict.acceptance[0], evidence_ref: ref }] };
    const result = normalizeQaReportIdentity(input, expected);
    assert.deepEqual(result.body, verdict, ref);
    assert.equal(input.acceptance[0].evidence_ref, ref);
    assert.equal(result.notes.length, 2);
  }
  const supplement = { ...receipt, producer: 'qa_supplement', evidence_ref: receipt.evidence_ref.replace('fixed-', 'supplement-') };
  const supplementVerdict = { ...verdict, acceptance: [{ ...verdict.acceptance[0], producer: supplement.producer,
    evidence_ref: supplement.evidence_ref.replace('f24e', 'f24a') }] };
  const result = normalizeQaReportIdentity(supplementVerdict, { ...expected, receipts: [receipt, supplement] });
  assert.deepEqual(result.body, { ...supplementVerdict,
    acceptance: [{ ...supplementVerdict.acceptance[0], evidence_ref: supplement.evidence_ref }] });
});

test('pure normalization leaves malformed, stale, failed, and ambiguous evidence untouched', () => {
  const typo = { ...verdict, acceptance: [{ ...verdict.acceptance[0], evidence_ref: reference(evidenceHash.replace('f24e', 'f24a')) }] };
  const reject = (body: unknown, context = expected) => {
    const result = normalizeQaReportIdentity(body, context);
    assert.equal(result.body, body);
    assert.deepEqual(result.notes, []);
  };
  reject(null);
  reject([typo]);
  reject({ ...typo, status: null });
  reject({ ...typo, supplement_commands: ['receipt'] });
  reject({ ...typo, build_id: 'other-build' });
  reject({ ...typo, request_id: 'other-request' });
  reject({ ...typo, tested_commit: 'bca' + candidateSha.slice(3), request_id: requestId.slice(1) });
  reject({ ...typo, tested_commit: candidateSha.slice(0, 6) });
  reject({ ...typo, tested_commit: expected.baseSha });
  reject({ ...typo, tested_commit: candidateSha.slice(0, 7) }, { ...expected, baseSha: candidateSha.slice(0, 7) + 'f'.repeat(33) });
  const nearCandidate = '0' + candidateSha.slice(1);
  reject({ ...typo, tested_commit: nearCandidate }, { ...expected, baseSha: '1' + candidateSha.slice(1) });
  reject(typo, { ...expected, receipts: [] });
  reject(typo, { ...expected, receipts: [{ ...receipt, exit_code: 1 }] });
  reject(typo, { ...expected, receipts: [{ ...receipt, producer: 'qa_supplement' }] });
  reject(typo, { ...expected, receipts: [{ ...receipt, command_id: 'other-command' }] });
  reject(typo, { ...expected, receipts: [receipt, { ...receipt, evidence_ref: reference(evidenceHash.replace('f24e', 'f24b')) }] });
  reject(typo, { ...expected, receipts: [receipt, { ...receipt, evidence_ref: typo.acceptance[0].evidence_ref, exit_code: 1 }] });
  reject({ ...typo, acceptance: [{ ...typo.acceptance[0], executed: false }] });
  reject({ ...typo, acceptance: [{ ...typo.acceptance[0], acceptance_id: { toString: false } }] });
  assert.deepEqual(normalizeQaReportIdentity(typo, { ...expected, baseSha: candidateSha }).body, verdict);
});

async function assertDraftCleared(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
  await assert.rejects(git(f.repo, ['rev-parse', '--verify', draftRef(runId)]));
  assert.deepEqual(JSON.parse((await f.store.readArtifact(runId, 'orca-draft.json')) ?? '{}'), {});
}

test('a failed static review stays failed without claiming a supplement or normalizing any passing evidence', async () => {
  const { validateContract } = await import('../dist/contracts/validator.js');
  const identity = { actual_runtime: 'qa', actual_model: 'fixture' };
  const finding = { ...identity, runner_host: 'local', acceptance_id: 'AC-1', executed: true,
    status: 'failed', producer: 'qa_supplement', evidence_ref: null };
  const report = { ...verdict, ...identity, actual_host: 'local', status: 'failed', failure_kind: 'product_defect',
    summary: 'AC-1 src/app.ts:9 breaks on an empty string.', acceptance: [finding] };
  assert.throws(() => validateContract('result', report), /evidence_ref/);
  const corrected = normalizeQaReportIdentity(report, expected);
  assert.deepEqual(corrected.body, { ...report, acceptance: [{ ...finding, executed: false, status: 'not_run' }] });
  assert.equal(corrected.notes.length, 1);
  validateContract('result', corrected.body);
  assert.equal(finding.executed, true);
  for (const invalid of [
    { ...report, status: 'passed', failure_kind: undefined },
    { ...report, summary: '' }, { ...report, unexpected: 'data' },
    { ...report, acceptance: [finding, finding] }, { ...report, build_id: 'other' },
    ...[{ producer: 'ci_fixed' }, { status: 'passed' }, { acceptance_id: 'unknown' }, { evidence_ref: 'invented' }]
      .map(patch => ({ ...report, acceptance: [{ ...finding, ...patch }] })),
  ]) assert.deepEqual(normalizeQaReportIdentity(invalid, expected), { body: invalid, notes: [] });
  for (const receipts of [[], [receipt, receipt], [{ ...receipt, exit_code: 1 }], [receipt, { ...receipt, producer: 'qa_supplement' }]]) {
    assert.deepEqual(normalizeQaReportIdentity(report, { ...expected, receipts }), { body: report, notes: [] });
  }
  for (const patch of [{ tested_commit: candidateSha.slice(0, 9) }, { request_id: requestId.slice(1) }]) {
    const output = normalizeQaReportIdentity({ ...report, ...patch }, expected);
    assert.throws(() => validateContract('result', output.body), /evidence_ref/);
  }
});
