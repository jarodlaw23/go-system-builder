import { realpath } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { isSafeId } from '../engine/lease.js';
import type { DeliveryState } from '../engine/runner-delivery.js';
import { isPauseSource } from '../engine/state-machine.js';
import { FileStateStore } from '../engine/store.js';
import { isSha } from '../integrations/git.js';

const agents = ['develop', 'fix', 'test'] as const;
const checks = ['SelfChecking', 'ReadyForTest', 'Testing'] as const;
const phases = [...agents, ...checks];
const waiting = ['Paused', 'PausedRedline', 'PausedDesign', 'AwaitingMerge'];
const validMs = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
function timings(times: number[]) {
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
  return {
    samples: times.length, totalMs: times.length ? times.reduce((total, ms) => total + ms, 0) : null,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95),
  };
}

// Only structured workflow state and duration fields. No transcript, model
// output, task description, shell command, actor, path or session data.
export async function readMetrics(repo: string, runId?: string, now = Date.now()) {
  const store = new FileStateStore(repo);
  if (runId !== undefined && !isSafeId(runId)) throw new Error('Invalid run ID');
  const ids = runId === undefined ? await store.listRunIds() : [runId];
  const samples = new Map(phases.map(key => [key, [] as number[]]));
  const checksObserved = { passed: 0, failed: 0, unknown: 0 };
  const qa = { reportedPassed: 0, failed: 0, blocked: 0, inconclusive: 0, stale: 0, unverified: 0, skippedAttempts: 0 };
  const runs = { sampled: 0, activeOrInterrupted: 0, paused: 0, awaitingMerge: 0, done: 0, cancelled: 0 };
  const unavailable = { invalidState: 0, missingTelemetry: 0, invalidTelemetry: 0, invalidSamples: 0, unknownWait: 0 };
  const wait: number[] = [];
  let currentStage: string | undefined;
  for (const id of ids) {
    if (runId === undefined && /^(?:test-claims|remote|gitlab)-/.test(id)) continue;
    let state: DeliveryState | undefined;
    try { state = await store.readState<DeliveryState>(id); }
    catch { unavailable.invalidState++; continue; }
    if (state === undefined || (!state?.stage && !state?.runId)) continue;
    const stage = state?.stage;
    if (state?.runId !== id || !Array.isArray(state.history) || state.history.at(-1) !== stage ||
        !(isPauseSource(stage) || waiting.includes(stage) || stage === 'Done' || stage === 'Cancelled')) {
      unavailable.invalidState++;
      continue;
    }
    if (runId !== undefined) currentStage = stage;
    runs.sampled++;
    if (stage === 'Done') runs.done++;
    else if (stage === 'Cancelled') runs.cancelled++;
    else if (stage === 'AwaitingMerge') runs.awaitingMerge++;
    else if (waiting.includes(stage)) runs.paused++;
    else runs.activeOrInterrupted++;
    if (waiting.includes(stage)) {
      const elapsed = now - Date.parse(state.stageStartedAt ?? '');
      if (validMs(elapsed)) wait.push(elapsed);
      else unavailable.unknownWait++;
    }
    // A fixed-check failure may skip QA on one attempt and later pass.
    qa.skippedAttempts += state.history.filter((s, i, history) => s === 'ReadyForTest' &&
      (history[i+1] === 'FixingProduct' || (i === history.length - 2 && stage === 'Paused' &&
        state.pause_reason === 'budget' && state.qa === 'product_defect'))).length;
    if (state.qa === 'passed' && ['AwaitingMerge', 'Done'].includes(stage) &&
        isSha(state.candidateSha) && state.candidateSha === state.passedQaSha) qa.reportedPassed++;
    else if (state.qa === 'blocked' || state.qa === 'inconclusive' || state.qa === 'stale') qa[state.qa]++;
    else if (['product_defect', 'test_defect', 'design_defect'].includes(state.qa ?? '') &&
        state.history.lastIndexOf('Testing') > state.history.lastIndexOf('ReadyForTest')) qa.failed++;
    else qa.unverified++;

    try {
      const raw = await store.readArtifact(id, 'telemetry.json');
      if (raw === undefined) { unavailable.missingTelemetry++; continue; }
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.stages) || !Array.isArray(data?.checks)) {
        unavailable.invalidTelemetry++;
        continue;
      }
      for (const kind of ['stages', 'checks'] as const) {
        const allowed: readonly string[] = kind === 'checks' ? checks : agents;
        for (const row of data[kind]) {
          if (!allowed.includes(row?.stage)) { unavailable.invalidSamples++; continue; }
          if (validMs(row.durationMs)) samples.get(row.stage)!.push(row.durationMs);
          else unavailable.invalidSamples++;
          if (kind === 'checks') {
            if (row.exitCode === 0) checksObserved.passed++;
            else if (Number.isInteger(row.exitCode) && row.exitCode > 0) checksObserved.failed++;
            else checksObserved.unknown++;
          }
        }
      }
    } catch { unavailable.invalidTelemetry++; }
  }
  if (runId !== undefined && !runs.sampled) throw new Error('Delivery run not found or invalid');
  return {
    runs, currentStage, qa, checks: checksObserved, unavailable,
    agentStages: Object.fromEntries(agents.map(s => [s, timings(samples.get(s)!)])),
    checkStages: Object.fromEntries(checks.map(s => [s, timings(samples.get(s)!)])),
    currentWait: timings(wait),
    notes: [
      '耗时以毫秒计，每次调用或检查各计一个样本。重试单独计入，缺失耗时为 null。各项可能并行，不能相加推算交付总时长。',
      'currentWait 仅统计当前暂停或待合并已等待的时间。未结束运行可能已中断。',
      'reportedPassed 为本地状态记录，不代表已合并或发布。skippedAttempts 为必检失败后跳过独立 QA 的轮次。',
    ],
  };
}

export async function metricsCli(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { project: { type: 'string' }, run: { type: 'string' } } });
  const repo = await realpath(values.project ?? '.');
  console.log(JSON.stringify(await readMetrics(repo, values.run), null, 2));
  return 0;
}
