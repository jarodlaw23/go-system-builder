import type { AgentUsage, TranscriptEntry } from '../adapters/interface.js';
import { environmentSecrets, redactText, REDACTED } from '../adapters/process-tree.js';
import { isSafeId } from './lease.js';
import { readFastFix, type DeliveryState } from './runner-delivery.js';
import type { FileStateStore, StoredTranscript } from './store.js';

function safeLine(text: string): string {
  return redactText(text, environmentSecrets()).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
}

export function assertObservabilityOptions(command: string | undefined, argv: readonly string[]): void {
  const optionNames = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : argv.length);
  for (const [option, owner] of [['--summary', 'status'], ['--force-reverify', 'reverify']]) {
    if (command !== owner && optionNames.some(arg => arg === option || arg.startsWith(`${option}=`))) {
      throw new Error(`${option} is only supported by ${owner}`);
    }
  }
}

type ProgressOptions = {
  runId?: string;
  enabled?: boolean;
  stream?: Pick<NodeJS.WritableStream, 'write'>;
  heartbeatMs?: number;
};

export function createProgressReporter(options: ProgressOptions = {}) {
  const enabled = options.enabled ?? process.env.AGENT_WORKFLOW_PROGRESS !== '0';
  const stream = options.stream ?? process.stderr;
  const prefix = options.runId ? `运行 ${options.runId}` : '运行进度';
  let stage = '启动', stageStart = Date.now(), lastActivity = stageStart, stopped = false;
  const write = (message: string) => {
    if (enabled && !stopped) stream.write(`${safeLine(`${prefix} · ${message}`).slice(0, 480)}\n`);
  };
  const active = () => { lastActivity = Date.now(); };
  const timer = enabled ? setInterval(() => {
    const now = Date.now();
    write(`心跳 heartbeat · ${stage} 已运行 ${elapsed(now - stageStart)} · 距上次活动 ${elapsed(now - lastActivity)}`);
  }, options.heartbeatMs ?? 60_000).unref() : undefined;
  return {
    onStage(next: string, detail?: string) {
      if (next !== stage) { stage = next; stageStart = Date.now(); }
      active();
      write(`阶段 ${stage}${detail ? ` · ${detail}` : ''}`);
    },
    onCheck(commandId: string, exitCode: number | null, durationMs: number, tapSummary?: string) {
      active();
      write(`检查 ${commandId} · exit ${exitCode ?? '未知'} · ${durationMs} ms${tapSummary ? ` · ${tapSummary}` : ''}`);
    },
    onTranscript(entry: TranscriptEntry) {
      if (entry.type === 'stdout' || entry.type === 'stderr' || entry.type === 'truncated' || entry.text === REDACTED) return;
      active();
      if (entry.type === 'workflow' && entry.text) write(entry.text);
      if (entry.type === 'session' && entry.sessionId) write(`会话 ${entry.runtime ?? ''} ${entry.model ?? ''} ${entry.sessionId}`);
    },
    onNotice(message: string) { active(); write(message); },
    stop() { stopped = true; clearInterval(timer); },
  };
}

function elapsed(ms: number): string {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), s = seconds % 60;
  return `${h ? `${h}h ` : ''}${h || m ? `${m}m ` : ''}${s}s`;
}

export function formatTranscriptLine(entry: StoredTranscript): string {
  const text = (entry.text ?? entry.sessionId ?? '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const tag = entry.runtime ? `[${entry.runtime}${entry.model ? `:${entry.model}` : ''}]` : '';
  return entry.type === 'workflow'
    ? `${entry.time ?? ''}  ── ${text} ──`.trim()
    : [entry.time, entry.type, tag, text].filter(Boolean).join('  ');
}

export function formatLogRunHeader(runId: string, state: { stage?: string; status?: string; candidateSha?: string }): string {
  const candidate = typeof state.candidateSha === 'string' ? state.candidateSha.slice(0, 12) : '';
  return safeLine(`运行 ${runId} · ${state.stage ?? state.status ?? '未知'}${candidate ? ` · ${candidate}` : ''}`);
}

export function createLogRedactionCollapser(write: (line: string) => void, idleMs = 500) {
  let first: StoredTranscript | undefined;
  let count = 0, last = 0;
  const flush = () => {
    if (!first) return;
    write(count === 1 ? formatTranscriptLine(first) : `[已折叠 ${count} 条连续 [REDACTED] 输出]`);
    first = undefined;
    count = 0;
  };
  return {
    emit(entry: StoredTranscript) {
      if (entry.text !== REDACTED) {
        flush();
        write(formatTranscriptLine(entry));
        return;
      }
      if (first && (first.type !== entry.type || first.runtime !== entry.runtime || first.model !== entry.model)) flush();
      first ??= entry;
      count++;
      last = Date.now();
    },
    flushIfIdle() { if (first && Date.now() - last >= idleMs) flush(); },
    flush,
  };
}

type JsonObject = Record<string, unknown>;
type Artifact = { data?: JsonObject; damaged?: true };
const object = (value: unknown): JsonObject | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const string = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

async function readArtifact(store: FileStateStore, runId: string, name: string): Promise<Artifact> {
  try {
    const raw = await store.readArtifact(runId, name);
    if (raw === undefined) return {};
    const data = object(JSON.parse(raw));
    return data ? { data } : { damaged: true };
  } catch { return { damaged: true }; }
}

async function reverifyRecord(store: FileStateStore, runId: string) {
  const [savedState, manifest, localRecipe, reservation] = await Promise.all([
    readArtifact(store, runId, 'state.json'), readArtifact(store, runId, 'delivery-input.json'),
    readArtifact(store, runId, 'local-recipe.json'), readArtifact(store, runId, 'reverify-reservation.json'),
  ]);
  const state = savedState.data, recipe = object(localRecipe.data?.recipe), held = reservation.data;
  const sources = [state, manifest.data, recipe, held];
  const parentRunId = sources.map(source => string(source?.reverifyFromRunId)).find(Boolean);
  const depth = sources.map(source => number(source?.reverifyDepth)).find(value => value !== undefined);
  const isReverify = Boolean(parentRunId) || sources.some(source => source?.reverify === true);
  const candidateSha = string(held?.candidateSha) ?? string(state?.candidateSha) ??
    string(manifest.data?.candidateSha) ?? string(recipe?.candidateSha);
  const planKey = string(held?.planKey) ?? string(object(manifest.data?.task)?.plan_key) ??
    string(manifest.data?.planKey) ?? string(recipe?.planKey) ?? string(state?.planKey);
  const damaged = [savedState, manifest, localRecipe, reservation].some(record => record.damaged) ||
    Boolean(held && (!parentRunId || !string(held.planKey) || !string(held.candidateSha))) ||
    Boolean(manifest.data && !string(object(manifest.data.task)?.plan_key) && !string(manifest.data.planKey)) ||
    Boolean(localRecipe.data && !string(recipe?.planKey));
  return { planKey, candidateSha, parentRunId, depth, isReverify, damaged };
}

export async function countReverifyAttempts(store: FileStateStore, planKey: string, candidateSha: string) {
  const damagedRunIds: string[] = [];
  let usedAttempts = 0;
  for (const runId of await store.listRunIds()) {
    const record = await reverifyRecord(store, runId);
    if ((record.planKey && record.planKey !== planKey) || (record.candidateSha && record.candidateSha !== candidateSha)) continue;
    const matches = record.planKey === planKey && record.candidateSha === candidateSha;
    // Charge ambiguous records only when the remaining data still ties them to this scope.
    if (matches && (record.isReverify || record.damaged)) usedAttempts++;
    if ((matches && record.damaged) || (!matches && (record.damaged || record.isReverify) &&
        (record.planKey === planKey || record.candidateSha === candidateSha))) damagedRunIds.push(runId);
  }
  return { usedAttempts, damagedRunIds };
}

export async function resolveReverifyDepth(store: FileStateStore, runId: string): Promise<number> {
  const visited = new Set<string>();
  let depth = 0;
  while (isSafeId(runId) && !visited.has(runId)) {
    visited.add(runId);
    const record = await reverifyRecord(store, runId);
    if (record.depth !== undefined) return depth + record.depth;
    if (!record.isReverify) break;
    depth++;
    if (!record.parentRunId) break;
    runId = record.parentRunId;
  }
  return depth;
}

type TokenTotals = Pick<AgentUsage, 'inputTokens' | 'outputTokens' | 'cachedInputTokens'>;
const tailBytes = 64 * 1024;
function timestamp(value: unknown): string | undefined {
  const raw = string(value);
  if (!raw || !Number.isFinite(Date.parse(raw))) return undefined;
  return new Date(raw).toISOString();
}

export async function readRunObservability(_repo: string, store: FileStateStore, runId: string) {
  const state = await store.readState<DeliveryState>(runId);
  if (!state?.stage) throw new Error('Delivery run not found');
  const [telemetry, record, entries, fastFix] = await Promise.all([
    readArtifact(store, runId, 'telemetry.json'), reverifyRecord(store, runId),
    store.readTranscriptTail(runId, tailBytes).catch(() => undefined),
    readFastFix(store, { runId, requestId: state.requestId, candidateSha: state.candidateSha }),
  ]);
  const counts = record.planKey && record.candidateSha ? await countReverifyAttempts(store, record.planKey, record.candidateSha) : undefined;
  const stageStartedAt = timestamp(state.stageStartedAt), stageDeadlineAt = timestamp(state.stageDeadlineAt);
  const latestActivityAt = [stageStartedAt, entries?.map(entry => timestamp(entry.time)).filter(Boolean).sort().at(-1)]
    .filter(Boolean).sort().at(-1);
  const totals = object(telemetry.data?.totals);
  const tokens: TokenTotals = {
    inputTokens: number(totals?.inputTokens) ?? null,
    outputTokens: number(totals?.outputTokens) ?? null,
    cachedInputTokens: number(totals?.cachedInputTokens) ?? null,
  };
  return {
    runId, planKey: record.planKey, candidateSha: record.candidateSha, stage: state.stage, qa: state.qa,
    reason: state.reason, stageStartedAt, stageDeadlineAt,
    remainingMs: stageDeadlineAt === undefined ? undefined : Date.parse(stageDeadlineAt) - Date.now(),
    latestActivityAt, tokens, telemetryDamaged: telemetry.damaged, manifestDamaged: record.damaged,
    productFixes: number(state.productFixes), testFixes: number(state.testFixes), selfFixes: number(state.selfFixes),
    redactedCount: entries?.reduce((count, entry) => count + (string(entry.text)?.split(REDACTED).length ?? 1) - 1, 0),
    reverifyDepth: record.depth ?? await resolveReverifyDepth(store, runId),
    legacyDepth: record.isReverify && record.depth === undefined && !record.parentRunId,
    reverifyAttempts: counts?.usedAttempts ?? number(state.reverifyAttempts), damagedRunIds: counts?.damagedRunIds ?? [],
    qaSkipped: Boolean(fastFix && (state.stage === 'FixingProduct' || (state.stage === 'Paused' && state.paused_from_stage === 'ReadyForTest'))),
  };
}

export function formatRunSummary(run: Awaited<ReturnType<typeof readRunObservability>>): string {
  const unknown = '未知', show = (value: string | number | null | undefined) => value == null ? unknown : safeLine(String(value));
  const remaining = run.remainingMs === undefined ? unknown : run.remainingMs < 0
    ? `已超时 ${elapsed(-run.remainingMs)}` : elapsed(run.remainingMs);
  const qa = run.qaSkipped ? '未执行（必检失败已直转返修）' : run.qa === 'passed' ? '通过'
    : `未确认${run.qa ? `（${show(run.qa)}）` : ''}`;
  return [
    `运行体检 ${show(run.runId)}${run.planKey ? ` · ${show(run.planKey)}` : ''}`,
    `阶段 ${show(run.stage)} · 候选 ${show(run.candidateSha)}`,
    `独立 QA ${qa}`,
    `阶段开始 stageStartedAt ${show(run.stageStartedAt)}`,
    `阶段截止 stageDeadlineAt ${show(run.stageDeadlineAt)} · 距超时余量 ${remaining}`,
    `最近活跃 ${show(run.latestActivityAt)}`,
    `返修次数 产品 ${show(run.productFixes)} · 测试 ${show(run.testFixes)} · 自检 ${show(run.selfFixes)}`,
    `Token 累计 输入 ${show(run.tokens.inputTokens)} · 输出 ${show(run.tokens.outputTokens)} · 缓存输入 ${show(run.tokens.cachedInputTokens)}`,
    `[REDACTED] 计数（尾部样本，最多 ${tailBytes / 1024} KiB） ${show(run.redactedCount)}`,
    `复验链深 reverifyDepth ${run.legacyDepth ? '≥ ' : ''}${run.reverifyDepth} · 同候选累计 reverifyAttempts ${show(run.reverifyAttempts)}`,
    ...(run.reason ? [`说明 ${show(run.reason).slice(0, 240)}`] : []),
    ...(run.telemetryDamaged ? ['遥测文件损坏或不可读'] : []),
    ...(run.manifestDamaged ? ['当前运行的清单或身份记录损坏或不可读'] : []),
    ...(run.damagedRunIds.length ? [`疑似同链运行记录损坏或不可读 ${run.damagedRunIds.map(show).join('、')}`] : []),
  ].join('\n');
}
