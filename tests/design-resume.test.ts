import { approveFixtureFix } from './review-helper.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { redactText } from '../dist/adapters/process-tree.js';
import { clipUtf8, safePromptText } from '../dist/engine/prompt-builder.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { transition } from '../dist/engine/state-machine.js';
import { FileStateStore } from '../dist/engine/store.js';
import { assertCleanCandidate, carryOverDeltaToWorktree, git, headSha, isAncestor, readBlob } from '../dist/integrations/git.js';
import type { TaskSpec } from '../dist/integrations/task-backend.js';
import { withWorktree } from '../dist/integrations/worktree.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const designFile = 'design[approved].md';
const designRef = designFile + '#receipt';
const author = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];

async function repository(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'design-resume-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(join(repo, 'tests'), { recursive: true });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const write = (path: string, contents: string | Buffer) => writeFile(join(repo, path), contents);
  await write('.gitignore', '/.agent-runtime/\n/.workflow/\n');
  await write(designFile, '# Receipt\n\nFirst approval.\n');
  await write('a.txt', 'original A\n');
  await write('b.txt', 'original B\n');
  await write('tests/behavior.txt', 'test notes\n');
  await write('tests/invariant.test.ts', "test('receipt', () => assert.equal(receipt, 1));\n");
  const commit = async (message: string) => {
    await git(repo, ['add', '--all']);
    await git(repo, [...author, 'commit', '-qm', message]);
    return headSha(repo);
  };
  const base = await commit('Approve initial design');
  return { root, repo, base, write, commit, store: new FileStateStore(repo) };
}

// Separate processes stand in for the writing and read-only agent runtimes.
function fixtureAgent(capture: string, flags: string, design: string) {
  const fs = require('node:fs');
  const { execFileSync } = require('node:child_process');
  const read = (path: string) => fs.existsSync(path) ? fs.readFileSync(path, 'utf8') as string : null;
  const raw = fs.readFileSync(0, 'utf8');
  const prompt = JSON.parse(raw);
  const { stage, directives, task, identity } = prompt;
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const status = execFileSync('git', ['status', '--porcelain=v1'], { encoding: 'utf8' });
  fs.appendFileSync(capture, JSON.stringify({ prompt, bytes: Buffer.byteLength(raw), cwd: process.cwd(), sha, status,
    a: read('a.txt'), b: read('b.txt'), notes: read('tests/behavior.txt') }) + '\n');
  if (stage === 'develop' || stage === 'fix') {
    if (stage === 'develop' && !directives.design_resume) {
      fs.writeFileSync('a.txt', 'old A\n');
      fs.writeFileSync('b.txt', 'old B\n');
    } else if (stage === 'develop') {
      const stop = flags + '/interrupt';
      if (fs.existsSync(stop)) {
        fs.unlinkSync(stop);
        fs.appendFileSync('a.txt', 'draft before pause\n');
        process.exit(7);
      }
      fs.appendFileSync('a.txt', 'increment\n');
      if (task.risks.includes('design rollback')) fs.writeFileSync(design, '# Receipt\n\nFirst approval.\n');
    } else if (directives.failure_kind === 'test_defect') fs.appendFileSync('tests/behavior.txt', 'repair\n');
    else fs.appendFileSync('a.txt', 'product repair\n');
    fs.writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], '{"completed":true}');
    return;
  }
  const revised = task.risks.includes('revised');
  const notes = read('tests/behavior.txt') ?? '';
  const contents = read('a.txt') ?? '';
  const failure = !revised ? (notes.split('repair').length < 3 ? 'test_defect' : 'design_defect')
    : task.risks.includes('product repair') && !contents.includes('product repair') ? 'product_defect' : undefined;
  const acceptance = failure ? [] : task.acceptance.filter(ac => ac.required).map(ac => {
    const proof = directives.evidence.find(entry => entry.command_id === ac.command && entry.producer === 'ci_fixed');
    if (!proof) throw Error('Missing fixed evidence for ' + ac.command);
    return { acceptance_id: ac.id, executed: true, status: 'passed', producer: proof.producer,
      evidence_ref: proof.evidence_ref, runner_host: identity.actual_host,
      actual_runtime: identity.actual_runtime, actual_model: identity.actual_model };
  });
  const reply = { request_id: prompt.request_id, tested_commit: sha, build_id: directives.build_id,
    status: failure ? 'failed' : 'passed', ...(failure ? { failure_kind: failure } : {}),
    summary: 'The approval conflicts with receipt behavior.', acceptance };
  console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(reply) }));
}

async function cliFixture(t: TestContext) {
  const f = await repository(t);
  const task: TaskSpec = {
    plan_key: 'receipt.resume', task_mode: 'dev_and_test', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['a.txt', 'b.txt', 'tests/behavior.txt', 'tests/invariant.test.ts'],
    acceptance: [{ id: 'AC-1', required: true, command: 'fixed-e2e', description: 'Check receipt.' }],
  };
  const capture = join(f.root, 'stages.jsonl');
  const agent = join(f.root, 'agent.cjs');
  await writeFile(agent, '(' + fixtureAgent.toString() + ')(' + [capture, f.root, designFile].map(value => JSON.stringify(value)).join(',') + ');');
  const profile = { model: 'fixture', agent_host: 'local', execution_target: 'local', environment_target: 'fixture' };
  const noop = { command: process.execPath, args: ['--version'] };
  const local = { binary_path: process.execPath, args: ['--version'] };
  const configPath = join(f.root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: {
      dev: { ...profile, runtime: 'codex', tool_profile: 'write' },
      qa: { ...profile, runtime: 'claude', tool_profile: 'read' },
    },
    runtimes: { codex: { kind: 'codex', node_script_path: agent }, claude: { kind: 'claude', node_script_path: agent } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    agent_hosts: { local: { kind: 'local' } },
    execution_targets: { local: { kind: 'local', commands: {
      'self-check': local, 'fixed-e2e': local, 'revised-check': local, 'supplement-check': local,
    } } },
    environment_targets: { fixture: {
      kind: 'isolated_test', expected_build_id: 'fixture-build', prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();" +
        "console.log(JSON.stringify({ candidate_sha: sha, build_id: 'fixture-build' }));",
      ] },
    } },
  }));
  const run = async (...args: string[]) => {
    try {
      return { code: 0, ...await exec(process.execPath, [cli, ...args, '--global', configPath, '--project', f.repo],
        { cwd: f.root, env: { ...process.env, AGENT_WORKFLOW_ORCA: '0' } }) };
    } catch (error) {
      assert.equal(typeof (error as { code: unknown }).code, 'number');
      return error as { code: number; stdout: string; stderr: string };
    }
  };
  await mkdir(join(f.repo, '.workflow'));
  const approve = async (specRevision: string, accepted: TaskSpec) => {
    await f.write('.workflow/design.json', JSON.stringify({ approval: { designRef, specRevision }, tasks: [accepted] }));
    const result = await run('approve');
    assert.equal(result.code, 0, result.stderr);
  };
  const revise = async (delta: Partial<TaskSpec> = {}, content = '\nRevised approval.\n') => {
    await f.write(designFile, '# Receipt\n' + content);
    const sha = await f.commit('Approve revised design');
    await approve(sha, { ...task, risks: ['revised'], ...delta });
    return sha;
  };
  const start = async () => {
    await approve(f.base, task);
    let result = await run('run', 'delivery', '--plan-key', task.plan_key);
    for (let i = 0; i < 2; i++) {
      const pending = JSON.parse(result.stdout);
      assert.equal(pending.testFixes, i);
      await approveFixtureFix(f.root, pending, run);
      result = await run('resume', '--run', pending.runId);
    }
    assert.equal(result.code, 1, result.stderr || result.stdout);
    const state = JSON.parse(result.stdout) as DeliveryState;
    assert.equal(state.stage, 'PausedDesign', state.reason + '\n' +
      await f.store.readArtifact(state.runId, 'transcript.jsonl'));
    assert.equal(state.testFixes, 2);
    return state;
  };
  const resume = async (runId: string) => {
    const result = await run('resume', '--run', runId);
    if (!result.stdout || !JSON.parse(result.stdout).reviewPending) return result;
    await approveFixtureFix(f.root, JSON.parse(result.stdout), run);
    return run('resume', '--run', runId);
  };
  const json = async (runId: string, name: string) => JSON.parse((await f.store.readArtifact(runId, name))!);
  const save = (runId: string, name: string, value: object) => f.store.writeArtifact(runId, name, JSON.stringify(value));
  const stages = async () => (await readFile(capture, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { ...f, task, approve, revise, start, resume, json, save, stages };
}

test('CLI resumes on the revised baseline with all old edits and fresh fixed QA receipts', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const conflict = (await f.store.readArtifact(runId, 'design-conflict.md'))! + '\nHistorical diagnostic [REDACTED]';
  await f.store.writeArtifact(runId, 'design-conflict.md', conflict);
  await f.store.writeState(runId, { ...paused, worktreePreserved: true, selfFixes: 1 });
  await f.save(runId, 'orca-draft.json', { baseSha: paused.candidateSha });
  await f.write('baseline-only.txt', 'Part of the new baseline, outside the task.\n');
  const acceptance = [...f.task.acceptance!,
    { id: 'AC-2', required: true, command: 'revised-check', description: 'Newly mandatory check.' }];
  const newBase = await f.revise({ acceptance, risks: ['revised', 'product repair'] });
  const response = await f.resume(runId);
  assert.equal(response.code, 0, response.stderr || response.stdout);
  const state = JSON.parse(response.stdout) as DeliveryState;
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  assert.equal(state.passedQaSha, state.candidateSha);
  assert.deepEqual([state.productFixes, state.testFixes, state.selfFixes], [1, 0, 0]);
  assert.deepEqual(state.history.slice(0, paused.history.length), paused.history);
  assert.notEqual(state.requestId, paused.requestId);
  assert.equal(state.worktreePreserved, undefined);
  const stages = await f.stages();
  const develop = stages.find(stage => stage.prompt.directives.design_resume);
  assert.equal(develop.sha, newBase);
  assert.equal(develop.prompt.candidate_sha, newBase);
  assert.deepEqual([develop.a, develop.b, develop.notes], ['old A\n', 'old B\n', 'test notes\nrepair\nrepair\n']);
  assert.deepEqual(develop.prompt.directives.design_resume, {
    prior_candidate_sha: paused.candidateSha, prior_base_sha: f.base, prior_spec_revision: f.base,
    carried_over: true, status: 'applied', conflict_summary: await f.store.readArtifact(runId, 'design-conflict.md'),
  });
  assert.match(develop.prompt.directives.design_resume.conflict_summary, /\[REDACTED\]/);
  assert.match(develop.prompt.directives.worktree_wip_summary, /b\.txt/);
  assert.match(develop.prompt.directives.instructions, /forbidden_paths.*还原至 HEAD/);
  const fix = stages.find(stage => stage.prompt.directives.failure_kind === 'product_defect');
  assert.equal(fix.prompt.directives.worktree_wip_summary, undefined);
  assert.equal(fix.prompt.directives.design_resume, undefined);
  assert.notEqual(fix.cwd, stages.at(-1).cwd);
  const audit = stages.at(-1).prompt.context_pack.candidate_audit;
  assert.deepEqual(audit.changed_files.map(({ path }) => path), ['a.txt', 'b.txt', 'tests/behavior.txt']);
  assert.match(audit.diff, /\+product repair/);
  assert.doesNotMatch(audit.diff, /baseline-only|Revised approval/);
  assert.deepEqual(await f.json(runId, 'design-resume.json'), {});
  assert.deepEqual(await f.json(runId, 'orca-draft.json'), {});
  assert.equal((await f.json(runId, 'edit-handoff-' + fix.sha + '.json')).previousSha, paused.candidateSha);
  const saved = (await f.json(runId, 'local-recipe.json')).recipe;
  assert.equal(saved.baseSha, newBase);
  assert.deepEqual(saved.fixedCheckCommands, ['fixed-e2e', 'revised-check']);
  assert.ok(saved.supplementCommands.includes('supplement-check'));
  assert.equal((await f.json(runId, 'delivery-input.json')).base, newBase);
  assert.match(await f.store.readArtifact(runId, 'transcript.jsonl') ?? '', /\[design-resume\].*已继承/);
  assert.equal(await readBlob(f.repo, state.candidateSha, 'b.txt'), 'old B\n');
  assert.equal(await readBlob(f.repo, state.candidateSha, designFile), '# Receipt\n\nRevised approval.\n');
});

test('three-way conflicts reach development on a clean revised checkout', async t => {
  const f = await cliFixture(t);
  const { runId } = await f.start();
  await f.write('a.txt', 'new baseline A\n');
  const base = await f.revise();
  const response = await f.resume(runId);
  assert.equal(response.code, 0, response.stderr || response.stdout);
  const stages = await f.stages();
  const first = stages.find(stage => stage.prompt.directives.design_resume);
  assert.equal(first.sha, base);
  assert.equal(first.status, '');
  assert.equal(first.a, 'new baseline A\n');
  assert.equal(first.b, 'original B\n');
  assert.equal(first.prompt.directives.design_resume.carried_over, false);
  assert.equal(first.prompt.directives.design_resume.status, 'conflict');
  assert.match(await f.store.readArtifact(runId, 'transcript.jsonl') ?? '', /继承冲突/);
});

for (const kind of ['write scope', 'forbidden path', 'design rollback', 'test deletion']) {
  test('the revised static gate blocks ' + kind, async t => {
    const f = await cliFixture(t);
    const paused = await f.start();
    const { runId } = paused;
    if (kind === 'test deletion') {
      // Recreate a historical candidate whose inherited delta removes a test assertion.
      await git(f.repo, ['switch', '--detach', paused.candidateSha]);
      await rm(join(f.repo, 'tests/invariant.test.ts'));
      const historical = await f.commit('Historical test deletion');
      await git(f.repo, ['switch', 'main']);
      await f.store.writeState(runId, { ...paused, candidateSha: historical });
    }
    const delta = kind === 'write scope' ? { write_paths: ['a.txt', 'tests/behavior.txt'] }
      : kind === 'forbidden path' ? { write_paths: ['a.txt', 'tests/behavior.txt'], forbidden_paths: ['b.txt'] }
      : kind === 'design rollback' ? { risks: ['revised', 'design rollback'], write_paths: [...f.task.write_paths, designFile] }
      : {};
    const base = await f.revise(delta);
    const response = await f.resume(runId);
    const redline = kind === 'test deletion' || kind === 'forbidden path';
    assert.equal(response.code, redline ? 2 : 1, response.stderr || response.stdout);
    const state = JSON.parse(response.stdout) as DeliveryState;
    assert.equal(state.stage, redline ? 'PausedRedline' : 'Paused', state.reason);
    assert.equal(state.gateBase, base);
    assert.match(state.reason ?? '', kind === 'design rollback' ? /Design baseline is stale/
      : kind === 'test deletion' ? /test|assertion/i : /b\.txt/);
    assert.equal((await f.stages()).at(-1).prompt.stage, 'develop');
  });
}

test('a stacked delivery requires the upstream commit before switching both branches', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const saved = await f.json(runId, 'local-recipe.json');
  await git(f.repo, ['switch', '--create', 'upstream']);
  await f.write('upstream.txt', 'Included after merging upstream\n');
  const upstream = await f.commit('Upstream candidate');
  await git(f.repo, ['switch', 'main']);
  saved.recipe = { ...saved.recipe, baseSha: upstream, targetBranch: 'upstream', baseBranch: 'upstream', finalTargetBranch: 'main' };
  await f.save(runId, 'local-recipe.json', saved);
  const unmerged = await f.revise();
  assert.equal(await isAncestor(f.repo, upstream, unmerged), false);
  const rejected = await f.resume(runId);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /stack upstream must be merged/);
  assert.deepEqual(await f.json(runId, 'local-recipe.json'), saved);
  assert.deepEqual(await f.store.readState(runId), paused);
  await git(f.repo, [...author, 'merge', '--no-edit', 'upstream']);
  const merged = await headSha(f.repo);
  await f.approve(merged, { ...f.task, risks: ['revised'] });
  const resumed = await f.resume(runId);
  assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
  const { recipe } = await f.json(runId, 'local-recipe.json');
  assert.equal(recipe.baseSha, merged);
  assert.equal(recipe.targetBranch, 'main');
  assert.equal(recipe.baseBranch, 'main');
  const qa = (await f.stages()).at(-1).prompt;
  assert.doesNotMatch(qa.context_pack.candidate_audit.diff, /upstream\.txt/);
});

test('same revision, revised test_only, original test_only and verification-only runs fail before moving state', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const same = await f.resume(runId);
  assert.equal(same.code, 1);
  assert.match(same.stderr, /A revised approved design is required/);
  const base = await f.revise({ task_mode: 'test_only' });
  const revised = await f.resume(runId);
  assert.equal(revised.code, 1);
  assert.match(revised.stderr, /Verification-only design changed/);
  await f.approve(base, { ...f.task, risks: ['revised'] });
  const manifest = await f.json(runId, 'delivery-input.json');
  await f.save(runId, 'delivery-input.json', { ...manifest, task: { ...manifest.task, task_mode: 'test_only' } });
  const original = await f.resume(runId);
  assert.equal(original.code, 1);
  assert.match(original.stderr, /Verification-only design changed/);
  await f.save(runId, 'delivery-input.json', manifest);
  const saved = await f.json(runId, 'local-recipe.json');
  await f.save(runId, 'local-recipe.json', { ...saved, recipe: { ...saved.recipe, verificationOnly: true } });
  const verification = await f.resume(runId);
  assert.equal(verification.code, 1);
  assert.match(verification.stderr, /Verification-only design changed/);
  assert.deepEqual(await f.store.readState(runId), paused);
  assert.equal(await f.store.readArtifact(runId, 'design-resume.json'), undefined);
});

test('a journal survives manifest replacement and a second resume keeps the interrupted development draft', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const base = await f.revise();
  const saved = await f.json(runId, 'local-recipe.json');
  const manifest = await f.json(runId, 'delivery-input.json');
  const journal = {
    oldBaseSha: f.base, oldCandidateSha: paused.candidateSha, oldSpecRevision: paused.specRevision,
    newBaseSha: base, conflictSummary: 'Retained journal conflict [REDACTED]',
  };
  await f.save(runId, 'design-resume.json', journal);
  await f.save(runId, 'delivery-input.json', { ...manifest, base, approval: { designRef, specRevision: base } });
  await f.save(runId, 'local-recipe.json', { ...saved, recipe: { ...saved.recipe, baseSha: base } });
  await writeFile(join(f.root, 'interrupt'), '');
  const interrupted = await f.resume(runId);
  assert.equal(interrupted.code, 1, interrupted.stderr || interrupted.stdout);
  const stopped = JSON.parse(interrupted.stdout) as DeliveryState;
  assert.equal(stopped.paused_from_stage, 'Developing');
  assert.equal(stopped.worktreePreserved, true);
  assert.deepEqual(await f.json(runId, 'design-resume.json'), { ...journal, status: 'applied' });

  const resumed = await f.resume(runId);
  assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
  const develop = (await f.stages()).filter(stage => stage.prompt.directives.design_resume);
  assert.equal(develop.length, 2);
  assert.deepEqual(develop[0].prompt.directives.design_resume, develop[1].prompt.directives.design_resume);
  assert.equal(develop[1].a, 'old A\ndraft before pause\n');
  assert.equal(develop[1].b, 'old B\n');
  assert.equal(develop[1].sha, base);
  assert.deepEqual(await f.json(runId, 'design-resume.json'), {});
});

test('large envelopes trim the conflict summary and inherited worktree summary', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const result = await f.json(runId, 'result.json');
  await rm(join(await f.store.artifactDirectory(runId), 'design-conflict.md'));
  await f.save(runId, 'result.json', { ...result, summary: '文'.repeat(1000) });
  await f.revise({ description: 'd'.repeat(59_500) }, '\n' + 'd'.repeat(16_000));
  const response = await f.resume(runId);
  assert.equal(response.code, 0, response.stderr || response.stdout);
  const develop = (await f.stages()).find(stage => stage.prompt.directives.design_resume);
  assert.ok(develop.bytes <= 64 * 1024);
  assert.equal(develop.prompt.directives.design_resume.prior_candidate_sha, paused.candidateSha);
  assert.ok(Buffer.byteLength(develop.prompt.directives.design_resume.conflict_summary ?? '') <= 500);
  assert.equal(develop.prompt.directives.worktree_wip_summary, undefined);
});

test('result fallback supplies only conflict text tied to the paused request and candidate', async t => {
  const f = await cliFixture(t);
  const paused = await f.start();
  const { runId } = paused;
  const result = await f.json(runId, 'result.json');
  const saved = await f.json(runId, 'local-recipe.json');
  const manifest = await f.json(runId, 'delivery-input.json');
  await rm(join(await f.store.artifactDirectory(runId), 'design-conflict.md'));
  await f.revise();
  for (const change of [{ request_id: 'another-request' }, { tested_commit: f.base }, { failure_kind: 'test_defect' }, {}]) {
    await f.store.writeState(runId, paused);
    await f.save(runId, 'local-recipe.json', saved);
    await f.save(runId, 'delivery-input.json', manifest);
    await f.save(runId, 'result.json', { ...result, ...change, summary: 'Specific conflict text [REDACTED]' });
    const response = await f.resume(runId);
    assert.equal(response.code, 0, response.stderr || response.stdout);
    const develop = (await f.stages()).findLast(stage => stage.prompt.directives.design_resume);
    assert.equal(develop.prompt.directives.design_resume.conflict_summary,
      Object.keys(change).length ? undefined : 'Specific conflict text [REDACTED]');
  }
});

test('Git replays a binary and a text delta across amended history despite diff configuration', async t => {
  const f = await repository(t);
  const baseline = Buffer.from([0, 255, 254, 0, 129]);
  const payload = Buffer.from([0, 128, 255, 254, 0, 66]);
  await f.write('receipt.bin', baseline);
  const oldBase = await f.commit('Initial binary receipt');
  await f.write('receipt.bin', payload);
  await f.write('a.txt', 'carried text\n');
  await f.write('new-receipt.txt', 'Candidate file that the new baseline ignores.\n');
  const oldCandidate = await f.commit('Candidate updates binary and text');
  await git(f.repo, ['switch', '--detach', oldBase]);
  await f.write(designFile, '# Receipt\n\nAmended approval.\n');
  await f.write('.gitignore', '/.agent-runtime/\n/.workflow/\n/new-receipt.txt\n');
  await git(f.repo, ['add', '--', ':(literal)' + designFile, '.gitignore']);
  await git(f.repo, [...author, 'commit', '--amend', '--no-edit', '-q']);
  const newBase = await headSha(f.repo);
  await git(f.repo, ['config', 'diff.noprefix', 'true']);
  await git(f.repo, ['config', 'diff.mnemonicPrefix', 'true']);
  await git(f.repo, ['config', 'diff.relative', 'true']);
  await git(f.repo, ['config', 'diff.context', '0']);
  await git(f.repo, ['config', 'color.ui', 'always']);

  const replay = (cwd: string, sha = newBase) => carryOverDeltaToWorktree(f.repo, cwd, {
    oldBaseSha: oldBase, oldCandidateSha: oldCandidate, newBaseSha: sha, designFile: './' + designRef,
  });
  assert.equal(await isAncestor(f.repo, oldBase, newBase), false);
  await withWorktree(f.repo, 'binary-replay', newBase, async cwd => {
    const result = await replay(cwd);
    assert.equal(result.status, 'applied');
    assert.equal(await headSha(cwd), newBase);
    assert.deepEqual(await readFile(join(cwd, 'receipt.bin')), payload);
    assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'carried text\n');
    assert.equal(await readFile(join(cwd, designFile), 'utf8'), '# Receipt\n\nAmended approval.\n');
    assert.match(await git(cwd, ['status', '--porcelain=v1']), / A new-receipt\.txt/);
    await git(cwd, ['add', '--all']);
    assert.match(await git(cwd, ['diff', '--cached', '--name-only']), /new-receipt\.txt/);
  });
  await f.write('receipt.bin', payload);
  await f.write('a.txt', 'carried text\n');
  await f.write('new-receipt.txt', 'Candidate file that the new baseline ignores.\n');
  await git(f.repo, ['add', '--force', 'new-receipt.txt']);
  const integrated = await f.commit('Integrate the same changes');
  await withWorktree(f.repo, 'binary-integrated', integrated, async cwd => {
    assert.deepEqual(await replay(cwd, integrated), { status: 'none' });
    await assertCleanCandidate(cwd, integrated);
  });
  await f.write('a.txt', 'incompatible text\n');
  await f.write('receipt.bin', Buffer.from([0, 1, 2]));
  const incompatible = await f.commit('Incompatible revisions');
  await withWorktree(f.repo, 'binary-conflict', incompatible, async cwd => {
    assert.deepEqual(await replay(cwd, incompatible), { status: 'conflict' });
    await assertCleanCandidate(cwd, incompatible);
    assert.equal(await readFile(join(cwd, 'a.txt'), 'utf8'), 'incompatible text\n');
  });
  assert.equal(await headSha(f.repo), incompatible);
});

test('Git reports empty deltas, skips literal design edits and rejects gitlinks and invalid objects', async t => {
  const f = await repository(t);
  await f.write('a.txt', 'candidate\n');
  const candidate = await f.commit('Ordinary change');
  await git(f.repo, ['switch', '--detach', f.base]);
  await f.write(designFile, '# Receipt\n\nLatest revision.\n');
  const base = await f.commit('Revise approval');
  await withWorktree(f.repo, 'carry-empty-or-unsafe', base, async cwd => {
    const carry = (sha: string, design = './' + designRef) => carryOverDeltaToWorktree(f.repo, cwd, {
      oldBaseSha: f.base, oldCandidateSha: sha, newBaseSha: base, designFile: design,
    });
    assert.deepEqual(await carry(f.base), { status: 'none' });
    const tree = (await git(f.repo, ['rev-parse', f.base + '^{tree}'])).trim();
    const empty = (await git(f.repo, [...author, 'commit-tree', tree, '-p', f.base, '-m', 'Identical tree'])).trim();
    assert.deepEqual(await carry(empty), { status: 'none' });
    assert.deepEqual(await carry(base), { status: 'skipped_design_touch' });
    await assert.rejects(carry(candidate, '../design.md'), /repository-relative/);
    await assert.rejects(carry(candidate, 'foo\\bar.md'), /repository-relative/);
    await assert.rejects(carry(candidate, 'foo\0bar.md'), /repository-relative/);
    const missing = 'f'.repeat(40);
    await assert.rejects(isAncestor(f.repo, f.base, missing), /128/);
    await assert.rejects(carry(missing), /128/);
    const abort = new AbortController();
    abort.abort();
    await assert.rejects(isAncestor(f.repo, f.base, candidate, { signal: abort.signal }), /ABORT_ERR|aborted/i);

    await git(f.repo, ['switch', '--detach', candidate]);
    await git(f.repo, ['update-index', '--add', '--cacheinfo', '160000,' + f.base + ',link']);
    await git(f.repo, [...author, 'commit', '-qm', 'Historical gitlink']);
    assert.deepEqual(await carry(await headSha(f.repo)), { status: 'conflict' });
    await assertCleanCandidate(cwd, base);
  });

  await withWorktree(f.repo, 'already-reachable-candidate', candidate, async cwd => {
    assert.deepEqual(await carryOverDeltaToWorktree(f.repo, cwd, {
      oldBaseSha: f.base, oldCandidateSha: candidate, newBaseSha: candidate, designFile: designRef,
    }), { status: 'none' });
    await assertCleanCandidate(cwd, candidate);
  });
});

test('approved design transitions reset all counters and QA, preserving prior history', () => {
  const old = {
    stage: 'PausedDesign' as const, qa: 'design_defect', passedQaSha: 'a'.repeat(40),
    productFixes: 1, testFixes: 1, selfFixes: 1, history: ['Testing', 'PausedDesign'],
  };
  assert.throws(() => transition(old, 'ReadyForDev', { action: 'resume' }), /Design approval required/);
  const next = transition(old, 'ReadyForDev', { action: 'resume', designApproved: true });
  assert.deepEqual([next.productFixes, next.testFixes, next.selfFixes], [0, 0, 0]);
  assert.equal(next.qa, undefined);
  assert.equal(next.passedQaSha, undefined);
  assert.deepEqual(next.history, old.history);
  assert.equal(old.qa, 'design_defect');
});

test('prompt excerpts are UTF-8 bounded and safe to serialize after redaction', () => {
  assert.equal(clipUtf8('收据🙂', 9), '收据');
  assert.equal(clipUtf8('收据🙂', 10), '收据🙂');
  const secrets = ['opaque-fixture-value'];
  const masked = safePromptText('保留 [REDACTED]\npassword: "[REDACTED]"\nsecret: opaque-fixture-value\nend=', secrets, 200);
  assert.match(masked, /保留 \[REDACTED\]/);
  assert.doesNotMatch(masked, /password|opaque-fixture-value|end=$/);
  const clipped = safePromptText('prefix token: ' + '例'.repeat(50), secrets, 13);
  assert.doesNotMatch(clipped, /[:=]\s*$/);
  for (const text of [masked, clipped]) assert.equal(redactText(JSON.stringify(text), secrets), JSON.stringify(text));
});
