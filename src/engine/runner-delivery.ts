import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { redactText, environmentSecrets, isSensitiveKey } from '../adapters/process-tree.js';
import { validateBuildChecks, validateContract } from '../contracts/validator.js';
import { safeExecutionId, type BuildChecks, type ExecutionResult } from '../executors/interface.js';
import { assertCleanCandidate, assertDescendant, carryOverDeltaToWorktree, git, gitDiffEntries, headSha, isSha, pinCandidate, resolveCommit, type CarryOverResult } from '../integrations/git.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec, type TaskBackend } from '../integrations/task-backend.js';
import { recoverOwnedWorktree, withWorktree } from '../integrations/worktree.js';
import {
  acceptanceGate, assertDesignUnchanged, checkStaticDelta, designGate, evidenceReceiptGate,
  handoffGate, isTest, mergeHeadGate, relativePath, selfCheckGate, testRepairPaths, under,
} from './gates.js';
import { publicationFile, publicationKey } from './publication.js';
import { readPromotedReverify, repairHistory, repairLeaseKey } from './repair-history.js';
import { editScope, restoreRepairScope } from './repair-scope.js';
import { quickDecision } from './quick-fix.js';
import type { DeliveryPolicy } from '../config/loader.js';
import { FileStateStore } from './store.js';
import { ManualPause, withCancellation, withLease, type Lease } from './lease.js';
import { clipUtf8, safePromptText, stripRedactedKeyPrefixes } from './prompt-builder.js';
import { isEditableStage, isPauseSource, transition, type PauseSource, type WorkflowStage } from './state-machine.js';

export type FixKind = 'product_defect' | 'test_defect';
export type DeliveryStage = WorkflowStage;
export type AgentIdentity = { actual_runtime: string; actual_model: string; actual_host: string };
type DesignResumeStatus = CarryOverResult['status'];
type DesignResumeRecord = {
  oldBaseSha?: string; oldCandidateSha: string; oldSpecRevision: string; newBaseSha: string;
  conflictSummary?: string; status?: DesignResumeStatus;
};
export type QaReview = {
  decision: 'fix' | 'hold' | 'recheck'; scope: string; evidence: string; reason: string;
  review_id: string; actor: string; source: 'gitlab' | 'local'; time: string;
  accepted?: string[]; excluded?: string[]; write_paths?: string[]; exclude_paths?: string[];
};
export type DeliveryContext = {
  approvedReview?: QaReview;
  cwd: string; candidateSha: string; requestId: string; task: TaskSpec;
  approval: DesignApproval; signal?: AbortSignal;
  runId: string; stage: DeliveryStage; lease: Lease;
  failureKind?: FixKind | 'self_check'; retryFromRequestId?: string;
  qaRepairAttempt?: number;
  selection?: ReturnType<typeof quickDecision>;
  humanInterventions?: string[]; worktreeWipSummary?: string;
  designResume?: {
    priorCandidateSha: string; priorBaseSha?: string; priorSpecRevision: string;
    carriedOver: boolean; status: DesignResumeStatus; conflictSummary?: string;
  };
  recordSession?(runtime: string, sessionId: string): Promise<void>;
  recordStageDeadline?(deadlineAt?: string): Promise<void>;
};
type EvidenceProducer = 'ci_fixed' | 'qa_supplement';
type IssuedProof = { producer: EvidenceProducer; exitCode: number; commandId?: string; jobId?: string };
type ProofSeal = {
  digest: string; requestId: string;
  proofs?: Record<string, IssuedProof | string | null>; files?: string[];
};
type EvidenceReceipt<P extends EvidenceProducer> = { evidence_ref: string; producer: P; exit_code: number; command_id?: string; jobId?: string };
export type Supplement = EvidenceReceipt<'qa_supplement'>;
export type QaContext = DeliveryContext & {
  buildId: string; sessionId: string; evidenceRoot: string; handoff: AgentIdentity;
  fixedEvidence: readonly EvidenceReceipt<'ci_fixed'>[];
  supplementCommands: readonly string[];
  supplement(commandId: string, candidateSha: string): Promise<Supplement>;
};
export interface DeliveryActions {
  develop(context: DeliveryContext): Promise<AgentIdentity>;
  fix?(context: DeliveryContext, kind: FixKind | 'self_check', paths: readonly string[]): Promise<AgentIdentity>;
  check(context: DeliveryContext, commandId: string, clientRequestId: string): Promise<ExecutionResult>;
  prepareEnvironment?(context: DeliveryContext): Promise<void>;
  teardownEnvironment?(context: DeliveryContext): Promise<void>;
  inspectEnvironment(context: DeliveryContext): Promise<{ candidateSha: string; buildId: string }>;
  // Executor capabilities come from the trusted QA target, never a delivery recipe.
  parallelChecks?: readonly string[];
  expectedRefSha?: string;
  beforeQa?(handoff: AgentIdentity): void;
  onRunStart?(context: DeliveryContext): Promise<void>;
  onStage?(stage: DeliveryStage, runId: string): void;
  test(context: QaContext): Promise<unknown>;
  afterSelfCheck?(context: DeliveryContext & { developer?: AgentIdentity; round: number }): Promise<void>;
  onRework?(context: DeliveryContext, state: Readonly<DeliveryState>): Promise<void>;
  afterReport?(state: Readonly<DeliveryState>): Promise<void>;
  cancelRemote?(state: Readonly<DeliveryState>): Promise<void>;
  mergeHead(candidateSha: string, runId: string): Promise<string>;
}
type ReverifyLineage = { reverifyFromRunId?: string; reverifyDepth?: number; reverifyAttempts?: number };
export interface DeliveryInput extends ReverifyLineage {
  /** Supplied only by the dispatcher after a new development authorization, never by a QA request. */
  reworkStart?: { landed: string; productFixes: number; testFixes: number; selfFixes: number };
  repo: string; task: TaskSpec; approval: DesignApproval; baseSha: string; expectedBuildId: string;
  devExpectedBuildId?: string; stageTimeoutMs?: number; checkTimeoutMs?: number; stageStallTimeoutMs?: number;
  selfCheckCommand: string; supplementCommands: readonly string[]; fixedCheckCommands?: readonly string[];
  buildChecks?: BuildChecks;
  quickFixPolicy?: DeliveryPolicy['quick_fix'] & { forceStandard?: boolean };
  runId?: string; candidateSha?: string; developer?: AgentIdentity; allowedFiles?: readonly string[];
  signal?: AbortSignal; requestId?: string; configHash?: string; recipe?: object; backend?: TaskBackend;
  resumeStage?: PauseSource | 'ReadyForDev'; recoverUnstarted?: boolean;
  overrideSnapshot?: Record<string, unknown>; reverify?: boolean; repairHosts?: readonly string[];
  fastFixOnCheckFailure?: boolean;
  reviewQaFindings?: true;
  canReviewReverifyDefect?: boolean;
  lineageFixes?: { productFixes: number; testFixes: number; selfFixes: number };
  redlineReviewed?: boolean;
}
export interface DeliveryState extends ReverifyLineage {
  runId: string; candidateSha: string; stage: DeliveryStage; history: DeliveryStage[];
  stageStartedAt?: string; stageDeadlineAt?: string;
  productFixes: number; testFixes: number; selfFixes: number; requestId?: string;
  passedQaSha?: string; qa?: 'passed' | 'stale' | 'blocked' | 'inconclusive' | FixKind | 'design_defect';
  paused_from_stage?: PauseSource; pausedFrom?: DeliveryStage; reason?: string; exitCode: 0 | 1 | 2;
  specRevision?: string;
  gateBase?: string; scopeKind?: 'development' | 'manual' | FixKind; developer?: AgentIdentity;
  editKind?: FixKind | 'self_check'; retryFromRequestId?: string;
  reviewPending?: { report: string; last?: QaReview };
  reviewedFix?: { report: string; approval: QaReview };
  promotionReviewId?: string;
  archivedReverify?: {
    reverifyFromRunId: string; oldSpecRevision: string; oldCandidateSha: string;
    productFixes: number; testFixes: number; selfFixes: number;
  };
  archivedDesigns?: {
    oldSpecRevision: string; oldCandidateSha: string; newBaseSha: string; children: string[]; reservations?: string[];
    productFixes: number; testFixes: number; selfFixes: number;
  }[];
  reworkPriorFixes?: DeliveryInput['lineageFixes'];
  activeReviewId?: string;
  activeReviewScope?: { write_paths?: string[]; exclude_paths?: string[] };
  reworkPublishedRequestId?: string; reworkLanding?: string;
  pause_reason?: 'budget' | 'manual'; worktreePreserved?: boolean; consumedInterventionIds?: string[];
  sessionId?: string; sessions?: { runtime: string; sessionId: string }[];
}
interface FastFixReceipt {
  request_id: string;
  candidate_sha: string;
  failed_checks: { command_id: string; exit_code: number; evidence_ref: string }[];
  summary: string;
}
type QaResult = AgentIdentity & {
  request_id: string; tested_commit: string; build_id?: string;
  summary?: string;
  acceptance: { acceptance_id: string; executed: boolean; producer: string; evidence_ref: string | null }[];
} & (
  | { status: 'passed' }
  | { status: 'failed'; failure_kind: FixKind | 'design_defect' }
  | { status: 'blocked'; failure_kind: string }
  | { status: 'inconclusive'; failure_kind: string }
);

export async function assertPassingDeliveryEvidence(
  result: unknown, options: Parameters<typeof acceptanceGate>[1], proofs: ReadonlyMap<string, IssuedProof>,
  requiredCommands?: ReadonlyMap<string, string>, fixedCommands: readonly string[] = [],
): Promise<void> {
  await acceptanceGate(result, options);
  for (const command of new Set(fixedCommands)) {
    const clientId = deliveryClientId((result as QaResult).request_id, 'ReadyForTest', command);
    const proof = proofs.get(`fixed-${clientId}.json`);
    if (proof?.producer !== 'ci_fixed' || proof.commandId !== command) {
      throw new Error(`Missing or mismatched fixed check receipt: ${command}`);
    }
  }
  for (const proof of proofs.values()) {
    if (proof.producer === 'ci_fixed' && proof.exitCode !== 0) {
      throw new Error(`Failed QA evidence cannot support a passing result: ${proof.commandId}`);
    }
  }
  for (const ac of (result as QaResult).acceptance) {
    if (!ac.executed && ac.evidence_ref === null) continue;
    const proof = ac.evidence_ref && proofs.get(ac.evidence_ref);
    if (!proof || proof.producer !== ac.producer) throw new Error('Unissued QA evidence or mismatched producer');
    if (proof.exitCode !== 0) throw new Error('Failed QA evidence cannot support a passing result');
    const expectedCmd = requiredCommands?.get(ac.acceptance_id);
    if (expectedCmd && proof.commandId !== expectedCmd) {
      throw new Error(`Acceptance ${ac.acceptance_id} requires evidence from command ${expectedCmd}, got ${proof.commandId}`);
    }
  }
}

class ReportInterrupted extends Error {}
class RepairCheckpointInterrupted extends Error {}
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function deliveryClientId(requestId: string, stage: string, command: string): string {
  return `client-${digest(JSON.stringify([requestId, stage, command])).slice(0, 32)}`;
}

export function matchedBuildChecks(buildChecks: DeliveryInput['buildChecks'], changes: Awaited<ReturnType<typeof gitDiffEntries>>) {
  const builds = new Set<string>();
  if (buildChecks) {
    for (const [command, paths] of Object.entries(buildChecks)) {
      if (paths.some(rule => changes.some(({ path }) => rule.endsWith('/') ? path.startsWith(rule) : path === rule))) {
        builds.add(command);
      }
    }
  }
  return builds;
}

// A repair's gateBase covers only the last edit. Recompute against the locked task
// baseline on every attempt, including a replay of a previously sealed QA report.
export async function candidateChecks(input: Pick<DeliveryInput, 'repo' | 'task' | 'quickFixPolicy' | 'buildChecks' | 'fixedCheckCommands' | 'supplementCommands'>,
  base: string, state: Pick<DeliveryState, 'candidateSha' | 'productFixes' | 'testFixes' | 'selfFixes'>) {
  const candidate = state.candidateSha, policy = input.quickFixPolicy;
  const changes = input.buildChecks || policy ? await gitDiffEntries(input.repo, base, candidate) : [];
  const builds = matchedBuildChecks(input.buildChecks, changes);
  let selection: ReturnType<typeof quickDecision> | undefined;
  if (policy) {
    // Never persist the patch. An unreadable or oversized diff requires the standard checks.
    const diff = await git(input.repo, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0', base, candidate, '--'])
      .catch(() => undefined);
    const tests = changes.filter(({ path }) => isTest(path));
    let testDelta: 'additive' | 'changed' | undefined;
    if (tests.length) {
      // A rationale can describe new coverage. Check the actual cumulative test diff
      // independently of the text and of the assertion-tampering gate.
      const stats = tests.length <= 6 && tests.every(({ status }) => status === 'M' || status === 'A')
        ? await git(input.repo, ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', '--no-renames',
          base, candidate, '--', ...tests.map(({ path }) => ':(literal)' + path)]).catch(() => '') : '';
      const lines = stats.split('\0').filter(Boolean);
      testDelta = lines.length === tests.length && lines.every(line => /^[1-9]\d*\t0\t/u.test(line)) ? 'additive' : 'changed';
    }
    selection = quickDecision(input.task, policy, {
      testDelta, paths: changes.map(({ path }) => path), patch: diff?.slice(0, 65536) ?? '',
      truncated: diff === undefined || diff.length > 65536,
      fixes: state.productFixes + state.testFixes + state.selfFixes,
    });
  }
  const standard = selection?.mode === 'standard' ? policy?.standard_checks ?? [] : [];
  const fixed = new Set([...builds, ...input.fixedCheckCommands ?? [], ...selection?.checks ?? [], ...standard]);
  return { selection, fixedCheckCommands: [...fixed], supplementCommands: input.supplementCommands.filter(id => !(policy ? fixed : builds).has(id)) };
}

// Bind both new and legacy seals to the command that produced the receipt, even when
// older seal entries only recorded the producer. Never infer commands from QA text.
async function verifiedProofs(
  ctx: Pick<DeliveryContext, 'runId' | 'candidateSha' | 'requestId'>, store: FileStateStore,
  input: Pick<DeliveryInput, 'fixedCheckCommands' | 'supplementCommands'>, seal: ProofSeal,
  expectedRefSha: string | undefined, expectedBuildId: string,
): Promise<Map<string, IssuedProof>> {
  const verified = new Map<string, IssuedProof>();
  const entries = seal.proofs ?? Object.fromEntries((seal.files ?? []).map(name => [name, 'qa_supplement']));
  for (const [producer, stage, prefix, commands] of [
    ['ci_fixed', 'ReadyForTest', 'fixed', input.fixedCheckCommands ?? []],
    ['qa_supplement', 'Testing', 'supplement', input.supplementCommands],
  ] as const) {
    for (const commandId of new Set(commands)) {
      const clientRequestId = deliveryClientId(ctx.requestId, stage, commandId);
      const name = `${prefix}-${clientRequestId}.json`;
      const entry = entries[name];
      if ((typeof entry === 'string' ? entry : entry?.producer) !== producer) continue;
      const receipt = JSON.parse(await store.readArtifact(ctx.runId, name) ?? 'null');
      if (expectedRefSha && (receipt?.refSha !== expectedRefSha || receipt.buildId !== expectedBuildId ||
          typeof entry !== 'object' || !entry?.jobId || entry.jobId !== receipt.jobId || entry.commandId !== commandId)) {
        throw new Error('GitLab CI verification receipt drift');
      }
      if (receipt?.producer !== producer || receipt.evidence_ref !== name ||
          (receipt.request_id !== undefined && receipt.request_id !== ctx.requestId) ||
          (receipt.command_id !== undefined && receipt.command_id !== commandId) ||
          (typeof entry === 'object' && entry?.commandId !== undefined && entry.commandId !== commandId)) continue;
      const exitCode = evidenceReceiptGate({ ...receipt, exitCode: receipt.exitCode === undefined ? receipt.exit_code : receipt.exitCode },
        { candidateSha: ctx.candidateSha, clientRequestId });
      if ((receipt.exit_code === undefined || receipt.exit_code === exitCode) &&
          (typeof entry === 'string' || entry?.exitCode === exitCode)) verified.set(name, { producer, exitCode, commandId });
    }
  }
  return verified;
}

function redactEvidence(value: unknown, secrets = environmentSecrets()): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map(entry => redactEvidence(entry, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key, typeof entry === 'string' && isSensitiveKey(key)
        ? '[REDACTED]' : redactEvidence(entry, secrets),
    ]));
  }
  return value;
}

function receiptOutput(result: ExecutionResult): string {
  const diagnostics = [...(result.tapFailures ?? []), result.tapSummary].filter(Boolean);
  return result.stdoutTruncated && result.exitCode !== 0 && diagnostics.length
    ? ['[TAP diagnostics from truncated stdout]', ...diagnostics].join('\n') : result.stdout;
}

const DESIGN_CONFLICT_SUMMARY_BYTES = 4_608;

function safeLine(value: string, maxBytes = 1_024): string {
  return clipUtf8(redactText(value, environmentSecrets()).replace(/[\r\n]+/g, ' '), maxBytes);
}

function parseArtifact<T>(body: string | undefined): Partial<T> {
  try {
    const value = JSON.parse(body ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export async function readFastFix(
  store: FileStateStore, state: Pick<DeliveryState, 'runId' | 'requestId' | 'candidateSha'>,
): Promise<FastFixReceipt | undefined> {
  const { runId, requestId, candidateSha } = state;
  if (!requestId || !isSha(candidateSha)) return;
  const receipt = parseArtifact<FastFixReceipt>(await store.readArtifact(runId, 'fast-fix.json').catch(() => undefined));
  if (receipt.request_id !== requestId || receipt.candidate_sha !== candidateSha ||
      typeof receipt.summary !== 'string' || !Array.isArray(receipt.failed_checks) || !receipt.failed_checks.length ||
      !receipt.failed_checks.every(check => check && typeof check.command_id === 'string' &&
        Number.isInteger(check.exit_code) && check.exit_code !== 0 &&
        check.evidence_ref === `fixed-${deliveryClientId(requestId, 'ReadyForTest', check.command_id)}.json`)) return;
  return receipt as FastFixReceipt;
}

function readDesignResume(body: string | undefined): DesignResumeRecord | undefined {
  const record = parseArtifact<DesignResumeRecord>(body);
  const { oldBaseSha, oldCandidateSha, oldSpecRevision, newBaseSha, conflictSummary, status } = record;
  if (!oldCandidateSha || !isSha(oldCandidateSha) || !oldSpecRevision || !isSha(oldSpecRevision) ||
      !newBaseSha || !isSha(newBaseSha)) return undefined;
  return {
    oldBaseSha: oldBaseSha && isSha(oldBaseSha) ? oldBaseSha : undefined, oldCandidateSha, oldSpecRevision, newBaseSha,
    conflictSummary: typeof conflictSummary === 'string'
      ? safePromptText(conflictSummary, environmentSecrets(), DESIGN_CONFLICT_SUMMARY_BYTES) : undefined,
    status: status && ['applied', 'none', 'conflict', 'skipped_design_touch'].includes(status) ? status : undefined,
  };
}

const timeoutKeys = ['stageTimeoutMs', 'checkTimeoutMs', 'stageStallTimeoutMs'] as const;
const optionalManifestKeys = [...timeoutKeys, 'devExpectedBuildId', 'fastFixOnCheckFailure', 'canReviewReverifyDefect', 'lineageFixes'] as const;

export function assertManifestTimeoutsMatch(oldRaw: string | undefined, timeouts: Pick<DeliveryInput, typeof timeoutKeys[number]>): void {
  const old = parseArtifact<DeliveryInput>(oldRaw);
  for (const key of timeoutKeys) {
    if (Object.hasOwn(old, key) && timeouts[key] !== undefined && old[key] !== timeouts[key]) {
      throw new Error('Delivery approval or execution configuration changed (timeout drift)');
    }
  }
}

function comparableManifest(locked: object, manifest: string): Record<string, unknown> {
  const current = JSON.parse(manifest);
  for (const key of optionalManifestKeys) {
    if (!Object.hasOwn(locked, key)) delete current[key];
  }
  return current;
}

function sameManifest(old: string | undefined, manifest: string): boolean {
  if (old === manifest) return true;
  const locked = parseArtifact<Record<string, unknown>>(old);
  return isDeepStrictEqual(locked, comparableManifest(locked, manifest));
}

function reviewedManifestChange(old: string | undefined, manifest: string): boolean {
  if (!old) return false;
  const { task: before, ...locked } = parseArtifact<Record<string, unknown>>(old);
  const { task: after, ...current } = comparableManifest(locked, manifest);
  if (!before || !isDeepStrictEqual(locked, current)) return false;
  const { test_diff_justification: oldReason, write_paths: oldPaths, ...oldTask } = before as TaskSpec;
  const { test_diff_justification: newReason, write_paths: newPaths, ...newTask } = after as TaskSpec;
  if (!Array.isArray(oldPaths) || !isDeepStrictEqual(oldTask, newTask)) return false;
  const expanded = new Set(newPaths);
  return oldPaths.every(path => expanded.has(path)) &&
    (!isDeepStrictEqual(oldReason, newReason) || expanded.size > new Set(oldPaths).size);
}
// Nested JSON escapes quotes in masked values. Keep the placeholder without its credential label.
const promptNote = stripRedactedKeyPrefixes;

export function designConflict(designRef: string, summary: string): string {
  return [
    '<!-- workflow-dispatcher:reply kind=design_defect -->',
    '### [设计基线冲突回报] 暂停等待澄清',
    `1. **冲突锚点**：${safeLine(designRef)}`,
    '2. **复现命令与位置**：按交接中的候选 SHA 复验独立测试及所涉 AC。',
    `3. **预期 vs 实际冲突**：${safeLine(summary || '报告指出已批准的规格无法同时满足。', 4_096)}`,
    '4. **待拍板问题**：请项目负责人确认冲突 AC 的优先规则并重新审批。',
  ].join('\n');
}

export async function checkDeliveryIdentity(ctx: DeliveryContext, buildId: string, actions: DeliveryActions): Promise<void> {
  const checkCheckout = () => assertCleanCandidate(ctx.cwd, ctx.candidateSha);
  await checkCheckout();
  const observed = await actions.inspectEnvironment(ctx);
  if (observed.candidateSha !== ctx.candidateSha || observed.buildId !== buildId) {
    throw new Error('Candidate SHA or Build ID drift');
  }
  await checkCheckout();
}

type SnapshotBinding = { planKey: string; gitlabIssue?: string | null; mrIid?: number };
type SnapshotState = Pick<DeliveryState, 'runId' | 'candidateSha' | 'requestId' | 'qa' | 'passedQaSha' | 'stage' |
  'paused_from_stage' | 'pause_reason'>;
// A linked merge transfers code between two tasks. Recheck the issued receipts as
// well as the report seal without creating an evidence directory in preflight.
export async function checkRepairEvidence(repo: string, store: FileStateStore, state: DeliveryState,
  input: Pick<DeliveryInput, 'task' | 'expectedBuildId' | 'buildChecks' | 'quickFixPolicy' | 'fixedCheckCommands' | 'supplementCommands'> &
    { base: string }, expectedRefSha?: string) {
  const pass = await verifySealedPass(store, state);
  if (!pass.ok || !pass.seal || !state.requestId) throw new Error('Missing or mismatched repair QA seal');
  const { runId, requestId, candidateSha } = state;
  const commands = await candidateChecks({ ...input, repo }, input.base, state);
  const proofs = await verifiedProofs({ runId, requestId, candidateSha }, store, commands, pass.seal, expectedRefSha, input.expectedBuildId);
  const criteria = input.task.acceptance ?? [];
  await assertPassingDeliveryEvidence(pass.result, {
    candidateSha, requestId, expectedBuildId: input.expectedBuildId,
    requiredAcceptanceIds: criteria.filter(ac => ac.required).map(ac => ac.id),
    evidenceRoot: resolve(repo, '.agent-runtime', 'runs', runId),
  }, proofs, new Map(criteria.filter(ac => ac.command).map(ac => [ac.id, ac.command!])), commands.fixedCheckCommands);
  // A lost path rule must not erase an additional fixed receipt recorded at QA time.
  for (const [name, proof] of Object.entries(pass.seal.proofs ?? {})) {
    if ((typeof proof === 'string' ? proof : proof?.producer) === 'ci_fixed' && !proofs.has(name)) {
      throw new Error('Missing or mismatched fixed check receipt in the QA seal');
    }
  }
  return pass.seal.digest;
}

type PreloadedQaArtifacts = { raw?: string | null; sealRaw?: string | null };

export interface SealedPassCheck {
  ok: boolean;
  reason?: string;
  raw?: string;
  result?: Record<string, unknown>;
  seal?: ProofSeal;
}

function readQaArtifacts(store: FileStateStore, runId: string, preloaded?: PreloadedQaArtifacts) {
  return Promise.all([
    preloaded?.raw === undefined ? store.readArtifact(runId, 'result.json') : preloaded.raw,
    preloaded?.sealRaw === undefined ? store.readArtifact(runId, 'result-seal.json') : preloaded.sealRaw,
  ]);
}

export async function verifySealedPass(
  store: FileStateStore,
  state: Pick<DeliveryState, 'runId' | 'candidateSha' | 'requestId' | 'passedQaSha'>,
  preloaded?: PreloadedQaArtifacts,
): Promise<SealedPassCheck> {
  if (typeof state.requestId !== 'string' || !state.requestId.trim() ||
      !isSha(state.candidateSha) || state.passedQaSha !== state.candidateSha) {
    return { ok: false, reason: 'QA state does not identify a passed candidate and request' };
  }
  try {
    const [raw, sealRaw] = await readQaArtifacts(store, state.runId, preloaded);
    if (raw && sealRaw) {
      const result = JSON.parse(raw), seal = JSON.parse(sealRaw);
      if (result?.request_id === state.requestId && result.tested_commit === state.candidateSha &&
          result.status === 'passed' && seal?.requestId === state.requestId && seal.digest === digest(raw)) {
        return { ok: true, raw, result, seal };
      }
    }
  } catch { /* Unreadable or malformed evidence must fail closed. */ }
  return { ok: false, reason: 'QA result seal is missing or mismatched' };
}

// Copy only this line. Session commands, logs, model prose and local paths stay in the workspace.
function snapshotLine(binding: SnapshotBinding, state: SnapshotState, verdict: string, evidence: string): string {
  const id = (v: unknown) => safeExecutionId(v) ? v : '未知';
  const issue = binding.gitlabIssue;
  const linked = typeof issue === 'string' && /^[1-9]\d*$/.test(issue);
  const source = linked ? 'GitLab Issue ' + issue : issue === null ? '本地' : '来源未知';
  const mr = linked && binding.mrIid && Number.isSafeInteger(binding.mrIid) && binding.mrIid > 0 ? binding.mrIid
    : linked && verdict === '待测' ? '创建时待绑定' : issue === null || linked ? '未绑定' : '未知';
  const sha = isSha(state.candidateSha) ? state.candidateSha : '未知';
  return redactText(`- **交接快照**　任务 ${id(binding.planKey)} · 运行 ${id(state.runId)} · ${source} · MR ${mr}` +
    ` · 候选 ${sha} · 独立 QA ${verdict} · 请求 ${id(state.requestId)} · 证据 ${evidence}`, environmentSecrets());
}

export function developmentSnapshot(binding: SnapshotBinding, state: SnapshotState): string {
  return snapshotLine(binding, state, '待测', 'handoff.json（开发自测）');
}

// Do not infer proof from telemetry, free-form QA claims, or an earlier attempt's result.
export async function runSnapshot(
  store: FileStateStore, state: SnapshotState, source?: SnapshotBinding | string, preloaded?: PreloadedQaArtifacts,
): Promise<string> {
  const read = (name: string) => store.readArtifact(state.runId, name);
  let binding: SnapshotBinding;
  if (typeof source === 'object') binding = source;
  else {
    const saved = await read('local-recipe.json').catch(() => undefined);
    try {
      const recipe = saved ? JSON.parse(saved).recipe : undefined;
      binding = { planKey: source ?? recipe?.planKey, gitlabIssue: recipe ? recipe.gitlabIssue : source ? null : undefined, mrIid: recipe?.mrIid };
    } catch { binding = { planKey: source ?? '' }; }
  }
  const absent = async () => {
    const fastFixStage = state.stage === 'FixingProduct' || (state.stage === 'Paused' &&
      (state.paused_from_stage === 'FixingProduct' || (state.paused_from_stage === 'ReadyForTest' && state.pause_reason === 'budget')));
    if (fastFixStage && await readFastFix(store, state)) {
      return snapshotLine(binding, state, '未执行（必检失败直转返修）', 'fast-fix.json');
    }
    return snapshotLine(binding, state, state.qa === 'stale' ? '候选已变更' : '未确认', '本轮未确认');
  };
  if (!state.requestId || !isSha(state.candidateSha)) return absent();
  try {
    const [body, sealBody] = await readQaArtifacts(store, state.runId, preloaded);
    if (!body || !sealBody) return absent();
    const result = JSON.parse(body), seal = JSON.parse(sealBody);
    if (result.request_id !== state.requestId || result.tested_commit !== state.candidateSha ||
        seal.requestId !== state.requestId || seal.digest !== digest(body)) return absent();
    const passed = state.stage === 'AwaitingMerge' && state.qa === 'passed' && state.passedQaSha === state.candidateSha &&
      Boolean(state.requestId.trim());
    const verdict = result.status === 'passed' && passed ? '通过' : result.status === 'failed' ? '失败'
      : result.status === 'blocked' ? '阻断' : result.status === 'inconclusive' ? '待复验' : undefined;
    if (!verdict) return absent();

    // Index one sealed receipt. result-seal.json keeps the complete set for this request.
    let evidence = 'result.json、result-seal.json';
    const ref = Object.keys(seal.proofs ?? {}).find(key => /^(fixed|supplement)-client-[a-f0-9]{32}\.json$/.test(key));
    if (ref) {
      const receipt = JSON.parse(await read(ref) ?? 'null');
      const producer = ref.startsWith('fixed-') ? 'ci_fixed' : 'qa_supplement';
      const proof = seal.proofs[ref];
      if (receipt?.request_id !== state.requestId || receipt.evidence_ref !== ref ||
          receipt.producer !== producer || proof?.producer !== producer || typeof receipt.command_id !== 'string') return absent();
      const clientRequestId = deliveryClientId(state.requestId, producer === 'ci_fixed' ? 'ReadyForTest' : 'Testing', receipt.command_id);
      const code = evidenceReceiptGate(receipt, { candidateSha: state.candidateSha, clientRequestId });
      if (!ref.endsWith(clientRequestId + '.json') || code !== proof.exitCode || code !== receipt.exit_code || (passed && code !== 0)) return absent();
      evidence += ' · 首份回执 ' + ref;
      if (typeof receipt.jobId === 'string' && /^[1-9]\d{0,18}$/.test(receipt.jobId)) evidence += ' · 作业 ' + receipt.jobId;
    }
    return snapshotLine(binding, state, verdict, evidence);
  } catch { return absent(); }
}

export function sessionSummary(state: DeliveryState): string[] {
  return (state.sessions ?? []).flatMap(({ runtime, sessionId }) =>
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(sessionId)?.[0] !== sessionId ? []
      : runtime === 'codex' ? [`- Native session: codex exec resume ${sessionId}`]
      : runtime === 'claude' ? [`- Native session: claude --resume ${sessionId}`] : []);
}

export async function runDelivery(input: DeliveryInput, actions: DeliveryActions): Promise<DeliveryState> {
  const repo = await realpath(input.repo);
  const runId = input.runId ?? randomUUID();
  const store = new FileStateStore(repo);
  return withLease(repo, runId, lease => withCancellation(lease, async signal => {
    let preserved = false;
    try {
      return await deliver({ ...input, repo, runId, signal }, actions, lease, store, () => { preserved = true; });
    } catch (error) {
      if (!signal.aborted) throw error;
      const state = await store.readState<DeliveryState>(runId);
      if (!state) throw error;
      await actions.cancelRemote?.(state).catch(() => undefined);
      const manual = signal.reason instanceof ManualPause && !await lease.cancelRequested();
      if (manual && !isPauseSource(state.stage)) return state;
      const stage = manual ? 'Paused' : 'Cancelled';
      const next = transition(state, stage, { action: manual ? 'pause' : 'cancel', stageStartedAt: new Date().toISOString() });
      next.exitCode = 1;
      next.worktreePreserved = manual && (preserved || state.worktreePreserved) || undefined;
      next.history = [...state.history, stage];
      if (manual) next.reason = 'Manual pause requested';
      else if (preserved || state.worktreePreserved) await recoverOwnedWorktree(repo, runId, state.candidateSha);
      await lease.fenced(async () => {
        await store.writeState(runId, next);
        await store.appendEvent(runId, { stage, fencing_token: lease.fencing_token });
        await store.writeArtifact(runId, 'run-summary.md', [`# Delivery ${runId}`, `- Stage: ${stage}`,
          await runSnapshot(store, next, input.task.plan_key),
          `- Candidate: ${state.candidateSha}`, ...(manual ? [`- Paused from: ${state.stage}`,
            `- Draft preserved: ${Boolean(next.worktreePreserved)}`] : []), ...sessionSummary(next), ''].join('\n'));
      });
      actions.onStage?.(stage, runId);
      return next;
    }
  }, input.signal));
}

async function deliver(input: DeliveryInput & { runId: string }, actions: DeliveryActions, lease: Lease, store: FileStateStore, preserve: () => void) {
  const { task, approval, expectedBuildId, signal, repo, runId } = input;
  validateContract('task', task);
  const fastFixEnabled = input.fastFixOnCheckFailure === true && !input.reverify && task.task_mode !== 'test_only' && Boolean(actions.fix);
  const base = await resolveCommit(repo, input.baseSha);
  await designGate(repo, base, approval);
  if (task.spec_revision && task.spec_revision !== approval.specRevision) throw new Error('Task design SHA mismatch');
  const backend = input.backend ?? new LocalTaskBackend(repo);
  if (task.depends_on.length || await backend.get(task.plan_key)) {
    const record = await backend.assertReady(task.plan_key);
    if (!isDeepStrictEqual(record.approval, approval) || !isDeepStrictEqual(record.task, task)) {
      throw new Error('Task does not match its approved record');
    }
  }
  if (!expectedBuildId || !input.selfCheckCommand) throw new Error('Expected Build ID and self-check command are required');
  if (input.buildChecks !== undefined) validateBuildChecks(input.buildChecks);
  if (input.fixedCheckCommands !== undefined && (!Array.isArray(input.fixedCheckCommands) ||
      input.fixedCheckCommands.some(command => typeof command !== 'string' || !command.trim()))) {
    throw new Error('Fixed checks must be a list of command IDs');
  }
  const required = task.acceptance?.filter(ac => ac.required).map(ac => ac.id) ?? [];
  const previous = await store.readState<DeliveryState>(runId);
  const resume = input.resumeStage;
  if (previous?.reviewPending) throw new Error('[AW_QA_REVIEW] 请先由总控执行 review-qa --run ' + runId);
  if (previous?.reviewedFix && (input.candidateSha || resume !== (previous.editKind === 'product_defect' ? 'FixingProduct' : 'FixingTest'))) {
    throw new Error('[AW_QA_REVIEW] 仅可继续已批准的原单返修。');
  }
  if (!previous && task.task_mode === 'test_only' && (!input.candidateSha || !input.developer)) {
    throw new Error('test_only requires a candidate SHA and developer identity');
  }
  if (Boolean(previous) !== Boolean(resume)) throw new Error('Run existence does not match resume request');
  const evidenceRoot = await store.artifactDirectory(runId);
  const qaId = `qa-${digest(runId).slice(0, 32)}`;
  const revisedDesign = previous?.stage === 'PausedDesign' && resume === 'ReadyForDev';
  if (revisedDesign) input = { ...input, lineageFixes: undefined };
  const lineage: ReverifyLineage = revisedDesign ? {} : {
    reverifyFromRunId: input.reverifyFromRunId ?? previous?.reverifyFromRunId,
    reverifyDepth: input.reverifyDepth ?? previous?.reverifyDepth,
    reverifyAttempts: input.reverifyAttempts ?? previous?.reverifyAttempts,
  };
  let state: DeliveryState = previous ?? {
    runId, candidateSha: base, stage: input.candidateSha ? 'Paused' : 'ReadyForDev',
    paused_from_stage: input.candidateSha ? 'StaticGating' : undefined, history: [],
    exitCode: 0, productFixes: 0, testFixes: 0, selfFixes: 0, ...lineage,
  };
  if (input.reworkStart) {
    const { landed, productFixes, testFixes, selfFixes } = input.reworkStart;
    if (previous || input.candidateSha || input.reverify || task.task_mode === 'test_only' ||
        !isSha(landed) || ![productFixes, testFixes, selfFixes].every(n => Number.isSafeInteger(n) && n >= 0) ||
        productFixes >= 2 || productFixes + testFixes + selfFixes >= 3) throw new Error('Invalid or exhausted development rework');
    state.reworkPriorFixes = { productFixes, testFixes, selfFixes };
    Object.assign(state, { reworkLanding: landed, productFixes: productFixes + 1, testFixes, selfFixes });
  }
  let approvalReview = previous && await restoreRepairScope(store, state, input);
  let developer = input.developer ?? state.developer;
  let kind: NonNullable<DeliveryState['scopeKind']> = previous?.scopeKind ?? (input.candidateSha ? 'manual' : 'development');
  let gateBase = previous?.gateBase ?? base;
  let editKind = previous?.editKind ??
    (previous?.stage === 'Developing' && previous.history.at(-2) === 'SelfChecking' ? 'self_check' : undefined);
  let pendingSha: string | undefined;
  let pendingIds: string[] = [];
  let storedCandidate = previous?.candidateSha;
  const context = (cwd: string): DeliveryContext => {
    const { stage, requestId, candidateSha } = state;
    return {
      cwd, candidateSha, requestId: requestId ?? runId, task, approval, signal,
      runId, stage, lease, retryFromRequestId: state.retryFromRequestId,
      async recordStageDeadline(deadlineAt) {
        if (state.stage !== stage || state.requestId !== requestId || state.candidateSha !== candidateSha ||
            state.stageDeadlineAt === deadlineAt) return;
        if (deadlineAt === undefined) delete state.stageDeadlineAt;
        else state.stageDeadlineAt = deadlineAt;
        await lease.fenced(() => store.writeState(runId, state));
      },
      async recordSession(runtime, sessionId) {
        if (!['codex', 'claude'].includes(runtime) || /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(sessionId)?.[0] !== sessionId ||
            redactText(sessionId, environmentSecrets()) !== sessionId || state.sessions?.some(s => s.sessionId === sessionId && s.runtime === runtime)) return;
        state.sessionId = sessionId;
        state.sessions = [...(state.sessions ?? []), { runtime, sessionId }];
        await lease.fenced(() => store.writeState(runId, state));
      },
    };
  };
  const artifact = (name: string, content: string) => lease.fenced(() => store.writeArtifact(runId, name, content));
  let announced = false;
  const announceRun = async () => {
    if (announced) return;
    announced = true;
    await actions.onRunStart?.(context(repo));
  };
  const mark = async (stage: DeliveryStage, options?: Parameters<typeof transition>[2]) => {
    const rework = input.reworkStart && !state.history.length;
    const charging = (state.stage === 'Testing' || state.stage === 'ReadyForTest') &&
      (stage === 'FixingProduct' || stage === 'FixingTest') || state.stage === 'SelfChecking' && stage === 'Developing';
    if (input.recipe && (charging || rework)) {
      const before = state;
      return withLease(repo, repairLeaseKey(task.plan_key, approval.specRevision), async charge => {
        // Persist the increment under the same lease as the history read.
        if (rework && input.recipe && 'reworkOrigin' in input.recipe && typeof input.recipe.reworkOrigin === 'string') {
          const { total } = await repairHistory(store, input.recipe.reworkOrigin);
          if (!isDeepStrictEqual(total, state.reworkPriorFixes)) throw new Error('Rework budget changed');
          return persistStage(stage, options, undefined, charge);
        }
        const { lineageFixes } = await repairHistory(store, runId);
        return persistStage(stage, options, lineageFixes, charge);
      }).catch(cause => {
        // The state rename or lease release may have failed after transition.
        // Never persist this tentative charge in an unlocked pause write.
        if (state !== before) throw new RepairCheckpointInterrupted(
          '[AW_REPAIR_CHECKPOINT] 返修状态写入中断，请核对已保存阶段后续跑。', { cause });
        throw cause;
      });
    }
    return persistStage(stage, options, input.lineageFixes);
  };
  const persistStage = async (stage: DeliveryStage, options: Parameters<typeof transition>[2],
    priorFixes: DeliveryInput['lineageFixes'], charge?: Lease) => {
    const committed = stage === 'StaticGating' && pendingSha && pendingSha !== state.candidateSha;
    if (!committed) signal?.throwIfAborted();
    const from = state.stage;
    const edit = stage === 'FixingProduct' ? 'product_defect' : stage === 'FixingTest' ? 'test_defect'
      : from === 'SelfChecking' && stage === 'Developing' ? 'self_check' : undefined;
    if (from !== stage || options?.action) {
      state = transition(state, stage, { ...options, priorFixes, stageStartedAt: new Date().toISOString() });
    }
    if (edit && state.stage === stage) {
      editKind = edit;
      gateBase = state.candidateSha;
      if (edit !== 'self_check') kind = edit;
    }
    if (state.pause_reason === 'budget') {
      state.exitCode = 1;
      state.reason = 'Repair budget exhausted';
    }
    state.editKind = editKind;
    state.developer = developer;
    state.specRevision = approval.specRevision;
    state.gateBase = gateBase;
    state.scopeKind = kind;
    if (committed) {
      delete state.reviewedFix;
      state.consumedInterventionIds = [...(state.consumedInterventionIds ?? []), ...pendingIds];
    }
    if (stage === 'StaticGating' || stage === 'PausedDesign') delete state.worktreePreserved;
    state.history.push(state.stage);
    await lease.fenced(async () => {
      if (storedCandidate !== state.candidateSha) {
        await pinCandidate(repo, runId, state.candidateSha, options?.action === 'stale');
        storedCandidate = state.candidateSha;
      }
      await charge?.assertCurrent();
      await store.writeState(runId, state);
      await store.appendEvent(runId, { stage: state.stage, candidateSha: state.candidateSha, fencing_token: lease.fencing_token });
    });
    actions.onStage?.(state.stage, runId);
    await announceRun();
  };
  const manifest = JSON.stringify({ base, task, approval, expectedBuildId,
    devExpectedBuildId: input.devExpectedBuildId !== expectedBuildId ? input.devExpectedBuildId : undefined,
    stageTimeoutMs: input.stageTimeoutMs, checkTimeoutMs: input.checkTimeoutMs, stageStallTimeoutMs: input.stageStallTimeoutMs,
    selfCheckCommand: input.selfCheckCommand, fastFixOnCheckFailure: input.fastFixOnCheckFailure,
    reviewQaFindings: input.reviewQaFindings,
    canReviewReverifyDefect: input.canReviewReverifyDefect,
    lineageFixes: input.lineageFixes,
    supplementCommands: input.supplementCommands, fixedCheckCommands: input.fixedCheckCommands,
    buildChecks: input.buildChecks, quickFixPolicy: input.quickFixPolicy, allowedFiles: input.allowedFiles, configHash: input.configHash, reverify: input.reverify,
    ...lineage });
  const old = previous ? await store.readArtifact(runId, 'delivery-input.json') : undefined;
  assertManifestTimeoutsMatch(old, input);
  if (previous && input.candidateSha !== undefined) {
    if (resume !== 'StaticGating') throw new Error('A new SHA must enter StaticGating');
    if (!isSha(input.candidateSha)) throw new Error('Submit requires a full candidate SHA');
    if (input.candidateSha === previous.candidateSha) throw new Error('Submit requires a new candidate SHA');
  }
  const redlineResume = previous?.stage === 'PausedRedline' && resume === 'StaticGating' && input.candidateSha === undefined;
  const reuseDraft = Boolean(previous?.worktreePreserved && input.candidateSha === undefined && !revisedDesign);
  let designResume = resume === 'ReadyForDev' || resume === 'Developing'
    ? readDesignResume(await store.readArtifact(runId, 'design-resume.json')) : undefined;
  const persistManifest = async () => {
    await artifact('delivery-input.json', manifest);
    if (input.recipe) await artifact('local-recipe.json', JSON.stringify({ recipe: input.recipe, configHash: input.configHash }));
  };
  if (previous) {
    if (revisedDesign) {
      const prior = parseArtifact<{ base: string; approval: DesignApproval; task: TaskSpec }>(old);
      if (task.task_mode === 'test_only' || prior.task?.task_mode === 'test_only') {
        throw new Error('Verification-only design changed. Start a new QA run with a candidate bound to the revised approval.');
      }
      if (!previous.specRevision || previous.specRevision === approval.specRevision || base !== approval.specRevision) {
        throw new Error('Resume from a design conflict requires a newly approved revision as the base');
      }
      // On replay the manifest may already describe the revised design. Keep the journal
      // tied to the old paused candidate and spec, including its original base.
      if (designResume?.oldCandidateSha !== previous.candidateSha || designResume.oldSpecRevision !== previous.specRevision) {
        const note = await store.readArtifact(runId, 'design-conflict.md');
        const result = note === undefined
          ? parseArtifact<QaResult>(await store.readArtifact(runId, 'result.json')) : undefined;
        const summary = note ?? (result && 'failure_kind' in result && result.failure_kind === 'design_defect' &&
          result.tested_commit === previous.candidateSha && (!previous.requestId || result.request_id === previous.requestId)
          ? result.summary : undefined);
        designResume = {
          oldBaseSha: prior.base && isSha(prior.base) && prior.approval?.specRevision !== approval.specRevision ? prior.base : undefined,
          oldCandidateSha: previous.candidateSha, oldSpecRevision: previous.specRevision, newBaseSha: base,
          conflictSummary: typeof summary === 'string'
            ? safePromptText(summary, environmentSecrets(), DESIGN_CONFLICT_SUMMARY_BYTES) : undefined,
        };
      }
      designResume = { ...designResume, newBaseSha: base, status: undefined };
      if (previous.reverifyFromRunId && (input.reverify || !await readPromotedReverify(repo, store, previous))) {
        throw new Error('[AW_REPAIR_HISTORY] 无法核实原复验返修授权，请核对审批和交接。');
      }
    }
    if (designResume?.newBaseSha !== base) designResume = undefined;
    const unchanged = sameManifest(old, manifest);
    const reviewedUpdate = !unchanged && redlineResume && input.redlineReviewed === true &&
      reviewedManifestChange(old, manifest);
    if (!unchanged && !revisedDesign && !reviewedUpdate) {
      throw new Error('Delivery approval or execution configuration changed');
    }
    if (redlineResume && input.redlineReviewed !== true) {
      throw new Error('Redline recovery requires an explicit human-reviewed resume');
    }
    if (input.candidateSha !== undefined) await assertDescendant(repo, base, input.candidateSha);
    if (!reuseDraft) await recoverOwnedWorktree(repo, runId, previous.candidateSha,
      resume === 'ReadyForDev' && !revisedDesign ? { submittedSha: base }
        : previous.worktreePreserved ? { submittedSha: input.candidateSha } : undefined);
    if (!reuseDraft) delete state.worktreePreserved;
    await recoverOwnedWorktree(repo, qaId, previous.candidateSha);
    if (reviewedUpdate) {
      if (approvalReview && !isDeepStrictEqual(JSON.parse(old!).task.write_paths, task.write_paths)) {
        throw new Error('[AW_QA_REVIEW] 返修期间不得扩大原审批范围。');
      }
      await artifact('delivery-input.json', manifest);
    }
    state.exitCode = 0;
    state.reason = undefined;
    state.pausedFrom = undefined;
    if (revisedDesign && designResume) {
      const { oldSpecRevision, oldCandidateSha, newBaseSha } = designResume;
      const activate = async (charge?: Lease) => {
        // Keep both ends of each handoff and the old local charges in the same
        // checkpoint which resets the counters. Leave the child index intact.
        const { reverifyFromRunId, productFixes, testFixes, selfFixes } = state;
        const prior = { oldSpecRevision, oldCandidateSha, productFixes, testFixes, selfFixes };
        if (charge) {
          const { children, pending } = await repairHistory(store, runId, newBaseSha);
          state.archivedDesigns = [...state.archivedDesigns ?? [], { ...prior, newBaseSha, children, reservations: pending }];
        }
        if (reverifyFromRunId) {
          state.archivedReverify = { ...prior, reverifyFromRunId };
          delete state.reverifyFromRunId;
          delete state.reverifyDepth;
          delete state.reverifyAttempts;
          delete state.promotionReviewId;
        }
        gateBase = base;
        kind = 'development';
        editKind = undefined;
        delete state.activeReviewScope;
        delete state.activeReviewId;
        approvalReview = undefined;
        await artifact('design-resume.json', JSON.stringify(designResume));
        await persistManifest();
        await persistStage('ReadyForDev', { action: 'resume', designApproved: true }, undefined, charge);
      };
      if (input.recipe) await withLease(repo, repairLeaseKey(task.plan_key, oldSpecRevision), activate);
      else await activate();
    } else if (input.candidateSha !== undefined) {
      if (previous.stage === 'PausedRedline') {
        await mark('StaticGating', { action: 'resume', redlineReviewed: true, candidateSha: input.candidateSha });
      } else {
        await mark('StaticGating', { action: 'submit', candidateSha: input.candidateSha });
      }
    } else if (previous.stage !== resume) {
      // An acknowledged QA pause starts a new attempt. A crash in Testing, manual
      // pause, or uncertain remote dispatch must reconcile the original request.
      if (previous.stage === 'Paused' && previous.paused_from_stage === 'Testing' && resume === 'Testing' &&
          previous.pause_reason !== 'manual' && previous.requestId) {
        const saved = await store.readArtifact(runId, 'result.json');
        const seal = await store.readArtifact(runId, 'result-seal.json');
        if (saved && seal) {
          const report = JSON.parse(saved) as QaResult;
          const proof = JSON.parse(seal) as ProofSeal;
          if ((report.status === 'blocked' || report.status === 'inconclusive') &&
              report.request_id === previous.requestId && report.tested_commit === previous.candidateSha &&
              proof.requestId === previous.requestId && proof.digest === digest(saved)) {
            const nextRequestId = randomUUID();
            await artifact(`qa-${digest(previous.requestId)}.json`, JSON.stringify({ report, seal: proof, nextRequestId }, null, 2));
            state.retryFromRequestId = previous.requestId;
            state.requestId = nextRequestId;
            delete state.qa;
          }
        }
      }
      await mark(resume!, { action: 'resume', designApproved: resume === 'ReadyForDev',
        redlineReviewed: input.redlineReviewed === true });
    }
    if (!announced) {
      if (state.stageDeadlineAt !== undefined) {
        delete state.stageDeadlineAt;
        await lease.fenced(() => store.writeState(runId, state));
      }
      actions.onStage?.(state.stage, runId);
      await announceRun();
    }
  }
  if (!previous) {
    await persistManifest();
    if (input.overrideSnapshot) await artifact('override.json', JSON.stringify(input.overrideSnapshot, null, 2) + '\n');
  }
  const pause = async (error: unknown, qa: 'blocked' | 'inconclusive' = 'blocked') => {
    if (error instanceof RepairCheckpointInterrupted || !isPauseSource(state.stage)) throw error;
    state.reason = safeLine(error instanceof Error ? error.message : String(error));
    state.pausedFrom = state.stage;
    state.qa = qa;
    state.exitCode = 1;
    await mark('Paused');
  };

  const start = resume === 'ReadyForDev' ? base : input.reworkStart?.landed ?? input.candidateSha ?? previous?.candidateSha ?? base;
  await assertDescendant(repo, base, start);
  if (!previous && input.recoverUnstarted) await recoverOwnedWorktree(repo, runId, start);
  let inheritedSummary: string | undefined;
  await withWorktree(repo, runId, start, async cwd => {
    const publishFastFix = async () => {
      if (!actions.onRework || !state.requestId || state.reworkPublishedRequestId === state.requestId) return;
      await actions.onRework(context(cwd), state);
      state.reworkPublishedRequestId = state.requestId;
      await lease.fenced(() => store.writeState(runId, state));
    };
    const editContext = async (worktreeWipSummary?: string) => {
      signal?.throwIfAborted();
      const notes = (await store.readInterventions(runId)).filter(note => !state.consumedInterventionIds?.includes(note.id));
      pendingIds = notes.map(note => note.id);
      if (worktreeWipSummary === undefined && state.worktreePreserved) {
        const status = await git(cwd, ['status', '--short']);
        if (status) {
          const diff = await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--stat=4096,4080', 'HEAD']);
          worktreeWipSummary = safePromptText(status + '\n' + diff, environmentSecrets(), 1024);
        }
      }
      return { ...context(cwd), humanInterventions: notes.map(note => promptNote(note.message)), worktreeWipSummary };
    };
    const fix = async (failure: FixKind | 'self_check') => {
      if (!actions.fix) throw new Error('No authorized fix action');
      gateBase = state.candidateSha;
      if (failure !== 'self_check') kind = failure;
      const scope = editScope(input, kind, approvalReview);
      const paths = kind === 'test_defect' ? await testRepairPaths(repo, gateBase, scope, { baseSha: base })
        : (scope.allowed_files ?? scope.write_paths).filter(path => {
          const clean = relativePath(path, true);
          return scope.write_paths.some(rule => under(clean, relativePath(rule, true))) &&
            !scope.forbidden_paths!.some(rule => under(clean, relativePath(rule, true)));
        });
      if (!paths.length) throw new Error(`No authorized paths for ${failure} repair`);
      developer = await actions.fix({
        ...await editContext(), failureKind: failure, approvedReview: approvalReview,
        qaRepairAttempt: failure === 'self_check' ? 0 : state.productFixes + state.testFixes,
      }, failure, paths);
      pendingSha = await headSha(cwd);
      if (pendingSha === gateBase) throw new Error('Fix must produce a new candidate SHA');
    };
    const develop = async () => {
      const ctx = await editContext(inheritedSummary);
      if (designResume) {
        const status = designResume.status ?? 'none';
        ctx.designResume = {
          priorCandidateSha: designResume.oldCandidateSha, priorBaseSha: designResume.oldBaseSha,
          priorSpecRevision: designResume.oldSpecRevision, carriedOver: status === 'applied', status,
          conflictSummary: designResume.conflictSummary,
        };
      }
      developer = await actions.develop(ctx);
      pendingSha = await headSha(cwd);
    };
    if (!previous && input.candidateSha) {
      if (!developer) throw new Error('Manual delivery requires developer runtime/model/host');
      await mark('StaticGating', task.task_mode === 'test_only' && start === base
        ? { action: 'resume' } : { action: 'submit', candidateSha: start });
    } else if (!previous || resume === 'ReadyForDev') {
      if (designResume) {
        const result = designResume.oldBaseSha ? await carryOverDeltaToWorktree(repo, cwd, {
          ...designResume, oldBaseSha: designResume.oldBaseSha, designFile: approval.designRef, signal,
        }) : { status: 'none' as const };
        designResume.status = result.status;
        if (result.status === 'applied') inheritedSummary = safePromptText(result.summary, environmentSecrets(), 2_000);
        await artifact('design-resume.json', JSON.stringify(designResume));
        state.worktreePreserved = true;
      }
      state.candidateSha = start;
      gateBase = base;
      kind = 'development';
      editKind = undefined;
      await mark('Developing');
      await develop();
    } else if (resume === 'Developing') {
      if (editKind === 'self_check') await fix(editKind);
      else await develop();
    } else if (resume === 'FixingProduct' || resume === 'FixingTest') {
      if (resume === 'FixingProduct' && await readFastFix(store, state)) await publishFastFix();
      await fix(resume === 'FixingProduct' ? 'product_defect' : 'test_defect');
    }

    let startingStage = resume;
    for (;;) {
      const continueAt = startingStage;
      startingStage = undefined;
      const resumingQa = continueAt === 'Testing' || continueAt === 'ReadyForTest';
      if (!resumingQa && continueAt !== 'SelfChecking') {
        if (state.history.at(-1) !== 'StaticGating' || pendingSha) await mark('StaticGating', { candidateSha: pendingSha });
        pendingSha = undefined;
        if (designResume) {
          designResume = undefined;
          inheritedSummary = undefined;
          await artifact('design-resume.json', '{}');
        }
        signal?.throwIfAborted();
        try {
          await Promise.all([assertCleanCandidate(cwd, state.candidateSha),
            assertDescendant(repo, gateBase, state.candidateSha), assertDesignUnchanged(repo, base, state.candidateSha, approval.designRef)]);
          const justification = task.test_diff_justification ?
            { ...task.test_diff_justification, approved: approval } : undefined;
          const scope = editScope(input, kind, approvalReview);
          let delta = await checkStaticDelta(repo, gateBase, state.candidateSha, scope, justification);
          // A cumulative diff alone can hide removal of tests introduced by the child.
          if (!delta.exitCode && state.reworkLanding && gateBase === base) {
            await assertDescendant(repo, state.reworkLanding, state.candidateSha);
            delta = await checkStaticDelta(repo, state.reworkLanding, state.candidateSha, scope, justification);
          }
          if (delta.exitCode === 2) {
            state.exitCode = 2;
            state.reason = delta.reasons.join('; ');
            await mark('PausedRedline');
            break;
          }
          if (delta.exitCode) throw new Error(delta.reasons.join('; '));
        } catch (error) { await pause(error); break; }
      }

      const keepRequest = resumingQa || continueAt === 'SelfChecking';
      if (!keepRequest) {
        delete state.retryFromRequestId;
        delete state.qa;
        state.requestId = state.history.includes('SelfChecking') ? randomUUID() : input.requestId ?? randomUUID();
      }
      if (!state.requestId) throw new Error('Missing persisted TestRequest');
      if (!resumingQa) {
        if (state.stage !== 'SelfChecking') await mark('SelfChecking');
        if (!input.reverify || input.repairHosts?.length) {
          const clientId = deliveryClientId(state.requestId, 'SelfChecking', input.selfCheckCommand);
          try {
            const ctx = context(cwd);
            const check = await (async () => {
              let failed = false;
              try {
                await actions.prepareEnvironment?.(ctx);
                const result = await actions.check(ctx, input.selfCheckCommand, clientId);
                if (result.exitCode === 0) await checkDeliveryIdentity(ctx, input.devExpectedBuildId ?? expectedBuildId, actions);
                return result;
              } catch (error) {
                failed = true;
                throw error;
              } finally {
                try { await actions.teardownEnvironment?.(ctx); }
                catch (error) { if (!failed) throw error; }
              }
            })();
            if (check.exitCode === 1) {
              evidenceReceiptGate(check, { candidateSha: state.candidateSha, clientRequestId: clientId });
              const evidence_ref = `self-${clientId}.json`;
              await artifact(evidence_ref, JSON.stringify(redactEvidence({ ...check, stdout: receiptOutput(check), evidence_ref, producer: 'dev_self_check',
                command_id: input.selfCheckCommand, request_id: state.requestId, exit_code: check.exitCode }), null, 2));
              const prior = input.lineageFixes ?? { productFixes: 0, testFixes: 0, selfFixes: 0 };
              const usedSelf = prior.selfFixes + state.selfFixes;
              const usedTotal = prior.productFixes + prior.testFixes + prior.selfFixes +
                state.productFixes + state.testFixes + state.selfFixes;
              if (usedSelf < 1 && usedTotal < 3 && actions.fix) {
                await mark('Developing');
                if (state.stage === 'Developing') {
                  await fix('self_check');
                  continue;
                }
              }
              if (state.stage === 'Paused') break;
              throw new Error(`Self-check ${input.selfCheckCommand} failed (exit 1): ${check.stderr || check.stdout || evidence_ref}`);
            }
            selfCheckGate(check, { candidateSha: state.candidateSha, clientRequestId: clientId });
          } catch (error) { await pause(error); break; }
        }

        const handoff = {
          ...developer, request_id: state.requestId, commit_sha: state.candidateSha,
          spec_revision: approval.specRevision, plan_key: task.plan_key, build_id: expectedBuildId,
        };
        handoffGate(handoff, { requestId: state.requestId, candidateSha: state.candidateSha,
          specRevision: approval.specRevision, planKey: task.plan_key, expectedBuildId });
        await artifact('handoff.json', JSON.stringify(handoff, null, 2));
        try {
          await actions.afterSelfCheck?.({ ...context(cwd), developer, round: state.productFixes + state.testFixes + 1 });
        } catch (error) { await pause(error); break; }
        delete state.activeReviewScope;
        delete state.activeReviewId;
        approvalReview = undefined;
        await mark('ReadyForTest');
      }
      const checks = await candidateChecks(input, base, state);
      const priorSelection = parseArtifact<{ candidate?: string; checks?: string[] }>(
        await store.readArtifact(runId, 'check-selection.json').catch(() => undefined),
      );
      const recordedChecks = priorSelection.candidate === state.candidateSha && Array.isArray(priorSelection.checks)
        ? [...new Set([...priorSelection.checks.filter((c): c is string => typeof c === 'string'), ...checks.fixedCheckCommands])]
        : checks.fixedCheckCommands;
      await artifact('check-selection.json', JSON.stringify({
        candidate: state.candidateSha, ...(checks.selection ?? {}), checks: recordedChecks,
      }));
      if (state.stage === 'ReadyForTest' && !checks.fixedCheckCommands.length) await mark('Testing');
      const handoffBody = await store.readArtifact(runId, 'handoff.json');
      if (!handoffBody) throw new Error('Missing persisted handoff');
      const handoff = JSON.parse(handoffBody) as AgentIdentity & { request_id: string };
      const renewing = state.retryFromRequestId && handoff.request_id === state.retryFromRequestId;
      handoffGate(handoff, { requestId: renewing ? handoff.request_id : state.requestId, candidateSha: state.candidateSha,
        specRevision: approval.specRevision, planKey: task.plan_key, expectedBuildId });
      if (renewing) {
        handoff.request_id = state.requestId;
        await artifact('handoff.json', JSON.stringify(handoff, null, 2));
      }
      const fastFix = await withWorktree(repo, qaId, state.candidateSha, async qaCwd => {
        const ctx = context(qaCwd);
        const proofs = new Map<string, IssuedProof>();
        const executeProof = async <P extends EvidenceProducer>(command: string, producer: P): Promise<EvidenceReceipt<P>> => {
          const stage = producer === 'ci_fixed' ? 'ReadyForTest' : 'Testing';
          const checkContext: DeliveryContext = { ...ctx, stage };
          await checkDeliveryIdentity(checkContext, expectedBuildId, actions);
          const receiptId = deliveryClientId(ctx.requestId, stage, command);
          const report = await actions.check(checkContext, command, receiptId);
          const exitCode = evidenceReceiptGate(report, { candidateSha: ctx.candidateSha, clientRequestId: receiptId });
          await checkDeliveryIdentity(checkContext, expectedBuildId, actions);
          const evidence_ref = `${producer === 'ci_fixed' ? 'fixed' : 'supplement'}-${receiptId}.json`;
          const proof = { evidence_ref, producer, exit_code: exitCode, command_id: command,
            ...(report.jobId && { jobId: report.jobId }) };
          await artifact(evidence_ref, JSON.stringify(redactEvidence({ ...report, stdout: receiptOutput(report), ...proof, request_id: ctx.requestId }), null, 2));
          return proof;
        };
        const register = <P extends EvidenceProducer>(proof: EvidenceReceipt<P>) => {
          proofs.set(proof.evidence_ref, { producer: proof.producer, exitCode: proof.exit_code,
            ...(proof.jobId && { commandId: proof.command_id, jobId: proof.jobId }) });
          return proof;
        };
        const issued = new Map<string, Promise<Supplement>>();
        const supplement = (command: string, sha: string) => {
          if (sha !== ctx.candidateSha || !checks.supplementCommands.includes(command)) {
            throw new Error('Supplement requires an allowlisted command and the same candidate SHA');
          }
          const pending = issued.get(command) ?? executeProof(command, 'qa_supplement').then(register);
          issued.set(command, pending);
          return pending;
        };
        let raw: unknown;
        let recovered: ProofSeal | undefined;
        let failedChecks: FastFixReceipt['failed_checks'] = [];
        try {
          try {
            await actions.prepareEnvironment?.(ctx);
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
            const saved = continueAt === 'Testing' ? await store.readArtifact(runId, 'result.json') : undefined;
            const seal = saved ? await store.readArtifact(runId, 'result-seal.json') : undefined;
            if (saved && seal) {
              const proof = JSON.parse(seal) as ProofSeal;
              if (proof.requestId === ctx.requestId && proof.digest === digest(saved)) {
                raw = JSON.parse(saved);
                recovered = proof;
              }
            }
            if (!recovered) {
              actions.beforeQa?.(handoff);
              const fixedEvidence: EvidenceReceipt<'ci_fixed'>[] = [];
              const parallel = new Set(actions.parallelChecks);
              const commands = checks.fixedCheckCommands;
              for (let i = 0; i < commands.length;) {
                signal?.throwIfAborted();
                const group = [commands[i++]!];
                if (i < commands.length && parallel.has(group[0]!) && parallel.has(commands[i]!)) group.push(commands[i++]!);
                // Drain the whole pair before teardown, then preserve the declared receipt order.
                const results = await Promise.allSettled(group.map(id => executeProof(id, 'ci_fixed')));
                for (const result of results) {
                  if (result.status === 'rejected') throw result.reason;
                  fixedEvidence.push(register(result.value));
                }
              }
              if (state.stage === 'ReadyForTest' && fastFixEnabled) {
                failedChecks = fixedEvidence.flatMap(proof => proof.exit_code === 0 ? [] : [{
                  command_id: proof.command_id!, exit_code: proof.exit_code, evidence_ref: proof.evidence_ref,
                }]);
              }
              if (!failedChecks.length) {
                if (state.stage === 'ReadyForTest') {
                  // A crash after recording a failed round can leave its artifact at this same request.
                  if (continueAt === 'ReadyForTest' && await readFastFix(store, state)) await artifact('fast-fix.json', '{}');
                  await mark('Testing');
                }
                raw = await actions.test({ ...context(qaCwd), selection: checks.selection, buildId: expectedBuildId, sessionId: randomUUID(),
                  evidenceRoot, handoff, fixedEvidence, supplement, supplementCommands: checks.supplementCommands });
              }
            }
            await checkDeliveryIdentity(ctx, expectedBuildId, actions);
          } finally { await actions.teardownEnvironment?.(ctx); }
        } catch (error) {
          await pause(error);
          return;
        }
        if (failedChecks.length) {
          const receipt: FastFixReceipt = {
            request_id: ctx.requestId, candidate_sha: ctx.candidateSha, failed_checks: failedChecks,
            summary: safeLine(`必检失败：${failedChecks.map(check => `${check.command_id} (exit ${check.exit_code})`).join(', ')}`),
          };
          await artifact('fast-fix.json', JSON.stringify(redactEvidence(receipt), null, 2));
          return receipt;
        }
        try {
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            const expected = { request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: expectedBuildId };
            const actual = raw as Record<string, unknown>;
            const display = (value: unknown) => safeLine(typeof value === 'string' ? value : String(JSON.stringify(value))).slice(0, 140);
            const mismatches = Object.entries(expected).flatMap(([field, value]) => actual[field] === value ? []
              : [`${field} (expected ${display(value)}, got ${display(actual[field])})`]);
            if (mismatches.length) throw new Error(`QA report identity drift: ${mismatches.join('; ')}`);
          }
          validateContract('result', raw);
          const result = raw as QaResult;
          const body = JSON.stringify(result, null, 2);
          if (JSON.stringify(redactEvidence(result), null, 2) !== body) throw new Error('QA result contains sensitive data');
          const seal = recovered ?? { digest: digest(body), requestId: ctx.requestId, proofs: Object.fromEntries(proofs) };
          if (result.status === 'passed') {
            const receipts = await verifiedProofs(ctx, store, checks, seal, actions.expectedRefSha, expectedBuildId);
            const acCmds = new Map((task.acceptance ?? []).filter(ac => ac.command).map(ac => [ac.id, ac.command!]));
            await assertPassingDeliveryEvidence(result, { candidateSha: ctx.candidateSha, expectedBuildId,
              requiredAcceptanceIds: required, evidenceRoot, requestId: ctx.requestId }, receipts, acCmds, checks.fixedCheckCommands);
          }
          if (!recovered) {
            await artifact('result-seal.json', JSON.stringify(seal));
            await artifact('result.json', body);
            if (actions.afterReport) {
              try { await actions.afterReport(state); }
              catch (error) { throw new ReportInterrupted('Interrupted after durable QA report', { cause: error }); }
            }
          }
          if (result.status === 'blocked' || result.status === 'inconclusive') {
            const reason = result.summary || result.status;
            await pause(result.failure_kind === 'quota'
              ? `额度不足，可等额度恢复后 resume，或在新运行用 --override 指定可用模型。 ${reason}`
              : reason, result.status);
          } else if (result.status === 'passed') {
            state.qa = 'passed';
            // A crash between local PASS and the first GitLab request must
            // leave enough information to finish publication without new QA.
            if (input.recipe && 'gitlabIssue' in input.recipe && input.recipe.gitlabIssue) {
              await artifact(publicationFile, publicationKey(state, JSON.stringify(seal)));
            }
            await mark('AwaitingMerge', { passedQaSha: ctx.candidateSha });
          } else {
            state.qa = result.failure_kind;
            if (result.failure_kind === 'design_defect') {
              await artifact('design-conflict.md', designConflict(approval.designRef, result.summary ?? ''));
              state.exitCode = 1;
              await mark('PausedDesign');
            }
          }
        } catch (error) {
          if (error instanceof ReportInterrupted) throw error;
          await pause(error, 'inconclusive');
        }
      });
      if (fastFix) {
        state.qa = 'product_defect';
        await mark('FixingProduct');
        if (state.stage === 'Paused') {
          state.exitCode = 1;
          state.reason = safeLine(`Repair budget exhausted after fixed checks failed: ${fastFix.failed_checks.map(check => check.command_id).join(', ')}`);
          await lease.fenced(() => store.writeState(runId, state));
          break;
        }
        await publishFastFix();
        try { await fix('product_defect'); } catch (error) { await pause(error); break; }
        continue;
      }
      if (state.stage === 'AwaitingMerge') {
        const liveHead = await actions.mergeHead(state.candidateSha, runId);
        if (mergeHeadGate(liveHead, state.passedQaSha!).status === 'stale') {
          gateBase = base;
          kind = 'manual';
          state.exitCode = 1;
          await mark('StaticGating', { action: 'stale', mrHeadSha: liveHead });
        }
        break;
      }
      if (state.stage !== 'Testing') break;
      const failure = state.qa;
      if (failure !== 'product_defect' && failure !== 'test_defect') { await pause('No fix route'); break; }
      const count = failure === 'product_defect' ? 'productFixes' : 'testFixes';
      const prior = input.recipe && (actions.fix || input.canReviewReverifyDefect)
        ? (await repairHistory(store, runId)).lineageFixes
        : input.lineageFixes ?? { productFixes: 0, testFixes: 0, selfFixes: 0 };
      const usedKind = prior[count] + state[count];
      const usedTotal = prior.productFixes + prior.testFixes + prior.selfFixes +
        state.productFixes + state.testFixes + state.selfFixes;
      if (usedKind >= 2 || usedTotal >= 3) {
        await pause('Repair budget exhausted'); break;
      }
      if (!actions.fix && !(input.reviewQaFindings && input.canReviewReverifyDefect)) {
        await pause('Repair budget exhausted or no authorized fix'); break;
      }
      if (input.reviewQaFindings) {
        const raw = await store.readArtifact(runId, 'result.json');
        const seal = await store.readArtifact(runId, 'result-seal.json');
        if (!raw || !seal) throw new Error('[AW_QA_REVIEW] Missing QA report');
        state.reviewPending = { report: digest(JSON.stringify([raw, seal])) };
        if (input.recipe && 'gitlabIssue' in input.recipe && input.recipe.gitlabIssue) {
          await artifact(publicationFile, publicationKey(state, seal));
        }
        state.reason = '[AW_QA_REVIEW] 总控先核实问题和修复必要性。review-qa --run ' + runId;
        state.pausedFrom = 'Testing';
        state.exitCode = 1;
        await mark('Paused');
        break;
      }
      await mark(failure === 'product_defect' ? 'FixingProduct' : 'FixingTest');
      if (state.pause_reason === 'budget') break;
      await actions.onRework?.(context(cwd), state);
      try { await fix(failure); } catch (error) { await pause(error); break; }
    }
  }, { reuseExisting: reuseDraft, preserveOnExit: () => {
    if (signal?.reason instanceof ManualPause && isEditableStage(state.stage)) { preserve(); return true; }
    return Boolean(state.worktreePreserved && !signal?.aborted);
  } }).catch(async error => {
    if (!state.history.length || signal?.aborted || error instanceof ReportInterrupted) throw error;
    await pause(error);
  });
  await artifact('run-summary.md', [
    `# Delivery ${runId}`, `- Stage: ${state.stage}`, `- Candidate: ${state.candidateSha}`,
    await runSnapshot(store, state, task.plan_key),
    `- Design revision: ${approval.specRevision}`, `- QA: ${state.qa ?? 'not run'}`,
    `- Request: ${state.requestId ?? 'not created'}`, `- Exit: ${state.exitCode}`,
    `- Developer: ${safeLine(JSON.stringify(developer ?? {}))}`,
    `- Checks: ${input.selfCheckCommand}; QA supplements: ${input.supplementCommands.join(', ')}`,
    `- Repairs: product ${state.productFixes}; test ${state.testFixes}; self ${state.selfFixes}`,
    ...sessionSummary(state),
    `- Path: ${state.history.join(' → ')}`, `- Reason: ${state.reason ?? 'none'}`, '',
  ].join('\n'));
  return state;
}
