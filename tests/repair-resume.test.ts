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
