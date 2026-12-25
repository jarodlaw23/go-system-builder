import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { inspectRuntimeGc } from '../engine/gc.js';
import { withLease } from '../engine/lease.js';
import { createLogRedactionCollapser, formatLogRunHeader, formatTranscriptLine } from '../engine/run-observability.js';
import { FileStateStore } from '../engine/store.js';
import type { DeliveryState } from '../engine/runner-delivery.js';

export async function ops(command: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    project: { type: 'string' }, run: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' },
    follow: { type: 'boolean', short: 'f' }, raw: { type: 'boolean' }, message: { type: 'string' }, file: { type: 'string' },
  } });
  if (command === 'gc') {
    const report = await inspectRuntimeGc(resolve(values.project ?? '.'));
    console.log(JSON.stringify(report, null, values.json ? undefined : 2));
    return report.skippedEntries.some(entry => entry.path === '.') ? 1 : 0;
  }
  const repo = await realpath(resolve(values.project ?? '.'));
  const store = new FileStateStore(repo);
  if (command === 'runs') {
    const limit = Number(values.limit ?? '20');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new Error('--limit must be between 1 and 200');
    const rows = await store.listRuns(limit);
    if (values.json) console.log(JSON.stringify(rows));
    else for (const run of rows) console.log([run.runId, run.stage ?? run.status, run.qa, run.model, run.sessionId, run.updatedAt].filter(Boolean).join('  '));
    return 0;
  }
  const runId = values.run;
  if (!runId) throw new Error('A --run ID is required');
  if (command === 'logs') {
    let stopped = false;
    let exitCode = 0;
    const stop = () => { stopped = true; };
    const terminate = () => { stopped = true; exitCode = 143; };
    const collapser = values.follow && !values.raw ? createLogRedactionCollapser(console.log) : undefined;
    process.on('SIGINT', stop);
    if (collapser) process.on('SIGTERM', terminate);
    try {
      let offset = 0;
      let header = false;
      for (;;) {
        const state = await store.readState<{ stage?: string; status?: string; candidateSha?: string }>(runId);
        if (!state) throw new Error('Run not found');
        if (collapser && !header) {
          process.stderr.write(`${formatLogRunHeader(runId, state)}\n`);
          header = true;
        }
        const next = await store.readTranscriptChunk(runId, offset);
        for (const entry of next.entries) {
          if (values.raw) console.log(JSON.stringify(entry));
          else if (collapser) collapser.emit(entry);
          else console.log(formatTranscriptLine(entry));
        }
        offset = next.offset;
        collapser?.flushIfIdle();
        if (!values.follow || stopped || /^(?:AwaitingMerge|Done|Cancelled|Paused|PausedRedline|PausedDesign|completed|failed)$/.test(state.stage ?? state.status ?? '')) break;
        await delay(100);
      }
    } finally {
      process.off('SIGINT', stop);
      if (collapser) process.off('SIGTERM', terminate);
      collapser?.flush();
    }
    return exitCode;
  }
  if (command !== 'steer') throw new Error('Unknown operations command');
  if ((values.file === undefined) === (values.message === undefined)) throw new Error('Specify exactly one of --message or --file');
  const input = values.file === undefined ? values.message! : await open(values.file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW || 0)).then(async file => {
    try {
      if (!(await file.stat()).isFile()) throw new Error('Intervention input must be an ordinary file');
      const buffer = Buffer.alloc(8193);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > 8192) throw new Error('Intervention must be at most 8 KiB');
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    } finally { await file.close(); }
  });
  if (Buffer.byteLength(input) > 8192) throw new Error('Intervention must be at most 8 KiB');
  const message = redactText(input, environmentSecrets()).trim();
  if (Buffer.byteLength(message) > 8192) throw new Error('Redacted intervention must be at most 8 KiB');
  if (!message || !/[\p{L}\p{N}]/u.test(message.replace(/(?:\b[\w-]+\s*[:=]\s*["']?|\b(?:bearer|basic)\s+)?\[REDACTED\]["']?/gi, ''))) {
    throw new Error('Intervention is empty after redaction');
  }
  await withLease(repo, runId, async lease => {
    const state = await store.readState<DeliveryState>(runId);
    const stage = state?.stage === 'Paused' ? state.paused_from_stage : state?.stage;
    if (!stage || /^(?:Testing|ReadyForTest|Done|Cancelled)$/.test(stage)) throw new Error('Steering is unavailable in this stage');
    await lease.fenced(() => store.appendIntervention(runId, { id: randomUUID(), created_at: new Date().toISOString(),
      stage_hint: stage, message, fencing_token: lease.fencing_token }));
  }).catch(error => {
    if (error instanceof Error && error.message === `Lease ${runId} is already held`) {
      throw new Error(`Run is active. First run agent-workflow pause --run ${runId}`);
    }
    throw error;
  });
  console.log('Intervention saved');
  return 0;
}
