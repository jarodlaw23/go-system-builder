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
