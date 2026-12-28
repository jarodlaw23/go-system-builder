import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DeliveryRecipe } from '../dist/cli/workflows.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { repairHistory } from '../dist/engine/repair-history.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import type { TaskSpec } from '../dist/integrations/task-backend.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const build = 'offline-build';
const planKey = 'receipt.record';
const gitAuthor = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];

async function localFixture(t: TestContext, options: {
  writePaths?: string[];
  touchColorOnFix?: boolean;
  qaMode?: 'fail-until-approved' | 'first-fail-then-pass' | 'always-fail';
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'v064-local-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const workflow = join(repo, '.workflow');
  await mkdir(workflow, { recursive: true });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const designRef = 'design.md';
  await writeFile(join(repo, designRef), '# Receipt workflow\n');
  await writeFile(join(repo, 'receipt.txt'), 'pending\n');
  await writeFile(join(repo, 'color.txt'), 'blue\n');
  await git(repo, ['add', '.']);
  await git(repo, [...gitAuthor, 'commit', '-qm', 'Approve design']);
  const baseSha = await headSha(repo);
  const task: TaskSpec = {
    plan_key: planKey,
    depth: 'feature',
    risks: [],
    depends_on: [],
    write_paths: options.writePaths ?? ['receipt.txt', 'color.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify the recorded receipt.' }],
  };
  await writeFile(join(workflow, 'design.json'), JSON.stringify({
    approval: { designRef, specRevision: baseSha },
    tasks: [task],
  }));
  const recipe: DeliveryRecipe = {
    planKey,
    baseSha,
    developProfile: 'dev',
    testProfile: 'qa',
    fixProfile: 'dev',
    selfCheckCommand: 'self',
    supplementCommands: [],
    fixedCheckCommands: ['receipt'],
  };
  await writeFile(join(workflow, 'delivery.json'), JSON.stringify(recipe));

  const capture = join(root, 'qa-seen.json');
  const runtime = join(root, 'agent.mjs');
  const qaMode = options.qaMode ?? 'fail-until-approved';
  const touchColorFlag = join(root, 'touch-color.flag');
  if (options.touchColorOnFix) await writeFile(touchColorFlag, '1');

  await writeFile(runtime, [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
    `const capture = ${JSON.stringify(capture)};`,
    `const qaMode = ${JSON.stringify(qaMode)};`,
    `const touchColorFlag = ${JSON.stringify(touchColorFlag)};`,
    "const prompt = JSON.parse(readFileSync(0, 'utf8'));",
    "const emit = value => console.log(JSON.stringify({ type: 'result', is_error: false, result: value }));",
    "if (prompt.stage === 'develop' || prompt.stage === 'fix') {",
    "  if (prompt.stage === 'fix') {",
    "    writeFileSync(capture + '.fix', JSON.stringify(prompt));",
    "    if (existsSync(touchColorFlag)) writeFileSync('color.txt', 'green\\n');",
    "  }",
    "  appendFileSync('receipt.txt', prompt.stage === 'develop' ? 'recorded\\n' : 'approved\\n');",
    "  writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], '{\"completed\":true}');",
    "} else {",
    "  const firstQa = !existsSync(capture);",
    "  writeFileSync(capture, JSON.stringify(prompt));",
    "  const proof = prompt.directives.evidence.find(entry => Object.hasOwn(entry, 'exit_code'));",
    "  const text = readFileSync('receipt.txt', 'utf8');",
    "  const shouldFail = qaMode === 'always-fail'",
    "    || (qaMode === 'first-fail-then-pass' && firstQa)",
    "    || (qaMode === 'fail-until-approved' && !text.includes('approved'));",
    "  const { actual_runtime, actual_model, actual_host: runner_host } = prompt.identity;",
    "  const result = {",
    "    request_id: prompt.request_id,",
    "    tested_commit: prompt.candidate_sha,",
    "    build_id: prompt.directives.build_id,",
    "    status: shouldFail ? 'failed' : 'passed',",
    "    ...(shouldFail ? { failure_kind: 'product_defect', summary: 'Independent receipt check failed.' } : { summary: 'Receipt verified.' }),",
    "    acceptance: [{",
    "      acceptance_id: 'AC-1', executed: true, status: shouldFail ? 'failed' : 'passed',",
    "      producer: proof.producer, evidence_ref: proof.evidence_ref, runner_host, actual_runtime, actual_model,",
    "    }],",
    "  };",
    "  const fence = '```json\\n' + JSON.stringify(result) + '\\n```';",
    "  emit('Evaluation complete.\\n' + fence);",
    "}",
  ].join('\n'));

  const profile = { model: 'offline-fixture', agent_host: 'local', execution_target: 'local', environment_target: 'isolated' };
  const noop = { command: process.execPath, args: ['--version'] };
  const config = {
    default_profile: 'qa',
    dispatcher_host: hostname(),
    allowed_trigger_users: [userInfo().username],
    fast_fix_on_check_failure: false,
    profiles: {
      dev: { ...profile, runtime: 'codex', tool_profile: 'write' },
      qa: { ...profile, runtime: 'claude', tool_profile: 'read' },
    },
    runtimes: {
      codex: { kind: 'codex', node_script_path: runtime },
      claude: { kind: 'claude', node_script_path: runtime },
    },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: {
      local: {
        kind: 'local',
        commands: {
          self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
          receipt: { binary_path: 'git', args: ['grep', '-q', 'recorded', '--', 'receipt.txt'] },
        },
      },
    },
    environment_targets: {
      isolated: {
        kind: 'isolated_test',
        expected_build_id: build,
        prepare: noop,
        reset_data: noop,
        teardown: noop,
        verify_identity: {
          command: process.execPath,
          args: ['-e', "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(); console.log(JSON.stringify({candidate_sha: sha, build_id: 'offline-build'}));"],
        },
      },
    },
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
  assert.equal((await run('approve')).code, 0);
  return { root, repo, baseSha, capture, touchColorFlag, config, configPath, run, store: new FileStateStore(repo) };
}

async function submitReview(
  f: Awaited<ReturnType<typeof localFixture>>,
  runId: string,
  decision: 'fix' | 'hold' | 'recheck',
  extra: Record<string, unknown> = {},
) {
  const prev = await f.run('review-qa', '--run', runId);
  assert.equal(prev.code, 0, prev.stderr);
  const input = JSON.parse(prev.stdout);
  const file = join(f.root, `decision-${decision}-${Date.now()}.json`);
  await writeFile(file, JSON.stringify({
    review_id: input.review_id,
    decision,
    scope: 'Only fix receipt.txt; keep color.txt unchanged.',
    evidence: 'AC-1 receipt check reproduced on candidate.',
    reason: decision === 'fix' ? 'Receipt recording is required by AC-1.' : 'Verify independently on this SHA.',
    ...extra,
  }));
  return { preview: input, response: await f.run('review-qa', '--run', runId, '--request', file) };
}

test('review-qa optional write_paths and exclude_paths block out-of-subset edits at StaticGating and pass clean edits', async t => {
  const f = await localFixture(t, { touchColorOnFix: true, qaMode: 'fail-until-approved' });
  const first = await f.run('run', 'delivery');
  assert.equal(first.code, 1);
  const initial = JSON.parse(first.stdout) as DeliveryState;
  assert.ok(initial.reviewPending);

  // Cannot attach write_paths to hold/recheck or expand outside task.write_paths
  assert.equal((await submitReview(f, initial.runId, 'hold', { write_paths: ['receipt.txt'] })).response.code, 1);
  assert.equal((await submitReview(f, initial.runId, 'fix', { write_paths: ['unapproved.txt'] })).response.code, 1);
  assert.equal((await submitReview(f, initial.runId, 'fix', { write_paths: ['receipt.txt'], exclude_paths: ['receipt.txt'] })).response.code, 1);

  const approved = await submitReview(f, initial.runId, 'fix', {
    accepted: ['Fix missing approval line in receipt.txt'],
    excluded: ['Do not change color.txt'],
    write_paths: ['receipt.txt'],
    exclude_paths: ['color.txt'],
  });
  assert.equal(approved.response.code, 0, approved.response.stderr);

  const blocked = await f.run('resume', '--run', initial.runId);
  assert.equal(blocked.code, 2);
  const paused = JSON.parse(blocked.stdout) as DeliveryState;
  assert.equal(paused.stage, 'PausedRedline');
  assert.match(paused.reason ?? '', /AW_FORBIDDEN_PATH.*color\.txt/);
  assert.equal((await f.run('resume', '--run', initial.runId, '--redline-reviewed')).code, 2);
  const fixPrompt = JSON.parse(await readFile(f.capture + '.fix', 'utf8'));
  assert.deepEqual(fixPrompt.directives.allowed_paths, ['receipt.txt']);
  assert.deepEqual(fixPrompt.directives.qa_review.write_paths, ['receipt.txt']);
  assert.deepEqual(fixPrompt.directives.qa_review.exclude_paths, ['color.txt']);

  // Narrowed write_paths alone (without exclude_paths) halts out-of-subset edits with AW_WRITE_SCOPE (exit 1)
  const scopeOnly = await localFixture(t, { touchColorOnFix: true, qaMode: 'fail-until-approved' });
  const s1 = JSON.parse((await scopeOnly.run('run', 'delivery')).stdout) as DeliveryState;
  assert.equal((await submitReview(scopeOnly, s1.runId, 'fix', { write_paths: ['receipt.txt'] })).response.code, 0);
  const scopeBlocked = await scopeOnly.run('resume', '--run', s1.runId);
  assert.equal(scopeBlocked.code, 1);
  const scopePaused = JSON.parse(scopeBlocked.stdout) as DeliveryState;
  assert.equal(scopePaused.stage, 'Paused');
  assert.equal(scopePaused.paused_from_stage, 'StaticGating');
  assert.match(scopePaused.reason ?? '', /AW_WRITE_SCOPE.*color\.txt/);

  // Narrowed write_paths persists immediately on review-qa so pause + submit cannot bypass activeReviewScope
  const submitBypass = await localFixture(t, { touchColorOnFix: false, qaMode: 'fail-until-approved' });
  const sb1 = JSON.parse((await submitBypass.run('run', 'delivery')).stdout) as DeliveryState;
  assert.equal((await submitReview(submitBypass, sb1.runId, 'fix', {
    write_paths: ['receipt.txt'],
    exclude_paths: ['color.txt'],
  })).response.code, 0);
  const persistedAfterApprove = await submitBypass.store.readState<DeliveryState>(sb1.runId);
  assert.deepEqual(persistedAfterApprove?.activeReviewScope, { write_paths: ['receipt.txt'], exclude_paths: ['color.txt'] });
  assert.equal((await submitBypass.run('pause', '--run', sb1.runId)).code, 0);
  await git(submitBypass.repo, ['checkout', '-qb', 'manual-illegal', sb1.candidateSha]);
  await writeFile(join(submitBypass.repo, 'color.txt'), 'hacked\n');
  await git(submitBypass.repo, ['add', 'color.txt']);
  await git(submitBypass.repo, [...gitAuthor, 'commit', '-qm', 'Manual illegal edit']);
  const illegalSha = await headSha(submitBypass.repo);
  await git(submitBypass.repo, ['checkout', '-q', 'main']);
  const submitted = await submitBypass.run('submit', '--run', sb1.runId, '--commit', illegalSha);
  assert.equal(submitted.code, 1);
  assert.match(submitted.stderr, /AW_QA_REVIEW/);

  // Self-check auto-repair after reviewed fix passes initial StaticGating STILL enforces activeReviewScope
  const selfBypass = await localFixture(t, { touchColorOnFix: false, qaMode: 'fail-until-approved' });
  selfBypass.config.execution_targets.local.commands.self = {
    binary_path: process.execPath,
    args: ['-e', "if (require('node:fs').readFileSync('receipt.txt','utf8').endsWith('FAIL_SELF\\n')) process.exit(1)"],
  };
  await writeFile(selfBypass.configPath, JSON.stringify(selfBypass.config));
  const selfScript = join(selfBypass.root, 'agent.mjs');
  await writeFile(selfScript, (await readFile(selfScript, 'utf8')).replace(
    "appendFileSync('receipt.txt', prompt.stage === 'develop' ? 'recorded\\n' : 'approved\\n');",
    "if (prompt.stage === 'fix' && prompt.directives.failure_kind === 'self_check') { writeFileSync('color.txt', 'green\\n'); appendFileSync('receipt.txt', 'approved\\n'); }\n" +
    "  else if (prompt.stage === 'fix') { appendFileSync('receipt.txt', 'FAIL_SELF\\n'); }\n" +
    "  else { appendFileSync('receipt.txt', 'recorded\\n'); }",
  ));
  const sb2 = JSON.parse((await selfBypass.run('run', 'delivery')).stdout) as DeliveryState;
  assert.equal((await submitReview(selfBypass, sb2.runId, 'fix', {
    write_paths: ['receipt.txt'],
    exclude_paths: ['color.txt'],
  })).response.code, 0);
  const selfBlocked = await selfBypass.run('resume', '--run', sb2.runId);
  assert.equal(selfBlocked.code, 2);
  const selfPaused = JSON.parse(selfBlocked.stdout) as DeliveryState;
  assert.equal(selfPaused.stage, 'PausedRedline');
  assert.match(selfPaused.reason ?? '', /AW_FORBIDDEN_PATH.*color\.txt/);

  // Clean delivery where fixer obeys the narrowed scope passes all the way to AwaitingMerge
  const clean = await localFixture(t, { touchColorOnFix: false, qaMode: 'fail-until-approved' });
  const c1 = JSON.parse((await clean.run('run', 'delivery')).stdout) as DeliveryState;
  assert.equal((await submitReview(clean, c1.runId, 'fix', {
    write_paths: ['receipt.txt'],
    exclude_paths: ['color.txt'],
  })).response.code, 0);
  const done = await clean.run('resume', '--run', c1.runId);
  assert.equal(done.code, 0, done.stderr);
  const final = JSON.parse(done.stdout) as DeliveryState;
  assert.equal(final.stage, 'AwaitingMerge');
  assert.equal(final.activeReviewScope, undefined);
  const changed = (await git(clean.repo, ['diff', '--name-only', c1.candidateSha, final.candidateSha])).trim().split('\n');
  assert.deepEqual(changed, ['receipt.txt']);
});

test('local reverify PASS permanently fences older failed run from review-qa repair dispatch', async t => {
  const f = await localFixture(t, { qaMode: 'first-fail-then-pass' });
  const first = await f.run('run', 'delivery');
  assert.equal(first.code, 1);
  const s = JSON.parse(first.stdout) as DeliveryState;
  assert.ok(s.reviewPending);

  assert.equal((await submitReview(f, s.runId, 'recheck')).response.code, 0);
  const re = await f.run('reverify', '--run', s.runId);
  assert.equal(re.code, 0, re.stderr || re.stdout);
  const fresh = JSON.parse(re.stdout) as DeliveryState;
  assert.equal(fresh.stage, 'AwaitingMerge');
  assert.equal(fresh.candidateSha, s.candidateSha);

  const oldPreview = await f.run('review-qa', '--run', s.runId);
  assert.equal(oldPreview.code, 1);
  assert.match(oldPreview.stderr, /交接给复验运行.*旧报告仅留作审计/);
});

test('local recheck followed by reverify confirming defect resumes repair on new run and enforces cumulative budget', async t => {
  const f = await localFixture(t, { qaMode: 'always-fail' });
  const r1Out = await f.run('run', 'delivery');
  assert.equal(r1Out.code, 1);
  const r1 = JSON.parse(r1Out.stdout) as DeliveryState;
  assert.ok(r1.reviewPending);

  // Round 1 fix on R1 (consumes productFixes = 1)
  assert.equal((await submitReview(f, r1.runId, 'fix')).response.code, 0);
  const r1AfterFix1 = JSON.parse((await f.run('resume', '--run', r1.runId)).stdout) as DeliveryState;
  assert.equal(r1AfterFix1.productFixes, 1);
  assert.ok(r1AfterFix1.reviewPending);

  // Dispute round 2 finding -> reverify creates R2 -> R2 confirms product_defect again
  assert.equal((await submitReview(f, r1.runId, 'recheck')).response.code, 0);
  const r2Out = await f.run('reverify', '--run', r1.runId);
  assert.equal(r2Out.code, 1);
  const r2 = JSON.parse(r2Out.stdout) as DeliveryState;
  assert.ok(r2.reviewPending);

  // R1 is now superseded; R2 shows cumulative productFixes === 1 and can execute round 2 fix (total = 2, hitting cap)
  assert.equal((await f.run('review-qa', '--run', r1.runId)).code, 1);
  const { preview, response } = await submitReview(f, r2.runId, 'fix', { write_paths: ['receipt.txt'] });
  assert.equal(preview.productFixes, 1);
  assert.equal(response.code, 0, response.stderr);

  const r2AfterFix2 = JSON.parse((await f.run('resume', '--run', r2.runId)).stdout) as DeliveryState;
  assert.equal(r2AfterFix2.stage, 'Paused');
  assert.equal(r2AfterFix2.productFixes, 1); // 1 on R1 + 1 on R2 = 2 cumulative productFixes -> budget exhausted!
  assert.equal(r2AfterFix2.reviewPending, undefined);
  assert.match(r2AfterFix2.reason ?? '', /Repair budget exhausted/);
});

test('a five-field test repair keeps its test-only scope through self-check, legacy resume and manual submission', async t => {
  const f = await localFixture(t, { writePaths: ['receipt.txt', 'receipt.test.js'] });
  const file = join(f.root, 'agent.mjs');
  const script = (await readFile(file, 'utf8'))
    .replace("failure_kind: 'product_defect'", "failure_kind: existsSync('receipt.test.js') ? 'product_defect' : 'test_defect'")
    .replace("appendFileSync('receipt.txt', prompt.stage === 'develop' ?",
      "if (prompt.directives.failure_kind === 'test_defect') writeFileSync('receipt.test.js', '// new test'); " +
      "else appendFileSync('receipt.txt', prompt.stage === 'develop' ?");
  await writeFile(file, script);
  f.config.execution_targets.local.commands.self = {
    binary_path: process.execPath,
    args: ['-e', "const fs=require('node:fs'); if(fs.existsSync('receipt.test.js') && " +
      "fs.readFileSync('receipt.test.js','utf8')==='// new test' && !fs.readFileSync('receipt.txt','utf8').includes('approved')) process.exit(1)"],
  };
  await writeFile(f.configPath, JSON.stringify(f.config));
  const initial = JSON.parse((await f.run('run', 'delivery')).stdout) as DeliveryState;
  const { runId } = initial;
  assert.equal(initial.qa, 'test_defect');
  const review = await submitReview(f, runId, 'fix', { scope: 'Correct receipt.test.js only.', reason: 'Repair test fixture.' });
  assert.equal(review.response.code, 0, review.response.stderr);
  const blocked = JSON.parse((await f.run('resume', '--run', runId)).stdout) as DeliveryState;
  assert.equal(blocked.testFixes, 1);
  assert.equal(blocked.selfFixes, 1);
  assert.equal(blocked.stage, 'Paused');
  assert.equal(blocked.paused_from_stage, 'StaticGating');
  assert.match(blocked.reason ?? '', /AW_WRITE_SCOPE.*test_defect.*receipt\.txt/);
  const prompt = JSON.parse(await readFile(f.capture + '.fix', 'utf8'));
  assert.equal(prompt.directives.failure_kind, 'self_check');
  assert.deepEqual(prompt.directives.allowed_paths, ['receipt.test.js']);
  assert.equal(prompt.directives.qa_review.scope, 'Correct receipt.test.js only.');

  // Recover the pre-fix checkpoint from the stored decision and history.
  await f.store.writeState(runId, { ...blocked, activeReviewId: undefined, scopeKind: 'development' });
  const resumed = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.match(resumed.reason, /AW_WRITE_SCOPE.*test_defect.*receipt\.txt/);
  const submit = async (name: string, contents: string) => {
    await git(f.repo, ['checkout', '-q', '--detach', blocked.gateBase!]);
    await writeFile(join(f.repo, name), contents);
    await git(f.repo, ['add', name]);
    await git(f.repo, [...gitAuthor, 'commit', '-qm', 'Manual repair']);
    const sha = await headSha(f.repo);
    await git(f.repo, ['checkout', '-q', 'main']);
    const output = await f.run('submit', '--run', runId, '--commit', sha);
    assert.ok(output.stdout, output.stderr);
    return JSON.parse(output.stdout) as DeliveryState;
  };
  assert.match((await submit('receipt.txt', 'invalid edit')).reason ?? '', /AW_WRITE_SCOPE.*test_defect/);
  const next = await submit('receipt.test.js', '// valid test');
  assert.equal(next.qa, 'product_defect');
  assert.ok(next.reviewPending);
  assert.equal(next.activeReviewId, undefined);
  assert.equal((await submitReview(f, runId, 'fix')).response.code, 0);
  assert.equal(JSON.parse((await f.run('resume', '--run', runId)).stdout).stage, 'AwaitingMerge');
});

test('concurrent local recheck consumes one decision and an interrupted promotion retries on the original evidence', async t => {
  const f = await localFixture(t, { qaMode: 'always-fail' });
  const { runId } = JSON.parse((await f.run('run', 'delivery')).stdout);
  assert.equal((await submitReview(f, runId, 'fix')).response.code, 0);
  assert.equal(JSON.parse((await f.run('resume', '--run', runId)).stdout).productFixes, 1);
  assert.equal((await submitReview(f, runId, 'recheck')).response.code, 0);

  const retry = 'reserved-child';
  const root = (await f.store.readState<DeliveryState>(runId))!;
  await f.store.writeArtifact(retry, 'reverify-reservation.json', JSON.stringify({
    planKey, candidateSha: root.candidateSha, reverifyFromRunId: runId, reverifyDepth: 1, reverifyAttempts: 1,
  }));
  await f.store.writeArtifact(runId, 'reverify-children.json', JSON.stringify([retry]));
  const attempts = await Promise.all([f.run('reverify', '--run', runId), f.run('reverify', '--run', runId)]);
  assert.equal(attempts.filter(result => result.stdout).length, 1, attempts.map(r => r.stderr).join('\n'));
  const child = JSON.parse(attempts.find(result => result.stdout)!.stdout);
  assert.equal(child.runId, retry);
  assert.equal(child.reverifyAttempts, 1);
  assert.ok(child.reviewPending);
  const before = await f.store.readArtifact(retry, 'events.jsonl');
  const first = await submitReview(f, retry, 'fix');
  assert.equal(first.response.code, 0, first.response.stderr);
  // Model loss between the last artifact and the state rename.
  await f.store.writeState(retry, child);
  await f.store.writeArtifact(retry, 'events.jsonl', before!);
  assert.match((await f.run('resume', '--run', retry)).stderr, /AW_QA_REVIEW/);
  const repeated = await submitReview(f, retry, 'fix');
  assert.equal(repeated.preview.review_id, first.preview.review_id);
  assert.equal(repeated.response.code, 0, repeated.response.stderr);
  const repaired = JSON.parse((await f.run('resume', '--run', retry)).stdout);
  assert.equal(repaired.productFixes, 1);
  assert.match(repaired.reason, /Repair budget exhausted/);
  await f.store.writeArtifact(runId, 'reverify-children.json', '[]');
  const replay = await f.run('reverify', '--run', runId, '--force-reverify');
  assert.equal(replay.code, 1);
  assert.match(replay.stderr, /交接给复验运行.*reserved-child/);
  assert.deepEqual(await f.store.readState(runId), root);
});

test('two historical sibling reviews cannot concurrently spend the last product repair', async t => {
  const f = await localFixture(t, { qaMode: 'always-fail' });
  const { runId } = JSON.parse((await f.run('run', 'delivery')).stdout);
  assert.equal((await submitReview(f, runId, 'fix')).response.code, 0);
  assert.equal(JSON.parse((await f.run('resume', '--run', runId)).stdout).productFixes, 1);
  assert.equal((await submitReview(f, runId, 'recheck')).response.code, 0);
  const first = JSON.parse((await f.run('reverify', '--run', runId)).stdout);
  assert.ok(first.reviewPending);
  // Preserve an older sibling with its own run identity, absent from the index.
  const sibling = 'retained-sibling';
  for (const file of ['local-recipe.json', 'delivery-input.json', 'handoff.json', 'result.json', 'result-seal.json']) {
    await f.store.writeArtifact(sibling, file, (await f.store.readArtifact(first.runId, file))!);
  }
  await f.store.writeState(sibling, { ...first, runId: sibling });
  const ids = [first.runId, sibling];
  const requests = await Promise.all(ids.map(async id => {
    const preview = JSON.parse((await f.run('review-qa', '--run', id)).stdout);
    assert.equal(preview.productFixes, 1);
    const file = join(f.root, id + '.json');
    await writeFile(file, JSON.stringify({ review_id: preview.review_id, decision: 'fix',
      scope: 'receipt.txt', evidence: 'AC-1 failed', reason: 'Receipt required' }));
    return file;
  }));
  const responses = await Promise.all(ids.map((id, i) => f.run('review-qa', '--run', id, '--request', requests[i]!)));
  assert.equal(responses.filter(r => r.code === 0).length, 1, responses.map(r => r.stderr).join('\n'));
  const other = ids[responses.findIndex(r => r.code !== 0)]!;
  const loser = await submitReview(f, other, 'fix');
  assert.equal(loser.preview.productFixes, 2);
  assert.equal(loser.response.code, 1);
  assert.match(loser.response.stderr, /返修预算不足/);
  assert.equal((await f.store.readState<DeliveryState>(other))!.productFixes, 0);
});

test('revised design after promoted reverify keeps the old handoff sealed and starts a new repair budget', async t => {
  const f = await localFixture(t, { qaMode: 'always-fail' });
  const root = JSON.parse((await f.run('run', 'delivery')).stdout);
  assert.equal((await submitReview(f, root.runId, 'fix')).response.code, 0);
  assert.equal(JSON.parse((await f.run('resume', '--run', root.runId)).stdout).productFixes, 1);
  assert.equal((await submitReview(f, root.runId, 'recheck')).response.code, 0);
  const { runId } = JSON.parse((await f.run('reverify', '--run', root.runId)).stdout);
  const second = await submitReview(f, runId, 'fix');
  assert.equal(second.preview.productFixes, 1);
  assert.equal(second.response.code, 0, second.response.stderr);

  const agentPath = join(f.root, 'agent.mjs');
  const script = await readFile(agentPath, 'utf8');
  await writeFile(agentPath, script.replace("failure_kind: 'product_defect'", "failure_kind: 'design_defect'"));
  const paused = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.equal(paused.stage, 'PausedDesign', paused.reason);
  assert.equal(paused.productFixes, 1);
  assert.match((await f.run('resume', '--run', runId)).stderr, /revised approved design/i);
  await writeFile(agentPath, script);
  await writeFile(join(f.repo, 'design.md'), '# Revised receipt workflow\n');
  await git(f.repo, ['add', 'design.md']);
  await git(f.repo, [...gitAuthor, 'commit', '-qm', 'Reapprove receipt requirements']);
  const specRevision = await headSha(f.repo);
  const designPath = join(f.repo, '.workflow', 'design.json');
  const design = JSON.parse(await readFile(designPath, 'utf8'));
  await writeFile(designPath, JSON.stringify({ ...design, approval: { ...design.approval, specRevision } }));
  const approved = await f.run('approve');
  assert.equal(approved.code, 0, approved.stderr);
  const promotion = (await f.store.readArtifact(runId, 'promoted-reverify.json'))!;
  await f.store.writeArtifact(runId, 'promoted-reverify.json', '{}');
  assert.match((await f.run('resume', '--run', runId)).stderr, /AW_REPAIR_HISTORY/);
  assert.deepEqual(await f.store.readState(runId), paused);
  await f.store.writeArtifact(runId, 'promoted-reverify.json', promotion);
  const resumed = await f.run('resume', '--run', runId);
  assert.ok(resumed.stdout, resumed.stderr);
  const fresh = JSON.parse(resumed.stdout);
  assert.equal(fresh.specRevision, specRevision);
  assert.ok(fresh.reviewPending, fresh.reason);
  assert.equal((await repairHistory(f.store, root.runId)).total.productFixes, 2);
  assert.equal((await repairHistory(f.store, runId)).total.productFixes, 0);
  const review = await submitReview(f, runId, 'fix');
  assert.equal(review.preview.productFixes, 0);
  assert.equal(review.response.code, 0, review.response.stderr);
  const next = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.equal(next.productFixes, 1);
  assert.ok(next.reviewPending, next.reason);
  const replay = await f.run('reverify', '--run', root.runId, '--force-reverify');
  assert.equal(replay.code, 1);
  assert.match(replay.stderr, /交接给复验运行/);
});

test('revised design seals outgoing reverify children before resetting the repair budget', async t => {
  const f = await localFixture(t, { qaMode: 'always-fail' });
  const { countReverifyAttempts } = await import('../dist/engine/run-observability.js');
  const agent = join(f.root, 'agent.mjs');
  const script = await readFile(agent, 'utf8');
  const blocked = script.replace("status: shouldFail ? 'failed' : 'passed'", "status: 'blocked'")
    .replace("failure_kind: 'product_defect'", "failure_kind: 'quota'")
    .replace("status: shouldFail ? 'failed' : 'passed'", "status: 'passed'");
  const approve = async (specRevision: string) => {
    const path = join(f.repo, '.workflow', 'design.json');
    const design = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ ...design, approval: { ...design.approval, specRevision } }));
    const approved = await f.run('approve');
    assert.equal(approved.code, 0, approved.stderr);
  };
  const revise = async (version: number) => {
    await writeFile(join(f.repo, 'design.md'), '# Receipt version ' + version + '\n');
    await git(f.repo, ['add', 'design.md']);
    await git(f.repo, [...gitAuthor, 'commit', '-qm', 'Update receipt requirements']);
    await approve(await headSha(f.repo));
  };

  await writeFile(agent, blocked);
  const root = JSON.parse((await f.run('run', 'delivery')).stdout);
  const { runId } = root;
  assert.equal(root.stage, 'Paused');
  assert.equal(root.qa, 'blocked');
  await writeFile(agent, script.replace('always-fail', 'first-fail-then-pass'));
  const child = JSON.parse((await f.run('reverify', '--run', runId)).stdout);
  assert.equal(child.stage, 'AwaitingMerge');
  assert.equal(child.qa, 'passed');
  assert.deepEqual((await repairHistory(f.store, runId)).children, [child.runId]);

  // Local reserveReverify has charged the attempt, but start() never ran.
  const unstarted = 'unstarted';
  const reservation = { planKey, candidateSha: root.candidateSha, reverifyFromRunId: runId,
    reverifyDepth: 1, reverifyAttempts: 2 };
  await f.store.writeArtifact(unstarted, 'reverify-reservation.json', JSON.stringify(reservation));
  await f.store.writeArtifact(runId, 'reverify-children.json', JSON.stringify([child.runId, unstarted]));
  const conflict = script.replace("failure_kind: 'product_defect'", "failure_kind: 'design_defect'");
  await writeFile(agent, conflict);
  const paused = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.equal(paused.stage, 'PausedDesign');
  await revise(2);
  await writeFile(agent, script);
  await f.store.writeArtifact(unstarted, 'reverify-reservation.json', JSON.stringify({ ...reservation, candidateSha: f.baseSha }));
  assert.match((await f.run('resume', '--run', runId)).stderr, /AW_REPAIR_HISTORY/);
  assert.deepEqual(await f.store.readState(runId), paused);
  await f.store.writeArtifact(unstarted, 'reverify-reservation.json', JSON.stringify(reservation));
  const resumed = await f.run('resume', '--run', runId);
  assert.ok(resumed.stdout, resumed.stderr);
  const fresh = JSON.parse(resumed.stdout);
  assert.ok(fresh.reviewPending, fresh.reason);
  assert.equal(fresh.specRevision, await headSha(f.repo));
  const current = await repairHistory(f.store, runId);
  assert.deepEqual(current.children, []);
  assert.deepEqual(current.pending, []);
  assert.deepEqual(fresh.archivedDesigns[0].reservations, [unstarted]);
  assert.equal((await countReverifyAttempts(f.store, planKey, root.candidateSha)).usedAttempts, 2);
  assert.equal(current.passed, undefined);
  const review = await submitReview(f, runId, 'fix');
  assert.equal(review.preview.productFixes, 0);
  assert.equal(review.response.code, 0, review.response.stderr);
  assert.equal((await repairHistory(f.store, runId)).total.productFixes, 1);
  assert.deepEqual(await f.store.readState(child.runId), child);

  // A new child under the revised approval must still inherit the charge.
  await writeFile(agent, blocked);
  const retried = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.equal(retried.qa, 'blocked');
  await writeFile(agent, script);
  const second = JSON.parse((await f.run('reverify', '--run', runId)).stdout);
  assert.ok(second.reviewPending, second.reason);
  const priorReview = await f.run('review-qa', '--run', second.runId);
  assert.equal(priorReview.code, 0, priorReview.stderr);
  assert.equal(JSON.parse(priorReview.stdout).productFixes, 1);
  assert.deepEqual((await repairHistory(f.store, runId)).children, [second.runId]);

  await writeFile(agent, conflict);
  const again = JSON.parse((await f.run('resume', '--run', runId)).stdout);
  assert.equal(again.stage, 'PausedDesign');
  await git(f.repo, ['switch', '--detach', f.baseSha]);
  await approve(f.baseSha);
  assert.match((await f.run('resume', '--run', runId)).stderr, /AW_REPAIR_HISTORY/);
  assert.deepEqual(await f.store.readState(runId), again);
  await git(f.repo, ['switch', 'main']);
  await revise(3);

  // Damage in either generation must not be hidden by a different revision.
  await f.store.writeArtifact(child.runId, 'state.json', '{');
  assert.match((await f.run('resume', '--run', runId)).stderr, /AW_REPAIR_HISTORY/);
  assert.deepEqual(await f.store.readState(runId), again);
  await f.store.writeState(child.runId, child);
  await writeFile(agent, script);
  const third = await f.run('resume', '--run', runId);
  assert.ok(third.stdout, third.stderr);
  const active = JSON.parse(third.stdout);
  assert.ok(active.reviewPending, active.reason);
  assert.deepEqual(active.archivedDesigns.map(v => [v.oldSpecRevision, v.children, v.productFixes]),
    [[f.baseSha, [child.runId], 0], [fresh.specRevision, [second.runId], 1]]);
  const old = await f.run('review-qa', '--run', second.runId);
  assert.equal(old.code, 1);
  assert.match(old.stderr, /AW_REPAIR_HISTORY/);
  assert.deepEqual(await f.store.readState(second.runId), second);
  assert.equal((await repairHistory(f.store, runId)).total.productFixes, 0);
  const latest = await submitReview(f, runId, 'fix');
  assert.equal(latest.preview.productFixes, 0);
  assert.equal(latest.response.code, 0, latest.response.stderr);
  await f.store.writeArtifact(unstarted, 'events.jsonl', '{}\n');
  await assert.rejects(repairHistory(f.store, runId), /AW_REPAIR_HISTORY/);
  await rm(join(await f.store.artifactDirectory(unstarted), 'events.jsonl'));
  await f.store.writeState(second.runId, { ...second, specRevision: active.specRevision });
  await assert.rejects(repairHistory(f.store, runId), /AW_REPAIR_HISTORY/);
});

test('a promoted child with its own old reverify keeps both handoffs charged once', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'v064-archived-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const store = new FileStateStore(repo);
  const old = '1'.repeat(40), revised = '2'.repeat(40), candidateSha = '3'.repeat(40);
  const save = async (runId: string, specRevision: string, fields: Partial<DeliveryState>) => {
    await store.writeState(runId, { runId, candidateSha, specRevision, stage: 'Paused',
      productFixes: 0, testFixes: 0, selfFixes: 0, ...fields });
    await store.writeArtifact(runId, 'delivery-input.json', JSON.stringify({ task: { plan_key: planKey },
      approval: { specRevision }, reverifyFromRunId: fields.reverifyFromRunId }));
    await store.writeArtifact(runId, 'local-recipe.json', JSON.stringify({ recipe: { planKey, baseSha: specRevision } }));
  };
  await save('root', old, { stage: 'PausedDesign', productFixes: 1 });
  const prior = { oldSpecRevision: old, oldCandidateSha: candidateSha, productFixes: 1, testFixes: 0, selfFixes: 0 };
  await save('promoted', revised, { history: ['PausedDesign', 'ReadyForDev', 'Paused'],
    archivedReverify: { ...prior, reverifyFromRunId: 'root' },
    archivedDesigns: [{ ...prior, newBaseSha: revised, children: ['old-child'] }] });
  await save('old-child', old, { reverifyFromRunId: 'promoted', selfFixes: 1 });
  await save('new-child', revised, { reverifyFromRunId: 'promoted', testFixes: 1 });
  await store.writeArtifact('promoted', 'reverify-children.json', '["old-child","new-child","old-child"]');
  const before = await repairHistory(store, 'root');
  assert.deepEqual(before.children, ['promoted']);
  assert.deepEqual(before.total, { productFixes: 2, testFixes: 0, selfFixes: 1 });
  const after = await repairHistory(store, 'promoted');
  assert.deepEqual(after.children, ['new-child']);
  assert.deepEqual(after.total, { productFixes: 0, testFixes: 1, selfFixes: 0 });
  await assert.rejects(repairHistory(store, 'root', revised), /AW_REPAIR_HISTORY/);
  await assert.rejects(repairHistory(store, 'old-child'), /AW_REPAIR_HISTORY/);
  await save('unsealed', old, { reverifyFromRunId: 'promoted' });
  await assert.rejects(repairHistory(store, 'promoted'), /AW_REPAIR_HISTORY/);
  await assert.rejects(repairHistory(store, 'root'), /AW_REPAIR_HISTORY/);
});
