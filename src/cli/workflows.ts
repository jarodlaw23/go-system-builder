import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAgentAdapter } from '../adapters/index.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { assertAgentHost, loadConfig, loadTaskBackendConfig, loadTriggerActors, readData, type AgentConfig } from '../config/loader.js';
import { runDesign } from '../engine/runner-design.js';
import { routeTest, loadEvidence, type EvidenceRef } from '../engine/router.js';
import { assembleStageContext } from '../engine/prompt-builder.js';
import { deliveryClientId, runDelivery, type DeliveryActions, type DeliveryContext, type DeliveryInput, type DeliveryState } from '../engine/runner-delivery.js';
import { cancelRemoteIntent, runRemoteIntent, type RemoteIntentRequest, type RemoteIntentTransport } from '../engine/dispatcher.js';
import { withLease } from '../engine/lease.js';
import { FileStateStore, transcriptSink } from '../engine/store.js';
import { GitLabCIExecutor } from '../executors/gitlab-ci.js';
import type { ExecutionRequest, ExecutionTarget, RemoteStatus } from '../executors/interface.js';
import { GitLabTaskBackend, defaultHostLabel, type GitLabRouting } from '../integrations/gitlab.js';
import { SSHExecutor } from '../executors/ssh.js';
import { LocalExecutor } from '../executors/local.js';
import { currentBranch, git, gitDiffEntries, gitNetwork, headSha, pushCandidateBranch, resolveCommit } from '../integrations/git.js';
import { OrcaBridge, parseJsonOutput } from '../integrations/orca.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec } from '../integrations/task-backend.js';

export interface DeliveryRecipe { planKey: string; developProfile: string; testProfile: string; fixProfile?: string;
  baseSha?: string; baseBranch?: string; targetBranch?: string; workBranch?: string; candidateSha?: string; mrIid?: number;
  developer?: DeliveryInput['developer']; mergeRef?: string; selfCheckCommand: string; supplementCommands: string[];
  fixedCheckCommands?: string[]; allowedFiles?: string[]; }

type StageTelemetry = { stage: 'develop' | 'fix' | 'test'; runtime: string; model: string; host: string; durationMs: number; surface: 'orca-chat' | 'headless'; sessionId?: string };
type CheckTelemetry = { commandId: string; commandLine: string; stage: string; exitCode: number | null; durationMs: number; tapSummary?: string; evidenceRef?: string };
type RunTelemetry = { stages: StageTelemetry[]; checks: CheckTelemetry[] };

export const DEFAULT_STAGE_TIMEOUT_MS = 3_600_000;
export const DEFAULT_CHECK_TIMEOUT_MS = 300_000;
export const MAX_QA_SUPPLEMENT_ROUNDS = 3;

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

const readJsonArtifact = async <T>(store: FileStateStore, runId: string, name: string): Promise<T | null> => {
  try { return JSON.parse(await store.readArtifact(runId, name) ?? 'null') as T | null; } catch { return null; }
};
const telemetryQueue = new Map<string, Promise<void>>();
async function recordTelemetry(store: FileStateStore, runId: string, mutate: (data: RunTelemetry) => void): Promise<void> {
  const next = (telemetryQueue.get(runId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const data = (await readJsonArtifact<RunTelemetry>(store, runId, 'telemetry.json')) ?? { stages: [], checks: [] };
    mutate(data); await store.writeArtifact(runId, 'telemetry.json', JSON.stringify(data, null, 2));
  });
  telemetryQueue.set(runId, next);
  try { await next; } finally { if (telemetryQueue.get(runId) === next) telemetryQueue.delete(runId); }
}
export const taskBackend = (
  repo: string, config: Pick<AgentConfig, 'gitlab'> & Partial<Pick<AgentConfig, 'allowed_trigger_users'>>,
) => config.gitlab ? new GitLabTaskBackend(repo, config.gitlab, config.allowed_trigger_users) : new LocalTaskBackend(repo);
export function formatExecutionTopology(
  config: Pick<AgentConfig, 'profiles' | 'execution_targets' | 'default_profile'>, profileName?: string,
): string {
  const profile = config.profiles[profileName ?? config.default_profile] ?? Object.values(config.profiles)[0];
  const target = profile ? config.execution_targets[profile.execution_target] : undefined;
  if (!target) return '`local`（本机隔离工作区）';
  if (target.kind === 'local') return `\`local\` · 本机隔离工作区（${process.platform}/${process.arch}，Node ${process.version}）`;
  if (target.kind === 'ssh') return `\`ssh\` · 远端测试主机 ${target.destination}${target.port ? `:${target.port}` : ''}（${target.verify_path}）`;
  if (target.kind === 'gitlab-ci') return `\`gitlab-ci\` · 远端 CI 流水线（ref \`${target.ref}\`，job \`${target.job_name}\`）`;
  return `\`${target.kind}\``;
}
export function formatTopologySummary(
  config: Pick<AgentConfig, 'profiles' | 'execution_targets' | 'default_profile'>, devName?: string, qaName?: string,
): string {
  const dev = formatExecutionTopology(config, devName ?? (Object.hasOwn(config.profiles, 'dev') ? 'dev' : config.default_profile));
  const qa = formatExecutionTopology(config, qaName ?? (Object.hasOwn(config.profiles, 'qa') ? 'qa' : config.default_profile));
  return dev === qa ? qa : `dev: ${dev} ｜ qa: ${qa}`;
}
const createExecutor = (t: ExecutionTarget) => t.kind === 'local' ? new LocalExecutor(t)
  : t.kind === 'ssh' ? new SSHExecutor(t) : t.kind === 'gitlab-ci' ? new GitLabCIExecutor(t)
  : (() => { throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment'); })();
function formatCommandSpec(target: AgentConfig['execution_targets'][string] | undefined, commandId: string): string {
  if (!target) return commandId;
  if (target.kind === 'local') { const c = target.commands[commandId]; return c ? `${c.binary_path} ${c.args.join(' ')}`.trim() : commandId; }
  return target.kind === 'ssh' ? `ssh ${target.destination} ${target.verify_path} (${commandId})`
    : target.kind === 'gitlab-ci' ? `gitlab-ci ${target.ref}/${target.job_name} (${commandId})` : commandId;
}
function parseTapSummary(stdout: string): string | undefined {
  const pass = /^# pass (\d+)/mu.exec(stdout)?.[1], fail = /^# fail (\d+)/mu.exec(stdout)?.[1], skip = /^# skipped (\d+)/mu.exec(stdout)?.[1];
  if (pass !== undefined) return `${pass} pass / ${fail ?? '0'} fail${Number(skip ?? '0') > 0 ? ` / ${Number(skip ?? '0')} skip` : ''}`;
  const okCount = (stdout.match(/^ok \d+/gmu) ?? []).length, failCount = (stdout.match(/^not ok \d+/gmu) ?? []).length;
  return okCount + failCount > 0 ? `${okCount}/${okCount + failCount} passed` : undefined;
}

export function deriveDeliveryRecipe(
  config: AgentConfig, planKey: string, entry?: { task: TaskSpec; routing?: GitLabRouting },
): DeliveryRecipe {
  const developProfile = Object.hasOwn(config.profiles, 'dev') ? 'dev' : config.default_profile;
  const testProfile = Object.hasOwn(config.profiles, 'qa') ? 'qa' : config.default_profile;
  const fixProfile = Object.hasOwn(config.profiles, 'fix') ? 'fix'
    : config.auto_fix !== false && Object.hasOwn(config.profiles, 'dev') ? 'dev' : undefined;
  const devTarget = config.execution_targets[config.profiles[developProfile]!.execution_target]!;
  const qaTarget = config.execution_targets[config.profiles[testProfile]!.execution_target]!;
  const devIds = devTarget.kind === 'local' ? Object.keys(devTarget.commands).filter(id => id !== 'preflight') : [];
  const pickSelf = (fallback: string) => ['self-check', 'self_check', 'unit', 'test'].find(id => devIds.includes(id)) ?? devIds[0] ?? fallback;
  let selfCheckCommand = 'self-check', fixedCheckCommands: string[] = [], supplementCommands: string[] = [];
  if (qaTarget.kind === 'local') {
    const ids = Object.keys(qaTarget.commands).filter(id => id !== 'preflight');
    if (!ids.length) throw new Error('Zero-glue delivery requires at least one non-preflight check command');
    selfCheckCommand = pickSelf(ids[0]!);
    const declared = [...new Set((entry?.task.acceptance ?? [])
      .map(ac => ac.command).filter((c): c is string => typeof c === 'string' && c !== 'preflight' && ids.includes(c)))];
    const baseFixed = ['fixed-e2e', 'e2e'].find(id => ids.includes(id)) ?? selfCheckCommand;
    fixedCheckCommands = [...new Set([baseFixed, ...declared])];
    supplementCommands = ids.filter(id => !fixedCheckCommands.includes(id));
  } else if (qaTarget.kind === 'gitlab-ci' || qaTarget.kind === 'ssh') {
    selfCheckCommand = pickSelf(qaTarget.kind === 'gitlab-ci' ? 'ci-verify' : 'self-check');
    fixedCheckCommands = [qaTarget.kind === 'gitlab-ci' ? 'ci-verify' : 'fixed-e2e'];
  }
  const testOnly = entry?.task.task_mode === 'test_only';
  const routing = entry?.routing;
  if (testOnly && !routing?.candidate_sha) {
    throw new Error(`test_only task ${planKey} requires candidate_sha in the issue header or --commit`);
  }
  const splitModel = (raw?: string, idx = raw?.indexOf(':') ?? -1) =>
    !raw ? ['manual', 'external'] as const : idx > 0 ? [raw.slice(0, idx), raw.slice(idx + 1)] as const : ['manual', raw] as const;
  const [devRuntime, devModel] = splitModel(routing?.last_dev_model);
  const hasDevIdentity = Boolean(routing?.last_dev_model || routing?.last_dev_host);
  return {
    planKey, developProfile, testProfile, ...(fixProfile ? { fixProfile } : {}),
    ...(routing?.base_branch ? { baseBranch: routing.base_branch } : {}),
    ...(routing?.target_branch ? { targetBranch: routing.target_branch } : {}),
    ...(routing?.work_branch ? { workBranch: routing.work_branch } : {}),
    ...(routing?.mr_iid ? { mrIid: routing.mr_iid } : {}), ...(testOnly ? { candidateSha: routing!.candidate_sha } : {}),
    ...(testOnly || hasDevIdentity ? { developer: { actual_runtime: devRuntime, actual_model: devModel, actual_host: routing?.last_dev_host || 'external' } } : {}),
    selfCheckCommand, fixedCheckCommands, supplementCommands,
  };
}

export async function remoteCheck(repo: string, runId: string, executor: SSHExecutor | GitLabCIExecutor,
  input: ExecutionRequest, intentRequest: RemoteIntentRequest, fence?: DeliveryContext['lease']) {
  const signal = AbortSignal.any([AbortSignal.timeout(input.timeoutMs), ...(input.signal ? [input.signal] : [])]);
  const request = { ...input, signal };
  const observe = (status: RemoteStatus) => executor instanceof GitLabCIExecutor &&
    (status.state === 'running' || status.state === 'completed')
    ? { ...status, jobId: status.pipelineId, evidenceRef: status.state === 'completed' && status.jobId ? `job-${status.jobId}` : undefined }
    : status;
  const transport: RemoteIntentTransport = {
    async launch() {
      if (executor instanceof GitLabCIExecutor) return observe(await executor.start(request));
      const result = await executor.execute(request);
      return { candidateSha: result.candidateSha, clientRequestId: result.clientRequestId,
        ...(result.transportUncertain || result.exitCode === null ? { state: 'unknown' as const }
          : { state: 'completed' as const, exitCode: result.exitCode, buildId: result.buildId }) };
    },
    async query(_, id) {
      const status = await executor.query(request, id);
      return executor instanceof GitLabCIExecutor && status.state === 'not_found' ? { ...status, state: 'unknown' } : observe(status);
    },
  };
  let intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  while (intent.status === 'running' && !signal.aborted) {
    await delay(500, undefined, { signal }).catch(() => undefined);
    if (!signal.aborted) intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  }
  return { candidateSha: intent.candidateSha, clientRequestId: intent.clientRequestId,
    exitCode: intent.exitCode ?? null, jobId: intent.evidenceRef?.slice(4), buildId: intent.buildId,
    signal: null, timedOut: signal.aborted && !input.signal?.aborted, aborted: input.signal?.aborted ?? false,
    stderr: intent.reason ?? '', stdout: JSON.stringify(intent), truncated: false, stdoutTruncated: false,
    transportUncertain: intent.status === 'completed' ? undefined : true as const };
}
function formatAuditSummary(raw: string, maxChars = 640): string[] {
  const clean = raw.replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  let clipped = clean;
  if (clipped.length > maxChars) {
    const win = clipped.slice(0, maxChars - 1);
    const cut = Math.max(win.lastIndexOf('。'), win.lastIndexOf('；'), win.lastIndexOf('\n'), win.lastIndexOf('. '), win.lastIndexOf('; '), win.lastIndexOf(' '));
    clipped = (cut >= Math.floor(maxChars * 0.5) ? win.slice(0, cut + (win[cut] === '。' || win[cut] === '；' ? 1 : 0)) : win).trimEnd() + '…';
  }
  const parts = clipped.replace(/([^\n])\s*(?=[①②③④⑤])/g, '$1\n').split(/\n+|；+/u).map(s => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  return (parts.length ? parts : [clipped]).slice(0, 6).map(p => `- ${p}`);
}
export async function publishDelivery(
  repo: string, config: Pick<AgentConfig, 'gitlab'> & Partial<AgentConfig>, planKey: string,
  state: DeliveryState, lease?: DeliveryContext['lease'],
): Promise<void> {
  if (!config.gitlab) return;
  if (!lease) return withLease(repo, state.runId, held => publishDelivery(repo, config, planKey, state, held));
  const store = new FileStateStore(repo), current = await store.readState<DeliveryState>(state.runId);
  if (current?.stage !== state.stage || current.candidateSha !== state.candidateSha || current.history.length !== state.history.length) return;
  const backend = new GitLabTaskBackend(repo, config.gitlab, config.allowed_trigger_users), item = await backend.get(planKey);
  if (!item || item.stage === 'stage:done') return;
  const [saved, telemetry, savedRec] = await Promise.all([
    readJsonArtifact<any>(store, state.runId, 'result.json'),
    readJsonArtifact<RunTelemetry>(store, state.runId, 'telemetry.json'),
    readJsonArtifact<SavedRecipe>(store, state.runId, 'local-recipe.json'),
  ]);
  const report = saved?.tested_commit === state.candidateSha && (!state.requestId || saved.request_id === state.requestId) ? saved : undefined;
  const failed = state.paused_from_stage === 'Testing' && report?.status === 'failed';
  const kind = (failed ? report.failure_kind : state.qa) ?? 'blocked';
  const stage = state.stage === 'AwaitingMerge' ? 'stage:ready-merge' : ['stale', 'product_defect', 'test_defect'].includes(kind) ? 'stage:rework' : 'stage:blocked';
  const summary = backend.redact(typeof report?.summary === 'string' ? report.summary : state.reason ?? '').slice(0, 1200);
  const line = (value: unknown) => typeof value === 'string' ? backend.redact(value).replace(/[\r\n|]+/g, ' ').slice(0, 128) : '';
  const hostTag = defaultHostLabel(config.gitlab.host_label), fixes = (state.productFixes ?? 0) + (state.testFixes ?? 0);
  const round = state.stage === 'FixingProduct' || state.stage === 'FixingTest' ? Math.max(1, fixes) : fixes + 1;
  const conclusion = state.stage === 'AwaitingMerge' ? 'PASS' : state.stage === 'PausedDesign' ? 'DESIGN_CONFLICT'
    : kind === 'product_defect' || kind === 'test_defect' ? `FAIL (${kind})` : String(kind).toUpperCase();
  const topology = config.profiles && config.execution_targets ? `- **测试执行环境**：${formatExecutionTopology(config as AgentConfig, savedRec?.recipe?.testProfile)}` : '';
  const latestStages = [...new Map((telemetry?.stages ?? []).map(s => [s.stage, s])).values()];
  const stagePerf = latestStages.length ? latestStages.map(s =>
    `${s.stage === 'develop' ? '开发' : s.stage === 'fix' ? '返修' : '独立验收'} ${(s.durationMs / 1000).toFixed(1)}s (${s.surface})`).join(' / ') : '';
  const identity = report?.actual_runtime && report?.actual_model
    ? `- **执行端 / 模型**：\`${hostTag}\` · ${line(report.actual_runtime)} / ${line(report.actual_model)}${state.developer ? `（已核对 ≠ 开发端 ${line(state.developer.actual_runtime)} / ${line(state.developer.actual_model)}）` : ''}${stagePerf ? ` · 耗时：${stagePerf}` : ''}` : '';
  const latestChecks = [...new Map((telemetry?.checks ?? []).map(c => [c.commandId, c])).values()];
  const checkRows = latestChecks.length ? [
    '#### 执行命令与回执', '| 检查项 | 执行位置与实际命令 | 退出码 | 耗时 / 统计 | 证据回执 |', '| :--- | :--- | :---: | :--- | :--- |',
    ...latestChecks.slice(-8).map(c =>
      `| \`${line(c.commandId)}\` | \`${line(c.commandLine)}\` | ${c.exitCode ?? '-'} | ${(c.durationMs / 1000).toFixed(1)}s${c.tapSummary ? ` (${c.tapSummary})` : ''} | ${c.evidenceRef ? `\`${line(c.evidenceRef)}\`` : '-'} |`),
  ].join('\n').slice(0, 1100) : '';
  const acceptance = Array.isArray(report?.acceptance) && report.acceptance.length ? [
    '#### 分项验收（AC 证据矩阵）', '| 验收与结论 | 执行端 / 模型 | 证据文件 |', '| :--- | :--- | :--- |',
    ...report.acceptance.slice(0, 32).map((entry: { acceptance_id?: unknown; status?: unknown; producer?: unknown; runner_host?: unknown; actual_runtime?: unknown; actual_model?: unknown; evidence_ref?: unknown } | null) =>
      `| ${line(entry?.acceptance_id)}: ${line(entry?.status)} (${line(entry?.producer)}) | \`${line(entry?.runner_host) || hostTag}\` · ${line(entry?.actual_runtime ?? report?.actual_runtime)} / ${line(entry?.actual_model ?? report?.actual_model)} | ${entry?.evidence_ref ? `\`${line(entry.evidence_ref)}\`` : '-'} |`),
  ].join('\n').slice(0, 1400) : '';
  const summaryBullets = summary ? ['#### 代码与测试审计结论', ...formatAuditSummary(summary)] : [];
  const body = state.stage === 'PausedDesign' ? await store.readArtifact(state.runId, 'design-conflict.md')
    : [`### [独立测试报告] Round ${round}`, `- **结论**：\`${conclusion}\``, `- **实测完整 SHA**：\`${state.candidateSha}\` · 状态 \`${state.stage}\``,
      topology, identity, checkRows, acceptance, ...summaryBullets,
      ...(fixes > 0 && state.stage === 'AwaitingMerge' ? [`- **经验复利提示**：本单历经 ${fixes} 轮自动返修闭环，建议按需调用 \`project-compound\` 沉淀至 \`docs/solutions/\`。`] : [])]
      .filter(Boolean).join('\n').slice(0, 3950);
  const passedAcceptanceIds = state.stage === 'AwaitingMerge' && Array.isArray(report?.acceptance)
    ? report.acceptance.filter((e: { status?: unknown; acceptance_id?: unknown }) => e?.status === 'passed' && typeof e.acceptance_id === 'string').map((e: { acceptance_id: string }) => e.acceptance_id)
    : stage === 'stage:rework' ? [] : undefined;
  await lease.fenced(async () => {
    await backend.updateHandoffRouting(item.id, { candidate_sha: state.candidateSha, last_test_host: hostTag, retry_count: fixes,
      ...(report?.actual_runtime && report?.actual_model ? { last_test_model: `${line(report.actual_runtime)}:${line(report.actual_model)}` } : {}) }, { passedAcceptanceIds });
    await backend.setStage(item.id, stage, { claimHost: null });
    if (body) await backend.postReply(item.id, kind, body);
  });
}

export async function deliveryRecipe(repo: string, config: AgentConfig, recipe: DeliveryRecipe) {
  const backend = taskBackend(repo, config);
  const devProfile = Object.hasOwn(config.profiles, recipe.developProfile) ? config.profiles[recipe.developProfile] : undefined;
  const qaProfile = Object.hasOwn(config.profiles, recipe.testProfile) ? config.profiles[recipe.testProfile] : undefined;
  if (!devProfile) throw new Error('Unknown develop profile');
  if (!qaProfile || qaProfile.persist_session) throw new Error(!qaProfile ? 'Unknown QA profile' : 'Independent QA cannot enable persist_session');
  if (backend instanceof GitLabTaskBackend) {
    if (recipe.mrIid !== undefined && (!Number.isSafeInteger(recipe.mrIid) || recipe.mrIid < 1)) throw new Error('A GitLab MR IID is required');
    if (recipe.mrIid === undefined && (recipe.mergeRef !== undefined || config.gitlab?.auto_mr === false)) throw new Error('A GitLab MR IID is required');
  } else if (recipe.mergeRef !== undefined && (typeof recipe.mergeRef !== 'string' || !recipe.mergeRef.startsWith('refs/heads/'))) {
    throw new Error('A local mergeRef must start with refs/heads/');
  }
  const remote = config.gitlab?.remote ?? 'origin';
  const approved = await backend.assertReady(recipe.planKey);
  const stack = backend instanceof GitLabTaskBackend && config.gitlab?.stack_on_ready_merge !== false && recipe.baseSha === undefined
    ? await backend.resolveStackBase(recipe.planKey) : undefined;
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
  const issueEntry = backend instanceof GitLabTaskBackend && (recipe.mrIid === undefined || recipe.workBranch === undefined)
    ? await backend.getEntry(recipe.planKey) : undefined;
  let activeMrIid = recipe.mrIid ?? (issueEntry?.routing.mr_iid ?? undefined);
  let activeWorkBranch = recipe.workBranch ?? (issueEntry?.routing.work_branch || undefined);
  let editedInRun = false;
  const hostTag = defaultHostLabel(config.gitlab?.host_label);
  const issueRef = backend instanceof GitLabTaskBackend ? String(approved.id) : undefined;
  const qaLabel = `${qaProfile.runtime}:${qaProfile.model}`;
  const devTopology = formatExecutionTopology(config, recipe.developProfile);
  const topologySummary = formatTopologySummary(config, recipe.developProfile, recipe.testProfile);
  const store = new FileStateStore(repo);
  let orcaBridge: OrcaBridge | undefined;
  const getOrca = (runId: string) => (orcaBridge ??= new OrcaBridge({ repo, runId, planKey: recipe.planKey, store }));
  const devTarget = config.execution_targets[devProfile.execution_target]!;
  const qaTarget = config.execution_targets[qaProfile.execution_target]!;
  const environment = config.environment_targets[qaProfile.environment_target]!;
  if (devTarget.kind === 'mock' || qaTarget.kind === 'mock' || environment.kind !== 'isolated_test') {
    throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment');
  }
  const devExecutor = createExecutor(devTarget);
  const qaExecutor = devProfile.execution_target === qaProfile.execution_target ? devExecutor : createExecutor(qaTarget);
  const lifecycle = new LocalExecutor({ kind: 'local', commands: Object.fromEntries(
    (['prepare', 'verify_identity', 'reset_data', 'teardown'] as const).map(stage => [
      stage, { binary_path: environment[stage].command, args: environment[stage].args },
    ])) });
  const checkTimeoutMs = resolveTimeoutMs(
    'AGENT_WORKFLOW_CHECK_TIMEOUT_MS', config.check_timeout_ms, DEFAULT_CHECK_TIMEOUT_MS, 5_000, 1_800_000,
  );
  const stageTimeoutMs = resolveTimeoutMs(
    'AGENT_WORKFLOW_STAGE_TIMEOUT_MS', config.stage_timeout_ms, DEFAULT_STAGE_TIMEOUT_MS, 10_000, 7_200_000,
  );
  const connection = (ctx: DeliveryContext, commandId: string, clientRequestId: string) => ({
    projectRoot: ctx.cwd, commandId, candidateSha: ctx.candidateSha, clientRequestId, timeoutMs: checkTimeoutMs, signal: ctx.signal,
  });
  const invoke = async (ctx: DeliveryContext, profileName: string, stage: 'develop' | 'fix' | 'test',
    directives: object, allowedPaths: readonly string[]) => {
    const profile = Object.hasOwn(config.profiles, profileName) && config.profiles[profileName];
    if (!profile) throw new Error('Unknown stage profile');
    if (stage === 'test' && profile.persist_session) throw new Error('Independent QA cannot enable persist_session');
    assertAgentHost(config.agent_hosts[profile.agent_host]!);
    const runtime = config.runtimes[profile.runtime]!;
    const toolProfile = config.tool_profiles[profile.tool_profile]!;
    if (stage === 'test' && toolProfile.allowed_tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
      throw new Error('Independent QA tool profile must be read-only');
    }
    const identity = { actual_runtime: runtime.kind, actual_model: profile.model, actual_host: hostname() };
    const contextPack = await assembleStageContext({
      repo, cwd: ctx.cwd, stage, task: ctx.task, approval: ctx.approval, baseSha, candidateSha: ctx.candidateSha, runId: ctx.runId, store,
    });
    const secrets = environmentSecrets();
    const buildJson = () => JSON.stringify({
      stage, task: ctx.task, approval: ctx.approval, request_id: ctx.requestId,
      candidate_sha: ctx.candidateSha, identity, directives, context_pack: contextPack,
    });
    let prompt = buildJson();
    for (const trim of [
      () => { if (contextPack.candidate_audit) contextPack.candidate_audit.diff = ''; },
      () => { delete contextPack.matched_references; },
      () => { delete contextPack.compound_solutions; },
      () => { delete contextPack.skill_guide; },
      () => { if (contextPack.design_excerpt) { delete contextPack.design_excerpt; contextPack.design_truncated = true; } },
      () => { delete contextPack.failure_dossier; },
    ]) {
      if (Buffer.byteLength(prompt) <= 65_536) break;
      trim();
      prompt = buildJson();
    }
    if (redactText(prompt, secrets) !== prompt || Buffer.byteLength(prompt) > 65_536) {
      throw new Error('Stage envelope contains sensitive data or exceeds its size limit');
    }
    const started = Date.now();
    const transcript = transcriptSink(store, ctx.runId);
    const chatEnabled = !(stage === 'test' && process.env.AGENT_WORKFLOW_ORCA_QA_STRICT === '1') &&
      (!runtime.node_script_path || process.env.AGENT_WORKFLOW_ORCA_CHAT_TEST === '1') &&
      !runtime.args?.length && (runtime.kind === 'codex' || runtime.kind === 'claude' || runtime.kind === 'agy');
    let surface: 'orca-chat' | 'headless' = 'headless';
    let output: { exitCode: number | null; timedOut: boolean; aborted: boolean; fileOut?: string; sessionId?: string };
    try {
      const chatOut = chatEnabled ? await getOrca(ctx.runId).tryRunStageInOrcaChat({
        stage, runtimeKind: runtime.kind as 'codex' | 'claude' | 'agy', model: profile.model,
        task: ctx.task, approval: ctx.approval, candidateSha: ctx.candidateSha,
        persistSession: profile.persist_session, promptPayload: prompt, allowedPaths, targetCwd: ctx.cwd,
        timeoutMs: stageTimeoutMs, signal: ctx.signal,
        onTranscript: entry => transcript.emit({ ...entry, runtime: runtime.kind, model: profile.model }),
      }) : undefined;
      if (chatOut?.timedOut) {
        surface = 'orca-chat';
        output = { exitCode: null, timedOut: true, aborted: false, sessionId: chatOut.sessionId };
      } else if (chatOut) {
        surface = 'orca-chat';
        output = { exitCode: 0, timedOut: false, aborted: false, fileOut: chatOut.fileOut, sessionId: chatOut.sessionId };
      } else {
        output = await createAgentAdapter(runtime.kind).run({
          runtime, model: profile.model, toolProfile, prompt, cwd: ctx.cwd, stage,
          persistSession: profile.persist_session,
          onTranscript: entry => transcript.emit({ ...entry, runtime: runtime.kind, model: profile.model }),
          worktreeRoot: ctx.cwd, outputPath: resolve(ctx.cwd, 'file-out.json'),
          timeoutMs: stageTimeoutMs, signal: ctx.signal,
        });
      }
    } finally {
      await transcript.flush();
    }
    await recordTelemetry(store, ctx.runId, data => {
      data.stages.push({ stage, runtime: runtime.kind, model: profile.model, host: identity.actual_host,
        durationMs: Date.now() - started, surface, ...(output.sessionId ? { sessionId: output.sessionId } : {}) });
    });
    if (profile.persist_session && output.sessionId && !output.sessionId.startsWith('orca:')) {
      await ctx.recordSession?.(runtime.kind, output.sessionId);
    }
    if (output.timedOut) throw new Error(`${stage} runtime timed out`);
    if (output.exitCode !== 0 || output.aborted || !output.fileOut) throw new Error(`${stage} runtime failed`);
    const parsed = parseJsonOutput(output.fileOut);
    if (!parsed.ok) throw new Error(`${stage} File-Out requires valid JSON or exactly one JSON code fence`);
    return { body: parsed.value as any, identity, sessionId: output.sessionId, surface };
  };
  const mrRef = () => activeMrIid ? String(activeMrIid) : undefined;
  const taskBranchForOrca = () => activeWorkBranch ?? (backend instanceof GitLabTaskBackend ? backend.canonicalWorkBranch(approved.id, approved.task) : undefined);
  const edit = async (ctx: DeliveryContext, stage: 'develop' | 'fix', profile: string, paths: readonly string[]) => {
    editedInRun = true;
    const prof = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
    const modelTag = prof ? `${prof.runtime}:${prof.model}` : profile;
    await store.appendTranscript(ctx.runId, {
      type: 'workflow', text: `[stage:${stage}] ${recipe.planKey} · ${modelTag}`,
      runtime: prof ? config.runtimes[prof.runtime]?.kind : undefined, model: prof?.model,
    });
    const bridge = getOrca(ctx.runId);
    await bridge.onRunStart({ devLabel: modelTag, taskBranch: taskBranchForOrca(), baseSha: ctx.candidateSha, issueRef, mrRef: mrRef() });
    await bridge.onWorktreeActive(ctx.cwd, stage === 'fix' ? 'fix' : 'dev', modelTag, issueRef, mrRef());
    if (backend instanceof GitLabTaskBackend) {
      await backend.setStage(approved.id, 'stage:in-dev', { claimHost: hostTag, signal: ctx.signal });
      await backend.postReply(approved.id, stage === 'fix' ? 'claim_fix' : 'claim_dev',
        `认领｜${stage === 'fix' ? '返修' : '开发'}｜${hostTag}/${modelTag}｜${ctx.task.title ?? ctx.task.plan_key}`, ctx.signal);
    }
    const { body, identity } = await invoke(ctx, profile, stage, {
      instructions: 'Modify only the allowed paths. Follow approval.designRef (Read full file if context_pack.design_truncated), context_pack.design_excerpt, skill_guide, matched_references, and compound_solutions. Never modify task.forbidden_paths.' +
        (stage === 'fix' ? ' Resolve every issue in context_pack.failure_dossier at root cause without weakening assertions.' : '') +
        ' Return a JSON object with completed:true. Do not commit or publish.',
      allowed_paths: paths, forbidden_paths: ctx.task.forbidden_paths ?? [],
      human_interventions: ctx.humanInterventions, worktree_wip_summary: ctx.worktreeWipSummary,
    }, paths);
    ctx.signal?.throwIfAborted();
    if (body?.completed !== true) throw new Error('No completed edit receipt');
    if (await headSha(ctx.cwd) !== ctx.candidateSha) throw new Error('Only the workflow may commit in this worktree');
    if (await git(ctx.cwd, ['status', '--porcelain', '-z'])) {
      await git(ctx.cwd, ['add', '--all']);
      await git(ctx.cwd, ['-c', 'user.name=Agent Workflow', '-c', 'user.email=workflow@local.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-m', `workflow: ${ctx.task.plan_key}`]);
    }
    await bridge.syncWorktreeHead(await headSha(ctx.cwd));
    return identity;
  };
  const actions: DeliveryActions = {
    develop: ctx => edit(ctx, 'develop', recipe.developProfile, ctx.task.write_paths),
    fix: config.auto_fix !== false && recipe.fixProfile ? (ctx, _kind, paths) => edit(ctx, 'fix', recipe.fixProfile!, paths) : undefined,
    async onRework(ctx, state) { await publishDelivery(repo, config, recipe.planKey, state, ctx.lease); },
    async afterSelfCheck(ctx) {
      const shortSha = ctx.candidateSha.slice(0, 8);
      if (backend instanceof GitLabTaskBackend && (editedInRun || (ctx.task.task_mode !== 'test_only' && !activeMrIid))) {
        const branchName = activeWorkBranch ?? backend.canonicalWorkBranch(approved.id, ctx.task);
        const targetBranch = stack?.targetBranch ?? recipe.targetBranch ?? config.gitlab?.target_branch ?? (await currentBranch(repo)) ?? 'main';
        const baseBranch = stack?.baseBranch ?? recipe.baseBranch ?? config.gitlab?.base_branch ?? targetBranch;
        await pushCandidateBranch(repo, { remote, candidateSha: ctx.candidateSha, branch: branchName, signal: ctx.signal });
        activeWorkBranch = branchName;
        const changedFiles = (await gitDiffEntries(repo, baseSha, ctx.candidateSha).catch(() => [])).map(entry => entry.path);
        const devHost = ctx.developer?.actual_host ?? hostname();
        const devModelStr = ctx.developer ? `${ctx.developer.actual_runtime}:${ctx.developer.actual_model}` : recipe.developProfile;
        const selfCmdLine = backend.redact(formatCommandSpec(devTarget, recipe.selfCheckCommand));
        const telemetry = await readJsonArtifact<RunTelemetry>(store, ctx.runId, 'telemetry.json');
        const lastSelf = [...(telemetry?.checks ?? [])].reverse().find(c => c.commandId === recipe.selfCheckCommand);
        const mrDesc = [
          '## 关联任务', `Refs #${approved.id}`, '', '## 变更摘要',
          `- **计划键**：\`${ctx.task.plan_key}\`（设计基线 \`${ctx.approval.designRef}\` @ \`${ctx.approval.specRevision.slice(0, 8)}\`）`,
          `- **工作分支 → 目标分支**：\`${branchName}\` → \`${targetBranch}\``, `- **最新完整 SHA**：\`${ctx.candidateSha}\``,
          ...(stack ? [`- **堆叠上游**：\`${stack.parentPlanKey}\`${stack.parentMrIid ? ` (!${stack.parentMrIid})` : ''} · \`${stack.baseBranch}\`（须先合并上游 MR 再合本单）`] : []),
          `- **开发端**：\`${hostTag}\` (${devHost}) / \`${devModelStr}\``,
          ...(changedFiles.length ? ['- **变更文件**：', ...changedFiles.slice(0, 20).map(file => `  - \`${file}\``)] : []),
          '', '## 自测与检查', `- 自测命令 \`${recipe.selfCheckCommand}\` (\`${selfCmdLine}\`) → \`PASS\``,
          '', '## 合前检查（维护人确认）',
          '- [ ] MR 最新提交 SHA 与独立测试报告 `PASS` 的 `candidate_sha` 完全一致',
          '- [ ] 合并时保持勾选 **Delete source branch**；合入后由工作流统一核验关单',
        ].join('\n');
        const mr = await backend.ensureMergeRequest({
          issueIid: approved.id, sourceBranch: branchName, targetBranch,
          title: `${ctx.task.depth === 'bug_fix' ? 'fix' : 'feat'}(${ctx.task.plan_key}): ${ctx.task.title ?? ctx.task.plan_key} (Refs #${approved.id})`,
          description: mrDesc, signal: ctx.signal,
        });
        activeMrIid = mr.iid;
        const persisted = await readJsonArtifact<SavedRecipe>(store, ctx.runId, 'local-recipe.json');
        if (persisted) {
          await ctx.lease.fenced(() => store.writeArtifact(ctx.runId, 'local-recipe.json', JSON.stringify({
            ...persisted, recipe: { ...persisted.recipe, baseSha, baseBranch, targetBranch, workBranch: branchName, mrIid: activeMrIid },
          })));
        }
        await backend.updateHandoffRouting(approved.id, {
          base_branch: baseBranch, target_branch: targetBranch, work_branch: branchName,
          candidate_sha: ctx.candidateSha, mr_iid: activeMrIid, last_dev_host: hostTag, last_dev_model: devModelStr,
        }, ctx.signal);
        await backend.setStage(approved.id, 'stage:ready-test', { claimHost: null, signal: ctx.signal });
        await backend.postReply(approved.id, 'dev_handoff', [
          `### [开发交接] Round ${ctx.round}`,
          `- **执行机器 / 模型**：\`${hostTag}\` (${devHost}) / \`${devModelStr}\``,
          `- **工作分支**：\`${branchName}\` → 目标 \`${targetBranch}\``,
          `- **候选完整 SHA**：\`${ctx.candidateSha}\``,
          `- **关联 MR**：!${activeMrIid}${mr.webUrl ? ` (${mr.webUrl})` : ''}`,
          `- **改动摘要**：${changedFiles.length ? changedFiles.slice(0, 12).map(file => `\`${file}\``).join('、') : '见关联 MR diff'}`,
          ...(ctx.task.forbidden_paths?.length ? [`- **物理红线核对**：已通过静态门禁，未触碰 \`${ctx.task.forbidden_paths.join('、')}\``] : []),
          `- **自测环境与命令**：${devTopology} · \`${selfCmdLine}\` → \`PASS\`${lastSelf ? ` (${(lastSelf.durationMs / 1000).toFixed(1)}s${lastSelf.tapSummary ? `, ${lastSelf.tapSummary}` : ''})` : ''}`,
          '- **下一步**：已自动推分支建 MR 并切 `stage:ready-test`（已释放认领锁），进入独立 QA 验收。',
        ].join('\n'), ctx.signal);
      }
      await store.appendTranscript(ctx.runId, { type: 'workflow', text: `[stage:ReadyForTest] ${recipe.planKey} · ${shortSha} -> QA ${qaLabel}` });
      await getOrca(ctx.runId).onHandoffReady({ workBranch: activeWorkBranch, shortSha, qaLabel, issueRef, mrRef: mrRef() });
    },
    async check(ctx, command, clientId) {
      const isSelf = ctx.stage === 'SelfChecking', activeExec = isSelf ? devExecutor : qaExecutor, activeTarget = isSelf ? devTarget : qaTarget;
      const started = Date.now(), request = connection(ctx, command, clientId);
      const res = activeExec instanceof LocalExecutor ? await activeExec.execute(request) : await (() => {
        const stage = ctx.stage === 'ReadyForTest' ? 'Testing' : ctx.stage;
        if (stage !== 'SelfChecking' && stage !== 'Testing') throw new Error('Unexpected remote stage');
        return remoteCheck(repo, ctx.runId, activeExec, request, { candidateSha: ctx.candidateSha,
          commandId: ctx.stage === 'ReadyForTest' ? clientId : command, clientRequestId: clientId, stage, resumePaused: true }, ctx.lease);
      })();
      await recordTelemetry(store, ctx.runId, data => {
        data.checks.push({ commandId: command, commandLine: formatCommandSpec(activeTarget, command), stage: ctx.stage,
          exitCode: res.exitCode, durationMs: Date.now() - started, tapSummary: parseTapSummary(res.stdout),
          evidenceRef: ctx.stage === 'ReadyForTest' ? `fixed-${clientId}.json` : ctx.stage === 'Testing' ? `supplement-${clientId}.json` : undefined });
      });
      return res;
    },
    async cancelRemote(state) {
      if (!state.requestId) return;
      const entries: [RemoteIntentRequest['stage'] | 'ReadyForTest', readonly string[], typeof devExecutor][] = [
        ['SelfChecking', [recipe.selfCheckCommand], devExecutor],
        ['Testing', recipe.supplementCommands, qaExecutor],
        ['ReadyForTest', recipe.fixedCheckCommands ?? [], qaExecutor],
      ];
      for (const [stage, commands, exec] of entries) {
        if (exec instanceof LocalExecutor) continue;
        await Promise.all(commands.map(command => {
          const clientRequestId = deliveryClientId(state.requestId!, stage, command);
          return cancelRemoteIntent(repo, state.runId, { candidateSha: state.candidateSha,
            commandId: stage === 'ReadyForTest' ? clientRequestId : command,
            stage: stage === 'ReadyForTest' ? 'Testing' : stage, clientRequestId },
          { cancel: (identity, jobId) => exec.cancel({ ...identity, commandId: command, projectRoot: repo, timeoutMs: 5000 }, jobId) });
        }));
      }
    },
    async prepareEnvironment(ctx) {
      if (qaExecutor instanceof LocalExecutor && qaTarget.kind === 'local' && Object.hasOwn(qaTarget.commands, 'preflight')) {
        const pre = await qaExecutor.execute(connection(ctx, 'preflight', `${ctx.requestId}-preflight`));
        if (pre.exitCode !== 0) throw new Error(`Environment preflight check failed: ${(pre.stderr || pre.stdout).slice(0, 240)}`);
      }
      for (const stage of ['prepare', 'reset_data']) {
        if ((await lifecycle.execute(connection(ctx, stage, ctx.requestId))).exitCode !== 0) throw new Error(`Environment ${stage} failed`);
      }
    },
    async teardownEnvironment(ctx) {
      if ((await lifecycle.execute(connection({ ...ctx, signal: undefined }, 'teardown', ctx.requestId))).exitCode !== 0) throw new Error('Environment teardown failed');
    },
    async inspectEnvironment(ctx) {
      const receipt = await lifecycle.execute(connection(ctx, 'verify_identity', ctx.requestId));
      if (receipt.exitCode !== 0 || receipt.timedOut || receipt.aborted) throw new Error('Environment identity command failed');
      const { candidate_sha, build_id } = JSON.parse(receipt.stdout);
      return { candidateSha: candidate_sha, buildId: build_id };
    },
    async test(ctx) {
      if (config.gitlab?.require_different_host && ctx.handoff.actual_host === hostname()) throw new Error('Independent QA requires a different host from last_dev_host');
      await store.appendTranscript(ctx.runId, { type: 'workflow', text: `[stage:Testing] ${recipe.planKey} · ${qaLabel}`,
        runtime: config.runtimes[qaProfile.runtime]?.kind, model: qaProfile.model });
      const bridge = getOrca(ctx.runId);
      await bridge.onRunStart({ devLabel: `${ctx.handoff.actual_runtime}:${ctx.handoff.actual_model}`,
        taskBranch: taskBranchForOrca(), baseSha: ctx.candidateSha, issueRef, mrRef: mrRef() });
      await bridge.syncWorktreeHead(ctx.candidateSha);
      await bridge.onWorktreeActive(ctx.cwd, 'qa', qaLabel, issueRef, mrRef());
      if (backend instanceof GitLabTaskBackend) {
        await backend.setStage(approved.id, 'stage:in-test', { claimHost: hostTag, signal: ctx.signal });
        await backend.postReply(approved.id, 'claim_test', `认领｜独立测试｜${hostTag}/${qaLabel}｜核验候选 ${ctx.candidateSha}`, ctx.signal);
      }
      const route = routeTest({ risks: ctx.task.risks, supplementCommandIds: recipe.supplementCommands,
        requiredAcceptanceIds: ctx.task.acceptance?.filter(ac => ac.required).map(ac => ac.id) ?? [] });
      const report = async (proofs: readonly { evidence_ref: string }[], allowSupplement: boolean) => {
        const refs: EvidenceRef[] = proofs.map(proof => ({ level: 1, path: proof.evidence_ref }));
        const scratch: string[] = [];
        const maxLevel = route.evidenceLevel === 2 ? 2 : 3;
        const evidence = await (async () => {
          if (qaTarget.kind === 'gitlab-ci' && qaExecutor instanceof GitLabCIExecutor && qaTarget.artifact_paths.length) {
            const jobs = new Set((await Promise.all(proofs.map(async proof =>
              JSON.parse(await store.readArtifact(ctx.runId, proof.evidence_ref) ?? 'null')?.jobId)))
              .filter((id): id is string => typeof id === 'string' && /^[1-9][0-9]*$/.test(id)));
            for (const job of jobs) {
              const dir = await mkdtemp(resolve(ctx.evidenceRoot, '.ci-evidence-'));
              scratch.push(dir);
              const selected = qaTarget.artifact_paths.filter(ref => ref.level <= maxLevel).slice(0, 64 - refs.length);
              for (const ref of await qaExecutor.downloadArtifacts(job, dir, maxLevel, selected, ctx.signal)) {
                refs.push({ ...ref, path: `${basename(dir)}/${ref.path}` });
              }
              if (refs.length >= 64) break;
            }
          }
          return loadEvidence(ctx.evidenceRoot, refs, route.evidenceLevel, 12_288);
        })().finally(() => Promise.all(scratch.map(path => rm(path, { recursive: true, force: true }))));
        return invoke(ctx, recipe.testProfile, 'test', {
          instructions: 'Perform an independent 3-part adversarial QA audit without modifying any files: ' +
            '(1) Verify the sealed execution receipts in directives.evidence ran on candidate_sha with exitCode 0 and cover every required AC; ' +
            '(2) Audit context_pack.candidate_audit (and inspect read-only workspace files with Read/Glob/Grep if available) against approval.designRef (Read full file if context_pack.design_truncated) and context_pack.design_excerpt to confirm write boundaries, forbidden_paths, and behavioral correctness; ' +
            '(3) Verify added/changed tests contain genuine behavioral assertions rather than tautological or empty checks (report status="failed", failure_kind="test_defect" if tests are fake/insufficient, or "product_defect" if implementation is wrong). ' +
            'Write summary in concise structured Chinese (<= 220 Chinese characters, 3 clauses separated by "；": ① 回执核对：...；② 边界与逻辑审计：...；③ 测试断言质量：...; do not write a long English essay or repeat long receipt filenames already listed in acceptance). ' +
            'Reply with a single raw JSON object matching result.schema.json. Include ONLY the keys shown in directives.required_result_shape (never copy sibling keys like route, session_id, or evidence). In headless mode emit zero prose before or after JSON; in Orca chat end with the single ```json code fence requested. Replace placeholders with real values. ' +
            'For each passing AC copy producer and evidence_ref verbatim from its receipt. Omit failure_kind on a pass. ' +
            'Use JSON booleans for executed. For an unexecuted AC use skipped or not_run and a null evidence_ref.' +
            (allowSupplement && route.supplementCommandIds.length
              ? ' If any required AC declares a command not yet present in directives.evidence[*].command_id (or more evidence is needed), return ONLY {"supplement_commands":[...]} with configured IDs first so the engine seals it.'
              : route.supplementCommandIds.length
                ? ' Supplement rounds are exhausted; do NOT return {"supplement_commands":...}. You MUST return the final QA verdict JSON matching directives.required_result_shape now.'
                : ''),
          required_result_shape: {
            request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId,
            status: '<passed | failed | blocked | inconclusive>',
            failure_kind: '<failed: product_defect | test_defect | design_defect; ' +
              'blocked: blocked | environment | permissions | quota | version_mismatch; ' +
              'inconclusive: inconclusive | insufficient_evidence; omit when passed>',
            summary: '<简明中文三段式审计结论（≤220字，用“；”分三点：①回执核对；②代码与边界审计；③测试断言质量）>',
            actual_runtime: '<identity.actual_runtime>', actual_model: '<identity.actual_model>', actual_host: '<identity.actual_host>',
            acceptance: [{
              acceptance_id: '<task acceptance ID>', executed: '<boolean>', status: '<passed | failed | skipped | not_run>',
              producer: '<dev_self_check | ci_fixed | qa_supplement; copy from receipt for a pass>',
              runner_host: '<actual host that ran the check>',
              actual_runtime: '<actual runtime>', actual_model: '<actual model>', evidence_ref: '<exact evidence_ref from receipt>',
            }],
          },
          route, build_id: ctx.buildId, session_id: ctx.sessionId, evidence: [...proofs, ...evidence],
        }, []);
      };
      const supplementProofs = new Map<string, Awaited<ReturnType<typeof ctx.supplement>>>();
      let allowSupplement = MAX_QA_SUPPLEMENT_ROUNDS > 0 && route.supplementCommandIds.length > 0;
      let reply = await report(ctx.fixedEvidence, allowSupplement);
      for (let round = 0; allowSupplement && round < MAX_QA_SUPPLEMENT_ROUNDS && Array.isArray(reply.body?.supplement_commands); round++) {
        const ids = reply.body.supplement_commands as unknown[];
        if (!ids.length || ids.some(id => typeof id !== 'string') || ids.length > 16) throw new Error('Invalid supplement request');
        const uniqueIds = [...new Set(ids as string[])];
        const totalAfter = new Set([...supplementProofs.keys(), ...uniqueIds]).size;
        if (totalAfter > 16) throw new Error('Invalid supplement request');
        for (const id of uniqueIds) {
          if (!supplementProofs.has(id)) supplementProofs.set(id, await ctx.supplement(id, ctx.candidateSha));
        }
        allowSupplement = round + 1 < MAX_QA_SUPPLEMENT_ROUNDS &&
          route.supplementCommandIds.some(id => !supplementProofs.has(id));
        reply = await report([...ctx.fixedEvidence, ...supplementProofs.values()], allowSupplement);
      }
      return { ...reply.body, ...reply.identity };
    },
    mergeHead: (_candidateSha, runId) => backend instanceof GitLabTaskBackend
      ? backend.getMergeRequestHeadSha((activeMrIid ?? recipe.mrIid)!) : resolveCommit(repo, recipe.mergeRef ?? `refs/agent-workflow/runs/${runId}`),
  };
  const input: DeliveryInput = { ...recipe, baseSha, repo, backend, task: approved.task, approval: approved.approval,
    expectedBuildId: environment.expected_build_id };
  const resolvedRecipe: DeliveryRecipe = {
    ...recipe, baseSha, ...(stack ? { baseBranch: stack.baseBranch, targetBranch: stack.targetBranch } : {}),
  };
  return {
    input, actions, resolvedRecipe,
    async settleOrca(runId: string, state: DeliveryState) {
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

export async function resolveApprovedTask(repo: string, config: AgentConfig, planKey: string): Promise<{ task: TaskSpec; routing?: GitLabRouting } | undefined> {
  const backend = taskBackend(repo, config);
  if (backend instanceof GitLabTaskBackend) {
    const entry = await backend.getEntry(planKey);
    return entry ? { task: entry.task, routing: entry.routing } : undefined;
  }
  const item = await backend.get(planKey);
  return item ? { task: item.task } : undefined;
}

export async function runWorkflowCommand(mode: string, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { project: { type: 'string' }, request: { type: 'string' }, approve: { type: 'boolean' },
    'plan-key': { type: 'string' }, commit: { type: 'string' }, global: { type: 'string' }, override: { type: 'string' } } });
  if (values.request === '') throw new Error('A local workflow --request file is required');
  const repo = resolve(values.project ?? '.');
  if (mode === 'design') {
    const request = await readWorkflowInput(repo, values.request, '--request', 'design');
    const plan = request as { tasks: TaskSpec[]; approval?: DesignApproval };
    if (values.approve && !plan.approval) throw new Error('Approval requires a design path and SHA');
    const opts = { projectRoot: repo, globalPath: values.global, overridePath: values.override };
    const backendCfg = values.approve ? await loadTaskBackendConfig(opts) : undefined;
    const actors = values.approve && backendCfg?.gitlab ? await loadTriggerActors(opts) : undefined;
    const fullCfg = values.approve ? await loadConfig(opts).catch(() => undefined)?.then(r => r?.config) : undefined;
    const qaProf = fullCfg?.profiles[Object.hasOwn(fullCfg.profiles, 'qa') ? 'qa' : fullCfg.default_profile];
    const qaTgt = qaProf ? fullCfg?.execution_targets[qaProf.execution_target] : undefined;
    if (qaTgt?.kind === 'local') {
      for (const task of plan.tasks) for (const ac of task.acceptance ?? []) {
        if (ac.command && (ac.command === 'preflight' || !Object.hasOwn(qaTgt.commands, ac.command))) {
          throw new Error(`Task ${task.plan_key} AC ${ac.id} references unknown check command "${ac.command}"`);
        }
      }
    }
    const backend = values.approve ? taskBackend(repo, { ...backendCfg, allowed_trigger_users: actors }) : undefined;
    const environmentSummary = fullCfg ? formatTopologySummary(fullCfg) : undefined;
    const result = await runDesign(repo, { tasks: plan.tasks, approval: values.approve ? plan.approval : undefined },
      backend, environmentSummary ? { environmentSummary } : undefined);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const { config, config_hash } = await loadConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override });
  let recipe: DeliveryRecipe;
  if (values['plan-key']) {
    const planKey = values['plan-key'];
    const entry = await resolveApprovedTask(repo, config, planKey);
    if (!entry) throw new Error(`Approved task not found for --plan-key ${planKey}`);
    recipe = deriveDeliveryRecipe(config, planKey, entry);
  } else if (values.request !== undefined) {
    recipe = await readWorkflowInput(repo, values.request, '--request', 'delivery') as DeliveryRecipe;
  } else {
    try {
      recipe = await readWorkflowInput(repo, undefined, '--request', 'delivery') as DeliveryRecipe;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('No workflow file found')) throw error;
      const design = await readWorkflowInput(repo, undefined, '--request', 'design').catch(() => undefined) as { tasks?: TaskSpec[] } | undefined;
      if (!design?.tasks?.length || design.tasks.length !== 1) throw error;
      const planKey = design.tasks[0]!.plan_key;
      const entry = (await resolveApprovedTask(repo, config, planKey)) ?? { task: design.tasks[0]! };
      recipe = deriveDeliveryRecipe(config, planKey, entry);
    }
  }
  if (values.commit) recipe = { ...recipe, candidateSha: values.commit };
  const state = await beginDelivery(repo, config, config_hash, recipe);
  console.log(JSON.stringify(state, null, 2));
  return state.exitCode;
}

export async function beginDelivery(repo: string, config: AgentConfig, configHash: string, recipe: DeliveryRecipe,
  execution: { runId?: string; requestId?: string; signal?: AbortSignal; recoverUnstarted?: boolean } = {}) {
  const { input, actions, resolvedRecipe, settleOrca } = await deliveryRecipe(repo, config, recipe);
  const runId = execution.runId ?? randomUUID();
  const state = await runDelivery({ ...input, ...execution, runId, configHash, recipe: resolvedRecipe }, actions);
  await publishDelivery(repo, config, recipe.planKey, state);
  await settleOrca(runId, state);
  return state;
}

export type SavedRecipe = { recipe: DeliveryRecipe; configHash: string };
export async function savedRecipe(repo: string, runId: string): Promise<SavedRecipe> {
  const body = await new FileStateStore(repo).readArtifact(runId, 'local-recipe.json');
  if (!body) throw new Error('This run has no persisted local delivery recipe');
  return JSON.parse(body) as SavedRecipe;
}
