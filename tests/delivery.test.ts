import assert from 'node:assert/strict';
import { fixtureHead } from './fixture-head.ts';
import { randomUUID } from 'node:crypto';
import { access, appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { runProcess } from '../dist/adapters/process-tree.js';
import { evidenceReceiptGate, selfCheckGate } from '../dist/engine/gates.js';
import {
  assertPassingDeliveryEvidence, runDelivery, type DeliveryActions, type DeliveryInput, type QaContext, type Supplement,
} from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { LocalExecutor } from '../dist/executors/local.js';
import { git, headSha } from '../dist/integrations/git.js';
import { withWorktree } from '../dist/integrations/worktree.js';

const app = 'src/app.ts';
const e2e = 'tests/e2e/finance/receipt-register.spec.ts';
const buildId = 'isolated-receipt-build';
const developer = { actual_runtime: 'fixture', actual_model: 'developer', actual_host: hostname() };
const qa = { actual_runtime: 'fixture', actual_model: 'independent-verifier', actual_host: hostname() };

test('QA evidence requires a complete candidate-bound receipt even when verification fails', () => {
  const identity = { candidateSha: 'a'.repeat(40), clientRequestId: 'qa' };
  const failed = { ...identity, exitCode: 1, timedOut: false, aborted: false };
  assert.equal(evidenceReceiptGate(failed, identity), 1);
  assert.throws(() => selfCheckGate(failed, identity), /successful, complete receipt/);
  for (const invalid of [
    { exitCode: null }, { exitCode: 1.5 }, { timedOut: true }, { aborted: true },
    { transportUncertain: true }, { candidateSha: 'b'.repeat(40) }, { clientRequestId: 'other' },
  ]) assert.throws(() => evidenceReceiptGate({ ...failed, ...invalid }, identity), /complete receipt/);
});

// A nested node:test invocation must have its own reporter and exit status.
const { NODE_TEST_CONTEXT: _testContext, ...checkEnv } = process.env;
const executor = new LocalExecutor({
  kind: 'local',
  commands: {
    self: { binary_path: process.execPath, args: [
      '--disable-warning=ExperimentalWarning', '--experimental-strip-types', 'tests/receipt-ledger.test.ts',
    ] },
    fixed: { binary_path: process.execPath, args: [
      '--disable-warning=ExperimentalWarning', '--experimental-strip-types', e2e,
    ] },
  },
}, options => runProcess({ ...options, env: checkEnv }));

let repo: string;
let base: string;
let draft: string;
const designRef = 'docs/receipt.md#registration';
before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'workflow-delivery-'));
  await cp(new URL('../examples/demo-receipt-app', import.meta.url), repo, { recursive: true });
  await mkdir(join(repo, 'docs'));
  await writeFile(join(repo, 'docs/receipt.md'), '## Registration\n\nAC-1: preserve the balance across competing receipts.\n');
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'package.json'), '{"type":"module"}\n');
  await git(repo, ['init']);
  await git(repo, ['config', 'user.name', 'Local Receipt Fixture']);
  await git(repo, ['config', 'user.email', 'receipts@example.invalid']);
  await git(repo, ['add', '--', '.']);
  await git(repo, ['commit', '-qm', 'Fixture baseline']);
  base = await headSha(repo);
  draft = await readFile(join(repo, app), 'utf8') + '\n// Uncommitted maintainer draft.\n';
  await writeFile(join(repo, app), draft);
  await writeFile(join(repo, 'my-untracked-draft.txt'), 'Keep this outside automation.');
});
after(async () => {
  if (repo) await rm(repo, { recursive: true, force: true });
});

function input(runId: string): DeliveryInput {
  return {
    repo, runId, baseSha: base, approval: { specRevision: base, designRef },
    task: {
      plan_key: 'receipt.register', depth: 'feature', risks: ['money'], depends_on: [], write_paths: ['src', 'tests'],
      acceptance: [{ id: 'AC-1', description: 'No excess collection on a competing receipt', required: true }],
    },
    expectedBuildId: buildId, selfCheckCommand: 'self', supplementCommands: ['fixed'],
  };
}

async function change(cwd: string, path: string, before: string, after: string) {
  const body = await readFile(join(cwd, path), 'utf8');
  assert(body.includes(before), `Expected fixture location: ${path}`);
  await writeFile(join(cwd, path), body.replace(before, after));
  return commit(cwd, path);
}

async function commit(cwd: string, path: string) {
  await git(cwd, ['add', '--', path]);
  await git(cwd, ['commit', '-qm', `Fixture candidate ${path}`]);
  return headSha(cwd);
}

function report(ctx: QaContext) {
  return {
    request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId, ...qa,
  };
}

function passed(ctx: QaContext, proof: Supplement) {
  assert.equal(proof.exit_code, 0);
  return {
    ...report(ctx), status: 'passed',
    acceptance: [{
      acceptance_id: 'AC-1', executed: true, status: 'passed',
      producer: proof.producer, evidence_ref: proof.evidence_ref, runner_host: qa.actual_host,
      actual_runtime: qa.actual_runtime, actual_model: qa.actual_model,
    }],
  };
}

function actions(overrides: Partial<DeliveryActions> = {}): DeliveryActions {
  return {
    async develop(ctx) {
      await appendFile(join(ctx.cwd, app), '\n// Isolated candidate changes.\n');
      await commit(ctx.cwd, app);
      return developer;
    },
    async inspectEnvironment(ctx) {
      return { candidateSha: await fixtureHead(ctx.cwd), buildId };
    },
    async check(ctx, commandId, clientRequestId) {
      const candidateSha = await fixtureHead(ctx.cwd);
      assert.equal(candidateSha, ctx.candidateSha);
      return executor.execute({ projectRoot: ctx.cwd, commandId, clientRequestId, candidateSha, timeoutMs: 5_000 });
    },
    async test(ctx) {
      return passed(ctx, await ctx.supplement('fixed', ctx.candidateSha));
    },
    async mergeHead(candidateSha) { return candidateSha; },
    ...overrides,
  };
}

describe('isolated demo receipt delivery', { concurrency: 5 }, () => {
  test('delivery preserves the maintainer draft and passes with isolated same-SHA QA supplement evidence', async () => {
    const flow = actions();
    let devPath: string;
    let qaPath: string;
    let supplementCount = 0;
    const originalStatus = await git(repo, ['status', '--porcelain']);
    const verdict = await runDelivery(input('receipt-pass'), {
      ...flow,
      async develop(ctx) {
        devPath = ctx.cwd;
        assert.doesNotMatch(await readFile(join(ctx.cwd, app), 'utf8'), /maintainer draft/);
        return flow.develop(ctx);
      },
      async check(ctx, commandId, requestId) {
        if (commandId === 'fixed') supplementCount++;
        return flow.check(ctx, commandId, requestId);
      },
      async test(ctx) {
        qaPath = ctx.cwd;
        assert.notEqual(devPath, qaPath);
        assert.match(ctx.sessionId, /^[\da-f-]{36}$/);
        await assert.rejects(async () => ctx.supplement('unregistered-command', ctx.candidateSha), /allowlisted/);
        await assert.rejects(async () => ctx.supplement('fixed', base), /same candidate SHA/);
        const proof = await ctx.supplement('fixed', ctx.candidateSha);
        assert.deepEqual(await ctx.supplement('fixed', ctx.candidateSha), proof);
        const trace = JSON.parse(await readFile(join(ctx.evidenceRoot, proof.evidence_ref), 'utf8'));
        assert.match(trace.stdout, /competing registrations cannot exceed/);
        assert.equal(trace.candidateSha, ctx.candidateSha);
        return passed(ctx, proof);
      },
    });
    assert.equal(supplementCount, 1);
    assert.equal(verdict.stage, 'AwaitingMerge', verdict.reason);
    assert.equal(verdict.exitCode, 0);
    assert.equal(verdict.passedQaSha, verdict.candidateSha);
    assert.deepEqual(verdict.history, ['Developing', 'StaticGating', 'SelfChecking', 'ReadyForTest', 'Testing', 'AwaitingMerge']);
    const store = new FileStateStore(repo);
    const handoff = JSON.parse((await store.readArtifact('receipt-pass', 'handoff.json'))!);
    assert.equal(handoff.commit_sha, verdict.candidateSha);
    assert.equal(handoff.actual_model, developer.actual_model);
    assert.match((await store.readArtifact('receipt-pass', 'run-summary.md'))!, /QA: passed/);
    assert.equal(await git(repo, ['status', '--porcelain']), originalStatus);
    assert.equal(await headSha(repo), base);
    assert.equal(await readFile(join(repo, app), 'utf8'), draft);
    assert.equal(await readFile(join(repo, 'my-untracked-draft.txt'), 'utf8'), 'Keep this outside automation.');
    await assert.rejects(access(devPath!), { code: 'ENOENT' });
    await assert.rejects(access(qaPath!), { code: 'ENOENT' });
  });

  test('fixed-only proof passes, while forged or mislabelled QA evidence cannot pass', async () => {
    const options = { ...input('fixed-evidence-provenance'), fixedCheckCommands: ['fixed'] };
    const flow = actions();
    const fixedChecks: { sha: string; stage: string }[] = [];
    const verdict = await runDelivery(options, {
      ...flow,
      async check(ctx, command, requestId) {
        if (command === 'fixed') fixedChecks.push({ sha: ctx.candidateSha, stage: ctx.stage });
        return flow.check(ctx, command, requestId);
      },
      async test(ctx) {
        assert.equal(ctx.fixedEvidence.length, 1);
        const fixed = ctx.fixedEvidence[0]!;
        assert.equal(fixed.producer, 'ci_fixed');
        const receipt = JSON.parse(await readFile(join(ctx.evidenceRoot, fixed.evidence_ref), 'utf8'));
        assert.match(receipt.stdout, /competing registrations cannot exceed/);
        assert.equal(receipt.candidateSha, ctx.candidateSha);
        const base = passed(ctx, { ...fixed, producer: 'qa_supplement' });
        const entry = base.acceptance[0]!;
        const version = (producer: string, evidence_ref: string) => ({
          ...base, acceptance: [{ ...entry, producer, evidence_ref }],
        });
        const gate = {
          candidateSha: ctx.candidateSha, expectedBuildId: ctx.buildId, requiredAcceptanceIds: ['AC-1'],
          evidenceRoot: ctx.evidenceRoot, requestId: ctx.requestId,
        };
        const registry = new Map([[fixed.evidence_ref, { producer: fixed.producer, exitCode: fixed.exit_code }]]);
        await access(join(ctx.evidenceRoot, 'handoff.json'));
        await assert.rejects(assertPassingDeliveryEvidence(version('ci_fixed', 'handoff.json'), gate, registry), /Unissued QA evidence/);
        await assert.rejects(assertPassingDeliveryEvidence(version('qa_supplement', fixed.evidence_ref), gate, registry), /mismatched producer/);
        await assert.rejects(assertPassingDeliveryEvidence(version('dev_self_check', fixed.evidence_ref), gate, registry), /lacks independent evidence/);
        return version('ci_fixed', fixed.evidence_ref);
      },
    });
    assert.equal(verdict.stage, 'AwaitingMerge', verdict.reason);
    assert.equal(verdict.passedQaSha, verdict.candidateSha);
    assert.deepEqual(fixedChecks, [{ sha: verdict.candidateSha, stage: 'ReadyForTest' }]);
  });

  for (const [kind, path, normal, faulty, stage] of [
    ['product_defect', app, "result.kind === 'created' ? 201 : 200", "result.kind === 'created' ? 202 : 200", 'FixingProduct'],
    ['test_defect', e2e, "'Idempotency-Key': key", "'Wrong-Fixture-Key': key", 'FixingTest'],
  ] as const) {
    test(`${kind} repairs a real failed receipt test, produces a new SHA, and repeats StaticGating`, async () => {
      const flow = actions();
      let fixed = false;
      let firstSha: string | undefined;
      let firstSession: string | undefined;
      const options = input(kind);
      if (kind === 'product_defect') options.allowedFiles = [app];
      const verdict = await runDelivery(options, {
        ...flow,
        async develop(ctx) {
          await change(ctx.cwd, path, normal, faulty);
          return developer;
        },
        async fix(ctx, received, paths) {
          assert.equal(received, kind);
          assert.deepEqual(paths, kind === 'test_defect' ? ['tests/'] : [app]);
          assert.equal(ctx.candidateSha, firstSha);
          await change(ctx.cwd, path, faulty, normal);
          fixed = true;
          return developer;
        },
        async test(ctx) {
          if (!fixed) {
            firstSha = ctx.candidateSha;
            firstSession = ctx.sessionId;
            const observed = await flow.check(ctx, 'fixed', randomUUID());
            assert.equal(observed.exitCode, 1);
            assert.match(observed.stdout, /not ok.*competing registrations/);
            return { ...report(ctx), status: 'failed', failure_kind: kind, acceptance: [] };
          }
          assert.notEqual(ctx.candidateSha, firstSha);
          assert.notEqual(ctx.sessionId, firstSession);
          return flow.test(ctx);
        },
      });
      assert.equal(verdict.stage, 'AwaitingMerge', verdict.reason);
      assert.equal(verdict.passedQaSha, verdict.candidateSha);
      const index = verdict.history.indexOf(stage);
      assert(index > 0);
      assert.deepEqual(verdict.history.slice(index, index + 4), [stage, 'StaticGating', 'SelfChecking', 'ReadyForTest']);
      assert.equal(kind === 'product_defect' ? verdict.productFixes : verdict.testFixes, 1);
    });
  }

  test('QA design conflict produces exactly four fields and routes back to design', async () => {
    const flow = actions();
    const verdict = await runDelivery(input('receipt-design-defect'), {
      ...flow,
      async test(ctx) {
        return {
          ...report(ctx), status: 'failed', failure_kind: 'design_defect', acceptance: [],
          summary: 'AC-1 requires conserving the balance; the proposed approval would exceed it.',
        };
      },
      async fix() { assert.fail('design defects must not trigger a repair'); },
    });
    assert.equal(verdict.stage, 'PausedDesign');
    assert.equal(verdict.qa, 'design_defect');
    const artifact = (await new FileStateStore(repo).readArtifact(verdict.runId, 'design-conflict.md'))!;
    assert.match(artifact, /^<!-- workflow-dispatcher:reply kind=design_defect -->/);
    const fields = artifact.split('\n').filter(line => /^\d+\. /.test(line));
    assert.equal(fields.length, 4);
    assert.match(fields[0]!, /docs\/receipt\.md#registration/);
    assert.match(fields[2]!, /conserving the balance/);
  });

  test('blocked and inconclusive QA reports pause without a repair', async () => {
    await Promise.all([
      ['blocked', 'permissions'],
      ['inconclusive', 'insufficient_evidence'],
    ].map(async ([status, failure]) => {
      const verdict = await runDelivery(input(`receipt-${status}`), actions({
        async test(ctx) {
          return { ...report(ctx), status, failure_kind: failure, acceptance: [] };
        },
        async fix() { assert.fail('unverified QA must not trigger a repair'); },
      }));
      assert.equal(verdict.stage, 'Paused');
      assert.equal(verdict.qa, status);
      assert.equal(verdict.pausedFrom, 'Testing');
    }));
  });

  test('a newer actual Git HEAD makes QA stale and returns to StaticGating', async () => {
    let newHead: string | undefined;
    const verdict = await runDelivery(input('receipt-stale'), actions({
      async mergeHead(candidate) {
        newHead = await withWorktree(repo, 'later-candidate', candidate, async cwd => {
          await appendFile(join(cwd, app), '\n// A change after independent QA.\n');
          return commit(cwd, app);
        });
        assert.notEqual(newHead, candidate);
        return newHead;
      },
    }));
    assert.match(newHead ?? '', /^[a-f\d]{40}$/);
    assert.deepEqual(verdict.history.slice(-2), ['AwaitingMerge', 'StaticGating']);
    assert.equal(verdict.qa, 'stale');
    assert.equal(verdict.passedQaSha, undefined);
  });

  test('a manually submitted SHA that removes an existing assertion stops at PausedRedline', async () => {
    const candidate = await withWorktree(repo, 'manual-receipt-edit', base, cwd => change(cwd, e2e,
      "  assert.deepEqual(await rejected?.json(), { error: 'overpayment' });\n", ''));
    const verdict = await runDelivery({
      ...input('receipt-manual-gate'), candidateSha: candidate, developer,
    }, actions({
      async develop() { assert.fail('manual submit must not invoke development'); },
      async check() { assert.fail('the tampered test must not run'); },
    }));
    assert.deepEqual(verdict.history, ['StaticGating', 'PausedRedline']);
    assert.equal(verdict.exitCode, 2);
    assert.match(verdict.reason ?? '', /assertion/);
  });

  test('assertPassingDeliveryEvidence enforces AC command matching when configured', async t => {
    const evidenceDir = await mkdtemp(join(tmpdir(), 'ac-cmd-proof-'));
    t.after(() => rm(evidenceDir, { recursive: true, force: true }));
    await writeFile(join(evidenceDir, 'fixed-r.json'), '{}');
    await writeFile(join(evidenceDir, 'supp-r.json'), '{}');
    const proofs = new Map([
      ['fixed-r.json', { producer: 'ci_fixed' as const, exitCode: 0, commandId: 'fixed' }],
      ['supp-r.json', { producer: 'qa_supplement' as const, exitCode: 0, commandId: 'self' }],
    ]);
    const acCommands = new Map([['AC-1', 'self']]);
    const baseResult = {
      request_id: 'req-cmd-1', tested_commit: 'a'.repeat(40), build_id: buildId, status: 'passed',
      ...qa,
    };
    const opts = {
      candidateSha: 'a'.repeat(40), expectedBuildId: buildId,
      requiredAcceptanceIds: ['AC-1'], evidenceRoot: evidenceDir, requestId: 'req-cmd-1',
    };
    await assert.rejects(assertPassingDeliveryEvidence({
      ...baseResult,
      acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: 'ci_fixed',
        evidence_ref: 'fixed-r.json', runner_host: qa.actual_host, actual_runtime: qa.actual_runtime, actual_model: qa.actual_model }],
    }, opts, proofs, acCommands), /requires evidence from command self, got fixed/);

    await assertPassingDeliveryEvidence({
      ...baseResult,
      acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: 'qa_supplement',
        evidence_ref: 'supp-r.json', runner_host: qa.actual_host, actual_runtime: qa.actual_runtime, actual_model: qa.actual_model }],
    }, opts, proofs, acCommands);
  });
});
