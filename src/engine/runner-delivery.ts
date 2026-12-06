import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { redactText, environmentSecrets } from '../adapters/process-tree.js';
import { validateContract } from '../contracts/validator.js';
import type { ExecutionResult } from '../executors/interface.js';
import { assertCleanWorktree, assertDescendant, git, headSha, resolveCommit } from '../integrations/git.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec } from '../integrations/task-backend.js';
import { withWorktree } from '../integrations/worktree.js';
import {
  acceptanceGate, checkTestTamperingGate, checkWriteScopeGate, designGate,
  handoffGate, mergeHeadGate, selfCheckGate,
} from './gates.js';
import { FileStateStore } from './store.js';

export type FixKind = 'product_defect' | 'test_defect';
export type DeliveryStage = 'Developing' | 'StaticGating' | 'SelfChecking' | 'ReadyForTest' |
  'Testing' | 'FixingProduct' | 'FixingTest' | 'Paused' | 'PausedRedline' | 'PausedDesign' | 'AwaitingMerge';
export type AgentIdentity = { actual_runtime: string; actual_model: string; actual_host: string };
export type DeliveryContext = {
  cwd: string; candidateSha: string; requestId: string; task: TaskSpec;
  approval: DesignApproval; signal?: AbortSignal;
};
export type Supplement = { evidence_ref: string; producer: 'qa_supplement'; exit_code: number | null };
export type QaContext = DeliveryContext & {
  buildId: string; sessionId: string; evidenceRoot: string; handoff: AgentIdentity;
  supplement(commandId: string, candidateSha: string): Promise<Supplement>;
};
export interface DeliveryActions {
  develop(context: DeliveryContext): Promise<AgentIdentity>;
  fix?(context: DeliveryContext, kind: FixKind | 'self_check', paths: readonly string[]): Promise<AgentIdentity>;
  check(context: DeliveryContext, commandId: string, clientRequestId: string): Promise<ExecutionResult>;
  prepareEnvironment?(context: DeliveryContext): Promise<void>;
  teardownEnvironment?(context: DeliveryContext): Promise<void>;
  inspectEnvironment(context: DeliveryContext): Promise<{ candidateSha: string; buildId: string }>;
  test(context: QaContext): Promise<unknown>;
  mergeHead(candidateSha: string): Promise<string>;
}
export interface DeliveryInput {
  repo: string; task: TaskSpec; approval: DesignApproval; baseSha: string; expectedBuildId: string;
  selfCheckCommand: string; supplementCommands: readonly string[];
  runId?: string; candidateSha?: string; developer?: AgentIdentity; allowedFiles?: readonly string[];
  signal?: AbortSignal;
}
export interface DeliveryState {
  runId: string; candidateSha: string; stage: DeliveryStage; history: DeliveryStage[];
  productFixes: number; testFixes: number; selfFixes: number; requestId?: string;
  passedQaSha?: string; qa?: 'passed' | 'stale' | 'blocked' | 'inconclusive' | FixKind | 'design_defect';
  pausedFrom?: DeliveryStage; reason?: string; exitCode: 0 | 1 | 2;
}
type QaResult = AgentIdentity & {
  request_id: string; tested_commit: string; build_id?: string;
  status: 'passed' | 'failed' | 'blocked' | 'inconclusive';
  failure_kind?: FixKind | 'design_defect'; summary?: string;
  acceptance: { producer: string; evidence_ref: string | null }[];
};

function safeLine(value: string): string {
  return redactText(value, environmentSecrets()).replace(/[\r\n]+/g, ' ').slice(0, 1024);
}
export function designConflict(designRef: string, summary: string): string {
  return [
    '<!-- workflow-dispatcher:reply kind=design_defect -->',
    '### [设计基线冲突回报] 暂停等待澄清',
    `1. **冲突锚点**：${safeLine(designRef)}`,
    '2. **复现命令与位置**：按交接中的候选 SHA 复验独立测试及所涉 AC。',
    `3. **预期 vs 实际冲突**：${safeLine(summary || '报告指出已批准的规格无法同时满足。')}`,
    '4. **待拍板问题**：请项目负责人确认冲突 AC 的优先规则并重新审批。',
  ].join('\n');
}

export async function checkDeliveryIdentity(ctx: DeliveryContext, buildId: string, actions: DeliveryActions): Promise<void> {
  const checkCheckout = async () => {
    if (await headSha(ctx.cwd) !== ctx.candidateSha) throw new Error('Candidate SHA drift');
    await assertCleanWorktree(ctx.cwd);
  };
  await checkCheckout();
  const observed = await actions.inspectEnvironment(ctx);
  if (observed.candidateSha !== ctx.candidateSha || observed.buildId !== buildId) {
    throw new Error('Candidate SHA or Build ID drift');
  }
  await checkCheckout();
}

export async function runDelivery(input: DeliveryInput, actions: DeliveryActions): Promise<DeliveryState> {
  const { task, approval, expectedBuildId, signal } = input;
  validateContract('task', task);
  const repo = await realpath(input.repo);
  const base = await resolveCommit(repo, input.baseSha);
  await designGate(repo, base, approval);
  if (task.spec_revision && task.spec_revision !== approval.specRevision) throw new Error('Task design SHA mismatch');
  const backend = new LocalTaskBackend(repo);
  if (task.depends_on.length || await backend.get(task.plan_key)) {
    const record = await backend.assertReady(task.plan_key);
    if (!isDeepStrictEqual(record.approval, approval) || !isDeepStrictEqual(record.task, task)) {
      throw new Error('Task does not match its approved record');
    }
  }
  if (!expectedBuildId || !input.selfCheckCommand) throw new Error('Expected Build ID and self-check command are required');
  const required = task.acceptance?.filter(ac => ac.required).map(ac => ac.id) ?? [];
  const runId = input.runId ?? randomUUID();
  const store = new FileStateStore(repo);
  if (await store.readState(runId)) throw new Error('Run ID already exists');
  const evidenceRoot = await store.artifactDirectory(runId);
  const state: DeliveryState = {
    runId, candidateSha: base, stage: 'Developing', history: [], exitCode: 0,
    productFixes: 0, testFixes: 0, selfFixes: 0,
  };
  let developer = input.developer;
  let kind: 'development' | 'manual' | FixKind = input.candidateSha ? 'manual' : 'development';
  let gateBase = base;
  let storedCandidate: string | undefined;
  const context = (cwd: string): DeliveryContext => ({
    cwd, candidateSha: state.candidateSha, requestId: state.requestId ?? runId, task, approval, signal,
  });
  const mark = async (stage: DeliveryStage) => {
    signal?.throwIfAborted();
    state.stage = stage;
    state.history.push(stage);
    if (storedCandidate !== state.candidateSha) {
      await git(repo, ['update-ref', `refs/agent-workflow/runs/${runId}`, state.candidateSha]);
      storedCandidate = state.candidateSha;
    }
    await store.writeState(runId, state);
    await store.appendEvent(runId, { stage, candidateSha: state.candidateSha });
  };
  const pause = async (error: unknown, qa: 'blocked' | 'inconclusive' = 'blocked') => {
    state.reason = safeLine(error instanceof Error ? error.message : String(error));
    state.pausedFrom = state.stage;
    state.qa = qa;
    state.exitCode = 1;
    await mark('Paused');
  };

  const start = input.candidateSha ?? base;
  await assertDescendant(repo, base, start);
  await withWorktree(repo, runId, start, async cwd => {
    state.candidateSha = await headSha(cwd);
    if (input.candidateSha) {
      if (!developer) throw new Error('Manual delivery requires developer runtime/model/host');
    } else {
      await mark('Developing');
      developer = await actions.develop(context(cwd));
      state.candidateSha = await headSha(cwd);
    }
    const fix = async (failure: FixKind | 'self_check') => {
      if (!actions.fix) throw new Error('No authorized fix action');
      gateBase = state.candidateSha;
      kind = failure === 'self_check' ? 'development' : failure;
      const paths = failure === 'test_defect' ? ['tests/'] : (input.allowedFiles ?? task.write_paths);
      developer = await actions.fix(context(cwd), failure, paths);
      state.candidateSha = await headSha(cwd);
      if (state.candidateSha === gateBase) throw new Error('Fix must produce a new candidate SHA');
    };

    for (;;) {
      await mark('StaticGating');
      try {
        await assertCleanWorktree(cwd);
        await assertDescendant(repo, gateBase, state.candidateSha);
        await designGate(repo, state.candidateSha, approval);
        const justification = task.test_diff_justification ?
          { ...task.test_diff_justification, approved: approval } : undefined;
        const tamper = await checkTestTamperingGate(repo, gateBase, state.candidateSha, justification);
        if (tamper.exitCode === 2) {
          state.exitCode = 2;
          state.reason = tamper.reasons.join('; ');
          await mark('PausedRedline');
          break;
        }
        const scope = await checkWriteScopeGate(repo, gateBase, state.candidateSha, {
          kind, write_paths: task.write_paths, allowed_files: kind === 'test_defect' ? undefined : input.allowedFiles,
        });
        if (tamper.exitCode || scope.exitCode) throw new Error([...tamper.reasons, ...scope.reasons].join('; '));
      } catch (error) { await pause(error); break; }

      state.requestId = randomUUID();
      await mark('SelfChecking');
      const clientId = randomUUID();
      try {
        const ctx = context(cwd);
        const check = await (async () => {
          try {
            await actions.prepareEnvironment?.(ctx);
            const result = await actions.check(ctx, input.selfCheckCommand, clientId);
            if (result.exitCode === 0) await checkDeliveryIdentity(ctx, expectedBuildId, actions);
            return result;
          } finally { await actions.teardownEnvironment?.(ctx); }
        })();
        if (check.exitCode === 1 && !check.transportUncertain && !check.timedOut && !check.aborted &&
            check.candidateSha === state.candidateSha && check.clientRequestId === clientId &&
            state.selfFixes < 1 && state.productFixes + state.testFixes < 3 && actions.fix) {
          state.selfFixes++;
          await mark('Developing');
          await fix('self_check');
          continue;
        }
        selfCheckGate(check, { candidateSha: state.candidateSha, clientRequestId: clientId });
      } catch (error) { await pause(error); break; }

      const handoff = {
        ...developer, request_id: state.requestId, commit_sha: state.candidateSha,
        spec_revision: approval.specRevision, plan_key: task.plan_key, build_id: expectedBuildId,
      };
      handoffGate(handoff, { requestId: state.requestId, candidateSha: state.candidateSha,
        specRevision: approval.specRevision, planKey: task.plan_key, expectedBuildId });
      await store.writeArtifact(runId, 'handoff.json', JSON.stringify(handoff, null, 2));
      await mark('ReadyForTest');
      await mark('Testing');
      await withWorktree(repo, randomUUID(), state.candidateSha, async qaCwd => {
        const ctx = context(qaCwd);
        const proofs = new Set<string>();
        const issued = new Map<string, Promise<Supplement>>();
        const supplement = (command: string, sha: string) => {
          if (sha !== ctx.candidateSha || !input.supplementCommands.includes(command)) {
            throw new Error('Supplement requires an allowlisted command and the same candidate SHA');
          }
          const pending = issued.get(command) ?? (async () => {
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
            const receiptId = randomUUID();
            const report = await actions.check(ctx, command, receiptId);
            selfCheckGate(report, { candidateSha: sha, clientRequestId: receiptId });
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
            const evidence_ref = `supplement-${receiptId}.json`;
            const proof = { evidence_ref, producer: 'qa_supplement', exit_code: report.exitCode } as const;
            const body = JSON.stringify({ ...report, ...proof }, null, 2);
            await store.writeArtifact(runId, evidence_ref, redactText(body, environmentSecrets()));
            proofs.add(evidence_ref);
            return proof;
          })();
          issued.set(command, pending);
          return pending;
        };
        let raw: unknown;
        try {
          try {
            await actions.prepareEnvironment?.(ctx);
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
            raw = await actions.test({ ...ctx, buildId: expectedBuildId, sessionId: randomUUID(),
              evidenceRoot, handoff: handoff as AgentIdentity, supplement });
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
          } finally { await actions.teardownEnvironment?.(ctx); }
        } catch (error) { await pause(error); return; }
        try {
          validateContract('result', raw);
          const result = raw as QaResult;
          if (result.request_id !== ctx.requestId || result.tested_commit !== ctx.candidateSha ||
              result.build_id !== expectedBuildId) throw new Error('QA report identity drift');
          if (result.status === 'passed') {
            await acceptanceGate(result, { candidateSha: ctx.candidateSha, expectedBuildId,
              requiredAcceptanceIds: required, evidenceRoot, requestId: ctx.requestId });
            if (result.acceptance.some(ac => ac.producer !== 'qa_supplement' ||
                !ac.evidence_ref || !proofs.has(ac.evidence_ref))) throw new Error('Unissued QA evidence');
          }
          const body = JSON.stringify(result, null, 2);
          if (redactText(body, environmentSecrets()) !== body) throw new Error('QA result contains sensitive data');
          await store.writeArtifact(runId, 'result.json', body);
          if (result.status === 'blocked' || result.status === 'inconclusive') {
            await pause(result.summary ?? result.status, result.status);
          } else if (result.status === 'passed') {
            state.qa = 'passed';
            state.passedQaSha = ctx.candidateSha;
            await mark('AwaitingMerge');
          } else {
            state.qa = result.failure_kind;
            if (result.failure_kind === 'design_defect') {
              await store.writeArtifact(runId, 'design-conflict.md', designConflict(approval.designRef, result.summary ?? ''));
              state.exitCode = 1;
              await mark('PausedDesign');
            }
          }
        } catch (error) { await pause(error, 'inconclusive'); }
      });
      if (state.stage === 'AwaitingMerge') {
        const liveHead = await actions.mergeHead(state.candidateSha);
        if (mergeHeadGate(liveHead, state.passedQaSha!).status === 'stale') {
          state.candidateSha = liveHead;
          state.qa = 'stale';
          delete state.passedQaSha;
          state.exitCode = 1;
          await mark('StaticGating');
        }
        break;
      }
      if (state.stage !== 'Testing') break;
      const failure = state.qa;
      if (failure !== 'product_defect' && failure !== 'test_defect') { await pause('No fix route'); break; }
      const count = failure === 'product_defect' ? 'productFixes' : 'testFixes';
      if (!actions.fix || state[count] >= 2 || state.productFixes + state.testFixes + state.selfFixes >= 3) {
        await pause('Repair budget exhausted or no authorized fix'); break;
      }
      state[count]++;
      await mark(failure === 'product_defect' ? 'FixingProduct' : 'FixingTest');
      try { await fix(failure); } catch (error) { await pause(error); break; }
    }
  }).catch(async error => {
    if (!state.history.length || signal?.aborted) throw error;
    await pause(error);
  });
  await store.writeArtifact(runId, 'run-summary.md', [
    `# Delivery ${runId}`, `- Stage: ${state.stage}`, `- Candidate: ${state.candidateSha}`,
    `- Design revision: ${approval.specRevision}`, `- QA: ${state.qa ?? 'not run'}`,
    `- Request: ${state.requestId ?? 'not created'}`, `- Exit: ${state.exitCode}`,
    `- Developer: ${safeLine(JSON.stringify(developer ?? {}))}`,
    `- Checks: ${input.selfCheckCommand}; QA supplements: ${input.supplementCommands.join(', ')}`,
    `- Repairs: product ${state.productFixes}; test ${state.testFixes}; self ${state.selfFixes}`,
    `- Path: ${state.history.join(' → ')}`, `- Reason: ${state.reason ?? 'none'}`, '',
  ].join('\n'));
  return state;
}
