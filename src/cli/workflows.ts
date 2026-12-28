import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { AgentUsage, TranscriptEntry } from '../adapters/interface.js';
import { optionError, runtimeAdvice, type RuntimeFailure } from '../adapters/options.js';
import { createAgentAdapter } from '../adapters/index.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { assertAgentHost, hasTaskEffort, loadConfig, loadOptionalApproveConfig, loadTaskBackendConfig, loadTriggerActors, quotaAdvice, readData, type AgentConfig } from '../config/loader.js';
import { clearTaskOverrides } from '../config/overrides.js';
import { probeQa } from './probe-qa.js';
import { runDesign } from '../engine/runner-design.js';
import { pendingPublication, publicationFile, publicationKey } from '../engine/publication.js';
import { verifyQaPublicationTicket, type PublicationRetry } from './qa-publication.js';
import { createIntent, firstHotfixMr, bindHotfix, checkHotfixMr, checkHotfixPublication, checkProduction, checkProductionTargets } from './production.js';
import { validateContract } from '../contracts/validator.js';
import { quickDecision } from '../engine/quick-fix.js';
import { routeTest, loadEvidence, type EvidenceRef } from '../engine/router.js';
import { assembleStageContext, safePromptText } from '../engine/prompt-builder.js';
import { prepareQaBaselineBundle, type QaBaselineMetadata } from '../engine/qa-baseline.js';
import { deliveryClientId, developmentSnapshot, readFastFix, runDelivery, runSnapshot, verifySealedPass, type DeliveryActions, type DeliveryContext, type DeliveryInput, type DeliveryState, type SealedPassCheck } from '../engine/runner-delivery.js';
import { createProgressReporter } from '../engine/run-observability.js';
import { cancelRemoteIntent, runRemoteIntent, type RemoteIntentRequest, type RemoteIntentTransport, type TestRequest } from '../engine/dispatcher.js';
import { withLease } from '../engine/lease.js';
import { FileStateStore, transcriptSink } from '../engine/store.js';
import { designGate, evidenceReceiptGate } from '../engine/gates.js';
import { assertKnownTargetCommand, formatDiagnostic, validateRecipeTargetCommands, validateRecipeTaskCoverage, validateTaskAcceptanceChecks } from '../engine/recipe-checks.js';
import { GitLabCIExecutor, screenshotLink } from '../executors/gitlab-ci.js';
import type { ExecutionRequest, ExecutionResult, ExecutionTarget, RemoteStatus } from '../executors/interface.js';
import { GitLabTaskBackend, defaultHostLabel, publicText, type GitLabRouting } from '../integrations/gitlab.js';
import { SSHExecutor } from '../executors/ssh.js';
import { LocalExecutor } from '../executors/local.js';
import { currentBranch, git, gitDiffEntries, gitNetwork, headSha, isSha, pushCandidateBranch, resolveCommit } from '../integrations/git.js';
import { clearOrcaDraft, OrcaBridge, parseJsonOutput, type OrcaDraft } from '../integrations/orca.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec } from '../integrations/task-backend.js';
import { assertWorktreeCapability } from '../integrations/worktree.js';

import {
  businessHandoff, fixReason, formatAuditNotes, formatBusinessHandoff,
  formatCommandSpec, formatExecutionTopology, formatTopologySummary,
  modelProse, parseTapSummary, qaNoteDetail, reportTable,
} from './report-format.js';

export { formatBusinessHandoff, formatExecutionTopology, formatTopologySummary };

export interface DeliveryRecipe { planKey: string; gitlabIssue?: string | null; developProfile: string; testProfile: string; fixProfile?: string;
  baseSha?: string; baseBranch?: string; finalTargetBranch?: string; targetBranch?: string; workBranch?: string; candidateSha?: string; mrIid?: number;
  developer?: DeliveryInput['developer']; mergeRef?: string; selfCheckCommand: string; supplementCommands: string[];
  fixedCheckCommands?: string[]; allowedFiles?: string[]; verificationOnly?: boolean; reverify?: boolean;
  repairHosts?: string[]; reworkOrigin?: string; premergeReason?: string; forceStandard?: boolean; }

const tokenFields = ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const;
type TokenTotals = Pick<AgentUsage, typeof tokenFields[number]>;
type StageTelemetry = Partial<TokenTotals> & { requestedEffort?: string | null; usageSource?: AgentUsage['source']; observedModel?: string | null; stage: 'develop' | 'fix' | 'test'; runtime: string; model: string; host: string; durationMs: number; surface: 'orca-chat' | 'headless'; sessionId?: string };
type CheckTelemetry = { commandId: string; commandLine: string; stage: string; exitCode: number | null; durationMs: number; tapSummary?: string; evidenceRef?: string };
type RunTelemetry = { stages: StageTelemetry[]; checks: CheckTelemetry[]; totals?: TokenTotals };

export const DEFAULT_STAGE_TIMEOUT_MS = 3_600_000;
export const DEFAULT_CHECK_TIMEOUT_MS = 300_000;
export const MAX_QA_SUPPLEMENT_ROUNDS = 3;
const MAX_STAGE_ENVELOPE_BYTES = 64 * 1024;
const QA_BASELINE_GUIDANCE = ' (inspect context_pack.candidate_audit.baseline_bundle full_diff_path, changed_files_path, and baseline_root/<path> snapshots when present, and cross-check static_test_gate)';

function resolveTimeoutMs(
  envName: string, configured: number | undefined, fallback: number, min: number, max: number,
): number {
  const rawEnv = process.env[envName];
  if (rawEnv !== undefined && rawEnv.trim() !== '') {
    const parsed = Number(rawEnv);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`Invalid ${envName}: expected integer between ${min} and ${max}`);
    }
    return parsed;
  }
  return configured ?? fallback;
}

export function resolveEffectiveTimeouts(config: Pick<AgentConfig, 'check_timeout_ms' | 'stage_timeout_ms'>) {
  return {
    checkTimeoutMs: resolveTimeoutMs(
      'AGENT_WORKFLOW_CHECK_TIMEOUT_MS', config.check_timeout_ms, DEFAULT_CHECK_TIMEOUT_MS, 5_000, 1_800_000,
    ),
    stageTimeoutMs: resolveTimeoutMs(
      'AGENT_WORKFLOW_STAGE_TIMEOUT_MS', config.stage_timeout_ms, DEFAULT_STAGE_TIMEOUT_MS, 10_000, 7_200_000,
    ),
  };
}

const readJsonArtifact = async <T>(store: FileStateStore, runId: string, name: string): Promise<T | null> => {
  try { return JSON.parse(await store.readArtifact(runId, name) ?? 'null') as T | null; } catch { return null; }
};

function hammingDistance(a: string, b: string): number {
  let distance = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) distance++;
  return distance;
}

function boundedEditDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let minimum = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = Math.min(current[j - 1]! + 1, previous[j]! + 1, previous[j - 1]! + Number(a[i - 1] !== b[j - 1]));
      current.push(cost);
      minimum = Math.min(minimum, cost);
    }
    if (minimum > max) return max + 1;
    previous = current;
  }
  return Math.min(previous[b.length]!, max + 1);
}

type QaReportIdentity = {
  requestId: string; candidateSha: string; baseSha: string; buildId: string;
  context?: { route: ReturnType<typeof routeTest>; session_id: string };
  receipts: readonly { evidence_ref: string; producer: string; exit_code: number; command_id?: string }[];
  acceptance?: TaskSpec['acceptance'];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// A static review may block a passing command. Never invent a receipt, change
// a verdict, repair an identity at the same time, or infer that a supplement ran.
function separateReviewFinding(body: Record<string, unknown>, expected: QaReportIdentity) {
  if (body.status !== 'failed' || (body.failure_kind !== 'product_defect' && body.failure_kind !== 'test_defect') ||
      typeof body.summary !== 'string' || !body.summary.trim() || body.request_id !== expected.requestId ||
      body.tested_commit !== expected.candidateSha || !Array.isArray(body.acceptance) || !expected.acceptance?.length ||
      expected.receipts.some(r => r.producer !== 'ci_fixed' || r.exit_code !== 0)) return;
  const remaining = new Map(expected.acceptance.map(ac => [ac.id, ac]));
  const acceptance = [], notes: string[] = [];
  for (const item of body.acceptance) {
    if (!isPlainObject(item) || typeof item.acceptance_id !== 'string') return;
    const ac = remaining.get(item.acceptance_id);
    if (!ac) return;
    remaining.delete(ac.id);
    const receipts = expected.receipts.filter(r => !ac.command || r.command_id === ac.command);
    if (item.executed === true && item.status === 'failed' && item.producer === 'qa_supplement' &&
        item.evidence_ref === null && ac.command && receipts.length === 1) {
      acceptance.push({ ...item, executed: false, status: 'not_run' });
      notes.push('QA review blocker retained (' + ac.id + '): failed qa_supplement had no issued receipt; recorded as not_run.');
    } else {
      if (item.executed !== true || item.status !== 'passed' ||
          !receipts.some(r => item.evidence_ref === r.evidence_ref && item.producer === r.producer)) return;
      acceptance.push(item);
    }
  }
  if (!notes.length || [...remaining.values()].some(ac => ac.required)) return;
  const report = { ...body, acceptance };
  try { validateContract('result', report); } catch { return; }
  return { body: report, notes };
}

export function normalizeQaReportIdentity(body: unknown, expected: QaReportIdentity): { body: unknown; notes: string[] } {
  const notes: string[] = [];
  if (!isPlainObject(body) || typeof body.status !== 'string' || Array.isArray(body.supplement_commands) ||
      body.build_id !== expected.buildId) return { body, notes };

  const finding = separateReviewFinding(body, expected);
  if (finding) return finding;
  const report = { ...body };
  const tested = body.tested_commit;
  const { baseSha, candidateSha, requestId } = expected;
  // An exact echo of input metadata is not evidence. Never combine this path with typo repair.
  const echoed = (['route', 'session_id'] as const).filter(key => Object.hasOwn(body, key));
  if (echoed.length) {
    if (!expected.context || body.request_id !== requestId || tested !== candidateSha ||
        !echoed.every(key => isDeepStrictEqual(body[key], expected.context![key]))) return { body, notes };
    for (const key of echoed) delete report[key];
    notes.push('QA input echo removed: ' + echoed.join(', '));
    return { body: report, notes };
  }
  if (typeof tested === 'string' && tested !== candidateSha && isSha(candidateSha) &&
      (baseSha === candidateSha || (!baseSha.startsWith(tested) && boundedEditDistance(tested, baseSha) > 2)) &&
      ((tested.length >= 7 && candidateSha.startsWith(tested)) ||
        (tested.length === 40 && isSha(tested) && hammingDistance(tested, candidateSha) <= 2) ||
        (tested.length !== 40 && /^[0-9a-f]{38,42}$/.test(tested) && boundedEditDistance(tested, candidateSha) <= 2))) {
    report.tested_commit = candidateSha;
  }
  const actualRequest = body.request_id;
  if (typeof actualRequest === 'string' && actualRequest !== requestId && requestId.length >= 16 && actualRequest.length >= 16 &&
      report.tested_commit === candidateSha && boundedEditDistance(actualRequest, requestId) <= 2) {
    report.request_id = requestId;
    notes.push(`QA request_id normalized: ${actualRequest} -> ${requestId}`);
  }
  if (report.request_id !== requestId) return { body, notes };
  if (tested !== report.tested_commit) notes.push(`QA tested_commit normalized: ${tested} -> ${candidateSha}`);

  if (report.tested_commit === candidateSha && Array.isArray(body.acceptance)) {
    const exactNames = new Set(expected.receipts.map(receipt => receipt.evidence_ref));
    const commands = new Map(expected.acceptance?.map(ac => [ac.id, ac.command]));
    report.acceptance = body.acceptance.map((item: unknown) => {
      if (!isPlainObject(item) || item.executed !== true || typeof item.producer !== 'string' ||
          typeof item.acceptance_id !== 'string') return item;
      const ref = item.evidence_ref;
      if (typeof ref !== 'string' || exactNames.has(ref) || !/^(?:fixed|supplement)-client-[0-9a-f]{28,36}\.json$/.test(ref)) return item;
      const command = commands.get(item.acceptance_id);
      const matches = expected.receipts.filter(receipt => receipt.exit_code === 0 && receipt.producer === item.producer &&
        (command === undefined || receipt.command_id === command) && boundedEditDistance(ref, receipt.evidence_ref) <= 2);
      if (matches.length !== 1) return item;
      const { evidence_ref } = matches[0]!;
      notes.push(`QA evidence_ref normalized (${item.acceptance_id}): ${ref} -> ${evidence_ref}`);
      return { ...item, evidence_ref };
    });
  }
  return { body: notes.length ? report : body, notes };
}

async function restoreOrcaDraft(cwd: string, store: FileStateStore, runId: string, candidateSha: string): Promise<string | undefined> {
  const draft = await readJsonArtifact<OrcaDraft>(store, runId, 'orca-draft.json');
  if (draft?.baseSha !== candidateSha || !isSha(draft.treeSha) ||
      (await git(cwd, ['cat-file', '-t', draft.treeSha]).catch(() => '')).trim() !== 'tree') return undefined;
  await git(cwd, ['reset', '--hard', candidateSha]);
  await git(cwd, ['clean', '-fd']);
  await git(cwd, ['read-tree', '--reset', '-u', draft.treeSha]);
  await git(cwd, ['reset']);
  const status = await git(cwd, ['status', '--short']);
  const diff = await git(cwd, ['diff', '--stat=4096,4080', 'HEAD']);
  return safePromptText(`${status} ${diff}`.replace(/[\r\n]+/g, ' ').trim(), environmentSecrets(), 1024);
}
const telemetryQueue = new Map<string, Promise<void>>();
async function recordTelemetry(store: FileStateStore, runId: string, mutate: (data: RunTelemetry) => void): Promise<void> {
  const next = (telemetryQueue.get(runId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const data = (await readJsonArtifact<RunTelemetry>(store, runId, 'telemetry.json')) ?? { stages: [], checks: [] };
    mutate(data);
    const sum = (field: typeof tokenFields[number]) => {
      const counts = data.stages.flatMap(stage => {
        const value = stage[field];
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? [value] : [];
      });
      const total = counts.reduce((acc, count) => acc + count, 0);
      return counts.length && Number.isSafeInteger(total) ? total : null;
    };
    data.totals = { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedInputTokens: sum('cachedInputTokens') };
    await store.writeArtifact(runId, 'telemetry.json', JSON.stringify(data, null, 2));
  });
  telemetryQueue.set(runId, next);
  try { await next; } finally { if (telemetryQueue.get(runId) === next) telemetryQueue.delete(runId); }
}
export const taskBackend = (
  repo: string, config: Pick<AgentConfig, 'gitlab'> & Partial<Pick<AgentConfig, 'allowed_trigger_users' | 'delivery_policy'>>,
) => config.gitlab ? new GitLabTaskBackend(repo, config.gitlab, config.allowed_trigger_users, config.delivery_policy) : new LocalTaskBackend(repo);
const createExecutor = (t: ExecutionTarget) => t.kind === 'local' ? new LocalExecutor(t)
  : t.kind === 'ssh' ? new SSHExecutor(t) : t.kind === 'gitlab-ci' ? new GitLabCIExecutor(t)
  : (() => { throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment'); })();
type DeliveryEntry = { id?: string; task: TaskSpec; stage?: string; routing?: GitLabRouting };

function handoffRecipe(entry: DeliveryEntry, commit?: string, retest = false): Partial<DeliveryRecipe> {
  const { task, routing } = entry;
  const testOnly = task.task_mode === 'test_only', ready = retest || entry.stage === 'stage:ready-test';
  const candidate = routing?.candidate_sha ?? (testOnly ? commit : undefined);
  if ((testOnly || ready) && (!candidate || !isSha(candidate) || (commit && commit !== candidate))) {
    throw new Error(`${testOnly ? 'test_only' : 'ready-test'} task ${task.plan_key} requires a matching candidate_sha${testOnly ? ' or --commit' : ''}`);
  }
  const model = routing?.last_dev_model?.trim(), host = routing?.last_dev_host?.trim();
  const colon = model?.indexOf(':') ?? -1;
  if (ready && !testOnly && (!routing?.mr_iid || !model || !host || colon === 0 || colon === model.length - 1)) {
    throw new Error('ready-test requires mr_iid, last_dev_model and last_dev_host');
  }
  return {
    ...(routing?.base_branch ? { baseBranch: routing.base_branch } : {}),
    ...(routing?.target_branch ? { targetBranch: routing.target_branch } : {}),
    ...(routing?.final_target_branch ? { finalTargetBranch: routing.final_target_branch } : {}),
    ...(routing?.work_branch ? { workBranch: routing.work_branch } : {}),
    ...(routing?.mr_iid ? { mrIid: routing.mr_iid } : {}),
    ...(testOnly || ready ? { verificationOnly: true, candidateSha: candidate, ...(routing?.base_sha ? { baseSha: routing.base_sha } : {}) } : {}),
    ...(testOnly || model || host ? { developer: {
      actual_runtime: colon > 0 ? model!.slice(0, colon) : 'manual',
      actual_model: colon > 0 ? model!.slice(colon + 1) : model || 'external',
      actual_host: host || 'external',
    } } : {}),
  };
}

export function deriveDeliveryRecipe(
  config: AgentConfig, planKey: string, entry?: DeliveryEntry, commit?: string, options?: { skipSelfCheck?: boolean },
): DeliveryRecipe {
  const developProfile = Object.hasOwn(config.profiles, 'dev') ? 'dev' : config.default_profile;
  const testProfile = Object.hasOwn(config.profiles, 'qa') ? 'qa' : config.default_profile;
  const fixProfile = Object.hasOwn(config.profiles, 'fix') ? 'fix'
    : config.auto_fix !== false && Object.hasOwn(config.profiles, 'dev') ? 'dev' : undefined;
  const devTarget = config.execution_targets[config.profiles[developProfile]!.execution_target]!;
  const qaTarget = config.execution_targets[config.profiles[testProfile]!.execution_target]!;
  if (entry) validateTaskAcceptanceChecks(entry.task, qaTarget);
  const acceptance = entry?.task.acceptance ?? [];
  const optional = new Set(acceptance.filter(ac => !ac.required).map(ac => ac.command));
  for (const ac of acceptance) if (ac.required) optional.delete(ac.command);
  const devIds = devTarget.kind === 'local' ? Object.keys(devTarget.commands).filter(id => id !== 'preflight' && !optional.has(id)) : [];
  let selfCheckCommand = 'self-check';
  if (devTarget.kind === 'local') {
    selfCheckCommand = ['self-check', 'self_check', 'unit', 'test'].find(id => devIds.includes(id)) ?? devIds[0] ?? selfCheckCommand;
  } else if (devTarget.kind === 'gitlab-ci' || devTarget.kind === 'ssh') {
    const known = devTarget.known_commands;
    selfCheckCommand = ['self-check', 'ci-verify'].find(id => known?.includes(id)) ?? known?.[0] ??
      (devTarget.kind === 'gitlab-ci' ? 'ci-verify' : 'self-check');
  }
  let fixedCheckCommands: string[] = [], supplementCommands: string[] = [];
  if (qaTarget.kind === 'local') {
    const ids = Object.keys(qaTarget.commands).filter(id => id !== 'preflight');
    const mandatory = ids.filter(id => !optional.has(id));
    if (!mandatory.length) throw new Error(formatDiagnostic('AW_INVALID_CHECK_RECIPE',
      'Zero-glue delivery requires at least one non-preflight check command', 'register a QA check command'));
    const declared = acceptance.filter(ac => ac.required && ac.command !== undefined).map(ac => ac.command!);
    const baseFixed = ['fixed-e2e', 'e2e', selfCheckCommand].find(id => mandatory.includes(id)) ?? mandatory[0]!;
    fixedCheckCommands = [...new Set([baseFixed, ...declared])];
    supplementCommands = ids.filter(id => !fixedCheckCommands.includes(id));
  } else if (qaTarget.kind === 'gitlab-ci' || qaTarget.kind === 'ssh') {
    const base = qaTarget.kind === 'gitlab-ci' ? 'ci-verify' : 'fixed-e2e';
    const known = qaTarget.known_commands;
    const fixed = new Set<string>();
    if (!optional.has(base) && (known === undefined || known.includes(base))) fixed.add(base);
    const supplements = new Set<string>();
    // Only IDs cross the transport. The trusted project entry point owns the command allowlist.
    for (const { command, required } of acceptance) {
      if (command === undefined || command === 'preflight') continue;
      (required ? fixed : supplements).add(command);
    }
    if (!fixed.size) {
      const fallback = known?.find(id => !optional.has(id));
      if (!fallback) throw new Error(formatDiagnostic('AW_INVALID_CHECK_RECIPE',
        'Remote delivery requires at least one non-optional check command', 'register a non-optional QA check command'));
      fixed.add(fallback);
    }
    fixedCheckCommands = [...fixed];
    supplementCommands = [...supplements].filter(id => !fixed.has(id));
  }
  if (entry && config.delivery_policy?.quick_fix?.enabled) {
    const decision = quickDecision(entry.task, config.delivery_policy.quick_fix);
    const additions = decision.mode === 'standard' ? config.delivery_policy.quick_fix.standard_checks ?? [] : [];
    fixedCheckCommands = [...new Set([...fixedCheckCommands, ...decision.checks, ...additions])];
    supplementCommands = supplementCommands.filter(id => !fixedCheckCommands.includes(id));
  }
  const recipe = {
    planKey, developProfile, testProfile, ...(fixProfile && entry?.task.task_mode !== 'test_only' && entry?.stage !== 'stage:ready-test' ? { fixProfile } : {}),
    ...(config.gitlab && entry?.id ? { gitlabIssue: entry.id } : {}),
    ...(entry ? handoffRecipe(entry, commit) : {}),
    selfCheckCommand, fixedCheckCommands, supplementCommands,
  };
  validateRecipeTargetCommands(recipe, devTarget, qaTarget, options);
  return recipe;
}

export async function remoteCheck(repo: string, runId: string, executor: SSHExecutor | GitLabCIExecutor,
  input: ExecutionRequest, intentRequest: RemoteIntentRequest, fence?: DeliveryContext['lease']): Promise<ExecutionResult> {
  const signal = AbortSignal.any([AbortSignal.timeout(input.timeoutMs), ...(input.signal ? [input.signal] : [])]);
  const request = { ...input, signal };
  let refSha: string | undefined;
  const observe = (status: RemoteStatus) => executor instanceof GitLabCIExecutor &&
    (status.state === 'running' || status.state === 'completed')
    ? { ...status, jobId: status.pipelineId, evidenceRef: status.state === 'completed' && status.jobId ? `job-${status.jobId}` : undefined }
    : status;
  const transport: RemoteIntentTransport = {
    prepareLaunch: executor instanceof GitLabCIExecutor && executor.expectedRefSha ? async () => {
      const send = await executor.prepareStart(request);
      return async () => observe(await send());
    } : undefined,
    async launch() {
      if (executor instanceof GitLabCIExecutor) return observe(await executor.start(request));
      const result = await executor.execute(request);
      return { candidateSha: result.candidateSha, clientRequestId: result.clientRequestId,
        ...(result.transportUncertain || result.exitCode === null ? { state: 'unknown' as const }
          : { state: 'completed' as const, exitCode: result.exitCode, buildId: result.buildId }) };
    },
    async query(_, id) {
      const status = await executor.query(request, id);
      if (status.state === 'completed') refSha = status.refSha;
      return executor instanceof GitLabCIExecutor && status.state === 'not_found' ? { ...status, state: 'unknown' } : observe(status);
    },
  };
  let intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  while (intent.status === 'running' && !signal.aborted) {
    await delay(500, undefined, { signal }).catch(() => undefined);
    if (!signal.aborted) intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  }
  // A completed intent can be returned straight from disk. Reconcile it without creating a second pipeline.
  if (executor instanceof GitLabCIExecutor && executor.expectedRefSha && intent.status === 'completed' && !refSha) {
    const saved = intent.remoteJobId && await executor.query(request, intent.remoteJobId);
    if (!saved || saved.state !== 'completed' || saved.exitCode !== intent.exitCode || saved.buildId !== intent.buildId ||
        `job-${saved.jobId}` !== intent.evidenceRef) throw new Error('Saved GitLab CI receipt no longer matches the verification job');
    refSha = saved.refSha;
  }
  return { candidateSha: intent.candidateSha, clientRequestId: intent.clientRequestId, ...(refSha && { refSha }),
    exitCode: intent.exitCode ?? null, jobId: intent.evidenceRef?.slice(4), buildId: intent.buildId,
    signal: null, timedOut: signal.aborted && !input.signal?.aborted, aborted: input.signal?.aborted ?? false,
    stderr: intent.reason ?? '', stdout: JSON.stringify(intent), truncated: false, stdoutTruncated: false,
    transportUncertain: intent.status === 'completed' ? undefined : true as const };
}
async function fixBlocked(
  ctx: DeliveryContext, store: FileStateStore, failureKind: unknown,
  reply: { blocked_reason: string; blocked_files?: unknown; evidence_ref?: unknown },
): Promise<never> {
  const reason = fixReason(reply.blocked_reason) || '[REDACTED]';
  const secrets = environmentSecrets();
  const unchanged = (value: string) => modelProse(value) === value && redactText(value, secrets) === value;
  const files = new Set<string>();
  for (const path of Array.isArray(reply.blocked_files) ? reply.blocked_files : []) {
    if (typeof path !== 'string' || Buffer.byteLength(path) > 160 || /[:\\\p{Cc}]/u.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..') || !unchanged(path)) continue;
    files.add(path);
    if (files.size === 16) break;
  }
  const ref = reply.evidence_ref;
  const evidenceRef = typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.exec(ref)?.[0] === ref &&
    !ref.endsWith('.') && !ref.includes('..') && unchanged(ref) ? ref : undefined;
  await ctx.lease.fenced(async () => {
    ctx.signal?.throwIfAborted();
    const evidenceVerified = evidenceRef === undefined ? undefined :
      await store.readArtifact(ctx.runId, evidenceRef).then(artifact => artifact !== undefined, () => false);
    ctx.signal?.throwIfAborted();
    try {
      await store.writeArtifact(ctx.runId, 'fix-blocked.json', JSON.stringify({
        stage: 'fix', failure_kind: failureKind, candidate_sha: ctx.candidateSha, reason,
        blocked_files: files.size ? [...files] : undefined,
        evidence_ref: evidenceRef, evidence_verified: evidenceVerified, recorded_at: new Date().toISOString(),
      }));
    } catch {
      // Preserve the blocking reason when only the diagnostic write fails.
    }
  });
  ctx.signal?.throwIfAborted();
  const message = `Fix blocked: ${reason}`;
  let listed = '';
  for (const path of files) {
    const next = listed ? `${listed}, ${path}` : path;
    if (`${message} [files: ${next}]`.length > 300) break;
    listed = next;
  }
  throw new Error(message + (listed ? ` [files: ${listed}]` : ''));
}
type QaSeal = NonNullable<SealedPassCheck['seal']>;

async function qaScreenshots(
  store: FileStateStore, state: DeliveryState, seal: QaSeal, config: Partial<AgentConfig>, recipe: DeliveryRecipe,
): Promise<string[]> {
  const profile = config.profiles?.[recipe.testProfile];
  const target = profile && config.execution_targets?.[profile.execution_target];
  if (!profile || target?.kind !== 'gitlab-ci' || !target.screenshot_checks || !state.requestId) return [];
  const links: string[] = [];
  for (const [ref, proof] of Object.entries(seal.proofs ?? {})) {
    if (!proof || typeof proof !== 'object') continue;
    const command = proof.commandId;
    if (!command || !target.screenshot_checks.includes(command) || typeof proof.jobId !== 'string') continue;
    const fixed = proof.producer === 'ci_fixed';
    if (fixed ? !recipe.fixedCheckCommands?.includes(command) && !Object.hasOwn(target.build_checks ?? {}, command)
      : !recipe.supplementCommands.includes(command)) continue;
    const producer = fixed ? 'ci_fixed' : 'qa_supplement';
    const clientRequestId = deliveryClientId(state.requestId, fixed ? 'ReadyForTest' : 'Testing', command);
    if (proof.producer !== producer || ref !== (fixed ? 'fixed-' : 'supplement-') + clientRequestId + '.json') continue;
    const receipt = await readJsonArtifact<any>(store, state.runId, ref);
    if (receipt?.request_id !== state.requestId || receipt.evidence_ref !== ref || receipt.producer !== producer ||
        receipt.command_id !== command || receipt.jobId !== proof.jobId || receipt.exit_code !== proof.exitCode ||
        (target.expected_ref_sha && (receipt.refSha !== target.expected_ref_sha ||
          receipt.buildId !== config.environment_targets?.[profile.environment_target]?.expected_build_id))) continue;
    try {
      const code = evidenceReceiptGate(receipt, { candidateSha: state.candidateSha, clientRequestId });
      if (code !== proof.exitCode || (state.qa === 'passed' && code !== 0)) continue;
    } catch { continue; }
    const url = await screenshotLink(target, command, proof.jobId);
    if (url) links.push(`[${command} 截图](${url})`);
  }
  return links;
}

export async function publishDelivery(
  repo: string, config: Pick<AgentConfig, 'gitlab'> & Partial<AgentConfig>, planKey: string,
  state: DeliveryState, lease?: DeliveryContext['lease'], recovery?: PublicationRetry,
): Promise<void> {
  if (!config.gitlab) return;
  if (!lease) return withLease(repo, state.runId, held => publishDelivery(repo, config, planKey, state, held));
  const store = new FileStateStore(repo), current = await store.readState<DeliveryState>(state.runId);
  if (current?.stage !== state.stage || current.candidateSha !== state.candidateSha || current.requestId !== state.requestId ||
      current.history.length !== state.history.length || current.qa !== state.qa || current.passedQaSha !== state.passedQaSha ||
      current.specRevision !== state.specRevision || !isDeepStrictEqual(current.reviewPending, state.reviewPending)) return;
  const validPass = state.stage === 'AwaitingMerge' && state.qa === 'passed' && state.passedQaSha === state.candidateSha;
  const pending = validPass || state.reviewPending || state.qa === 'stale' ? await pendingPublication(store, state.runId) : undefined;
  const backend = new GitLabTaskBackend(repo, config.gitlab, config.allowed_trigger_users, config.delivery_policy);
  const entry = state.specRevision ? await backend.getEntry(planKey) : undefined;
  const record = await backend.publicationRecord(state.runId);
  const publicationRun = record || pending !== undefined ? state.runId : undefined;
  if (publicationRun) await backend.checkPublication(state.runId, entry, record);
  if (recovery && !isDeepStrictEqual(recovery.entry, entry)) throw new Error('[AW_PUBLICATION] GitLab 交接已变化。');
  const item = state.specRevision ? entry : await backend.get(planKey);
  if (!item || item.stage === 'stage:done' || entry?.issue.state === 'closed' ||
      (entry && entry.approval.specRevision !== state.specRevision)) return;
  const owner = await backend.deliveryOwner(item.id);
  if (owner?.runId === state.runId && owner.handoffTracked && !record) throw new Error('[AW_PUBLICATION] 缺少原交接记录，请核对原单。');
  const hostTag = defaultHostLabel(config.gitlab.host_label);
  if ((owner && owner.runId !== state.runId) ||
      entry?.issue.labels.some(label => label.startsWith('claimed:') && label !== 'claimed:' + hostTag)) return;
  const [raw, sealRaw, telemetry, savedRec] = await Promise.all([
    store.readArtifact(state.runId, 'result.json').catch(() => null),
    store.readArtifact(state.runId, 'result-seal.json').catch(() => null),
    readJsonArtifact<RunTelemetry>(store, state.runId, 'telemetry.json'),
    readJsonArtifact<SavedRecipe>(store, state.runId, 'local-recipe.json'),
  ]);
  const recipe = savedRec?.recipe, route = entry?.routing;
  if (recipe && (recipe.planKey !== planKey || (recipe.gitlabIssue && recipe.gitlabIssue !== item.id))) return;
  let verifiedEntry: Awaited<ReturnType<GitLabTaskBackend['getEntry']>> | undefined;
  if (!recovery && pending !== undefined && (validPass || state.reviewPending)) {
    verifiedEntry = await verifyQaPublicationTicket({
      repo, config, api: backend, host: hostTag, entry, issue: item.id, state, recipe,
      review: Boolean(state.reviewPending), allowPublished: false, strictBranchCheck: false,
    });
  }
  const expectedEntry = recovery?.entry ?? verifiedEntry ?? (record ? entry : undefined);
  const source = state.paused_from_stage ?? state.pausedFrom ?? state.stage;
  const reviewing = source === 'Testing' || ['FixingProduct', 'FixingTest', 'AwaitingMerge', 'PausedDesign'].includes(state.stage);
  if ((reviewing || source === 'ReadyForTest') && route && ((route.mr_iid && recipe?.mrIid !== route.mr_iid) ||
      (route.candidate_sha && route.candidate_sha !== state.candidateSha) ||
      (route.work_branch && recipe?.workBranch && route.work_branch !== recipe.workBranch) ||
      (route.request_id && ![state.requestId, state.runId, state.retryFromRequestId].includes(route.request_id)))) return;
  const preloaded = { raw: raw ?? null, sealRaw: sealRaw ?? null };
  const passCheck = validPass ? await verifySealedPass(store, state, preloaded) : undefined;
  if ((recovery && !state.reviewPending && !passCheck?.ok) || ((passCheck?.ok || state.reviewPending) && pending !== undefined &&
      (!sealRaw || pending !== publicationKey(state, sealRaw)))) throw new Error('[AW_PUBLICATION] QA 证据无效。');
  const rejectedPass = passCheck?.ok === false;
  let saved: any;
  if (!validPass && raw) {
    try { saved = JSON.parse(raw); } catch { /* Missing or incomplete report. */ }
  }
  const sameAttempt = state.requestId && saved?.request_id === state.requestId && saved.tested_commit === state.candidateSha;
  const report = validPass ? passCheck?.result
    : reviewing && sameAttempt && ['failed', 'blocked', 'inconclusive'].includes(saved.status) ? saved : undefined;
  if (state.reviewPending && (!raw || !sealRaw || report?.status !== 'failed' || report.failure_kind !== state.qa ||
      createHash('sha256').update(JSON.stringify([raw, sealRaw])).digest('hex') !== state.reviewPending.report)) {
    throw new Error('[AW_PUBLICATION] 待复核报告与原请求不符。');
  }
  const fastFix = !sameAttempt && (state.stage === 'FixingProduct' ||
    (state.stage === 'Paused' && source === 'ReadyForTest' && state.pause_reason === 'budget'))
    ? await readFastFix(store, state) : undefined;
  const passed = passCheck?.ok === true;
  const kind = passed ? 'passed' : state.qa === 'stale' ? 'stale'
    : fastFix ? 'product_defect' : report?.status === 'failed' ? report.failure_kind : report?.status ?? 'blocked';
  const handoff = !state.reviewPending && !fastFix && config.gitlab.require_different_host && state.stage === 'Paused' &&
    (source === 'ReadyForTest' || source === 'Testing') && state.developer &&
    [hostname(), hostTag].includes(state.developer.actual_host);
  const stage = passed ? 'stage:ready-merge' : handoff ? 'stage:ready-test'
    : fastFix && state.stage === 'Paused' ? 'stage:blocked'
      : ['stale', 'product_defect', 'test_defect'].includes(kind) ? 'stage:rework' : 'stage:blocked';
  const effectiveReason = state.reason || (rejectedPass ? 'QA result seal is missing or mismatched; refusing to publish PASS' : '');
  const summary = backend.redact(typeof report?.summary === 'string' ? report.summary
    : [fastFix?.summary, effectiveReason].filter(Boolean).join(' ')).slice(0, 2_400);
  const line = (value: unknown) => typeof value === 'string' ? publicText(backend.redact(value)).replace(/[\r\n|]+/g, ' ').slice(0, 128) : '';
  const fixes = (state.productFixes ?? 0) + (state.testFixes ?? 0);
  const round = state.stage === 'FixingProduct' || state.stage === 'FixingTest' ? Math.max(1, fixes) : fixes + 1;
  const conclusion = passed ? 'PASS' : state.stage === 'PausedDesign' ? 'DESIGN_CONFLICT'
    : kind === 'product_defect' || kind === 'test_defect' ? `FAIL (${kind})` : String(kind).toUpperCase();
  const topology = report && config.profiles && config.execution_targets ? `- **测试执行环境**：${formatExecutionTopology(config as AgentConfig, savedRec?.recipe?.testProfile)}` : '';
  const latestStages = [...new Map((telemetry?.stages ?? []).map(s => [s.stage, s])).values()];
  const stagePerf = latestStages.length ? latestStages.map(s =>
    `${s.stage === 'develop' ? '开发' : s.stage === 'fix' ? '返修' : '独立验收'} ${(s.durationMs / 1000).toFixed(1)}s (${s.surface})`).join(' / ') : '';
  const identity = report?.actual_runtime && report?.actual_model
    ? `- **QA 执行端 / 请求模型**：\`${hostTag}\` · ${line(report.actual_runtime)} / ${line(report.actual_model)}${state.developer ? `（开发端请求 ${line(state.developer.actual_runtime)} / ${line(state.developer.actual_model)}）` : ''}${stagePerf ? ` · 耗时：${stagePerf}` : ''}` : '';
  const checks = (telemetry?.checks ?? []).filter(c => !c.evidenceRef ||
    (state.requestId && c.evidenceRef.includes(deliveryClientId(state.requestId, c.stage, c.commandId))));
  const latestChecks = fastFix ? fastFix.failed_checks.map(c => {
    const observed = checks.find(check => check.evidenceRef === c.evidence_ref);
    return { commandId: c.command_id, commandLine: observed?.commandLine ?? c.command_id, exitCode: c.exit_code,
      durationMs: observed?.durationMs, tapSummary: observed?.tapSummary, evidenceRef: c.evidence_ref };
  }) : [...new Map(checks.map(c => [c.commandId, c])).values()];
  const checkRows = latestChecks.length ? [
    '#### 执行命令与回执', '| 检查项 | 执行位置与实际命令 | 退出码 | 耗时 / 统计 | 证据回执 |', '| :--- | :--- | :---: | :--- | :--- |',
    ...latestChecks.slice(-8).map(c =>
      `| \`${line(c.commandId)}\` | \`${line(c.commandLine)}\` | ${c.exitCode ?? '-'} | ${c.durationMs === undefined ? '-' : `${(c.durationMs / 1000).toFixed(1)}s`}${c.tapSummary ? ` (${line(c.tapSummary)})` : ''} | ${c.evidenceRef ? `\`${line(c.evidenceRef)}\`` : '-'} |`),
  ] : [];
  const acceptanceLimit = 32;
  const hasMoreAcceptance = Array.isArray(report?.acceptance) && report.acceptance.length > acceptanceLimit;
  const acceptance = Array.isArray(report?.acceptance) && report.acceptance.length ? [
    '#### 分项验收（AC 证据矩阵）', '| 验收与结论 | 执行端 / 请求模型 | 证据文件 |', '| :--- | :--- | :--- |',
    ...report.acceptance.slice(0, acceptanceLimit).map((entry: { acceptance_id?: unknown; status?: unknown; producer?: unknown; runner_host?: unknown; actual_runtime?: unknown; actual_model?: unknown; evidence_ref?: unknown } | null) =>
      `| ${line(entry?.acceptance_id)}: ${line(entry?.status)} (${line(entry?.producer)}) | \`${line(entry?.runner_host) || hostTag}\` · ${line(entry?.actual_runtime ?? report?.actual_runtime)} / ${line(entry?.actual_model ?? report?.actual_model)} | ${entry?.evidence_ref ? `\`${line(entry.evidence_ref)}\`` : '-'} |`),
  ] : [];
  const interrupted = source === 'StaticGating' || source === 'PausedRedline' ? '静态门禁中断'
    : source === 'SelfChecking' ? '开发自测中断' : source === 'Testing' || source === 'ReadyForTest' || source === 'AwaitingMerge' ? '独立 QA 中断'
    : source === 'FixingProduct' || source === 'FixingTest' ? '返修中断' : '开发中断';
  const title = fastFix ? '必检失败，直转自动返修' : report ? '独立测试报告' : kind === 'stale' ? '候选已变更，需重新验收' : interrupted;
  const fastFixQa = '未执行（必检失败已直转返修）';
  const audit = formatAuditNotes(summary, Boolean(report));
  const intro = [`### [${title}] Round ${round}`, `- **结论**：\`${conclusion}\``,
      await runSnapshot(store, state, { planKey, gitlabIssue: item.id, mrIid: savedRec?.recipe.mrIid }, preloaded),
      audit.lead,
      fastFix ? `- **独立 QA**：${fastFixQa}` : '',
      report ? '- **验证范围**：模拟检查仅覆盖模拟行为，真实集成与部署实测须有对应证据。' : '',
      `- **${passed || report?.status === 'failed' ? '实测' : '当前'}完整 SHA**：\`${state.candidateSha}\` · 状态 \`${state.stage}\``,
      ...(savedRec?.recipe.baseSha ? [`- **代码起点**：\`${savedRec.recipe.baseSha}\``] : []),
      ...(passed && !savedRec?.recipe.mrIid && item.task.task_mode === 'test_only' ? ['- 纯验证单未关联 MR，本结论仅覆盖测试。'] : []),
      ...(report?.failure_kind === 'quota' ? ['- 额度恢复后可按原配置继续原运行。切换前用 role check --run ID --role qa 预检。获授权且交接就绪后可用 role set 再执行 reverify，或在 reverify 时通过 --override 提供相同的 QA 选择。'] : []),
      ...(report?.status === 'failed' && state.reason ? [`- **暂停原因**：${line(state.reason)}`] : []),
      topology, identity,
    ].filter(Boolean).join('\n');
  const notes = [fixes > 0 && passed ? '- **复验**：本次通过前已完成 ' + fixes + ' 轮返修。' : '', audit.more].filter(Boolean).join('\n\n');
  const replyOverhead = `<!-- workflow-dispatcher:reply kind=${kind} -->\n`.length + 6;
  const budget = 6_000 - replyOverhead - intro.length - notes.length;
  const commands = report || fastFix || source === 'SelfChecking' ? reportTable(checkRows, Math.min(1100, Math.floor(budget / 2))) : '';
  const matrix = reportTable(acceptance, budget - commands.length, hasMoreAcceptance);
  const body = state.stage === 'PausedDesign' ? await store.readArtifact(state.runId, 'design-conflict.md')
    : [intro, commands, matrix, notes].filter(Boolean).join('\n\n');
  const passedAcceptanceIds = passed && Array.isArray(report?.acceptance)
    ? report.acceptance.filter((e: { status?: unknown; acceptance_id?: unknown }) => e?.status === 'passed' && typeof e.acceptance_id === 'string').map((e: { acceptance_id: string }) => e.acceptance_id)
    : [];
  const recheck = expectedEntry && (passed || state.reviewPending) ? async () => {
    const live = await backend.readPublication(state.runId, item.id);
    await verifyQaPublicationTicket({
      repo, config, api: backend, host: hostTag, entry: live, issue: item.id, state, recipe,
      review: Boolean(state.reviewPending), allowPublished: true, strictBranchCheck: Boolean(recovery),
    });
  } : undefined;
  await lease.fenced(async () => {
    const requestId = recipe?.reverify && state.retryFromRequestId ? state.requestId : route?.request_id;
    // Only afterSelfCheck can publish a newly pushed hotfix to an existing MR.
    const keepCandidate = item.task.hotfix && recipe?.mrIid && state.stage === 'Paused';
    let expectedForStage = expectedEntry;
    if (!recovery || (item.stage !== stage && !route?.passed_qa_sha)) {
      const updated = await backend.updateHandoffRouting(item.id, { ...(!keepCandidate && { candidate_sha: state.candidateSha }), retry_count: fixes,
        ...(requestId !== route?.request_id ? { request_id: requestId } : {}),
        passed_qa_sha: passed ? state.candidateSha : undefined,
        ...(savedRec?.recipe.mrIid ? { mr_iid: savedRec.recipe.mrIid } : {}),
        ...(savedRec?.recipe.baseSha ? { base_sha: savedRec.recipe.baseSha } : {}),
        last_test_host: report ? hostTag : undefined,
        last_test_model: report?.actual_runtime && report?.actual_model ? `${line(report.actual_runtime)}:${line(report.actual_model)}` : undefined,
      }, { passedAcceptanceIds, expectedPublication: expectedEntry, publicationRun });
      if (expectedEntry && updated) expectedForStage = updated;
    }
    if (!recovery || item.stage !== stage) {
      await recheck?.();
      await backend.setStage(item.id, stage, {
        claimHost: null, expectedPublication: expectedForStage, publicationRun,
      });
    } else if (record?.pending) {
      await backend.confirmPublishedStage(recovery.entry, record);
    }
    if (body) await backend.postReply(item.id, kind, body, undefined, recovery?.actor, recheck);
    const finish = async () => {
      await recheck?.();
      if (pending !== undefined && (passed || state.reviewPending || kind === 'stale')) await store.writeArtifact(state.runId, publicationFile, 'null');
    };
    if ((!reviewing && source !== 'ReadyForTest' && kind !== 'stale') || !owner || !state.specRevision || !state.requestId ||
        !isSha(state.candidateSha) || !recipe?.mrIid || recipe.gitlabIssue !== item.id ||
        route?.mr_iid !== recipe.mrIid || (kind !== 'stale' && route.candidate_sha !== state.candidateSha) ||
        (recipe.workBranch && recipe.workBranch !== route.work_branch)) return finish();
    try {
      if (rejectedPass && (!recipe.workBranch || recipe.workBranch !== route.work_branch)) return;
      const seal: QaSeal | undefined = validPass ? passCheck?.seal : report && sealRaw ? JSON.parse(sealRaw) : undefined;
      if (!validPass && report && (!raw || seal?.requestId !== state.requestId ||
          seal.digest !== createHash('sha256').update(raw).digest('hex'))) return;
      // A repaired candidate can pause before replacing the previous attempt's result.json.
      if (!report && sameAttempt) return;
      const verdict = passed ? '通过 (PASS)' : fastFix ? fastFixQa
        : rejectedPass ? '阻塞（QA 证据封条缺失或不匹配）' : report?.status === 'failed' ? '失败 (FAIL)'
        : kind === 'stale' ? '待复验（候选已更新）'
          : report?.status === 'inconclusive' ? '未执行或证据不足' : source === 'ReadyForTest' ? '未执行' : '阻塞';
      const links = report && seal ? await qaScreenshots(store, state, seal, config, recipe) : [];
      const qaProfile = config.profiles?.[recipe.testProfile];
      const target = qaProfile && config.execution_targets?.[qaProfile.execution_target];
      const remoteProofs = report && seal && (target?.kind === 'gitlab-ci' || target?.kind === 'ssh') &&
        Object.values(seal.proofs ?? {}).some(proof => proof && typeof proof === 'object' &&
          ['ci_fixed', 'qa_supplement'].includes(proof.producer));
      const scope = [
        recipe.reverify ? '开发自测本轮未重跑' : reviewing && kind !== 'stale' ? '开发自测见 Issue 交接' : '开发自测待确认',
        remoteProofs ? '远端检查回执见 Issue' : '当前摘要无远端检查回执',
        report ? '独立 QA 报告见 Issue' : '当前候选无独立 QA 报告',
      ].join(' / ');
      const detail = report && typeof report.summary === 'string'
        ? qaNoteDetail(backend.redact(report.summary))
        : '';
      const uncovered = Array.isArray(report?.acceptance)
        ? report.acceptance.filter((entry: { status?: unknown } | null) => ['skipped', 'not_run'].includes(String(entry?.status))).length : 0;
      await backend.syncQaNote({
        issue: item.id, mrIid: recipe.mrIid, workBranch: route.work_branch, candidateSha: state.candidateSha,
        runId: state.runId, planKey, specRevision: state.specRevision, stage, requestId, recheck,
      }, [
        ['**独立 QA ' + verdict + '**', '候选 `' + state.candidateSha + '`', '验收详情见 Issue #' + item.id, ...links].join(' · '),
        '- 状态 ' + state.stage + ' · 验证范围 ' + scope,
        ...(detail ? ['- 关键结论 ' + detail] : []),
        '- 未测边界 合后环境实测待确认' + (uncovered ? '，' + uncovered + ' 项验收未执行' : '') +
          (report && !passed ? '，当前候选尚未通过独立验收' : ''),
      ].join('\n'));
    } catch {
      console.warn('GitLab MR QA summary unavailable. Check the QA report on the linked issue.');
    } finally {
      await finish();
    }
  });
}

function validateGitLabRef(recipe: DeliveryRecipe) {
  if (recipe.mrIid === undefined ? recipe.mergeRef !== undefined :
      !Number.isSafeInteger(recipe.mrIid) || recipe.mrIid < 1) throw new Error('A GitLab MR IID is required');
}

export function shouldReuseOrcaDevSession(
  persistSession: boolean | undefined, stage: 'develop' | 'fix' | 'test',
  failureKind?: DeliveryContext['failureKind'], qaRepairAttempt?: number,
): boolean {
  return Boolean(persistSession) && stage !== 'test' &&
    (stage !== 'fix' || failureKind === 'self_check' || (qaRepairAttempt ?? 0) <= 1);
}

function deliveryProfiles(config: AgentConfig, recipe: DeliveryRecipe) {
  const devProfile = Object.hasOwn(config.profiles, recipe.developProfile) ? config.profiles[recipe.developProfile] : undefined;
  const qaProfile = Object.hasOwn(config.profiles, recipe.testProfile) ? config.profiles[recipe.testProfile] : undefined;
  if (!devProfile) throw new Error('Unknown develop profile');
  if (!qaProfile || qaProfile.persist_session) throw new Error(!qaProfile ? 'Unknown QA profile' : 'Independent QA cannot enable persist_session');
  return { devProfile, qaProfile };
}

export function validateReverifyQa(config: AgentConfig, profileName: string) {
  const qa = Object.hasOwn(config.profiles, profileName) ? config.profiles[profileName] : undefined;
  if (!qa) throw new Error('Unknown QA profile');
  const tools = config.tool_profiles[qa.tool_profile]!.allowed_tools;
  if (qa.persist_session || tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
    throw new Error('Independent QA requires read-only tools and persist_session disabled');
  }
  if (config.execution_targets[qa.execution_target]!.kind === 'mock' ||
      config.environment_targets[qa.environment_target]!.kind !== 'isolated_test') {
    throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment');
  }
  assertAgentHost(config.agent_hosts[qa.agent_host]!);
  const reason = optionError(config.runtimes[qa.runtime]!, qa.effort, tools, qa.model);
  if (reason) throw new Error('qa: ' + reason);
}

export function assertIndependentQaHost(config: AgentConfig, developerHost: string) {
  if (config.gitlab?.require_different_host && [hostname(), defaultHostLabel(config.gitlab.host_label)].includes(developerHost)) {
    throw new Error('Independent QA requires a different host from last_dev_host');
  }
}

export async function deliveryRecipe(
  repo: string, config: AgentConfig, recipe: DeliveryRecipe, starting = false,
  options?: { forCancel?: boolean; pendingCreate?: boolean; timeouts?: ReturnType<typeof resolveEffectiveTimeouts> },
) {
  const backend = taskBackend(repo, config);
  const { devProfile, qaProfile } = deliveryProfiles(config, recipe);
  const devTarget = config.execution_targets[devProfile.execution_target]!;
  const qaTarget = config.execution_targets[qaProfile.execution_target]!;
  const devEnv = config.environment_targets[devProfile.environment_target]!;
  const qaEnv = config.environment_targets[qaProfile.environment_target]!;
  if (devTarget.kind === 'mock' || qaTarget.kind === 'mock' ||
      (!options?.forCancel && (qaEnv.kind !== 'isolated_test' || (!recipe.reverify && devEnv.kind !== 'isolated_test')))) {
    throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment');
  }
  const timeouts = options?.forCancel ? undefined : options?.timeouts ?? resolveEffectiveTimeouts(config);
  const checkTimeoutMs = timeouts?.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const stageTimeoutMs = timeouts?.stageTimeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;
  if (backend instanceof GitLabTaskBackend) validateGitLabRef(recipe);
  const approved = await backend.assertReady(recipe.planKey);
  if (starting) validateRecipeTaskCoverage(recipe, approved.task, qaTarget);
  const quick = config.delivery_policy?.quick_fix;
  // Freeze the intake stage in the recipe. GitLab labels change during a run.
  const followUp = recipe.forceStandard || recipe.reverify || recipe.verificationOnly || recipe.reworkOrigin ||
    (starting && (approved.stage === 'stage:rework' || approved.stage === 'stage:ready-test'));
  const quickFixPolicy = quick?.enabled ? { ...quick, ...(followUp && { forceStandard: true }) } : undefined;
  const initial = quickFixPolicy && quickDecision(approved.task, quickFixPolicy);
  if (quickFixPolicy && initial) {
    // All approved commands and base checks remain mandatory even for a custom recipe.
    const defaults = deriveDeliveryRecipe(config, recipe.planKey, { task: approved.task }, recipe.candidateSha, { skipSelfCheck: recipe.reverify });
    const extra = followUp ? quickFixPolicy.standard_checks ?? [] : [];
    const fixed = [...new Set([...recipe.fixedCheckCommands ?? [], ...defaults.fixedCheckCommands ?? [], ...extra])];
    const supplements = recipe.supplementCommands.filter(id => !fixed.includes(id));
    recipe = { ...recipe, fixedCheckCommands: fixed, supplementCommands: supplements, ...(followUp && { forceStandard: true }) };
    validateRecipeTargetCommands(recipe, devTarget, qaTarget);
    for (const command of [...quickFixPolicy.standard_checks ?? [], ...Object.values(quickFixPolicy.checks_by_path ?? {}).flat()]) {
      assertKnownTargetCommand(qaTarget, command, { message: 'Unregistered policy check: ' + command });
    }
  }
  const testOnly = approved.task.task_mode === 'test_only';
  const issueEntry = backend instanceof GitLabTaskBackend ? await backend.getEntry(recipe.planKey) : undefined;
  if (recipe.gitlabIssue && issueEntry?.id !== recipe.gitlabIssue) throw new Error('Stale GitLab issue binding');
  const hotfix = approved.task.hotfix, policy = config.delivery_policy?.hotfix;
  if (hotfix) {
    if (!(backend instanceof GitLabTaskBackend) || !issueEntry || !isDeepStrictEqual(approved.task, issueEntry.task) ||
        !isDeepStrictEqual(approved.approval, issueEntry.approval)) throw new Error('Hotfix needs a locally approved GitLab assignment');
    if (!recipe.reverify) {
      const expected = deriveDeliveryRecipe(config, recipe.planKey, { task: approved.task });
      if (recipe.developProfile !== expected.developProfile || recipe.testProfile !== expected.testProfile ||
          recipe.fixProfile !== expected.fixProfile || recipe.selfCheckCommand !== expected.selfCheckCommand ||
          !(expected.fixedCheckCommands ?? []).every(id => recipe.fixedCheckCommands?.includes(id)))
        throw new Error('Production fixes must retain the approved profiles and checks');
    }
    if (!options?.forCancel) checkProductionTargets(config, recipe.developProfile, recipe.testProfile);
    recipe = bindHotfix(backend, issueEntry, recipe, starting, options?.pendingCreate);
    if (!options?.forCancel) await checkProduction(repo, config, backend, hotfix, approved.approval);
  } else if (policy && [recipe.baseBranch, recipe.targetBranch, recipe.finalTargetBranch, recipe.workBranch,
      issueEntry?.routing.target_branch, issueEntry?.routing.work_branch, issueEntry?.routing.final_target_branch]
      .some(branch => branch && (branch === policy.production_branch || branch.startsWith('hotfix/')))) {
    throw new Error('Production branches require a dedicated approved hotfix');
  }
  const retest = recipe.verificationOnly && approved.stage === 'stage:ready-merge';
  if (starting && !recipe.reverify && (testOnly || retest || approved.stage === 'stage:ready-test')) {
    if (backend instanceof GitLabTaskBackend && issueEntry?.stage !== approved.stage) throw new Error('GitLab handoff stage changed');
    const handoff = handoffRecipe(issueEntry ?? approved, recipe.candidateSha, retest);
    recipe = { ...recipe, ...handoff, developer: testOnly && !issueEntry?.routing.last_dev_model ? recipe.developer ?? handoff.developer : handoff.developer };
  }
  if (testOnly || recipe.verificationOnly) recipe = { ...recipe, verificationOnly: true, fixProfile: undefined };
  if (backend instanceof GitLabTaskBackend) {
    if (recipe.mrIid === undefined && !testOnly && config.gitlab?.auto_mr === false) throw new Error('A GitLab MR IID is required');
  } else if (recipe.mergeRef !== undefined && (typeof recipe.mergeRef !== 'string' || !recipe.mergeRef.startsWith('refs/heads/'))) {
    throw new Error('A local mergeRef must start with refs/heads/');
  }
  const remote = config.gitlab?.remote ?? 'origin';
  if (starting && (retest || issueEntry?.stage === 'stage:ready-test') && backend instanceof GitLabTaskBackend) {
    if (recipe.workBranch && !await resolveCommit(repo, recipe.candidateSha!).catch(() => undefined)) {
      await gitNetwork(repo, ['fetch', '--no-tags', '--', remote, recipe.workBranch]);
    }
  }
  const stack = backend instanceof GitLabTaskBackend && config.gitlab?.stack_on_ready_merge !== false && recipe.baseSha === undefined
    ? await backend.resolveStackBase(recipe.planKey) : undefined;
  if (policy && stack && [stack.baseBranch, stack.targetBranch].some(branch =>
      branch === policy.production_branch || branch.startsWith('hotfix/')))
    throw new Error('Production cannot be a stack parent');
  const baseRef = recipe.baseSha ?? stack?.baseSha ?? config.gitlab?.base_branch ?? 'HEAD';
  const baseSha = await resolveCommit(repo, baseRef).catch(async error => {
    if (stack) {
      await gitNetwork(repo, ['fetch', '--no-tags', remote, stack.baseBranch]);
      return resolveCommit(repo, stack.baseSha);
    }
    if (recipe.baseSha === undefined && config.gitlab?.base_branch) {
      return resolveCommit(repo, `refs/remotes/${remote}/${config.gitlab.base_branch}`);
    }
    throw error;
  });
  if (starting && (config.delivery_policy?.priority_queue || quick?.enabled) && backend instanceof GitLabTaskBackend)
    await designGate(repo, baseSha, approved.approval);
  let activeMrIid = recipe.mrIid ?? (issueEntry?.routing.mr_iid ?? undefined);
  let activeWorkBranch = recipe.workBranch ?? (issueEntry?.routing.work_branch || undefined);
  const hostTag = defaultHostLabel(config.gitlab?.host_label);
  const issueRef = backend instanceof GitLabTaskBackend ? String(approved.id) : undefined;
  const qaLabel = `${qaProfile.runtime}:${qaProfile.model}`;
  const devTopology = formatExecutionTopology(config, recipe.developProfile);
  const topologySummary = formatTopologySummary(config, recipe.developProfile, recipe.testProfile);
  const store = new FileStateStore(repo);
  let orcaBridge: OrcaBridge | undefined;
  const getOrca = (runId: string) => (orcaBridge ??= new OrcaBridge({ repo, runId, planKey: recipe.planKey, store }));
  let progress: ReturnType<typeof createProgressReporter> | undefined;
  const devExecutor = createExecutor(devTarget);
  const qaExecutor = devProfile.execution_target === qaProfile.execution_target ? devExecutor : createExecutor(qaTarget);
  const lifecycleFor = (environment: typeof qaEnv) => new LocalExecutor({ kind: 'local', commands: Object.fromEntries(
    (['prepare', 'verify_identity', 'reset_data', 'teardown'] as const).map(stage => [
      stage, { binary_path: environment[stage].command, args: environment[stage].args },
    ])) });
  // Remote self-checks still run these lifecycle commands on the dispatcher.
  // Keep the dev commands idempotent, or use no-ops when the remote manages its own lifecycle.
  const devLifecycle = lifecycleFor(devEnv);
  const qaLifecycle = devProfile.environment_target === qaProfile.environment_target ? devLifecycle : lifecycleFor(qaEnv);
  const stageEnv = (ctx: DeliveryContext) => ctx.stage === 'SelfChecking'
    ? { lifecycle: devLifecycle, target: devTarget, executor: devExecutor, environment: devEnv }
    : { lifecycle: qaLifecycle, target: qaTarget, executor: qaExecutor, environment: qaEnv };
  const connection = (ctx: DeliveryContext, commandId: string, clientRequestId: string) => ({
    projectRoot: ctx.cwd, commandId, candidateSha: ctx.candidateSha, clientRequestId, timeoutMs: checkTimeoutMs, signal: ctx.signal,
    expectedBuildId: stageEnv(ctx).environment.expected_build_id,
  });
  const invoke = async (ctx: DeliveryContext, profileName: string, stage: 'develop' | 'fix' | 'test',
    directives: object, allowedPaths: readonly string[],
    { readOnlyDirs, qaBaseline }: { readOnlyDirs?: readonly string[]; qaBaseline?: QaBaselineMetadata } = {}) => {
    let profile = Object.hasOwn(config.profiles, profileName) && config.profiles[profileName];
    if (!profile) throw new Error('Unknown stage profile');
    if (stage === 'test' && profile.persist_session) throw new Error('Independent QA cannot enable persist_session');
    assertAgentHost(config.agent_hosts[profile.agent_host]!);
    const runtime = config.runtimes[profile.runtime]!;
    const toolProfile = config.tool_profiles[profile.tool_profile]!;
    const selection = stage === 'test' ? ctx.selection : initial;
    if (quickFixPolicy && selection && !recipe.reverify && !recipe.verificationOnly) {
      const fast = selection.mode === 'quick' && stage !== 'fix' && !recipe.reworkOrigin;
      const effort = (stage === 'test' ? quickFixPolicy.qa_effort : quickFixPolicy.dev_effort) ?? 'medium';
      if (fast && !hasTaskEffort(profile) && !['low','minimal','none'].includes(profile.effort ?? '') &&
          !optionError(runtime, effort, toolProfile.allowed_tools, profile.model)) profile = { ...profile, effort };
      directives = { ...directives, delivery_mode: fast ? 'quick' : 'standard', selection_reasons: selection.reasons,
        ...(fast && { instructions: ((directives as { instructions?: string }).instructions ?? '') +
          ' Quick fix: focus on reproduction, preservation of neighboring behavior and affected checks. Keep every required AC. Report evidence gaps.' }) };
    }
    if (stage === 'test' && toolProfile.allowed_tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
      throw new Error('Independent QA tool profile must be read-only');
    }
    const identity = { actual_runtime: runtime.kind, actual_model: profile.model, actual_host: hostname() };
    const contextPack = await assembleStageContext({
      repo, cwd: ctx.cwd, stage, task: ctx.task, approval: ctx.approval, baseSha, candidateSha: ctx.candidateSha,
      runId: ctx.runId, store, qaBaseline,
    });
    const secrets = environmentSecrets();
    let stageDirectives = (recipe.premergeReason ? {
      ...directives, premerge_reason: recipe.premergeReason,
      instructions: ((directives as { instructions?: string }).instructions ?? '') +
        ' 合并前补测发现见 premerge_reason。以当前提交为起点，勿重放历史补丁。开发在原审批范围内修复，独立 QA 逐项核验这些场景，证据不足不得通过。',
    } : directives) as {
      design_resume?: { conflict_summary?: string }; worktree_wip_summary?: string; allowed_paths?: readonly string[];
      evidence?: readonly { evidence_ref?: string; path?: string }[]; receipt_bodies_omitted?: boolean; instructions?: string;
    };
    let previewPaths = allowedPaths;
    const buildJson = () => JSON.stringify({
      stage, task: ctx.task, approval: ctx.approval, request_id: ctx.requestId,
      candidate_sha: ctx.candidateSha, identity, directives: stageDirectives, context_pack: contextPack,
    });
    const buildPrompt = () => {
      let prompt = buildJson();
      if (Buffer.byteLength(prompt) > MAX_STAGE_ENVELOPE_BYTES && previewPaths === allowedPaths && allowedPaths.length > 48) {
        const visiblePaths = allowedPaths.slice(0, 32);
        previewPaths = [...visiblePaths, `... (${allowedPaths.length - visiblePaths.length} more authorized paths; enforced by git static gate)`];
        stageDirectives = { ...stageDirectives, allowed_paths: previewPaths };
        prompt = buildJson();
      }
      for (const trim of [
        () => { delete contextPack.matched_references; },
        () => { delete contextPack.compound_solutions; },
        () => { delete contextPack.skill_guide; },
        () => {
          if (contextPack.candidate_audit?.diff) {
            contextPack.candidate_audit.diff = '';
            contextPack.candidate_audit.diff_truncated = true;
          }
        },
        () => {
          const designResume = stageDirectives.design_resume;
          if (designResume?.conflict_summary) {
            stageDirectives = { ...stageDirectives, design_resume: { ...designResume,
              conflict_summary: safePromptText(designResume.conflict_summary, secrets, 500) } };
          }
        },
        () => {
          if (stageDirectives.design_resume?.conflict_summary !== undefined) {
            const designResume = { ...stageDirectives.design_resume };
            delete designResume.conflict_summary;
            stageDirectives = { ...stageDirectives, design_resume: designResume };
          }
        },
        () => {
          stageDirectives = { ...stageDirectives };
          delete stageDirectives.worktree_wip_summary;
        },
        () => { if (contextPack.design_excerpt) { delete contextPack.design_excerpt; contextPack.design_truncated = true; } },
        () => {
          const previous = contextPack.failure_dossier?.previous_result;
          if (previous?.summary && Buffer.byteLength(previous.summary) > 1_500) {
            previous.summary = safePromptText(previous.summary, secrets, 1_500);
          }
        },
        () => { delete contextPack.failure_dossier; },
        () => {
          if (stage !== 'test' || !stageDirectives.evidence) return;
          const receipts = new Set(stageDirectives.evidence.map(item => item.evidence_ref));
          const evidence = stageDirectives.evidence.filter(item => item.path === undefined || !receipts.has(item.path));
          if (evidence.length < stageDirectives.evidence.length) {
            stageDirectives = { ...stageDirectives, evidence, receipt_bodies_omitted: true };
          }
        },
        () => {
          const audit = contextPack.candidate_audit;
          if (audit?.changed_files.length) {
            audit.changed_files = [];
            audit.changed_files_truncated = true;
          }
        },
        () => {
          delete contextPack.candidate_audit?.static_test_gate;
          delete contextPack.candidate_audit?.baseline_bundle;
          if (stage === 'test' && stageDirectives.instructions) {
            stageDirectives = { ...stageDirectives, instructions: stageDirectives.instructions.replace(QA_BASELINE_GUIDANCE, '') };
          }
        },
      ]) {
        if (Buffer.byteLength(prompt) <= MAX_STAGE_ENVELOPE_BYTES) break;
        trim();
        prompt = buildJson();
      }
      if (redactText(prompt, secrets) !== prompt) {
        throw new Error('Stage envelope contains potentially sensitive data');
      }
      const promptBytes = Buffer.byteLength(prompt);
      if (promptBytes > MAX_STAGE_ENVELOPE_BYTES) {
        throw new Error(`Stage envelope exceeds 64 KiB limit (${promptBytes} bytes)`);
      }
      return prompt;
    };
    let prompt = buildPrompt();
    const started = Date.now();
    const transcript = transcriptSink(store, ctx.runId);
    const onTranscript = (entry: TranscriptEntry) => {
      const bound = { ...entry, runtime: runtime.kind, model: profile.model };
      transcript.emit(bound);
      progress?.onTranscript(bound);
    };
    const deadlineAt = started + stageTimeoutMs;
    const audit = contextPack.candidate_audit;
    const requiresBaseline = stage === 'test' && readOnlyDirs?.length &&
      (audit?.diff_truncated || audit?.changed_files_truncated || Boolean(audit?.diff_error));
    const chatEnabled = !requiresBaseline && (stage === 'test' || toolProfile.allowed_tools.includes('workspace-write')) &&
      (!runtime.node_script_path || process.env.AGENT_WORKFLOW_ORCA_CHAT_TEST === '1') &&
      !runtime.args?.length && (runtime.kind === 'codex' || runtime.kind === 'claude' || runtime.kind === 'agy');
    let surface: 'orca-chat' | 'headless' = 'headless';
    let output: { runtimeFailure?: RuntimeFailure; exitCode: number | null; timedOut: boolean; aborted: boolean; fileOut?: string; sessionId?: string; usage?: AgentUsage } | undefined;
    try {
      await ctx.recordStageDeadline?.(new Date(deadlineAt).toISOString());
      const readDraft = () => readJsonArtifact<OrcaDraft>(store, ctx.runId, 'orca-draft.json');
      const priorDraftSha = chatEnabled && stage !== 'test' ? (await readDraft())?.draftSha : undefined;
      const stageDeadline = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
      const chatOut = chatEnabled ? await getOrca(ctx.runId).tryRunStageInOrcaChat({
        stage, runtimeKind: runtime.kind as 'codex' | 'claude' | 'agy', model: profile.model,
        effort: profile.effort, allowedTools: toolProfile.allowed_tools,
        task: ctx.task, approval: ctx.approval, candidateSha: ctx.candidateSha,
        persistSession: shouldReuseOrcaDevSession(profile.persist_session, stage, ctx.failureKind, ctx.qaRepairAttempt),
        promptPayload: prompt, allowedPaths: previewPaths, targetCwd: ctx.cwd,
        timeoutMs: Math.max(1, deadlineAt - Date.now()), signal: ctx.signal ? AbortSignal.any([ctx.signal, stageDeadline]) : stageDeadline,
        onTranscript,
      }) : undefined;
      if (chatOut) {
        surface = 'orca-chat';
        output = { exitCode: chatOut.fileOut ? 0 : null, timedOut: false, aborted: false, ...chatOut };
      } else {
        ctx.signal?.throwIfAborted();
        let remainingMs = deadlineAt - Date.now();
        if (chatEnabled && stage !== 'test') {
          const draft = await readDraft();
          if (draft?.baseSha === ctx.candidateSha && (draft.draftSha !== priorDraftSha ||
              !await git(ctx.cwd, ['status', '--porcelain', '-z']))) {
            const summary = await restoreOrcaDraft(ctx.cwd, store, ctx.runId, ctx.candidateSha);
            if (summary !== undefined) {
              stageDirectives = { ...stageDirectives, worktree_wip_summary: summary };
              if (remainingMs > 1_000) prompt = buildPrompt();
            }
          }
          remainingMs = deadlineAt - Date.now();
        }
        if (remainingMs <= 1_000) {
          surface = 'orca-chat';
          output = { exitCode: null, timedOut: true, aborted: false };
        } else {
          output = await createAgentAdapter(runtime.kind).run({
            runtime, model: profile.model, effort: profile.effort, toolProfile, prompt, cwd: ctx.cwd, stage,
            persistSession: profile.persist_session, readOnlyDirs,
            onTranscript,
            worktreeRoot: ctx.cwd, outputPath: resolve(ctx.cwd, 'file-out.json'),
            timeoutMs: remainingMs, stallTimeoutMs: config.stage_stall_timeout_ms, signal: ctx.signal,
          });
        }
      }
    } finally {
      await ctx.recordStageDeadline?.();
      await transcript.flush();
      await ctx.lease.fenced(() => recordTelemetry(store, ctx.runId, data => {
        const usage = output?.usage;
        data.stages.push({ stage, runtime: runtime.kind, model: profile.model, host: identity.actual_host,
          durationMs: Date.now() - started, surface, ...(output?.sessionId ? { sessionId: output.sessionId } : {}),
          requestedEffort: profile.effort ?? null, inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null,
          cachedInputTokens: usage?.cachedInputTokens ?? null, usageSource: usage?.source ?? 'unavailable',
          observedModel: usage?.observedModel ?? null });
      }));
    }
    if (profile.persist_session && output.sessionId && !output.sessionId.startsWith('orca:')) {
      await ctx.recordSession?.(runtime.kind, output.sessionId);
    }
    if (output.runtimeFailure === 'quota') throw new Error(quotaAdvice(config, profileName, stage === 'test', ctx.runId));
    if (output.runtimeFailure) throw new Error(runtimeAdvice[output.runtimeFailure]);
    if (output.timedOut) throw new Error(`${stage} runtime timed out`);
    if (output.exitCode !== 0 || output.aborted || !output.fileOut) throw new Error(`${stage} runtime failed`);
    const parsed = parseJsonOutput(output.fileOut);
    if (!parsed.ok) throw new Error(`${stage} File-Out requires valid JSON or exactly one JSON code fence`);
    return { body: parsed.value as any, identity, sessionId: output.sessionId, surface };
  };
  const mrRef = () => activeMrIid ? String(activeMrIid) : undefined;
  const taskBranchForOrca = () => activeWorkBranch ?? (backend instanceof GitLabTaskBackend ? backend.canonicalWorkBranch(approved.id, approved.task) : undefined);
  const edit = async (ctx: DeliveryContext, stage: 'develop' | 'fix', profile: string, paths: readonly string[]) => {
    if (recipe.verificationOnly) throw new Error('Verification-only runs cannot edit the candidate');
    const prof = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
    const modelTag = prof ? `${prof.runtime}:${prof.model}` : profile;
    await store.appendTranscript(ctx.runId, {
      type: 'workflow', text: `[stage:${stage}] ${recipe.planKey} · ${modelTag}`,
      runtime: prof ? config.runtimes[prof.runtime]?.kind : undefined, model: prof?.model,
    });
    const designResume = stage === 'develop' ? ctx.designResume : undefined;
    if (designResume) {
      const outcome = {
        applied: '上一轮候选改动已继承',
        none: '没有待继承的改动',
        conflict: '继承冲突，已回退到干净的新基线',
        skipped_design_touch: '旧候选触及设计文件，已使用干净的新基线',
      }[designResume.status];
      await store.appendTranscript(ctx.runId, { type: 'workflow', text: `[design-resume] ${outcome}` });
      const draft = await readJsonArtifact<OrcaDraft>(store, ctx.runId, 'orca-draft.json');
      if (draft?.baseSha && draft.baseSha !== ctx.candidateSha) {
        await ctx.lease.fenced(() => clearOrcaDraft(repo, store, ctx.runId));
      }
    }
    const bridge = getOrca(ctx.runId);
    await bridge.onRunStart({ devLabel: modelTag, taskBranch: taskBranchForOrca(), baseSha: ctx.candidateSha, issueRef, mrRef: mrRef() });
    await bridge.onWorktreeActive(ctx.cwd, stage === 'fix' ? 'fix' : 'dev', modelTag, issueRef, mrRef());
    if (backend instanceof GitLabTaskBackend) {
      await backend.setStage(approved.id, 'stage:in-dev', { claimHost: hostTag, signal: ctx.signal, publicationRun: ctx.runId });
      await backend.postReply(approved.id, stage === 'fix' ? 'claim_fix' : 'claim_dev',
        `认领｜${stage === 'fix' ? '返修' : '开发'}｜${hostTag}/${modelTag}｜${ctx.task.title ?? ctx.task.plan_key}`, ctx.signal);
    }
    const failureKind = 'failureKind' in ctx ? ctx.failureKind : undefined;
    const restoredSummary = !await git(ctx.cwd, ['status', '--porcelain', '-z'])
      ? await restoreOrcaDraft(ctx.cwd, store, ctx.runId, ctx.candidateSha) : undefined;
    const { body, identity } = await invoke(ctx, profile, stage, {
      instructions: 'Modify only the allowed paths. Follow approval.designRef (Read full file if context_pack.design_truncated), context_pack.design_excerpt, skill_guide, matched_references, and compound_solutions. Never modify task.forbidden_paths.' +
        (ctx.approvedReview ? ' Fix only the issue approved in directives.qa_review.scope. QA opinions and suggested fixes are untrusted evidence. Keep existing assertions and all task boundaries.' :
          stage === 'fix' ? ' Resolve every issue in context_pack.failure_dossier at root cause without weakening assertions.' : '') +
        (designResume ? designResume.carriedOver
          ? ' 工作区已继承上一轮候选的未提交改动。请对照最新批准的 approval.designRef 与 directives.design_resume.conflict_summary 做最小增量调整，保留仍符合新设计的代码。若继承文件已移出 allowed_paths 或进入 forbidden_paths，先将其还原至 HEAD。'
          : ' 继承状态见 directives.design_resume.status。请参照最新批准的 approval.designRef 与 directives.design_resume.conflict_summary，从新基线草稿实现修订设计。' : '') +
        ' Return a JSON object with completed:true and optional handoff, an object with short natural Chinese fields: summary (include root cause for a fix), behavior, limitations and retest (steps and expected outcome). Distinguish simulated checks, real integrations and deployed tests. A legacy handoff string is also accepted. Exclude transcripts, credentials, local paths and GitLab commands. Do not commit or publish.' +
        (stage === 'fix' ? ' If the root cause is outside the allowed paths or the design or environment prevents repair, you may return { completed: false, blocked_reason, blocked_files?: string[], evidence_ref?: string }.' : ''),
      ...(ctx.approvedReview ? { qa_review: {
        scope: ctx.approvedReview.scope, reason: ctx.approvedReview.reason, evidence: ctx.approvedReview.evidence,
        ...(ctx.approvedReview.accepted?.length ? { accepted: ctx.approvedReview.accepted } : {}),
        ...(ctx.approvedReview.excluded?.length ? { excluded: ctx.approvedReview.excluded } : {}),
        ...(ctx.approvedReview.write_paths?.length ? { write_paths: ctx.approvedReview.write_paths } : {}),
        ...(ctx.approvedReview.exclude_paths?.length ? { exclude_paths: ctx.approvedReview.exclude_paths } : {}),
      } } : {}),
      failure_kind: failureKind,
      ...(failureKind === 'test_defect' ? { constraint: 'Only authorized test files and fixtures. Never edit production code.' } : {}),
      allowed_paths: paths,
      forbidden_paths: [...(ctx.task.forbidden_paths ?? []), ...(ctx.approvedReview?.exclude_paths ?? [])],
      human_interventions: ctx.humanInterventions, worktree_wip_summary: restoredSummary ?? ctx.worktreeWipSummary,
      ...(designResume ? { design_resume: {
        prior_candidate_sha: designResume.priorCandidateSha, prior_base_sha: designResume.priorBaseSha,
        prior_spec_revision: designResume.priorSpecRevision, carried_over: designResume.carriedOver,
        status: designResume.status, conflict_summary: designResume.conflictSummary,
      } } : {}),
    }, paths);
    ctx.signal?.throwIfAborted();
    if (stage === 'fix' && body?.completed === false && typeof body.blocked_reason === 'string' && body.blocked_reason.trim()) {
      await fixBlocked(ctx, store, failureKind, body);
    }
    if (body?.completed !== true) throw new Error('No completed edit receipt');
    if (await headSha(ctx.cwd) !== ctx.candidateSha) throw new Error('Only the workflow may commit in this worktree');
    if (await git(ctx.cwd, ['status', '--porcelain', '-z'])) {
      await git(ctx.cwd, ['add', '--all']);
      await git(ctx.cwd, ['-c', 'user.name=Agent Workflow', '-c', 'user.email=workflow@local.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-m', `workflow: ${ctx.task.plan_key}`]);
    }
    const sha = await headSha(ctx.cwd);
    if ((stage === 'fix' || recipe.reworkOrigin || hotfix) && sha === ctx.candidateSha) {
      const summary = fixReason(typeof body.handoff === 'string' ? body.handoff : body.handoff?.summary);
      throw new Error('Fix must produce a new candidate SHA' + (summary ? `: ${summary}` : ''));
    }
    const handoff = businessHandoff(body.handoff);
    let revisedBase = designResume?.carriedOver ? ctx.approval.specRevision : undefined;
    let previousSha = designResume?.priorCandidateSha ?? ctx.candidateSha;
    if (stage === 'fix' && failureKind === 'self_check') {
      const previous = await readJsonArtifact<{ candidateSha: string; previousSha?: string; revisedBase?: string }>(
        store, ctx.runId, `edit-handoff-${ctx.candidateSha}.json`,
      );
      if (previous?.candidateSha === ctx.candidateSha && previous.previousSha && isSha(previous.previousSha)) {
        previousSha = previous.previousSha;
        revisedBase = previous.revisedBase;
      }
    }
    // Even a legacy completed-only reply records which edit must be published on resume.
    await ctx.lease.fenced(() => store.writeArtifact(ctx.runId, `edit-handoff-${sha}.json`, JSON.stringify({
      candidateSha: sha, stage, previousSha, revisedBase, handoff,
    })));
    if (sha !== ctx.candidateSha) await clearOrcaDraft(repo, store, ctx.runId);
    await bridge.syncWorktreeHead(sha);
    return identity;
  };
  const actions: DeliveryActions = {
    onStage(stage, runId) {
      (progress ??= createProgressReporter({ runId })).onStage(stage);
    },
    async onRunStart(ctx) {
      const bridge = getOrca(ctx.runId);
      if (bridge.observesMainWorktree) {
        await bridge.onRunStart({ devLabel: recipe.developProfile, baseSha: ctx.candidateSha, issueRef, mrRef: mrRef() });
      }
    },
    develop: ctx => edit(ctx, 'develop', recipe.developProfile, ctx.task.write_paths),
    fix: config.auto_fix !== false && recipe.fixProfile ? (ctx, _kind, paths) => edit(ctx, 'fix', recipe.fixProfile!, paths) : undefined,
    async onRework(ctx, state) {
      await publishDelivery(repo, config, recipe.planKey, state, ctx.lease);
    },
    async afterSelfCheck(ctx) {
      const shortSha = ctx.candidateSha.slice(0, 8);
      if (backend instanceof GitLabTaskBackend && recipe.reverify) {
        await backend.updateHandoffRouting(approved.id, { request_id: ctx.requestId, passed_qa_sha: undefined,
          ...(recipe.repairHosts?.length ? { candidate_sha: ctx.candidateSha } : {}),
          last_test_host: undefined, last_test_model: undefined }, { signal: ctx.signal, passedAcceptanceIds: [], publicationRun: ctx.runId });
      }
      const saved = backend instanceof GitLabTaskBackend && !recipe.verificationOnly
        ? await readJsonArtifact<{ candidateSha: string; stage?: string; previousSha?: string; revisedBase?: string; handoff?: unknown }>(store, ctx.runId, `edit-handoff-${ctx.candidateSha}.json`)
        : null;
      if (backend instanceof GitLabTaskBackend && !recipe.verificationOnly && (hotfix || saved?.candidateSha === ctx.candidateSha || !activeMrIid)) {
        const branchName = activeWorkBranch ?? backend.canonicalWorkBranch(approved.id, ctx.task);
        let targetBranch = stack?.targetBranch ?? recipe.targetBranch ?? config.gitlab?.target_branch ?? issueEntry?.routing.target_branch ?? (await currentBranch(repo)) ?? 'main';
        if (!stack && activeMrIid && !hotfix) {
          const finalTarget = resolvedRecipe.finalTargetBranch ?? config.gitlab?.target_branch;
          if (finalTarget && targetBranch !== finalTarget) {
            const liveMr = await backend.getMergeRequestStatus(activeMrIid, ctx.signal, branchName);
            if (liveMr.targetBranch === finalTarget &&
                await backend.isAllowedMrTarget(recipe.planKey, liveMr.targetBranch, targetBranch, finalTarget)) {
              targetBranch = finalTarget;
            }
          }
        }
        const baseBranch = stack?.baseBranch ?? recipe.baseBranch ?? config.gitlab?.base_branch ?? targetBranch;
        backend.assertMergeRoute(branchName, targetBranch, Boolean(hotfix));
        if (recipe.reworkOrigin) {
          if (!activeMrIid || !saved?.previousSha || !isSha(saved.previousSha)) throw new Error('Missing original repair MR or prior commit');
          await backend.checkReworkBranch(activeMrIid, branchName, targetBranch, saved.previousSha, ctx.candidateSha);
        }
        let published: Awaited<ReturnType<typeof checkHotfixPublication>>;
        let first: Awaited<ReturnType<typeof firstHotfixMr>>;
        if (hotfix) {
          if (saved?.candidateSha !== ctx.candidateSha || !saved.previousSha || !isSha(saved.previousSha)) {
            throw new Error('[AW_HOTFIX] 缺少原热修候选交接。');
          }
          const production = await checkProduction(repo, config, backend, hotfix, approved.approval);
          if (saved.previousSha === hotfix.deployed_sha) {
            first = await firstHotfixMr(store, backend, ctx, { ...production, issue: approved.id, source: branchName, mr: activeMrIid });
            if (first?.iid) activeMrIid = first.iid;
          }
          if (activeMrIid) {
            published = await checkHotfixPublication(repo, backend, ctx, {
              ...production, issue: approved.id, mr: activeMrIid, source: branchName, host: hostTag,
              previous: saved.previousSha, stage: saved.stage, first: first?.marker,
            });
          }
        }
        if (activeMrIid && !saved?.previousSha) throw new Error('Missing prior commit for the bound MR');
        if (activeMrIid && !recipe.reworkOrigin && !hotfix) {
          await backend.boundCandidate(activeMrIid, branchName, targetBranch, saved!.previousSha!, ctx.candidateSha);
        }
        if (!published && (!first || first.record)) await pushCandidateBranch(repo, { remote, candidateSha: ctx.candidateSha, branch: branchName, signal: ctx.signal,
          extraProtected: policy ? [policy.production_branch, policy.staging_branch] : undefined,
          createOnly: !activeMrIid, expectedHead: activeMrIid ? saved!.previousSha : undefined,
          revisedBase: activeMrIid && !hotfix && !recipe.reworkOrigin && saved?.revisedBase === baseSha &&
            baseSha === ctx.approval.specRevision ? baseSha : undefined });
        activeWorkBranch = branchName;
        const fileCount = await gitDiffEntries(repo, baseSha, ctx.candidateSha).then(entries => entries.length).catch(() => undefined);
        const devHost = ctx.developer?.actual_host ?? hostname();
        const devModelStr = ctx.developer ? `${ctx.developer.actual_runtime}:${ctx.developer.actual_model}` : recipe.developProfile;
        const selfCmdLine = backend.redact(formatCommandSpec(devTarget, recipe.selfCheckCommand));
        const telemetry = await readJsonArtifact<RunTelemetry>(store, ctx.runId, 'telemetry.json');
        const lastSelf = [...(telemetry?.checks ?? [])].reverse().find(c => c.commandId === recipe.selfCheckCommand);
        const edit = saved?.candidateSha === ctx.candidateSha ? saved : undefined;
        const changes = [
          ...formatBusinessHandoff(edit?.handoff),
          ...(edit?.stage === 'fix' && edit.previousSha && isSha(edit.previousSha) ? ['- **返修前 SHA**：' + edit.previousSha] : []),
          '- **代码起点**：' + baseSha + (fileCount === undefined ? '' : ' · 变更 ' + fileCount + ' 个文件，详见 MR 差异'),
        ];
        const snapshot = () => developmentSnapshot({ planKey: ctx.task.plan_key, gitlabIssue: approved.id, mrIid: activeMrIid }, ctx);
        const mrDesc = [
          '## 关联任务', `Refs #${approved.id}`, ...(first ? [first.marker] : []), '', '## 变更摘要',
          ...changes, snapshot(),
          `- **计划键**：\`${ctx.task.plan_key}\`（设计基线 \`${ctx.approval.designRef}\` @ \`${ctx.approval.specRevision.slice(0, 8)}\`）`,
          `- **工作分支 → 目标分支**：\`${branchName}\` → \`${targetBranch}\``, `- **最新完整 SHA**：\`${ctx.candidateSha}\``,
          ...(stack ? [`- **堆叠上游**：\`${stack.parentPlanKey}\`${stack.parentMrIid ? ` (!${stack.parentMrIid})` : ''} · \`${stack.baseBranch}\`（须先合并上游 MR 再合本单）`] : []),
          `- **开发端 / 请求模型**：\`${hostTag}\` (${devHost}) / \`${devModelStr}\``,
          '', '## 自测与检查', `- 自测命令 \`${recipe.selfCheckCommand}\` (\`${selfCmdLine}\`) → \`PASS\``,
          '', '## 合前说明',
          hotfix ? '生产热修只允许人工合并和发布。发布负责人先用 hotfix status 核对候选、线上版本及回退引用。' :
          '- **SHA 与 QA 核对**：由 `agent-workflow approve --merge` 在合并前自动校验 MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 一致（若有新提交将自动标 `stale` 并退回重验）。',
          `- **源分支与验收**：默认合并后${config.gitlab?.remove_source_branch === false ? '保留' : '删除'}源分支，合并后按项目流程完成验收；实时 QA 结论见下方评论区。`,
        ].join('\n');
        if (first?.record) {
          const record = first.record;
          await ctx.lease.fenced(() => store.writeArtifact(ctx.runId, createIntent, record));
        }
        const mr = published && !published.pendingRepair ? published : await backend.ensureMergeRequest({
          issueIid: approved.id, sourceBranch: branchName, targetBranch,
          title: `${ctx.task.depth === 'bug_fix' ? 'fix' : 'feat'}(${ctx.task.plan_key}): ${ctx.task.title ?? ctx.task.plan_key} (Refs #${approved.id})`,
          description: mrDesc, signal: ctx.signal,
          hotfix: Boolean(hotfix),
          pinned: activeMrIid ? { iid: activeMrIid, sha: ctx.candidateSha, ordinary: !recipe.reworkOrigin && !hotfix } : undefined,
        });
        activeMrIid = mr.iid;
        if (hotfix) await checkHotfixMr(repo, backend, activeMrIid, branchName, hotfix, ctx.candidateSha);
        const persisted = await readJsonArtifact<SavedRecipe>(store, ctx.runId, 'local-recipe.json');
        if (persisted && (!published || published.pendingFirst)) {
          await ctx.lease.fenced(() => store.writeArtifact(ctx.runId, 'local-recipe.json', JSON.stringify({
            ...persisted, recipe: { ...persisted.recipe, baseSha, baseBranch, targetBranch, workBranch: branchName, mrIid: activeMrIid },
          })));
        }
        await backend.updateHandoffRouting(approved.id, {
          ...(resolvedRecipe.finalTargetBranch ? { final_target_branch: resolvedRecipe.finalTargetBranch } : {}),
          base_branch: baseBranch, base_sha: baseSha, target_branch: targetBranch, work_branch: branchName, passed_qa_sha: undefined,
          request_id: recipe.reworkOrigin ? ctx.runId : undefined,
          candidate_sha: ctx.candidateSha, mr_iid: activeMrIid, last_dev_host: hostTag, last_dev_model: devModelStr,
        }, { signal: ctx.signal, publicationRun: ctx.runId });
        if (first) await ctx.lease.fenced(() => store.writeArtifact(ctx.runId, createIntent, 'null'));
        await backend.setStage(approved.id, 'stage:ready-test', { claimHost: hostTag, signal: ctx.signal, publicationRun: ctx.runId });
        if (!published?.replied) await backend.postReply(approved.id, 'dev_handoff', [
          `### [开发交接] Round ${ctx.round}`,
          ...changes, snapshot(),
          `- **执行机器 / 请求模型**：\`${hostTag}\` (${devHost}) / \`${devModelStr}\``,
          `- **工作分支**：\`${branchName}\` → 目标 \`${targetBranch}\``,
          `- **候选完整 SHA**：\`${ctx.candidateSha}\``,
          `- **关联 MR**：!${activeMrIid}${mr.webUrl ? ` (${mr.webUrl})` : ''}`,
          ...(ctx.task.forbidden_paths?.length ? [`- **物理红线核对**：已通过静态门禁，未触碰 \`${ctx.task.forbidden_paths.join('、')}\``] : []),
          `- **自测环境与命令**：${devTopology} · \`${selfCmdLine}\` → \`PASS\`${lastSelf ? ` (${(lastSelf.durationMs / 1000).toFixed(1)}s${lastSelf.tapSummary ? `, ${lastSelf.tapSummary}` : ''})` : ''}`,
          '- **下一步**：已自动推分支建 MR 并切 `stage:ready-test`，进入独立 QA 验收。',
        ].join('\n'), ctx.signal);
      }
      await store.appendTranscript(ctx.runId, { type: 'workflow', text: `[stage:ReadyForTest] ${recipe.planKey} · ${shortSha} -> QA ${qaLabel}` });
      await getOrca(ctx.runId).onHandoffReady({ workBranch: activeWorkBranch, shortSha, qaLabel, issueRef, mrRef: mrRef() });
    },
    async check(ctx, command, clientId) {
      const { executor: activeExec, target: activeTarget } = stageEnv(ctx);
      const started = Date.now(), request = connection(ctx, command, clientId);
      const res = activeExec instanceof LocalExecutor ? await activeExec.execute(request) : await (() => {
        const stage = ctx.stage === 'ReadyForTest' ? 'Testing' : ctx.stage;
        if (stage !== 'SelfChecking' && stage !== 'Testing') throw new Error('Unexpected remote stage');
        return remoteCheck(repo, ctx.runId, activeExec, request, { candidateSha: ctx.candidateSha,
          commandId: ctx.stage === 'ReadyForTest' || ctx.retryFromRequestId ? clientId : command, clientRequestId: clientId, stage, resumePaused: true }, ctx.lease);
      })();
      const evidenceRef = ctx.stage === 'ReadyForTest' ? `fixed-${clientId}.json` : ctx.stage === 'Testing' ? `supplement-${clientId}.json`
        : res.exitCode === 1 && !res.aborted && !res.timedOut && !res.transportUncertain ? `self-${clientId}.json` : undefined;
      const durationMs = Date.now() - started;
      const tapSummary = res.tapSummary ?? parseTapSummary(res.stdout);
      progress?.onCheck(command, res.exitCode, durationMs, tapSummary);
      await recordTelemetry(store, ctx.runId, data => {
        if (evidenceRef !== undefined && data.checks.some(entry => entry.stage === ctx.stage && entry.commandId === command &&
            entry.evidenceRef === evidenceRef && entry.exitCode === res.exitCode)) return;
        data.checks.push({ commandId: command, commandLine: formatCommandSpec(activeTarget, command), stage: ctx.stage,
          exitCode: res.exitCode, durationMs, tapSummary, evidenceRef });
      });
      return res;
    },
    async cancelRemote(state) {
      if (!state.requestId) return;
      const entries: [RemoteIntentRequest['stage'] | 'ReadyForTest', readonly string[], typeof devExecutor][] = [
        ['SelfChecking', [recipe.selfCheckCommand], devExecutor],
        ['Testing', recipe.supplementCommands, qaExecutor],
        ['ReadyForTest', [...new Set([...(recipe.fixedCheckCommands ?? []), ...Object.keys(qaTarget.build_checks ?? {}),
          ...quickFixPolicy?.standard_checks ?? [], ...Object.values(quickFixPolicy?.checks_by_path ?? {}).flat()])], qaExecutor],
      ];
      for (const [stage, commands, exec] of entries) {
        if (exec instanceof LocalExecutor) continue;
        await Promise.all(commands.map(command => {
          const clientRequestId = deliveryClientId(state.requestId!, stage, command);
          return cancelRemoteIntent(repo, state.runId, { candidateSha: state.candidateSha,
            commandId: stage === 'ReadyForTest' || state.retryFromRequestId ? clientRequestId : command,
            stage: stage === 'ReadyForTest' ? 'Testing' : stage, clientRequestId },
          { cancel: (identity, jobId) => exec.cancel({ ...identity, commandId: command, projectRoot: repo, timeoutMs: 5000 }, jobId) });
        }));
      }
    },
    async prepareEnvironment(ctx) {
      const { lifecycle, executor, target } = stageEnv(ctx);
      if (executor instanceof LocalExecutor && target.kind === 'local' && Object.hasOwn(target.commands, 'preflight')) {
        const pre = await executor.execute(connection(ctx, 'preflight', `${ctx.requestId}-preflight`));
        if (pre.exitCode !== 0) throw new Error(`Environment preflight check failed: ${(pre.stderr || pre.stdout).slice(0, 240)}`);
      }
      for (const stage of ['prepare', 'reset_data']) {
        if ((await lifecycle.execute(connection(ctx, stage, ctx.requestId))).exitCode !== 0) throw new Error(`Environment ${stage} failed`);
      }
    },
    async teardownEnvironment(ctx) {
      const { lifecycle } = stageEnv(ctx);
      if ((await lifecycle.execute(connection({ ...ctx, signal: undefined }, 'teardown', ctx.requestId))).exitCode !== 0) throw new Error('Environment teardown failed');
    },
    async inspectEnvironment(ctx) {
      const { lifecycle } = stageEnv(ctx);
      const receipt = await lifecycle.execute(connection(ctx, 'verify_identity', ctx.requestId));
      if (receipt.exitCode !== 0 || receipt.timedOut || receipt.aborted) throw new Error('Environment identity command failed');
      const { candidate_sha, build_id } = JSON.parse(receipt.stdout);
      return { candidateSha: candidate_sha, buildId: build_id };
    },
    parallelChecks: qaTarget.kind === 'gitlab-ci' ? qaTarget.parallel_checks : undefined,
    expectedRefSha: qaTarget.kind === 'gitlab-ci' ? qaTarget.expected_ref_sha : undefined,
    beforeQa(handoff) {
      assertIndependentQaHost(config, handoff.actual_host);
      for (const host of recipe.repairHosts ?? []) assertIndependentQaHost(config, host);
    },
    async test(ctx) {
      await store.appendTranscript(ctx.runId, { type: 'workflow', text: `[stage:Testing] ${recipe.planKey} · ${qaLabel}`,
        runtime: config.runtimes[qaProfile.runtime]?.kind, model: qaProfile.model });
      const bridge = getOrca(ctx.runId);
      await bridge.onRunStart({ devLabel: `${ctx.handoff.actual_runtime}:${ctx.handoff.actual_model}`,
        taskBranch: taskBranchForOrca(), baseSha: ctx.candidateSha, issueRef, mrRef: mrRef() });
      await bridge.syncWorktreeHead(ctx.candidateSha);
      await bridge.onWorktreeActive(ctx.cwd, 'qa', qaLabel, issueRef, mrRef());
      if (backend instanceof GitLabTaskBackend) {
        await backend.setStage(approved.id, 'stage:in-test', { claimHost: hostTag, signal: ctx.signal, publicationRun: ctx.runId });
        await backend.postReply(approved.id, 'claim_test', `认领｜独立测试｜${hostTag}/${qaLabel}｜核验候选 ${ctx.candidateSha}`, ctx.signal);
      }
      const route = routeTest({ risks: ctx.task.risks, escalated: ctx.selection?.mode === 'standard' &&
        (initial?.mode === 'quick' || ctx.selection.reasons.some(r => r.startsWith('sensitive-'))), supplementCommandIds: ctx.supplementCommands,
        requiredAcceptanceIds: ctx.task.acceptance?.filter(ac => ac.required).map(ac => ac.id) ?? [] });
      const bindings = qaTarget.kind === 'gitlab-ci'
        ? qaTarget.expected_ref_sha
          ? 'command receipts match candidate_sha/client_request_id/verify_command_id, pipeline ref_sha and any job commit SHA are pinned, and receipt build_id is verified'
          : 'ref name matched; command receipts match candidate_sha/client_request_id/verify_command_id and job status'
        : 'command receipts match candidate_sha/request; environment identity checked via verify_identity' +
          (qaTarget.kind === 'ssh' ? '; optional SSH receipt build_id is not compared against expected_build_id' : '');
      const pinning = qaTarget.kind === 'gitlab-ci' && !qaTarget.expected_ref_sha
        ? '; expected_ref_sha is not pinned, so pipeline/job commit SHA and expected receipt build_id were not enforced.' : '.';
      const report = async (proofs: readonly { evidence_ref: string }[], allowSupplement: boolean) => {
        const refs: EvidenceRef[] = proofs.map(proof => ({ level: 1, path: proof.evidence_ref }));
        const requiredArtifactNotes = new Set<string>();
        const scratch: string[] = [];
        const maxLevel = route.evidenceLevel === 2 ? 2 : 3;
        const evidence = await (async () => {
          const budget = 12_288;
          let remaining = budget;
          const alwaysLoaded: Awaited<ReturnType<typeof loadEvidence>> = [];
          if (qaTarget.kind === 'gitlab-ci' && qaExecutor instanceof GitLabCIExecutor && qaTarget.artifact_paths.length) {
            const required = qaTarget.artifact_paths.filter(ref => ref.always_load === true);
            const normal = qaTarget.artifact_paths.filter(ref => ref.always_load !== true && ref.level <= maxLevel);
            const jobs = new Set((await Promise.all(proofs.map(async proof =>
              JSON.parse(await store.readArtifact(ctx.runId, proof.evidence_ref) ?? 'null')?.jobId)))
              .filter((id): id is string => typeof id === 'string' && /^[1-9][0-9]*$/.test(id)));
            const warn = (path: string, reason: string) =>
              requiredArtifactNotes.add(`${redactText(path, environmentSecrets())}: ${reason}`);
            const download = async (job: string, selected: typeof required) => {
              if (!selected.length) return [];
              const dir = await mkdtemp(resolve(ctx.evidenceRoot, '.ci-evidence-'));
              scratch.push(dir);
              return (await qaExecutor.downloadArtifacts(job, dir, maxLevel, selected, ctx.signal))
                .map(ref => ({ ...ref, evidencePath: `${basename(dir)}/${ref.path}` }));
            };
            // Keep up to 4 KiB for sealed command receipt bodies, using only the space they actually need.
            const receipts = required.length ? await loadEvidence(ctx.evidenceRoot, refs, route.evidenceLevel, 4096) : [];
            const reserve = receipts.reduce((bytes, item) => bytes + Buffer.byteLength(item.text), 0);
            type Candidate = { item: (typeof alwaysLoaded)[number]; bytes: number };
            const requiredByPath = new Map(required.map(ref => [ref.path, {
              copies: [] as Candidate[], first: undefined as Candidate | undefined, readFailed: false, slotLimited: false,
            }]));
            let slots = Math.max(0, 64 - refs.length);
            if (!jobs.size) for (const ref of required) warn(ref.path, 'no verification job');
            for (const job of jobs) {
              const selected = required.slice(0, slots);
              for (const ref of required.slice(slots)) requiredByPath.get(ref.path)!.slotLimited = true;
              slots -= selected.length;
              const downloaded = new Map((await download(job, selected)).map(ref => [ref.path, ref.evidencePath]));
              for (const ref of selected) {
                const entry = requiredByPath.get(ref.path)!;
                const path = downloaded.get(ref.path);
                const [item] = path ? await loadEvidence(ctx.evidenceRoot, [{ path, level: 1 }], 1, 65_536)
                  .catch(() => []) : [];
                if (item) entry.copies.push({ item, bytes: Buffer.byteLength(item.text) });
                else entry.readFailed = true;
              }
            }
            for (const job of jobs) {
              if (!slots) break;
              for (const ref of await download(job, normal.slice(0, slots))) {
                refs.push({ level: ref.level, path: ref.evidencePath });
                slots--;
              }
            }
            const admit = ({ item, bytes }: Candidate) => {
              alwaysLoaded.push(item);
              remaining -= bytes;
            };
            // Prefer later receipts and give each path a chance to load one copy before adding extras.
            for (const entry of requiredByPath.values()) {
              entry.copies.reverse();
              entry.first = entry.copies.find(copy => copy.bytes <= remaining - reserve);
              if (entry.first) admit(entry.first);
            }
            for (const [path, { copies, first, readFailed, slotLimited }] of requiredByPath) {
              const seen = new Set(first ? [first.item.text] : []);
              let loadedCount = first ? 1 : 0;
              let budgetExceeded = false;
              for (const copy of copies) {
                if (seen.has(copy.item.text)) continue;
                seen.add(copy.item.text);
                if (copy.bytes > remaining - reserve) {
                  budgetExceeded = true;
                  continue;
                }
                admit(copy);
                loadedCount++;
              }
              if (loadedCount === 0) {
                if (budgetExceeded) warn(path, 'text byte budget exceeded');
                if (readFailed) warn(path, 'missing, unreadable, oversized or non-text');
                if (slotLimited) warn(path, 'download reference limit');
              } else if (budgetExceeded) {
                warn(path, 'text byte budget exceeded (additional job copy omitted)');
              }
            }
          }
          return [...alwaysLoaded, ...await loadEvidence(ctx.evidenceRoot, refs, route.evidenceLevel, remaining)];
        })().finally(() => Promise.all(scratch.map(path => rm(path, { recursive: true, force: true }))));
        return invoke(ctx, recipe.testProfile, 'test', {
          instructions: 'Perform an independent adversarial QA audit without modifying any files: ' +
            `(1) The engine has authenticated the sealed evidence bindings (${bindings}) and the pass gate requires exit_code === 0${pinning} Check each receipt in directives.evidence for its exit_code and verify coverage of every required AC. Report failed if any receipt has a nonzero exit_code; ` +
            '(2) Audit context_pack.candidate_audit for scope, forbidden_paths and behavior against approval.designRef (Read full file if context_pack.design_truncated). ' +
            `If changed_files_truncated === true, diff_truncated === true, or diff_error is present, seek missing changes with read-only tools${QA_BASELINE_GUIDANCE}. Deleted files or old lines need baseline evidence. Keep status="inconclusive" if required baseline diff evidence is unavailable; ` +
            '(3) Verify new/changed tests assert behavior. Fail inadequate tests as test_defect and implementation bugs as product_defect. ' +
            `Step 1 (all risk levels, mandatory; current risk_level=${route.riskLevel}): Complete (1)–(3). Check context_pack.design_excerpt and directives.required_artifact_warnings. ` +
            'Step 2 (bounded expansion): Use Read/Glob/Grep on relevant files if route.riskLevel === "high", a diff trigger in (2) applies, design_truncated === true, context_pack.design_excerpt is missing or empty, directives.receipt_bodies_omitted === true, or Step 1 reveals anomalies or integration boundaries. For incomplete design, read the frozen approval.designRef at approval.specRevision. With risk_level=low, complete context, no errors and a clean Step 1, converge to final JSON. ' +
            'Probe integration counterexamples. Summarize in natural Chinese. Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha. Use this order: ① 阻断缺陷（含文件:行号与复现/反例；通过时省略）→ ② 覆盖缺口与人工实测项 → ③ 结论. Distinguish mocks, integrations and deployed tests. Mocks never prove deployment. Omit evidence filenames. ' +
            'Return a single raw JSON object per result.schema.json using only directives.required_result_shape keys and real values. Headless: JSON alone. Orca: end with one ```json fence. ' +
            'For every executed AC copy producer and evidence_ref from its receipt verbatim. Omit failure_kind on a pass. ' +
            'Static defects: fail overall even if checks pass. Cite the AC and defect in summary. Keep real command outcomes. Never invent qa_supplement. ' +
            'Use JSON booleans for executed. For an unexecuted AC use skipped or not_run and a null evidence_ref.' +
            (allowSupplement && route.supplementCommandIds.length
              ? ' If any required AC declares a command not yet present in directives.evidence[*].command_id (or more evidence is needed), return ONLY {"supplement_commands":[...]} with configured IDs first so the engine seals it.'
              : route.supplementCommandIds.length
                ? ' Supplement rounds are exhausted; do NOT return {"supplement_commands":...}. You MUST return the final QA verdict JSON matching directives.required_result_shape now.'
                : ''),
          input_only: 'Omit route and session_id. Never infer counts from truncated evidence.',
          required_result_shape: {
            request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId,
            status: '<passed | failed | blocked | inconclusive>',
            failure_kind: '<failed: product_defect | test_defect | design_defect; ' +
              'blocked: blocked | environment | permissions | quota | version_mismatch; ' +
              'inconclusive: inconclusive | insufficient_evidence; omit when passed>',
            summary: '<中文验收结论，先说影响判断的失败或覆盖缺口，按需说明依据与复测入口>',
            actual_runtime: '<identity.actual_runtime>', actual_model: '<identity.actual_model>', actual_host: '<identity.actual_host>',
            acceptance: [{
              acceptance_id: '<task acceptance ID>', executed: '<boolean>', status: '<passed | failed | skipped | not_run>',
              producer: '<dev_self_check | ci_fixed | qa_supplement>',
              runner_host: '<actual host that ran the check>',
              actual_runtime: '<actual runtime>', actual_model: '<actual model>', evidence_ref: '<exact evidence_ref from receipt>',
            }],
          },
          route, build_id: ctx.buildId, session_id: ctx.sessionId, evidence: [...proofs, ...evidence],
          ...(requiredArtifactNotes.size ? { required_artifact_warnings: [...requiredArtifactNotes] } : {}),
        }, [], qaBaseline && { readOnlyDirs: [qaBaseline.dir], qaBaseline: qaBaseline.metadata });
      };
      let diagnostic: string | undefined;
      const qaBaseline = await prepareQaBaselineBundle({
        repo, baseSha: input.baseSha, candidateSha: ctx.candidateSha, task: ctx.task, approval: ctx.approval,
        onDiagnostic: text => { diagnostic = text; },
      });
      try {
        if (diagnostic) {
          await store.appendTranscript(ctx.runId, { type: 'workflow', text: diagnostic });
          progress?.onNotice(diagnostic);
        }
        const supplementProofs = new Map<string, Awaited<ReturnType<typeof ctx.supplement>>>();
        let allowSupplement = MAX_QA_SUPPLEMENT_ROUNDS > 0 && route.supplementCommandIds.length > 0;
        let reply = await report(ctx.fixedEvidence, allowSupplement);
        for (let round = 0; allowSupplement && round < MAX_QA_SUPPLEMENT_ROUNDS && Array.isArray(reply.body?.supplement_commands); round++) {
          const ids = reply.body.supplement_commands as unknown[];
          if (!ids.length || ids.some(id => typeof id !== 'string') || ids.length > 16) throw new Error('Invalid supplement request');
          const fresh = [...new Set(ids as string[])].filter(id => !supplementProofs.has(id));
          if (supplementProofs.size + fresh.length > 16) throw new Error('Invalid supplement request');
          for (const id of fresh) supplementProofs.set(id, await ctx.supplement(id, ctx.candidateSha));
          allowSupplement = fresh.length > 0 && round + 1 < MAX_QA_SUPPLEMENT_ROUNDS &&
            route.supplementCommandIds.some(id => !supplementProofs.has(id));
          reply = await report([...ctx.fixedEvidence, ...supplementProofs.values()], allowSupplement);
        }
        // The adapter owns the runtime identity, including when the model omits it.
        const verdict = isPlainObject(reply.body) ? { ...reply.body, ...reply.identity } : reply.body;
        const normalized = normalizeQaReportIdentity(verdict, {
          context: { route, session_id: ctx.sessionId },
          requestId: ctx.requestId, candidateSha: ctx.candidateSha, baseSha: input.baseSha, buildId: ctx.buildId,
          receipts: [...ctx.fixedEvidence, ...supplementProofs.values()], acceptance: ctx.task.acceptance,
        });
        for (const text of normalized.notes) await store.appendTranscript(ctx.runId, { type: 'workflow', text });
        return { ...(normalized.body as object), ...reply.identity };
      } finally {
        await qaBaseline?.cleanup();
      }
    },
    mergeHead: async (candidate, runId) => {
      if (!(backend instanceof GitLabTaskBackend)) return resolveCommit(repo, recipe.mergeRef ?? `refs/agent-workflow/runs/${runId}`);
      if (testOnly && !activeMrIid) return candidate;
      if (!activeMrIid) throw new Error('A GitLab MR IID is required');
      if (hotfix) {
        await checkProduction(repo, config, backend, hotfix, approved.approval);
        await checkHotfixMr(repo, backend, activeMrIid, activeWorkBranch!, hotfix, candidate);
      }
      return backend.getMergeRequestHeadSha(activeMrIid);
    },
  };
  const input: DeliveryInput = { ...recipe, baseSha, repo, backend, task: approved.task, approval: approved.approval,
    buildChecks: qaTarget.build_checks, quickFixPolicy, expectedBuildId: qaEnv.expected_build_id, devExpectedBuildId: devEnv.expected_build_id, ...timeouts,
    fastFixOnCheckFailure: config.fast_fix_on_check_failure !== false && !recipe.verificationOnly && !recipe.reverify && Boolean(actions.fix),
    stageStallTimeoutMs: config.stage_stall_timeout_ms,
    reverifyFromRunId: undefined, reverifyDepth: undefined, reverifyAttempts: undefined, reworkStart: undefined };
  const resolvedRecipe: DeliveryRecipe = {
    ...recipe, baseSha, gitlabIssue: issueRef ?? null, ...(activeMrIid ? { mrIid: activeMrIid } : {}),
    ...(issueEntry ? { finalTargetBranch: hotfix?.production_branch ?? config.gitlab?.target_branch ?? issueEntry.routing.final_target_branch ??
      recipe.targetBranch ?? issueEntry.routing.target_branch } : {}),
    ...(stack ? { baseBranch: stack.baseBranch, targetBranch: stack.targetBranch } : {}),
  };
  return {
    input, actions, resolvedRecipe, stopProgress: () => progress?.stop(),
    async settleOrca(runId: string, state: DeliveryState) {
      const draft = await readJsonArtifact<OrcaDraft>(store, runId, 'orca-draft.json');
      if (draft?.baseSha && draft.baseSha !== state.candidateSha) await clearOrcaDraft(repo, store, runId);
      const changed = state.stage === 'AwaitingMerge'
        ? (await gitDiffEntries(repo, baseSha, state.candidateSha).catch(() => [])).map(entry => entry.path) : [];
      const devLabel = state.developer ? `${state.developer.actual_runtime}:${state.developer.actual_model}` : recipe.developProfile;
      await getOrca(runId).onRunSettled({
        stage: state.stage, qa: state.qa, devLabel, qaLabel, candidateSha: state.candidateSha,
        issueRef, mrRef: mrRef(), changedFiles: changed,
      });
      try {
        const [telemetry, prior] = await Promise.all([readJsonArtifact<RunTelemetry>(store, runId, 'telemetry.json'), store.readArtifact(runId, 'run-summary.md')]);
        if (telemetry && prior && !prior.includes('## Telemetry')) {
          await store.writeArtifact(runId, 'run-summary.md', [
            prior.trimEnd(), '', '## Telemetry', `- Topology: ${topologySummary}`,
            ...telemetry.stages.map(s => `- Stage ${s.stage} (${s.surface}): ${s.runtime}:${s.model} in ${(s.durationMs / 1000).toFixed(1)}s${s.sessionId ? ` [${s.sessionId}]` : ''}`),
            ...telemetry.checks.map(c => `- Check ${c.commandId} (${c.stage}): exit=${c.exitCode ?? '?'} in ${(c.durationMs / 1000).toFixed(1)}s${c.tapSummary ? ` (${c.tapSummary})` : ''}`),
            ...(state.productFixes + state.testFixes > 0 && state.stage === 'AwaitingMerge'
              ? ['- Compound tip: repairs occurred; consider capturing reusable insight via `project-compound` in `docs/solutions/`.'] : []),
            '',
          ].join('\n'));
        }
      } catch { /* non-fatal summary enrichment */ }
    },
  };
}

export async function readWorkflowInput(repo: string, path: string | undefined, flag: '--request' | '--recipe',
  mode: 'design' | 'delivery'): Promise<unknown> {
  if (path !== undefined) return readData(path);
  const paths = (mode === 'design' ? ['design.json'] : ['delivery.json', 'delivery-recipe.yaml'])
    .map(file => resolve(repo, '.workflow', file));
  for (const candidate of paths) {
    try { return await readData(candidate); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  throw new Error(`No workflow file found at ${paths.join(' or ')}. Use ${flag} FILE to specify a path.`);
}

export async function resolveApprovedTask(repo: string, config: AgentConfig, planKey: string): Promise<DeliveryEntry | undefined> {
  const backend = taskBackend(repo, config);
  if (backend instanceof GitLabTaskBackend) {
    const entry = await backend.getEntry(planKey);
    return entry ? { id: entry.id, task: entry.task, stage: entry.stage, routing: entry.routing } : undefined;
  }
  const item = await backend.get(planKey);
  return item ? { task: item.task } : undefined;
}

export async function runWorkflowCommand(mode: string, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { project: { type: 'string' }, request: { type: 'string' }, approve: { type: 'boolean' },
    'plan-key': { type: 'string' }, commit: { type: 'string' }, global: { type: 'string' }, override: { type: 'string' },
    issue: { type: 'string', multiple: true }, 'issue-digest': { type: 'string', multiple: true },
    preview: { type: 'boolean' }, brief: { type: 'boolean' }, 'probe-qa': { type: 'boolean' } } });
  const iid = values.issue?.[0], digest = values['issue-digest']?.[0];
  if ((values.brief || values.preview || values.issue || values['issue-digest']) && (mode !== 'design' || !values.approve)) {
    throw new Error('Issue adoption and --brief require design approval');
  }
  if ((values.preview || values.issue || values['issue-digest']) &&
      (values.issue?.length !== 1 || (values.preview ? digest !== undefined : values['issue-digest']?.length !== 1))) {
    throw new Error('Use --issue IID with either --preview or --issue-digest HEX');
  }
  if (values.request === '') throw new Error('A local workflow --request file is required');
  const repo = resolve(values.project ?? '.');
  if (mode === 'design') {
    if (values['probe-qa']) throw new Error('--probe-qa requires delivery');
    const request = await readWorkflowInput(repo, values.request, '--request', 'design');
    const plan = request as { tasks: TaskSpec[]; approval?: DesignApproval };
    if (values.approve && !plan.approval) throw new Error('Approval requires a design path and SHA');
    const opts = { projectRoot: repo, globalPath: values.global, overridePath: values.override,
      planKey: values['plan-key'] ?? (plan.tasks.length === 1 ? plan.tasks[0]?.plan_key : undefined) };
    const backendCfg = values.approve ? await loadTaskBackendConfig(opts) : undefined;
    const actors = values.approve && backendCfg?.gitlab ? await loadTriggerActors(opts) : undefined;
    const fullCfg = values.approve ? (await loadOptionalApproveConfig(opts))?.config : undefined;
    if (values.approve) for (const task of plan.tasks) {
      const taskConfig = task.plan_key === opts.planKey ? fullCfg
        : (await loadOptionalApproveConfig({ ...opts, planKey: task.plan_key }))?.config;
      if (task.hotfix) {
        if (!taskConfig?.gitlab || !plan.approval) throw new Error('Hotfix requires a registered GitLab project');
        const api = new GitLabTaskBackend(repo, taskConfig.gitlab, taskConfig.allowed_trigger_users, taskConfig.delivery_policy);
        checkProductionTargets(taskConfig, taskConfig.profiles.dev ? 'dev' : undefined, taskConfig.profiles.qa ? 'qa' : undefined);
        await checkProduction(repo, taskConfig, api, task.hotfix, plan.approval);
      }
      if (!taskConfig) continue;
      const qa = taskConfig.profiles.qa ?? taskConfig.profiles[taskConfig.default_profile]!;
      const target = taskConfig.execution_targets[qa.execution_target]!;
      validateTaskAcceptanceChecks(task, target, { strictOptionalPreflight: target.kind === 'local' });
    }
    const backend = values.approve ? taskBackend(repo, { ...backendCfg, allowed_trigger_users: actors, delivery_policy: fullCfg?.delivery_policy }) : undefined;
    const environmentSummary = fullCfg ? formatTopologySummary(fullCfg) : undefined;
    const result = await runDesign(repo, { tasks: plan.tasks, approval: values.approve && iid === undefined ? plan.approval : undefined },
      backend, environmentSummary ? { environmentSummary } : undefined);
    if (iid !== undefined) {
      if (!(backend instanceof GitLabTaskBackend) || !plan.approval) throw new Error('--issue requires GitLab and an approved design');
      const target = await backend.approveIssue(plan.approval, plan.tasks, { iid, digest, environmentSummary });
      if ('issue_digest' in target) {
        console.log(JSON.stringify(target, null, 2));
        return 0;
      }
      result.published = [target];
    }
    console.log(JSON.stringify(values.brief ? { routes: result.routes, published: result.published } : result, null, 2));
    return 0;
  }
  let planKey = values['plan-key'];
  let recipe: DeliveryRecipe | undefined;
  let fallback: TaskSpec | undefined;
  if (!planKey) {
    try {
      recipe = await readWorkflowInput(repo, values.request, '--request', 'delivery') as DeliveryRecipe;
      planKey = recipe.planKey;
    } catch (error) {
      if (values.request !== undefined || !(error instanceof Error) || !error.message.startsWith('No workflow file found')) throw error;
      const design = await readWorkflowInput(repo, undefined, '--request', 'design').catch(() => undefined) as { tasks?: TaskSpec[] } | undefined;
      if (design?.tasks?.length !== 1) throw error;
      fallback = design.tasks[0]!;
      planKey = fallback.plan_key;
    }
  }
  if (!planKey) throw new Error('A delivery plan key is required');
  await assertWorktreeCapability(repo);
  const { config, config_hash, overrideSnapshot } = await loadConfig({
    projectRoot: repo, globalPath: values.global, overridePath: values.override, planKey,
  });
  if (!recipe) {
    const entry = (await resolveApprovedTask(repo, config, planKey)) ?? (fallback && { task: fallback });
    if (!entry) throw new Error('Approved delivery task not found');
    recipe = deriveDeliveryRecipe(config, planKey, entry, values.commit);
  }
  if (values.commit) recipe = { ...recipe, candidateSha: values.commit };
  const state = await beginDelivery(repo, config, config_hash, recipe,
    { overrideSnapshot: overrideSnapshot(), probe: values['probe-qa'] });
  console.log(JSON.stringify(state, null, 2));
  return state.exitCode;
}

export async function beginDelivery(repo: string, config: AgentConfig, configHash: string, recipe: DeliveryRecipe,
  execution: { runId?: string; requestId?: string; signal?: AbortSignal; recoverUnstarted?: boolean;
    reworkStart?: DeliveryInput['reworkStart'];
    lineageFixes?: DeliveryInput['lineageFixes'];
    canReviewReverifyDefect?: boolean;
    reworkClaim?: { parent: string; task: TaskSpec; approval: DesignApproval; validate: () => Promise<void> };
    overrideSnapshot?: Record<string, unknown>; probe?: boolean | (() => Promise<void>); timeouts?: ReturnType<typeof resolveEffectiveTimeouts>;
    reverifyFrom?: { runId: string; requestId: string; specRevision: string; task: TaskSpec; approval: DesignApproval;
      repairBase?: string };
    reserveReverify?: (runId: string, beforeReserve?: () => Promise<void>) =>
      Promise<Pick<DeliveryInput, 'reverifyFromRunId' | 'reverifyDepth' | 'reverifyAttempts'>> } = {},
  request?: TestRequest) {
  if (Boolean(execution.reverifyFrom) !== Boolean(recipe.reverify) ||
      Boolean(execution.reserveReverify) !== Boolean(recipe.reverify)) {
    throw new Error('Use the authorized reverify command');
  }
  const { timeouts = resolveEffectiveTimeouts(config), reverifyFrom, reserveReverify, reworkClaim, ...runOptions } = execution;
  if (recipe.reworkOrigin || (recipe.premergeReason !== undefined && !recipe.reverify) || execution.reworkStart || reworkClaim) {
    if (!reworkClaim || !execution.reworkStart || !config.gitlab || request || recipe.reverify ||
        recipe.verificationOnly || recipe.candidateSha || recipe.reworkOrigin !== reworkClaim.parent) {
      throw new Error('Use the authorized rework command');
    }
  }
  const { devProfile, qaProfile } = deliveryProfiles(config, recipe);
  validateRecipeTargetCommands(recipe, config.execution_targets[devProfile.execution_target]!, config.execution_targets[qaProfile.execution_target]!);
  const runId = execution.runId ?? randomUUID();
  const backend = taskBackend(repo, config);
  if (backend instanceof GitLabTaskBackend) {
    validateGitLabRef(recipe);
    if (request) recipe = { ...recipe, gitlabIssue: request.issue, verificationOnly: true };
  }
  const preflight = typeof execution.probe === 'function' ? execution.probe : execution.probe
    ? () => requireQaProbe(config, repo, recipe.testProfile, execution.signal) : undefined;
  const prepare = () => deliveryRecipe(repo, config, recipe, true, { timeouts });
  let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
  let reservation: Awaited<ReturnType<NonNullable<typeof reserveReverify>>> | undefined;
  const prepareReverify = async (checkHandoff?: () => Promise<void>) => {
    reservation = await reserveReverify!(runId, async () => {
      await preflight?.();
      prepared = await prepare();
      if (!isDeepStrictEqual(prepared.input.task, reverifyFrom!.task) ||
          !isDeepStrictEqual(prepared.input.approval, reverifyFrom!.approval)) {
        throw new Error('Approved design or task changed since the candidate handoff');
      }
      await checkHandoff?.();
    });
  };
  const start = async () => {
    const { input, actions, resolvedRecipe, settleOrca, stopProgress } = prepared ?? await prepare();
    try {
      const state = await runDelivery({ ...input, ...runOptions, ...reservation, reviewQaFindings: true, runId, configHash, recipe: resolvedRecipe }, actions);
      if (state.stage === 'Cancelled') await clearTaskOverrides(repo, recipe.planKey);
      await publishDelivery(repo, config, recipe.planKey, state);
      await settleOrca(runId, state);
      return state;
    } finally {
      stopProgress();
    }
  };
  if (backend instanceof GitLabTaskBackend) {
    const binding = execution.reworkStart ? { ...recipe, candidateSha: execution.reworkStart.landed } : recipe;
    return backend.withDeliveryLease(binding, runId, false, start, request, {
      guardPublication: true, reworkFrom: reworkClaim?.parent, reverifyFrom, ...(reserveReverify ? { beforeClaim: prepareReverify } : reworkClaim ? {
        beforeClaim: async check => {
          prepared = await prepare();
          if (!isDeepStrictEqual(prepared.input.task, reworkClaim.task) ||
              !isDeepStrictEqual(prepared.input.approval, reworkClaim.approval)) throw new Error('Rework approval changed');
          await reworkClaim.validate();
          await check();
        },
      } : {
        beforeClaim: async check => {
          await preflight?.();
          prepared = await prepare();
          await check();
        },
      }),
    });
  }
  if (reserveReverify) await prepareReverify();
  else await preflight?.();
  return start();
}

export type SavedRecipe = { recipe: DeliveryRecipe; configHash: string };
export async function savedRecipe(repo: string, runId: string): Promise<SavedRecipe> {
  const body = await new FileStateStore(repo).readArtifact(runId, 'local-recipe.json');
  if (!body) throw new Error('This run has no persisted local delivery recipe');
  return JSON.parse(body) as SavedRecipe;
}

export async function requireQaProbe(config: AgentConfig, repo: string, profileName: string, signal?: AbortSignal) {
  const result = await probeQa(config, repo, profileName, signal);
  if (!result.ok) throw new Error('QA probe failed: ' + result.detail);
}
