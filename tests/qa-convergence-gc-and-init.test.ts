import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { detectStackSuggestions } from '../dist/cli/init.js';
import { deliveryRecipe, type DeliveryRecipe } from '../dist/cli/workflows.js';
import type { AgentConfig } from '../dist/config/loader.js';
import { consumeTestRequest } from '../dist/engine/dispatcher.js';
import { inspectRuntimeGc } from '../dist/engine/gc.js';
import { readLeaseOwner, withLease } from '../dist/engine/lease.js';
import { runDelivery, type QaContext } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { GitLabCIExecutor } from '../dist/executors/gitlab-ci.js';
import type { GitLabCiTarget } from '../dist/executors/interface.js';
import { git, headSha } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';
import { withWorktree } from '../dist/integrations/worktree.js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const buildId = 'fixture-build';
const identity = { actual_runtime: 'codex', actual_model: 'fixture', actual_host: hostname() };
const ciTarget: GitLabCiTarget = {
  kind: 'gitlab-ci', api_base_url: 'http://127.0.0.1:1/api/v4', project_id: 12,
  token_env: 'WORKFLOW_BATCH_UNUSED_TOKEN', ref: 'main', job_name: 'qa', artifact_paths: [],
};

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'qa-convergence-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

async function commit(repo: string, message: string) {
  await git(repo, ['add', '--all']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', message]);
  return headSha(repo);
}

async function fixture(t: TestContext, options: { blocked?: object; design?: string } = {}) {
  const root = await temporary(t), repo = join(root, 'repo'), capture = join(root, 'prompt.json');
  await mkdir(repo);
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), options.design ?? 'Frozen receipt design');
  await writeFile(join(repo, 'receipt.txt'), 'pending\n');
  const baseSha = await commit(repo, 'Design');
  const approval = { designRef: 'design.md', specRevision: baseSha };
  const task: TaskSpec = {
    plan_key: 'receipt.inspect', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['receipt.txt'], acceptance: [{ id: 'AC-1', required: true, description: 'Inspect the receipt.' }],
  };
  await new LocalTaskBackend(repo).syncPlanByKey(approval, [task]);
  const runtime = join(root, 'agent.mjs');
  await writeFile(runtime, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const prompt = JSON.parse(readFileSync(0, 'utf8'));
    const capture = ${JSON.stringify(capture)};
    const blocked = ${JSON.stringify(options.blocked)};
    writeFileSync(capture + '.' + prompt.stage, JSON.stringify(prompt));
    if (prompt.stage === 'test') {
      if (prompt.directives.instructions.includes('return ONLY') && !prompt.directives.evidence.length) {
        console.log(JSON.stringify({ supplement_commands: ['fixed'] }));
      } else {
        const proof = prompt.directives.evidence.find(item => 'exit_code' in item);
        const { actual_host: runner_host, ...acceptanceIdentity } = prompt.identity;
        const reply = { request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
          status: blocked ? 'failed' : 'passed', summary: '收据核验', acceptance: proof ? [{
            acceptance_id: 'AC-1', executed: true, status: blocked ? 'failed' : 'passed',
            producer: proof.producer, evidence_ref: proof.evidence_ref,
            ...acceptanceIdentity, runner_host,
          }] : [] };
        if (blocked) reply.failure_kind = 'product_defect';
        console.log(JSON.stringify(reply));
      }
    } else {
      if (prompt.stage === 'develop') appendFileSync('receipt.txt', 'recorded\\n');
      const result = prompt.stage === 'fix' ? blocked : { completed: true };
      // Check decoded paths, including when the fixture serializes part of a path as a Unicode escape.
      const encoded = JSON.stringify(result).replaceAll('fixture-should-be-redacted',
        String.fromCharCode(92) + 'u0066ixture-should-be-redacted');
      writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], encoded);
    }
  `);
  const local = { kind: 'local', commands: {
    self: { binary_path: process.execPath, args: ['--version'] },
    fixed: { binary_path: 'git', args: ['grep', '-q', 'recorded', '--', 'receipt.txt'] },
  } } as const;
  const noop = { command: process.execPath, args: ['--version'] };
  const profile = { model: 'fixture', agent_host: 'local', execution_target: 'local', environment_target: 'isolated' };
  const config: AgentConfig = {
    auto_fix: true, default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: { ...profile, runtime: 'dev', tool_profile: 'write' }, qa: { ...profile, runtime: 'qa', tool_profile: 'read' } },
    runtimes: { dev: { kind: 'codex', node_script_path: runtime }, qa: { kind: 'generic-cli', node_script_path: runtime, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { write: { allowed_tools: ['workspace-write'] }, read: { allowed_tools: [] } },
    execution_targets: { local },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: buildId,
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();" +
        `console.log(JSON.stringify({ candidate_sha: sha, build_id: ${JSON.stringify(buildId)} }));`,
      ] } } },
  };
  const recipe: DeliveryRecipe = {
    planKey: task.plan_key, baseSha, developProfile: 'dev', testProfile: 'qa', fixProfile: 'dev',
    selfCheckCommand: 'self', fixedCheckCommands: ['fixed'], supplementCommands: [],
  };
  return { root, repo, capture, approval, task, baseSha, config, recipe, store: new FileStateStore(repo) };
}

async function withQaFixture(
  f: Awaited<ReturnType<typeof fixture>>, use: (context: QaContext) => Promise<void>,
) {
  await withLease(f.repo, 'qa-inspection', async lease => {
    const evidenceRoot = await f.store.artifactDirectory('qa-inspection');
    await use({ cwd: f.repo, runId: 'qa-inspection', requestId: 'qa-request', candidateSha: f.baseSha, buildId,
      handoff: identity, task: f.task, approval: f.approval, stage: 'Testing', lease,
      sessionId: 'qa-session', evidenceRoot, fixedEvidence: [], supplementCommands: [],
      supplement: async () => { throw new Error('Unexpected supplement'); },
    });
  });
}

const bindings = {
  local: ['command receipts match candidate_sha/request; environment identity checked via verify_identity', '.'],
  ssh: ['command receipts match candidate_sha/request; environment identity checked via verify_identity; optional SSH receipt build_id is not compared against expected_build_id', '.'],
  pinned: ['command receipts match candidate_sha/client_request_id/verify_command_id, pipeline ref_sha and any job commit SHA are pinned, and receipt build_id is verified', '.'],
  unpinned: ['ref name matched; command receipts match candidate_sha/client_request_id/verify_command_id and job status',
    '; expected_ref_sha is not pinned, so pipeline/job commit SHA and expected receipt build_id were not enforced.'],
};

test('QA prompts keep sealed disclosures and expand only under the documented conditions', async t => {
  const f = await fixture(t);
  const local = await deliveryRecipe(f.repo, f.config, f.recipe);
  const capture = async () => JSON.parse(await readFile(f.capture + '.test', 'utf8'));
  await withQaFixture(f, async ctx => {
    for (const [backend, [binding, pinning]] of Object.entries(bindings)) {
      const config = structuredClone(f.config);
      if (backend !== 'local') {
        config.profiles.qa!.execution_target = backend;
        config.execution_targets[backend] = backend === 'ssh'
          ? { kind: 'ssh', destination: 'example.invalid', verify_path: '/verify', status_path: '/status' }
          : { ...ciTarget, ...(backend === 'pinned' ? { expected_ref_sha: f.baseSha } : {}) };
      }
      await (await deliveryRecipe(f.repo, config, f.recipe)).actions.test(ctx);
      const prompt = await capture();
      const { instructions, route } = prompt.directives;
      assert.equal(route.riskLevel, 'low');
      assert.equal(prompt.context_pack.design_excerpt, 'Frozen receipt design');
      assert.ok(instructions.includes(
        `(1) The engine has authenticated the sealed evidence bindings (${binding}) and the pass gate requires exit_code === 0${pinning} Check each receipt in directives.evidence for its exit_code and verify coverage of every required AC. Report failed if any receipt has a nonzero exit_code;`));
      for (const text of [
        'changed_files_truncated === true, diff_truncated === true, or diff_error is present',
        'Deleted files or old lines need baseline evidence. Keep status="inconclusive" if required baseline diff evidence is unavailable',
        'Step 1 (all risk levels, mandatory; current risk_level=low)',
        'Step 2 (bounded expansion)', 'route.riskLevel === "high"', 'design_truncated === true',
        'context_pack.design_excerpt is missing or empty', 'or Step 1 reveals anomalies or integration boundaries',
        'read the frozen approval.designRef at approval.specRevision',
        'With risk_level=low, complete context, no errors and a clean Step 1, converge',
        'Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha.',
        '① 阻断缺陷（含文件:行号与复现/反例；通过时省略）→ ② 覆盖缺口与人工实测项 → ③ 结论',
        'single raw JSON object', 'For an unexecuted AC use skipped or not_run and a null evidence_ref.',
      ]) assert.ok(instructions.includes(text), text);
    }
    await local.actions.test({ ...ctx, task: { ...ctx.task, risks: ['permission'] } });
    let prompt = await capture();
    assert.equal(prompt.directives.route.riskLevel, 'high');
    assert.match(prompt.directives.instructions, /Step 1 .*risk_level=high/);

    await local.actions.test({ ...ctx, approval: { ...ctx.approval, designRef: 'missing.md' } });
    prompt = await capture();
    assert.equal(prompt.context_pack.design_excerpt, undefined);
    assert.equal(prompt.context_pack.design_truncated, undefined);
    assert.match(prompt.directives.instructions, /context_pack.design_excerpt is missing or empty/);

    await writeFile(join(f.repo, 'design.md'), 'Design content.\n'.repeat(1600));
    await writeFile(join(f.repo, 'empty.md'), '');
    await writeFile(join(f.repo, 'receipt.txt'), 'Candidate content.\n'.repeat(1600));
    const directory = join(f.repo, 'changes');
    await mkdir(directory);
    await Promise.all(Array.from({ length: 65 }, (_, i) => writeFile(join(directory, i + '.txt'), 'changed')));
    const candidateSha = await commit(f.repo, 'Large candidate');
    await local.actions.test({ ...ctx, candidateSha, approval: { ...ctx.approval, specRevision: candidateSha } });
    prompt = await capture();
    assert.equal(prompt.context_pack.candidate_audit.changed_files_truncated, true);
    assert.equal(prompt.context_pack.candidate_audit.diff_truncated, true);
    assert.equal(prompt.context_pack.design_truncated, true);
    await local.actions.test({ ...ctx, candidateSha, approval: { designRef: 'empty.md', specRevision: candidateSha } });
    assert.ok(!(await capture()).context_pack.design_excerpt);

    await local.actions.test({ ...ctx, candidateSha: '1'.repeat(40) });
    prompt = await capture();
    assert.ok(prompt.context_pack.candidate_audit.diff_error);
    assert.match(prompt.directives.instructions, /diff_error is present/);

    await f.store.writeArtifact(ctx.runId, 'supplement.json', '{}');
    const proof = { evidence_ref: 'supplement.json', producer: 'qa_supplement', exit_code: 0 } as const;
    const prompts: string[] = [];
    await local.actions.test({ ...ctx, supplementCommands: ['fixed'], supplement: async () => {
      prompts.push((await capture()).directives.instructions);
      return proof;
    } });
    assert.match(prompts[0]!, /return ONLY \{"supplement_commands":\[\.\.\.\]\}/);
    assert.match((await capture()).directives.instructions, /Supplement rounds are exhausted; do NOT return/);
  });
});

test('QA keeps the full task and sealed receipt fields when the envelope cannot fit receipt bodies', async t => {
  const f = await fixture(t);
  const { actions } = await deliveryRecipe(f.repo, f.config, f.recipe);
  await withQaFixture(f, async ctx => {
    const proof = { producer: 'ci_fixed', evidence_ref: 'large-receipt.json', exit_code: 0 } as const;
    await f.store.writeArtifact(ctx.runId, proof.evidence_ref, JSON.stringify({ ...proof, stdout: 'v'.repeat(8_000) }));
    const description = 'd'.repeat(59_500);
    await actions.test({ ...ctx, task: { ...ctx.task, description }, fixedEvidence: [proof] });
    const raw = await readFile(f.capture + '.test', 'utf8');
    const prompt = JSON.parse(raw);
    assert.ok(Buffer.byteLength(raw) <= 65_536);
    assert.equal(prompt.task.description, description);
    assert.deepEqual(prompt.directives.evidence, [proof]);
    assert.equal(prompt.directives.receipt_bodies_omitted, true);
  });
});

for (const mode of ['verified', 'missing', 'unsafe', 'write-error'] as const) {
  test(`fix pauses with its consumed budget and preserves the primary reason (${mode})`, async t => {
    const sensitive = 'fixture-should-be-redacted';
    const previous = process.env.WORKFLOW_FIX_FIXTURE_SECRET;
    process.env.WORKFLOW_FIX_FIXTURE_SECRET = sensitive;
    t.after(() => {
      if (previous === undefined) delete process.env.WORKFLOW_FIX_FIXTURE_SECRET;
      else process.env.WORKFLOW_FIX_FIXTURE_SECRET = previous;
    });
    const validFiles = ['receipt.txt', ...Array.from({ length: 19 }, (_, i) => `src/item-${i}.ts`)];
    const reason = 'Requires another authorized file.';
    const f = await fixture(t, { blocked: {
      completed: false, blocked_reason: reason, blocked_files: mode === 'missing' ? [] : [
        ...[null, '', '/private/manifest', 'C:manifest', '..', '../manifest', 'src/../manifest',
          'src/./manifest', 'src//manifest', 'src\\manifest', 'src/line\nend', 'src/line\u007fend',
          'src/' + '量'.repeat(55), 'src/@alias', 'src/' + sensitive], validFiles[0], ...validFiles,
      ],
      evidence_ref: mode === 'unsafe' ? 'draft/../receipt.json' : 'repair-evidence.json',
    } });
    const { input, actions } = await deliveryRecipe(f.repo, f.config, f.recipe);
    assert.ok(actions.fix);
    const state = await runDelivery(input, { ...actions, async fix(ctx, kind, paths) {
      if (mode === 'verified') await f.store.writeArtifact(ctx.runId, 'repair-evidence.json', '');
      if (mode === 'write-error') await mkdir(join(await f.store.artifactDirectory(ctx.runId), 'fix-blocked.json'));
      return actions.fix!(ctx, kind, paths);
    } });
    assert.equal(state.stage, 'Paused', state.reason);
    assert.equal(state.paused_from_stage, 'FixingProduct', state.reason);
    assert.equal(state.productFixes, 1);
    assert.equal(state.testFixes + state.selfFixes, 0);
    const fixPrompt = JSON.parse(await readFile(f.capture + '.fix', 'utf8'));
    assert.match(fixPrompt.directives.instructions, /completed: false, blocked_reason, blocked_files\?: string\[\], evidence_ref\?: string/);
    if (mode === 'missing') assert.equal(state.reason, 'Fix blocked: ' + reason);
    else {
      assert.ok(state.reason?.startsWith(`Fix blocked: ${reason} [files: receipt.txt`), state.reason);
      assert.ok(state.reason.length <= 300);
    }
    if (mode === 'write-error') {
      assert.ok((await lstat(join(await f.store.artifactDirectory(state.runId), 'fix-blocked.json'))).isDirectory());
      return;
    }
    const diagnosis = JSON.parse((await f.store.readArtifact(state.runId, 'fix-blocked.json'))!);
    assert.deepEqual(diagnosis, {
      stage: 'fix', failure_kind: 'product_defect', candidate_sha: state.candidateSha, reason,
      ...(mode === 'missing' ? {} : { blocked_files: validFiles.slice(0, 16) }),
      ...(mode === 'unsafe' ? {} : { evidence_ref: 'repair-evidence.json', evidence_verified: mode === 'verified' }),
      recorded_at: new Date(diagnosis.recorded_at).toISOString(),
    });
  });
}

test('fix propagates loss of the diagnostic fence and cancellation during evidence lookup', async t => {
  const blocked = { completed: false, blocked_reason: 'Blocked by evidence', evidence_ref: 'repair-proof.json' };
  const f = await fixture(t, { blocked });
  const { actions } = await deliveryRecipe(f.repo, f.config, f.recipe);
  const leaseFailure = Object.assign(new Error('Unable to read the lease owner'), { code: 'EACCES' });
  await withQaFixture(f, ctx => withWorktree(f.repo, ctx.runId, ctx.candidateSha, async cwd => {
    let attempts = 0;
    const lease = { ...ctx.lease, fenced: async <T,>(write: () => Promise<T>) => {
      // Allow stage telemetry to finish, then fail the fence for the diagnostic.
      if (++attempts === 2) throw leaseFailure;
      return ctx.lease.fenced(write);
    } };
    await assert.rejects(actions.fix!({ ...ctx, cwd, lease, stage: 'FixingProduct' }, 'product_defect', f.task.write_paths),
      error => error === leaseFailure);
    assert.equal(attempts, 2);

    const controller = new AbortController();
    const cancellation = new Error('Run cancellation requested');
    const readArtifact = FileStateStore.prototype.readArtifact;
    t.mock.method(FileStateStore.prototype, 'readArtifact', function(this: FileStateStore, runId: string, name: string) {
      if (name === blocked.evidence_ref) controller.abort(cancellation);
      return readArtifact.call(this, runId, name);
    });
    await assert.rejects(actions.fix!({ ...ctx, cwd, signal: controller.signal, stage: 'FixingProduct' },
      'product_defect', f.task.write_paths), error => error === cancellation);
    assert.equal(await f.store.readArtifact(ctx.runId, 'fix-blocked.json'), undefined);
  }));
});

test('GC inventories local runtime and draft refs without changing either', async t => {
  const repo = await temporary(t);
  const runtime = join(repo, '.agent-runtime');
  const args = [cli, 'gc', '--project', repo, '--json'];
  assert.deepEqual(JSON.parse((await exec(process.execPath, args)).stdout), {
    draftRefsStatus: 'not_git', runs: [], unownedResources: [], skippedEntries: [],
  });
  await assert.rejects(lstat(runtime), { code: 'ENOENT' });
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'file'), 'fixture');
  const sha = await commit(repo, 'Draft base');
  assert.equal((await inspectRuntimeGc(repo)).draftRefsStatus, 'ok');
  await assert.rejects(lstat(runtime), { code: 'ENOENT' });

  const runs = {
    live: { stage: 'Testing' }, remote: { stage: 'Done' }, dead: { stage: 'Developing' }, invalid: { stage: 'Done' },
    denied: { stage: 'Testing' }, paused: { stage: 'PausedDesign' }, redline: { stage: 'PausedRedline' },
    clean: { stage: 'Cancelled' }, legacy: { status: 'failed' }, orphan: { stage: 'Done' }, draft: { stage: 'Done' },
    malformed: '{', unexpected: { stage: 'toString' }, stateLink: null,
  };
  for (const [id, state] of Object.entries(runs)) {
    const path = join(runtime, 'runs', id);
    await mkdir(path, { recursive: true });
    if (state !== null) await writeFile(join(path, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  }
  await symlink('../clean/state.json', join(runtime, 'runs', 'stateLink', 'state.json'));
  const lease = async (id: string, pid: number, host = hostname()) => {
    const path = join(runtime, 'leases', id), token = randomUUID();
    await mkdir(path, { recursive: true });
    await writeFile(join(path, `owner-${token}.json`), JSON.stringify({ pid, host, fencing_token: token }));
    return path;
  };
  await lease('live', process.pid);
  await lease('remote', 101, 'remote.example.invalid');
  await lease('dead', 102);
  await lease('denied', 103);
  await writeFile(join(await lease('invalid', 104), 'extra'), '');
  const kill = process.kill.bind(process);
  const probes = t.mock.method(process, 'kill', (pid: number, signal: 0) => {
    if (pid === 102) throw Object.assign(new Error('Exited'), { code: 'ESRCH' });
    if (pid === 103) throw Object.assign(new Error('Denied'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  assert.equal((await readLeaseOwner(repo, 'remote')).status, 'unknown_host');
  assert.equal(probes.mock.callCount(), 0);
  assert.equal((await readLeaseOwner(repo, 'live')).status, 'live');
  assert.equal((await readLeaseOwner(repo, 'dead')).status, 'dead');
  assert.equal((await readLeaseOwner(repo, 'denied')).status, 'live');
  assert.equal((await readLeaseOwner(repo, 'invalid')).status, 'invalid');
  assert.equal((await readLeaseOwner(repo, 'missing')).status, 'none');
  const qa = 'qa-' + createHash('sha256').update('live').digest('hex').slice(0, 32);
  const worktrees = join(runtime, 'worktrees');
  for (const name of [qa, 'orphan', 'stray']) await mkdir(join(worktrees, name), { recursive: true });
  const sparse = join(worktrees, 'stray', 'sparse');
  await writeFile(sparse, '');
  await truncate(sparse, 2 ** 33 + 1);
  await symlink('sparse', join(worktrees, 'stray', 'link'));
  await symlink('stray', join(worktrees, 'outside'));
  await mkdir(join(worktrees, 'orphan', ...Array(17).fill('deep')), { recursive: true });
  for (const name of ['orphan', 'draft', 'unowned', 'invalid/nested']) {
    await git(repo, ['update-ref', `refs/agent-workflow/drafts/${name}`, sha]);
  }
  const snapshot = async (path: string): Promise<unknown> => {
    const info = await lstat(path, { bigint: true });
    return [info.size, info.mtimeNs, info.mode, info.isDirectory() ?
      await Promise.all((await readdir(path)).sort().map(async name => [name, await snapshot(join(path, name))])) : null];
  };
  const before = await snapshot(repo);
  const report = await inspectRuntimeGc(repo);
  // A real CLI invocation verifies the project argument and read-only behavior independently of PID stubs.
  const fromCli = JSON.parse((await exec(process.execPath, args, { env: { ...process.env, GIT_DIR: '/invalid' } })).stdout);
  assert.deepEqual(await snapshot(repo), before);
  assert.equal(fromCli.draftRefsStatus, 'ok');
  const cliRuns = Object.fromEntries(fromCli.runs.map(run => [run.runId, run.classification]));
  assert.equal(cliRuns.live, 'active_lease');
  assert.equal(cliRuns.remote, 'unknown_owner_host');
  assert.equal(cliRuns.invalid, 'unknown_state');
  assert.deepEqual(fromCli.unownedResources, report.unownedResources);
  const rows = Object.fromEntries(report.runs.map(run => [run.runId, run]));
  assert.deepEqual(Object.fromEntries(report.runs.map(run => [run.runId, run.classification])), {
    live: 'active_lease', remote: 'unknown_owner_host', dead: 'non_terminal_unleased', invalid: 'unknown_state',
    denied: 'active_lease', paused: 'paused_retained', redline: 'paused_retained', orphan: 'terminal_orphan_worktree',
    draft: 'terminal_orphan_draft_ref', malformed: 'unknown_state', unexpected: 'unknown_state', stateLink: 'unknown_state',
    clean: 'terminal_clean', legacy: 'terminal_clean',
  });
  assert.equal(rows.live!.resources[0]?.name, qa);
  assert.deepEqual(rows.orphan!.flags, ['hasOrphanWorktree', 'hasOrphanDraftRef']);
  assert.equal(rows.orphan!.sizeIncomplete, true);
  assert.ok(rows.orphan!.sizeIssues.includes('depth_limit'));
  assert.deepEqual(report.unownedResources.map(resource => [resource.classification, resource.type, resource.name, resource.logicalBytes]),
    [['unowned_resource', 'worktree', 'stray', '8589934599'], ['unowned_resource', 'draft_ref', 'refs/agent-workflow/drafts/unowned', '0']]);
  assert.ok(report.skippedEntries.some(entry => entry.path.endsWith('stateLink/state.json')));
  assert.ok(report.skippedEntries.some(entry => entry.path.endsWith('worktrees/outside')));
  assert.ok(report.skippedEntries.some(entry =>
    entry.path === 'refs/agent-workflow/drafts/invalid/nested' && entry.reason === 'invalid draft ref'));

  const shim = join(repo, 'shim');
  await mkdir(shim);
  const gitBinary = (await exec('which', ['git'])).stdout.trim();
  await writeFile(join(shim, 'git'), '#!/bin/sh\nfor arg in "$@"; do [ "$arg" = for-each-ref ] && exit 23; done\nexec ' +
    JSON.stringify(gitBinary) + ' "$@"\n', { mode: 0o700 });
  const failed = JSON.parse((await exec(process.execPath, args, { env: { ...process.env, PATH: shim + delimiter + process.env.PATH } })).stdout);
  assert.equal(failed.draftRefsStatus, 'error');
  assert.equal(failed.runs.find(run => run.runId === 'clean').classification, 'unknown_state');
  assert.equal(failed.runs.find(run => run.runId === 'orphan').classification, 'terminal_orphan_worktree');
});

test('GC distinguishes unknown resource ownership from confirmed absence', async t => {
  const root = await temporary(t), repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'file'), 'fixture');
  const sha = await commit(repo, 'Draft base');
  const runtime = join(repo, '.agent-runtime'), runs = join(runtime, 'runs'), worktrees = join(runtime, 'worktrees');
  await mkdir(join(runs, 'live'), { recursive: true });
  await writeFile(join(runs, 'live', 'state.json'), '{"stage":"Testing"}');
  const qa = 'qa-' + createHash('sha256').update('live').digest('hex').slice(0, 32);
  for (const name of ['live', qa, 'stray']) await mkdir(join(worktrees, name), { recursive: true });
  const ref = 'refs/agent-workflow/drafts/';
  for (const id of ['live', 'stray']) await git(repo, ['update-ref', ref + id, sha]);
  const inventory = async (project = repo) => JSON.parse((await exec(process.execPath,
    [cli, 'gc', '--project', project, '--json'])).stdout) as Awaited<ReturnType<typeof inspectRuntimeGc>>;
  const names = (resources: { name: string }[] = []) => resources.map(resource => resource.name).sort();

  const known = await inventory();
  assert.equal(known.unknownResources, undefined);
  assert.deepEqual(names(known.runs[0]?.resources), ['live', qa, ref + 'live']);
  assert.deepEqual(names(known.unownedResources), [ref + 'stray', 'stray']);

  const alias = join(root, 'alias');
  await symlink(repo, alias);
  assert.deepEqual(await inventory(alias), known);

  if (process.getuid?.() !== 0) {
    await chmod(runs, 0);
    try {
      const unreadable = await inventory();
      assert.equal(unreadable.draftRefsStatus, 'ok');
      assert.deepEqual(names(unreadable.unknownResources), ['live', qa, ref + 'live', ref + 'stray', 'stray']);
      assert.deepEqual(unreadable.unownedResources, []);
      assert.ok(unreadable.skippedEntries.some(entry => entry.path === '.agent-runtime/runs' && entry.reason === 'EACCES'));
    } finally {
      await chmod(runs, 0o700);
    }
  }

  await rm(join(runs, 'live'), { recursive: true });
  await symlink('missing', join(runs, 'live'));
  const unresolved = await inventory();
  assert.deepEqual(names(unresolved.unknownResources), ['live', qa, ref + 'live']);
  assert.ok(unresolved.unknownResources?.every(resource => resource.classification === 'unknown_state'));
  assert.deepEqual(names(unresolved.unownedResources), [ref + 'stray', 'stray']);
  assert.ok(unresolved.skippedEntries.some(entry => entry.path === '.agent-runtime/runs/live' && entry.reason === 'symbolic link'));

  const nested = join(repo, 'nested');
  const nestedRun = join(nested, '.agent-runtime', 'runs', 'live');
  await mkdir(nestedRun, { recursive: true });
  await writeFile(join(nestedRun, 'state.json'), '{"stage":"Done"}');
  const partial = await inventory(nested);
  assert.equal(partial.draftRefsStatus, 'not_git');
  assert.equal(partial.runs[0]?.classification, 'unknown_state');
});

test('GC associates a dispatcher QA checkout with its claim and live lease', async t => {
  const f = await fixture(t);
  const project = 'fixture/project', requestId = 'request-1';
  const actor = userInfo().username;
  await consumeTestRequest({ repo: f.repo, project, dispatcherHost: hostname(),
    allowedActors: [actor], allowedProfiles: ['qa'] }, {
    project, issue: '1', request_id: requestId, candidate_sha: f.baseSha, spec_revision: f.baseSha, profile: 'qa',
  }, actor, async (_request, context) => {
    const report = JSON.parse((await exec(process.execPath, [cli, 'gc', '--project', f.repo, '--json'])).stdout) as
      Awaited<ReturnType<typeof inspectRuntimeGc>>;
    const ledger = report.runs.find(run => run.runId.startsWith('test-claims-'));
    assert.equal(ledger?.leaseStatus, 'live');
    assert.equal(ledger?.classification, 'active_lease');
    const worktree = basename(context.cwd);
    assert.match(worktree, /^qa-[a-f0-9]{64}$/);
    assert.deepEqual(ledger?.resources.map(resource => resource.name), [worktree]);
    assert.deepEqual(report.unownedResources, []);
    assert.equal(report.unknownResources, undefined);
  });
});

test('GC discloses byte counts limited by entry caps and unreadable descendants', async t => {
  const root = await temporary(t);
  const worktrees = join(root, '.agent-runtime', 'worktrees');
  const many = join(worktrees, 'many'), unreadable = join(worktrees, 'unreadable', 'locked');
  await mkdir(many, { recursive: true });
  await mkdir(unreadable, { recursive: true });
  const seed = join(root, 'seed');
  await writeFile(seed, 'x');
  await writeFile(join(unreadable, 'file'), 'hidden');
  for (let start = 0; start < 20_000; start += 200) {
    await Promise.all(Array.from({ length: 200 }, (_, i) => link(seed, join(many, String(start + i)))));
  }
  await chmod(unreadable, 0);
  try {
    const report = await inspectRuntimeGc(root);
    const limited = Object.fromEntries(report.unownedResources.map(resource => [resource.name, resource]));
    assert.deepEqual(limited.many?.sizeIssues, ['entry_limit']);
    assert.equal(limited.many?.sizeIncomplete, true);
    assert.equal(limited.many?.logicalBytes, '19999');
    if (process.getuid?.() !== 0) {
      assert.deepEqual(limited.unreadable?.sizeIssues, ['EACCES']);
      assert.equal(limited.unreadable?.sizeIncomplete, true);
      assert.equal(limited.unreadable?.logicalBytes, '0');
    }
  } finally {
    await chmod(unreadable, 0o700);
  }
});

test('required GitLab artifacts take download slots across jobs and reach low-risk QA before optional text', async t => {
  const f = await fixture(t);
  const config = structuredClone(f.config);
  const requiredNames = ['required.txt', 'absent.txt', 'binary.txt', 'oversized.txt', 'denied.txt', 'budget.txt'];
  const normal = Array.from({ length: 25 }, (_, index) => ({ path: `normal-${index}.txt`, level: 1 as const }));
  const skipped = { path: 'normal-l3.txt', level: 3 as const };
  const target: GitLabCiTarget = { ...ciTarget, artifact_paths: [
    ...normal, skipped, ...requiredNames.map(path => ({ path, level: 3 as const, always_load: true })),
  ] };
  config.execution_targets.ci = target;
  config.profiles.qa!.execution_target = 'ci';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const [, job, file] = /jobs\/(\d+)\/artifacts\/(.+)$/.exec(url.pathname) ?? [];
    assert.ok(job && file);
    calls.push(`${job}/${file}`);
    if (file.startsWith('normal-')) return new Response('n'.repeat(4096));
    if (file === 'required.txt' && job === '3') return new Response('必'.repeat(2100));
    if (file === 'binary.txt') return new Response(Uint8Array.of(0xff, 0xfe));
    if (file === 'oversized.txt') return new Response('x'.repeat(65_537));
    if (file === 'budget.txt') return new Response('b'.repeat(13_000));
    if (file === 'denied.txt') return new Response(null, { status: 403 });
    return new Response(null, { status: 404 });
  });
  await withQaFixture(f, async ctx => {
    const executor = new GitLabCIExecutor(target);
    await assert.rejects(executor.downloadArtifacts('1', ctx.evidenceRoot, 2, [{ ...skipped, always_load: true }]), /not allowlisted/);
    const explicitFalse = new GitLabCIExecutor({ ...target, artifact_paths: [{ ...skipped, always_load: false }] });
    await assert.rejects(explicitFalse.downloadArtifacts('1', ctx.evidenceRoot, 2, [{ ...skipped, always_load: true }]), /not allowlisted/);
    assert.deepEqual(await explicitFalse.downloadArtifacts('1', ctx.evidenceRoot, 2, [skipped]), []);
    assert.deepEqual(calls, []);
    const fixedEvidence = await Promise.all(['1', '2', '3'].map(async jobId => {
      const evidence_ref = `job-${jobId}.json`;
      await f.store.writeArtifact(ctx.runId, evidence_ref, JSON.stringify({ jobId, exit_code: 0 }));
      return { evidence_ref, producer: 'ci_fixed' as const, exit_code: 0 };
    }));
    await (await deliveryRecipe(f.repo, config, f.recipe)).actions.test({ ...ctx, fixedEvidence });
    const { directives } = JSON.parse(await readFile(f.capture + '.test', 'utf8'));
    assert.equal(directives.route.evidenceLevel, 2);
    assert.equal(calls.length + fixedEvidence.length, 64);
    assert.ok(calls.indexOf('3/required.txt') < calls.indexOf('1/normal-0.txt'));
    assert.ok(!calls.some(call => call.endsWith('normal-l3.txt')));
    const text = directives.evidence.filter((item: { text?: string }) => item.text !== undefined);
    assert.equal(text[0].text, '必'.repeat(2100));
    assert.ok(text.some((item: { text: string }) => item.text.includes('"exit_code":0')));
    assert.ok(text.reduce((bytes: number, item: { text: string }) => bytes + Buffer.byteLength(item.text), 0) <= 12_288);
    for (const file of ['absent.txt', 'oversized.txt', 'binary.txt', 'denied.txt']) {
      assert.ok(directives.required_artifact_warnings.includes(file + ': missing, unreadable, oversized or non-text'));
    }
    assert.ok(directives.required_artifact_warnings.includes('budget.txt: text byte budget exceeded'));

    calls.length = 0;
    target.artifact_paths = Array.from({ length: 32 }, (_, index) => ({
      path: `required-${index}.txt`, level: 3, always_load: true,
    }));
    await (await deliveryRecipe(f.repo, config, f.recipe)).actions.test({ ...ctx, fixedEvidence });
    const capped = JSON.parse(await readFile(f.capture + '.test', 'utf8'));
    assert.equal(calls.length + fixedEvidence.length, 64);
    assert.ok(capped.directives.required_artifact_warnings.includes('required-31.txt: download reference limit'));
  });
});

test('document body and UI summary examples return JSON and the expected exit codes', async t => {
  const root = await temporary(t);
  const validate = async (script: string, file: string, text: string, expected: number, ...args: string[]) => {
    const path = join(root, file);
    await writeFile(path, text);
    const command = fileURLToPath(new URL(`../examples/artifact-checks/${script}.mjs`, import.meta.url));
    const result = await exec(process.execPath, [command, path, ...args])
      .then(output => ({ ...output, code: 0 }), error => ({ stdout: error.stdout, code: error.code }));
    assert.equal(result.code, expected, result.stdout);
    assert.equal(JSON.parse(result.stdout).passed, expected === 0);
  };
  await validate('check-doc-body', 'plain.txt', '有正文', 0, '--min-chars', '3');
  await validate('check-doc-body', 'short.txt', 'a', 1, '--min-chars', '2');
  await validate('check-doc-body', 'summary.json', '{"body_text":"a documented result","tables":[]}', 0);
  await validate('check-doc-body', 'table.json', '{"body_text":"","tables":[[["Receipt",3]]]}', 0);
  await validate('check-doc-body', 'empty.json', '{"body_text":"  ","tables":[[[""," "]]]}', 1);
  await validate('check-doc-body', 'malformed.json', '{', 1);
  await validate('check-ui-summary', 'ui.json', '{"console_errors":0,"overflow_count":0}', 0);
  await validate('check-ui-summary', 'counts.json', '{"console_errors":0,"overflow_count":0,"expected_count":3,"visible_count":3}', 0);
  for (const value of [
    { console_errors: 1, overflow_count: 0 },
    { console_errors: 0, overflow_count: 1 },
    { console_errors: 0, overflow_count: 0, expected_count: 3, visible_count: 2 },
    { console_errors: 0, overflow_count: 0, expected_count: 0 },
    { console_errors: '0', overflow_count: 0 },
    { overflow_count: 0 },
  ]) await validate('check-ui-summary', 'invalid-ui.json', JSON.stringify(value), 1);
});

test('minimal init appends read-only stack suggestions and preserves the Go and Node configurations', async t => {
  const root = await temporary(t), missing = join(root, 'new-project');
  assert.deepEqual(await detectStackSuggestions(missing), []);
  await exec(process.execPath, [cli, 'init', missing, '--minimal', '--dry-run']);
  await assert.rejects(lstat(missing), { code: 'ENOENT' });
  const project = join(root, 'project'), outside = join(root, 'outside');
  await mkdir(join(project, 'server'), { recursive: true });
  await mkdir(join(project, 'web'));
  await mkdir(join(project, 'frontend'), { mode: 0o700 });
  await mkdir(outside);
  for (const file of ['pyproject.toml', 'Cargo.toml', 'Makefile', 'server/go.mod', 'web/package.json', 'frontend/Makefile']) {
    await writeFile(join(project, file), '');
  }
  await writeFile(join(outside, 'Cargo.toml'), '');
  await symlink(outside, join(project, 'backend'));
  await symlink(outside, join(root, 'alias'));
  assert.deepEqual(await detectStackSuggestions(join(root, 'alias')), []);
  assert.deepEqual(await detectStackSuggestions(join(project, 'Cargo.toml')), []);
  const locked = join(project, 'frontend');
  await chmod(locked, 0);
  const { suggestions, minimal } = await (async () => {
    try {
      return { suggestions: await detectStackSuggestions(project),
        minimal: await exec(process.execPath, [cli, 'init', project, '--minimal', '--dry-run']) };
    } finally {
      await chmod(locked, 0o700);
    }
  })();
  for (const manifest of ['pyproject.toml', 'Cargo.toml', 'Makefile', 'server/go.mod', 'web/package.json']) {
    assert.ok(suggestions.some(line => line.includes(`checks: ${manifest} →`)), manifest);
  }
  assert.ok(!suggestions.some(line => line.includes('backend/')));
  if (process.getuid?.() !== 0) assert.ok(!suggestions.some(line => line.includes('frontend/')));
  assert.deepEqual(minimal.stdout.trimEnd().split('\n').slice(-suggestions.length), suggestions);
  assert.doesNotMatch((await exec(process.execPath, [cli, 'init', project, '--dry-run'])).stdout, /Suggested checks:/);
  await assert.rejects(lstat(join(project, '.workflow')), { code: 'ENOENT' });
  for (const [name, manifests, testCommand] of [
    ['go', ['go.mod', 'package.json'], '[go, test, ./...]'],
    ['node', ['package.json'], '[npm, test]'],
  ] as const) {
    const path = join(root, name);
    await mkdir(path);
    for (const manifest of manifests) await writeFile(join(path, manifest), '');
    await exec(process.execPath, [cli, 'init', path, '--minimal']);
    const projectYaml = await readFile(join(path, '.workflow', 'project.yaml'), 'utf8');
    assert.equal(projectYaml.split('\n')[1], '  test: ' + testCommand);
    assert.ok(projectYaml.trimEnd().split('\n').length <= 15);
    await assert.rejects(lstat(join(path, '.workflow', 'agents.yaml')), { code: 'ENOENT' });
  }
});
