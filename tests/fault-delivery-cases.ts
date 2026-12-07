import assert from 'node:assert/strict';
import { fixtureHead } from './fixture-head.ts';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../dist/adapters/process-tree.js';
import {
  runDelivery, type DeliveryActions, type DeliveryInput, type DeliveryState, type QaContext,
} from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { LocalExecutor } from '../dist/executors/local.js';
import { git, headSha } from '../dist/integrations/git.js';
import { withWorktree } from '../dist/integrations/worktree.js';

const app = 'src/app.ts';
const spec = 'tests/e2e/finance/receipt-register.spec.ts';
const design = 'docs/receipt.md';
const buildId = 'receipt-fault-fixture';
const dev = { actual_runtime: 'fixture', actual_model: 'developer', actual_host: hostname() };
const qa = { actual_runtime: 'fixture', actual_model: 'verifier', actual_host: hostname() };
const { NODE_TEST_CONTEXT: _testContext, ...childEnv } = process.env;
const commands = {
  // Gate plumbing uses an actual quick check; independent QA still runs the receipt suite on the candidate.
  self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
  fixed: { binary_path: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', spec] },
};
const executor = new LocalExecutor({ kind: 'local', commands }, options => runProcess({ ...options, env: childEnv }));

async function commit(cwd: string, path: string): Promise<string> {
  await git(cwd, ['add', '--', path]);
  await git(cwd, ['-c', 'user.name=Fault Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', `Change ${path}`]);
  return headSha(cwd);
}

function report(ctx: QaContext) {
  return { request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId, ...qa };
}

async function verifiedResult(ctx: QaContext) {
  const proof = await ctx.supplement('fixed', ctx.candidateSha);
  assert.equal(proof.exit_code, 0);
  return {
    ...report(ctx), status: 'passed',
    acceptance: [{
      acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer,
      runner_host: qa.actual_host, actual_runtime: qa.actual_runtime, actual_model: qa.actual_model,
      evidence_ref: proof.evidence_ref,
    }],
  };
}

function commonActions(overrides: Partial<DeliveryActions> = {}): DeliveryActions {
  return {
    async develop() { throw new Error('Fixture starts at an existing committed candidate'); },
    async check(ctx, commandId, clientRequestId) {
      assert.equal(await fixtureHead(ctx.cwd), ctx.candidateSha);
      return executor.execute({
        projectRoot: ctx.cwd, candidateSha: ctx.candidateSha, commandId, clientRequestId, timeoutMs: 5_000,
      });
    },
    async inspectEnvironment(ctx) {
      return { candidateSha: await fixtureHead(ctx.cwd), buildId };
    },
    async test(ctx) { return verifiedResult(ctx); },
    async mergeHead(sha) { return sha; },
    ...overrides,
  };
}

async function seedFixture(repo: string) {
  await cp(new URL('../examples/demo-receipt-app', import.meta.url), repo, { recursive: true });
  await mkdir(join(repo, 'docs'));
  await writeFile(join(repo, design), '# Receipt acceptance\n\nKeep balances consistent under competing requests.\n');
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'package.json'), '{"type":"module"}\n');
  await git(repo, ['init', '-q']);
  const base = await commit(repo, '.');
  await appendFile(join(repo, app), '\n// Committed candidate for fault injection.\n');
  const candidate = await commit(repo, app);
  return {base, candidate};

}

const crashExit = 73;
const fakeApiSecret = 'fixture_secret_23456789';
const selfPath = fileURLToPath(import.meta.url);

async function crashChild(inputPath: string) {
  const input = JSON.parse(await readFile(inputPath, 'utf8')) as DeliveryInput;
  const flow = commonActions();
  assert.equal(process.env.SERVER_AUTHORIZATION_ENABLED_ASK_TO_USE, 'false');
  assert.equal(process.env.AUTH_TOKEN_MODE, 'true');
  await runDelivery(input, commonActions({
    async check(ctx, command, receiptId) {
      const result = await flow.check(ctx, command, receiptId);
      return { ...result, diagnostics: { enabled: true, password: 'fixture-password', nested: [false, { message: 'visible ' + fakeApiSecret }] } };
    },
    async test(ctx) {
      assert.equal(ctx.stage, 'Testing');
      const fixed = ctx.fixedEvidence[0]!;
      assert.equal(fixed.producer, 'ci_fixed');
      assert.equal(fixed.exit_code, 0);
      const qaResult = await verifiedResult(ctx);
      return { ...qaResult, acceptance: [...qaResult.acceptance, {
        ...qaResult.acceptance[0], acceptance_id: 'AC-2', producer: fixed.producer, evidence_ref: fixed.evidence_ref,
      }] };
    },
    async afterReport() { process.exit(crashExit); },
  }));
  throw new Error('Did not reach the persisted-report crash point');
}

if (process.argv[2] === 'crash-after-real-report' && process.argv[3]) {
  await crashChild(process.argv[3]);
}

export function registerDeliveryFaultCases() {
  describe('fault injection: delivery gates and file checkpoint', { concurrency: 6 }, () => {
    let repo: string;
    let base: string;
    let candidate: string;

    before(async () => {
      repo = await mkdtemp(join(tmpdir(), 'agent-workflow-fault-delivery-'));
      ({ base, candidate } = await seedFixture(repo));
    });
    after(async () => {
      if (repo) await rm(repo, { recursive: true, force: true });
    });

    function input(runId: string): DeliveryInput {
      return {
        repo, baseSha: base, candidateSha: candidate, developer: dev, runId, expectedBuildId: buildId,
        approval: { specRevision: base, designRef: design },
        task: {
          depth: 'feature', plan_key: 'receipt.fault', risks: ['money'], depends_on: [], write_paths: ['src', 'tests'],
          acceptance: [{ id: 'AC-1', description: 'Concurrent receipts cannot overpay', required: true }],
        },
        selfCheckCommand: 'self', supplementCommands: ['fixed'],
      };
    }

    test('1. A successful check cannot accept skipped/not_run ACs or malformed File-Out JSON', async () => {
      await Promise.all(['skipped', 'not_run', 'malformed'].map(async scenario => {
        let successfulChecks = 0;
        const flow = commonActions();
        const result = await runDelivery(input(`bad-report-${scenario}`), {
          ...flow,
          async check(ctx, commandId, clientRequestId) {
            const executed = await flow.check(ctx, commandId, clientRequestId);
            assert.equal(executed.exitCode, 0);
            successfulChecks++;
            return executed;
          },
          async test(ctx) {
            if (scenario === 'malformed') return '{"status":';
            return {
              ...report(ctx), status: 'passed',
              acceptance: [{
                acceptance_id: 'AC-1', status: scenario, executed: false, evidence_ref: null,
                producer: 'qa_supplement', runner_host: qa.actual_host,
                actual_model: qa.actual_model, actual_runtime: qa.actual_runtime,
              }],
            };
          },
        });
        assert.equal(successfulChecks, 1);
        assert.equal(result.stage, 'Paused');
        assert.equal(result.pausedFrom, 'Testing');
        assert.equal(result.qa, 'inconclusive');
        assert.equal(result.passedQaSha, undefined);
        assert.equal(await new FileStateStore(repo).readArtifact(result.runId, 'result.json'), undefined);
      }));
    });

    test('2. A changed candidate or Build ID during QA invalidates the old report', async () => {
      await Promise.all(['checkout', 'build'].map(async drift => {
        const buildRecord = (cwd: string) => join(cwd, '.agent-runtime', 'observed-build');
        const result = await runDelivery(input(`drift-${drift}`), commonActions({
          async inspectEnvironment(ctx) {
            const observed = await readFile(buildRecord(ctx.cwd), 'utf8').catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
              return buildId;
            });
            return { candidateSha: await fixtureHead(ctx.cwd), buildId: observed };
          },
          async test(ctx) {
            const captured = await verifiedResult(ctx);
            if (drift === 'checkout') {
              await appendFile(join(ctx.cwd, app), '\n// This change occurred after evidence collection.\n');
              assert.notEqual(await commit(ctx.cwd, app), captured.tested_commit);
            } else {
              await mkdir(join(ctx.cwd, '.agent-runtime'), { recursive: true });
              await writeFile(buildRecord(ctx.cwd), 'replacement-build');
            }
            return captured;
          },
        }));
        assert.equal(result.stage, 'Paused', result.reason);
        assert.match(result.reason ?? '', /SHA.*drift|Build ID.*drift/i);
        assert.equal(result.passedQaSha, undefined);
        assert.equal(await new FileStateStore(repo).readArtifact(result.runId, 'result.json'), undefined);
      }));
    });

    test('3. Environment, permission and quota failures block without invoking repair', async () => {
      await Promise.all(['environment', 'permissions', 'quota'].map(async kind => {
        let repairCount = 0;
        const result = await runDelivery(input(`block-${kind}`), commonActions({
          async prepareEnvironment() {
            if (kind === 'environment') throw new Error('Fixture database is unreachable');
          },
          async test(ctx) {
            assert.notEqual(kind, 'environment');
            return { ...report(ctx), status: 'blocked', failure_kind: kind, acceptance: [], summary: kind };
          },
          async fix() { repairCount++; throw new Error('Infrastructure failures must not reach repair'); },
        }));
        assert.equal(result.stage, 'Paused');
        assert.equal(result.qa, 'blocked');
        assert.equal(result.pausedFrom, kind === 'environment' ? 'SelfChecking' : 'Testing');
        assert.match(result.reason ?? '', new RegExp(kind === 'environment' ? 'unreachable' : kind));
        assert.equal(repairCount, 0);
      }));
    });

    test('7. Resume reuses a persisted report after the delivery process dies before advancing state', async t => {
      const repo = await mkdtemp(join(tmpdir(), 'agent-workflow-crash-checkpoint-'));
      t.after(() => rm(repo, { recursive: true, force: true }));
      const { base, candidate } = await seedFixture(repo);
      const initial = input('crash-after-report');
      const first = { ...initial, repo, baseSha: base, candidateSha: candidate, fixedCheckCommands: ['self'],
        approval: { specRevision: base, designRef: design }, task: { ...initial.task,
          acceptance: [...initial.task.acceptance!, { id: 'AC-2', description: 'Fixed diff check succeeds', required: true }],
        } };
      const dir = await new FileStateStore(repo).artifactDirectory(first.runId!);
      const launch = join(dir, 'fixture-launch.json');
      await writeFile(launch, JSON.stringify(first));
      const child = await runProcess({
        binary: process.execPath, cwd: repo, timeoutMs: 25_000,
        env: { ...childEnv, SERVER_AUTHORIZATION_ENABLED_ASK_TO_USE: 'false', AUTH_TOKEN_MODE: 'true',
          API_SECRET_KEY: fakeApiSecret },
        args: ['--disable-warning=ExperimentalWarning', '--experimental-strip-types',
          selfPath, 'crash-after-real-report', launch],
      });
      assert.equal(child.exitCode, crashExit, child.stderr);
      const recoveredStore = new FileStateStore(repo);
      const before = await recoveredStore.readState<DeliveryState>(first.runId!);
      assert.equal(before?.stage, 'Testing');
      assert(!before?.history.includes('AwaitingMerge'));
      const reportPath = join(dir, 'result.json');
      const saved = await readFile(reportPath, 'utf8');
      const savedTime = (await stat(reportPath, { bigint: true })).mtimeNs;
      const validated = JSON.parse(saved);
      assert.equal(validated.tested_commit, candidate);
      assert.equal(validated.status, 'passed');
      assert.match(validated.acceptance[0].evidence_ref, /^supplement-/);
      assert.match(validated.acceptance[1].evidence_ref, /^fixed-/);
      const seal = JSON.parse(await readFile(join(dir, 'result-seal.json'), 'utf8'));
      const { proofs } = seal;
      assert.deepEqual(proofs, Object.fromEntries(validated.acceptance.map(
        (entry: {evidence_ref: string; producer: string}) => [entry.evidence_ref, { producer: entry.producer, exitCode: 0 }])));
      for (const { evidence_ref, producer } of validated.acceptance) {
        const body = await readFile(join(dir, evidence_ref), 'utf8');
        const receipt = JSON.parse(body);
        assert.equal(receipt.timedOut, false);
        assert.equal(receipt.aborted, false);
        assert.equal(receipt.candidateSha, candidate);
        assert.deepEqual(receipt.diagnostics, { enabled: true, password: '[REDACTED]', nested: [false, { message: 'visible [REDACTED]' }] });
        assert(!body.includes(fakeApiSecret));
        if (producer === 'qa_supplement') assert.match(receipt.stdout, /competing registrations cannot exceed/);
        else assert.equal(receipt.exitCode, 0);
      }
      let mergeChecks = 0;
      const resume = () => runDelivery({ ...first, candidateSha: undefined, resumeStage: 'Testing' }, commonActions({
        async check() { assert.fail('the confirmed self-check or supplement must not run again'); },
        async test() { assert.fail('the completed QA report must not be regenerated'); },
        async fix() { assert.fail('the confirmed candidate must not be fixed'); },
        async mergeHead(sha) { mergeChecks++; return sha; },
      }));
      const resumed = await resume();
      assert.equal(resumed.stage, 'AwaitingMerge', resumed.reason);
      assert.equal(resumed.passedQaSha, candidate);
      assert.equal(resumed.requestId, before?.requestId);
      assert.equal(mergeChecks, 1);
      assert.equal(await readFile(reportPath, 'utf8'), saved);
      assert.equal((await stat(reportPath, { bigint: true })).mtimeNs, savedTime);
      await recoveredStore.writeState(first.runId!, before);
      await recoveredStore.writeArtifact(first.runId!, 'result-seal.json', JSON.stringify({ ...seal,
        proofs: Object.fromEntries(validated.acceptance.map(({ evidence_ref, producer }) => [evidence_ref, producer])),
      }));
      const legacy = await resume();
      assert.equal(legacy.stage, 'AwaitingMerge', legacy.reason);
      assert.equal(legacy.passedQaSha, candidate);
      assert.equal(mergeChecks, 2);
      assert.equal((await stat(reportPath, { bigint: true })).mtimeNs, savedTime);
    });

    test('11. Adding skip or deleting an old assertion stops delivery with exit 2 and PausedRedline', async () => {
      await Promise.all(['skip', 'assertion'].map(async mode => {
        const sha = await withWorktree(repo, `redline-edit-${mode}`, candidate, async cwd => {
          const body = await readFile(join(cwd, spec), 'utf8');
          const edited = mode === 'skip' ? body.replace("test('competing", "test.skip('competing")
            : body.replace("  assert.deepEqual(await rejected?.json(), { error: 'overpayment' });\n", '');
          assert.notEqual(body, edited);
          await writeFile(join(cwd, spec), edited);
          return commit(cwd, spec);
        });
        const result = await runDelivery({ ...input(`redline-${mode}`), candidateSha: sha }, commonActions({
          async check() { assert.fail('redline candidate must not run checks'); },
        }));
        assert.deepEqual(result.history.slice(-2), ['StaticGating', 'PausedRedline']);
        assert.equal(result.exitCode, 2);
        assert.match(result.reason ?? '', new RegExp(mode, 'i'));
      }));
    });

    test('12. Repairs committing outside the product allowlist or outside tests are rejected at StaticGating', async () => {
      await Promise.all((['product_defect', 'test_defect'] as const).map(async kind => {
        const launch = input(`repair-outside-${kind}`);
        if (kind === 'product_defect') launch.allowedFiles = [app];
        let calls = 0;
        const result = await runDelivery(launch, commonActions({
          async test(ctx) {
            calls++;
            return { ...report(ctx), status: 'failed', failure_kind: kind, acceptance: [] };
          },
          async fix(ctx, classification) {
            assert.equal(classification, kind);
            if (kind === 'product_defect') {
              await mkdir(join(ctx.cwd, 'unrelated'));
              await writeFile(join(ctx.cwd, 'unrelated/receipt.ts'), '// Outside task write_paths.\n');
              await writeFile(join(ctx.cwd, 'src/unrelated.ts'), '// Inside write_paths but outside allowed_files.\n');
            } else {
              await appendFile(join(ctx.cwd, app), '\n// A test-only fix touching application code.\n');
            }
            assert.notEqual(await commit(ctx.cwd, '.'), ctx.candidateSha);
            return dev;
          },
        }));
        const fixing = kind === 'product_defect' ? 'FixingProduct' : 'FixingTest';
        assert.deepEqual(result.history.slice(-3), [fixing, 'StaticGating', 'Paused']);
        assert.equal(result.exitCode, 1);
        assert.equal(result.pausedFrom, 'StaticGating');
        assert.match(result.reason ?? '', /outside .* scope/);
        if (kind === 'product_defect') {
          assert.match(result.reason ?? '', /unrelated\/receipt\.ts/);
          assert.match(result.reason ?? '', /src\/unrelated\.ts/);
        } else {
          assert.match(result.reason ?? '', /src\/app\.ts/);
        }
        assert.equal(calls, 1);
      }));
    });
  });
}
