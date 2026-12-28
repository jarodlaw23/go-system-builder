import assert from 'node:assert/strict';
import { fixtureHead } from './fixture-head.ts';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig, readData } from '../dist/config/loader.js';
import {
  runDelivery, type DeliveryActions, type DeliveryInput, type DeliveryState, type QaContext,
} from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { LocalExecutor } from '../dist/executors/local.js';
import { git, headSha } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

const receipt = 'receipt.mjs';
const build = 'synthetic-demo';
const agent = { actual_runtime: 'fixture', actual_model: 'repair', actual_host: hostname() };
const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const commands = {
  self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
  receipt: { binary_path: process.execPath, args: [
    '--input-type=module', '-e', 'import status from "./receipt.mjs"; process.exitCode = status === 201 ? 0 : 1;',
  ] },
};
const executor = new LocalExecutor({ kind: 'local', commands });
const report = (ctx: QaContext) => ({ ...agent, request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId });

async function commit(repo: string, status: number, suffix = ''): Promise<string> {
  await writeFile(join(repo, receipt), `export default ${status};${suffix}\n`);
  await git(repo, ['add', '.']);
  await git(repo, ['-c', 'user.name=Repair Fixture', '-c', 'user.email=repair-fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', `Receipt status ${status}`]);
  return headSha(repo);
}

function flow(overrides: Partial<DeliveryActions>): DeliveryActions {
  return {
    async develop() { assert.fail('The fixture starts with an already committed candidate'); },
    async check(ctx, commandId, clientRequestId) {
      return executor.execute({
        projectRoot: ctx.cwd, commandId, candidateSha: ctx.candidateSha, clientRequestId, timeoutMs: 5000,
      });
    },
    async inspectEnvironment(ctx) { return { candidateSha: await fixtureHead(ctx.cwd), buildId: build }; },
    async test(ctx) {
      const proof = await ctx.supplement('receipt', ctx.candidateSha);
      assert.equal(proof.exit_code, 0);
      return { ...report(ctx), status: 'passed', acceptance: [{
        runner_host: agent.actual_host, actual_runtime: agent.actual_runtime, actual_model: agent.actual_model,
        acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer, evidence_ref: proof.evidence_ref,
      }] };
    },
    async mergeHead(sha) { return sha; },
    ...overrides,
  };
}

async function cliConfig(repo: string): Promise<{ configHash: string; globalPath: string }> {
  const store = new FileStateStore(repo);
  const files = await store.artifactDirectory('fixture-config');
  const example = (name: string) => readData(fileURLToPath(new URL(`../config/${name}.example.yaml`, import.meta.url)));
  const config = {
    ...await example('agents') as object, ...await example('project') as object,
    execution_targets: { 'deterministic-mock': { kind: 'local', commands } },
  };
  const globalPath = join(files, 'config.json');
  await writeFile(globalPath, JSON.stringify(config));
  const { config_hash: configHash } = await loadConfig({ projectRoot: repo, globalPath });
  return { configHash, globalPath };
}

test('a failed product repair pauses durably, then resumes or accepts CLI submit through StaticGating', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'repair-continuations-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '# Receipt\n\nA new receipt returns 201.\n');
  const baseSha = await commit(repo, 201);
  const candidateSha = await commit(repo, 202);
  const approval = { specRevision: baseSha, designRef: 'design.md' };
  const draft: TaskSpec = {
    plan_key: 'receipt.repair', depth: 'bug_fix', risks: [], write_paths: [receipt], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'The receipt status is 201' }],
  };
  const { configHash, globalPath } = await cliConfig(repo);
  const [{ task }] = await new LocalTaskBackend(repo).syncPlanByKey(approval, [draft]);
  const recipe: DeliveryRecipe = {
    planKey: task.plan_key, developProfile: 'demo', testProfile: 'demo', baseSha,
    mergeRef: 'refs/heads/main', selfCheckCommand: 'self', supplementCommands: ['receipt'], allowedFiles: [receipt],
  };
  const input: DeliveryInput = {
    ...recipe, task, approval, repo, runId: 'repair-a', candidateSha, developer: agent,
    expectedBuildId: build, configHash, recipe,
  };
  const store = new FileStateStore(repo);
  const check = flow({}).check;
  const paused = await runDelivery(input, flow({
    async test(ctx) {
      assert.equal((await check(ctx, 'receipt', 'observed-product-defect')).exitCode, 1);
      return { ...report(ctx), status: 'failed', failure_kind: 'product_defect', acceptance: [] };
    },
    async fix(ctx) {
      await writeFile(join(ctx.cwd, 'unfinished-edit'), 'Partial work from an interrupted repair');
      throw new Error('Fixture repair worker stopped');
    },
  }));
  assert.equal(paused.stage, 'Paused');
  assert.equal(paused.paused_from_stage, 'FixingProduct');
  assert.equal(paused.productFixes, 1);
  assert.equal(paused.candidateSha, candidateSha);
  assert.deepEqual(await store.readState(paused.runId), JSON.parse(JSON.stringify(paused)));
  const summary = await store.readArtifact(paused.runId, 'run-summary.md');
  assert.match(summary ?? '', /Stage: Paused/);
  assert.match(summary ?? '', /Fixture repair worker stopped/);

  // Preserve the actual paused checkpoint twice to exercise both mutually exclusive operator choices.
  const fork = 'repair-manual';
  await store.writeState(fork, { ...paused, runId: fork });
  for (const file of ['local-recipe.json', 'delivery-input.json']) {
    const content = await store.readArtifact(paused.runId, file);
    assert.ok(content);
    await store.writeArtifact(fork, file, content);
  }
  // A valid scoped submission that deliberately trips the real self check after the static gate.
  const corrected = await commit(repo, 201, ' ');
  const submit = async () => {
    try {
      await exec(process.execPath, [
        cli, 'submit', '--project', repo, '--run', fork, '--commit', corrected, '--global', globalPath,
      ]);
    } catch (error) {
      const process = error as { code: number; stdout: string };
      assert.equal(process.code, 1);
      return JSON.parse(process.stdout) as DeliveryState;
    }
    return assert.fail('The submitted commit should fail its self check');
  };
  const [resumed, submitted] = await Promise.all([
    runDelivery({ ...input, candidateSha: undefined, resumeStage: 'FixingProduct' }, flow({
      async fix(ctx, kind, paths) {
        assert.equal(ctx.stage, 'FixingProduct');
        assert.equal(ctx.candidateSha, candidateSha);
        assert.equal(kind, 'product_defect');
        assert.deepEqual(paths, [receipt]);
        await assert.rejects(access(join(ctx.cwd, 'unfinished-edit')), { code: 'ENOENT' });
        await commit(ctx.cwd, 201);
        return agent;
      },
    })),
    submit(),
  ]);
  const before = paused.history.length;
  assert.deepEqual(resumed.history.slice(before, before + 3), ['FixingProduct', 'StaticGating', 'SelfChecking']);
  assert.equal(submitted.candidateSha, corrected);
  assert.deepEqual(submitted.history.slice(before), ['StaticGating', 'SelfChecking', 'Paused']);
  assert.equal(submitted.paused_from_stage, 'SelfChecking');
  assert.match(submitted.reason ?? '', /self.check/i);
  assert.equal(submitted.productFixes, 1);
  assert.equal(resumed.stage, 'AwaitingMerge', resumed.reason);
  assert.notEqual(resumed.candidateSha, candidateSha);
  assert.equal(resumed.passedQaSha, resumed.candidateSha);
  assert.equal(resumed.productFixes, 1);
});

test('reviewed resume refreshes only the allowed task fields and repeats the static gate', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'redline-review-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '# Receipt\n\nThe status must be 201.\n');
  const spec = 'receipt.test.ts';
  const original = "test('status', () => assert.equal(status, 200));\n";
  await writeFile(join(repo, spec), original);
  const baseSha = await commit(repo, 201);
  const approval = { specRevision: baseSha, designRef: 'design.md' };
  const backend = new LocalTaskBackend(repo);
  const { configHash, globalPath } = await cliConfig(repo);
  const store = new FileStateStore(repo);

  const candidates = [
    ['assertion', original.replace('200', '201')],
    ['skip', original.replace('test(', 'test.skip(')],
    ['only', original.replace('test(', 'test.only(')],
    ['delete', undefined],
  ] as const;
  for (const [kind, contents] of candidates) {
    const planKey = 'receipt.review-' + kind;
    const runId = 'redline-' + kind;
    const [{ task }] = await backend.syncPlanByKey(approval, [{
      plan_key: planKey, depth: 'feature', risks: [], write_paths: [receipt], depends_on: [],
      acceptance: [{ id: 'AC-1', required: true, description: 'Receipt status is 201.' }],
    }]);
    await git(repo, ['reset', '--hard', baseSha]);
    if (contents === undefined) await rm(join(repo, spec));
    else await writeFile(join(repo, spec), contents);
    const candidateSha = await commit(repo, 201, ' ');
    const recipe: DeliveryRecipe = {
      planKey, developProfile: 'demo', testProfile: 'demo', baseSha,
      selfCheckCommand: 'self', supplementCommands: ['receipt'],
    };
    const input = {
      ...recipe, repo, approval, task, runId, configHash, recipe,
      candidateSha, developer: agent, expectedBuildId: build,
    };
    const paused = await runDelivery(input, flow({}));
    assert.equal(paused.stage, 'PausedRedline', paused.reason);
    const manifest = await store.readArtifact(runId, 'delivery-input.json');
    const handoff = `edit-handoff-${candidateSha}.json`;
    await store.writeArtifact(runId, handoff, 'original handoff');
    const reviewed = {
      ...task, write_paths: [receipt, spec],
      test_diff_justification: { spec_revision: baseSha, design_ref: approval.designRef, reason: 'Align expected receipt status.' },
    };
    const [{ task: updated }] = await backend.syncPlanByKey(approval, [reviewed]);
    const resume = (command: string, ...flags: string[]) => exec(process.execPath, [
      cli, command, '--project', repo, '--global', globalPath, '--run', runId, ...flags,
    ]);
    if (kind === 'assertion') {
      await assert.rejects(resume('resume'), { stderr: /Delivery approval or execution configuration changed/ });
      await assert.rejects(resume('status', '--redline-reviewed'), { stderr: /only supported by resume/ });
      const retry = { ...input, task: updated, candidateSha: undefined, resumeStage: 'StaticGating', redlineReviewed: true } as const;
      await assert.rejects(runDelivery({ ...retry, configHash: 'changed' }, flow({})), /execution configuration changed/);
      for (const task of [
        { ...updated, write_paths: [spec] },
        { ...updated, forbidden_paths: ['unrelated.md'] },
        { ...updated, acceptance: [{ ...updated.acceptance![0]!, description: 'Different acceptance' }] },
      ]) {
        await backend.syncPlanByKey(approval, [task]);
        await assert.rejects(resume('resume', '--redline-reviewed'), { stderr: /execution configuration changed/ });
      }
      await backend.syncPlanByKey(approval, [updated]);
      assert.equal(await store.readArtifact(runId, 'delivery-input.json'), manifest);
    }
    await assert.rejects(resume('resume', '--redline-reviewed'), (error: { code: number; stdout: string }) => {
      const next = JSON.parse(error.stdout) as DeliveryState;
      assert.equal(next.runId, runId);
      assert.equal(next.candidateSha, candidateSha);
      assert.equal(error.code, kind === 'assertion' ? 1 : 2);
      assert.deepEqual(next.history.slice(paused.history.length), kind === 'assertion'
        ? ['StaticGating', 'SelfChecking', 'Paused'] : ['StaticGating', 'PausedRedline']);
      return true;
    });
    assert.deepEqual(JSON.parse((await store.readArtifact(runId, 'delivery-input.json'))!).task, updated);
    assert.equal(await store.readArtifact(runId, handoff), 'original handoff');
  }
});

for (const saved of [false, true]) test('repair checkpoint failure preserves the durable charge before retry, saved=' + saved, async t => {
  const repo = await mkdtemp(join(tmpdir(), 'repair-checkpoint-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '# Receipt\n');
  const baseSha = await commit(repo, 201);
  const candidateSha = await commit(repo, 202);
  const runId = 'charge';
  const task: TaskSpec = {
    plan_key: 'receipt.checkpoint', depth: 'bug_fix', risks: [], write_paths: [receipt], depends_on: [],
    acceptance: [{ id: 'AC-1', required: true, description: 'The receipt status is 201' }],
  };
  const input: DeliveryInput = {
    task, runId, repo, baseSha, candidateSha, developer: agent, recipe: { planKey: task.plan_key },
    approval: { specRevision: baseSha, designRef: 'design.md' }, expectedBuildId: build,
    selfCheckCommand: 'receipt', supplementCommands: ['receipt'],
  };
  let repairs = 0, interrupted = false;
  const actions = flow({
    async fix(ctx) {
      repairs++;
      await commit(ctx.cwd, 201);
      return agent;
    },
  });
  const writeState = FileStateStore.prototype.writeState;
  t.mock.method(FileStateStore.prototype, 'writeState', async function (this: FileStateStore, id: string, state: DeliveryState) {
    if (!interrupted && id === runId && state.stage === 'Developing' && state.selfFixes === 1) {
      interrupted = true;
      if (saved) await writeState.call(this, id, state);
      throw new Error('Interrupted state replacement');
    }
    return writeState.call(this, id, state);
  });
  await assert.rejects(runDelivery(input, actions), /Interrupted state replacement|AW_REPAIR_CHECKPOINT/);
  assert.equal(interrupted, true);
  assert.equal(repairs, 0);
  const checkpoint = (await new FileStateStore(repo).readState<DeliveryState>(runId))!;
  assert.equal(checkpoint.stage, saved ? 'Developing' : 'SelfChecking');
  assert.equal(checkpoint.selfFixes, Number(saved));
  const result = await runDelivery({ ...input, candidateSha: undefined, resumeStage: saved ? 'Developing' : 'SelfChecking' }, actions);
  assert.equal(result.stage, 'AwaitingMerge', result.reason);
  assert.equal(result.selfFixes, 1);
  assert.equal(repairs, 1);
});

test('legacy test repair paused at self-check cannot continue with a production edit', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'legacy-self-check-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '# Receipt\n');
  const baseSha = await commit(repo, 201);
  const candidateSha = await commit(repo, 202);
  const runId = 'legacy-check';
  const input: DeliveryInput = {
    task: {
      plan_key: 'receipt.legacy', depth: 'bug_fix', risks: [], write_paths: [receipt, 'receipt.test.ts'], depends_on: [],
      acceptance: [{ id: 'AC-1', required: true, description: 'The receipt status is 201' }],
    },
    runId, repo, baseSha, candidateSha, developer: agent, approval: { specRevision: baseSha, designRef: 'design.md' },
    expectedBuildId: build, selfCheckCommand: 'self', supplementCommands: ['receipt'],
  };
  const checkpoint = await runDelivery(input, flow({
    async test(ctx) {
      return { ...report(ctx), status: 'failed', failure_kind: 'test_defect', acceptance: [] };
    },
    async fix() { throw new Error('Test editor interrupted'); },
  }));
  assert.equal(checkpoint.paused_from_stage, 'FixingTest');
  // Older engines stored development here after changing the edit reason to self_check.
  const current = await commit(repo, 201);
  await new FileStateStore(repo).writeState(runId, {
    ...checkpoint, candidateSha: current, scopeKind: 'development', editKind: 'self_check', selfFixes: 1,
    history: [...checkpoint.history.slice(0, -1), 'StaticGating', 'SelfChecking', 'Developing', 'StaticGating', 'SelfChecking', 'Paused'],
    paused_from_stage: 'SelfChecking', pausedFrom: 'SelfChecking', requestId: 'legacy-check-request',
  });
  await assert.rejects(runDelivery({ ...input, candidateSha: undefined, resumeStage: 'SelfChecking' }, flow({})),
    /AW_WRITE_SCOPE.*test_defect.*receipt\.mjs/);
});
