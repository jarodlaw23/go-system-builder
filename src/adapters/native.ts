import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertIsolatedWorktree } from '../integrations/worktree.js';
import type { RuntimeSpec } from '../types/index.js';
import type { AgentRequest, AgentResult, AgentUsage, TranscriptEntry } from './interface.js';
import { optionError, runtimeAdvice, runtimeFailure, withoutRuntimeWarnings, type RuntimeFailure } from './options.js';
import { environmentSecrets, LOG_LIMIT_BYTES, REDACTED, TRUNCATED_LINE, redactJsonValue, redactText, runProcess } from './process-tree.js';

const FILE_OUT_LIMIT_BYTES = 65_536;
const DEFAULT_FLOOD_LIMIT = { maxLines: 300, windowMs: 60_000 };
const progressEventTypes = new Set(['session', 'tool', 'assistant', 'result', 'turn.started', 'turn.completed', 'turn.failed']);
const claudeStreamEventTypes = new Set([
  'message_start', 'message_delta', 'message_stop', 'content_block_start', 'content_block_delta', 'content_block_stop',
]);

interface ProgressEvent {
  type?: string;
  item?: { type?: unknown };
  event?: { type?: string };
  message?: { content?: unknown };
}

function isProgressEvent(kind: 'codex' | 'claude', event: ProgressEvent | null, hasSessionId: boolean): boolean {
  if (!event || typeof event.type !== 'string') return false;
  const { type } = event;
  if (progressEventTypes.has(type)) return true;
  if (kind === 'codex') {
    return (type === 'thread.started' && hasSessionId) ||
      (['item.started', 'item.updated', 'item.completed'].includes(type) && typeof event.item?.type === 'string');
  }
  return (type === 'system' && hasSessionId) ||
    (type === 'stream_event' && claudeStreamEventTypes.has(event.event?.type ?? '')) ||
    (type === 'user' && Array.isArray(event.message?.content) &&
      event.message.content.some(item => item?.type === 'tool_use' || item?.type === 'tool_result'));
}

type AbortCause = { kind: 'external_abort' | 'stage_timeout' | 'stream_flood' | 'stage_stall'; message: string };

function launcher(runtime: RuntimeSpec, cwd: string): { binary: string; prefix: string[] } {
  if (runtime.node_script_path && !runtime.binary_path) {
    return { binary: runtime.node_binary_path ?? process.execPath, prefix: [resolve(cwd, runtime.node_script_path)] };
  }
  if (runtime.binary_path && !runtime.node_script_path && !runtime.node_binary_path) {
    return { binary: runtime.binary_path, prefix: [] };
  }
  throw new Error('Configure exactly one binary_path or node_script_path for this runtime');
}

export function retainSession(request: AgentRequest): boolean {
  if (request.stage === 'test' && request.persistSession) throw new Error('Independent QA forbids persist_session');
  return request.persistSession === true && (request.stage === 'develop' || request.stage === 'fix');
}

export function validateRequest(request: AgentRequest): void {
  retainSession(request);
  const { runtime, effort, toolProfile: { allowed_tools: tools } } = request;
  if (request.stage === 'test' && tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
    throw new Error('Independent QA tool profile must be read-only');
  }
  const issue = optionError(runtime, effort, tools, request.model);
  if (issue) throw new Error(issue);
  const secrets = environmentSecrets();
  const { readOnlyDirs } = request;
  if (readOnlyDirs !== undefined && !Array.isArray(readOnlyDirs)) throw new Error('Invalid read-only QA directory list');
  if (readOnlyDirs?.length && request.stage !== 'test') {
    throw new Error('Read-only directories require a non-persistent QA stage with read-only tools');
  }
  for (const dir of readOnlyDirs ?? []) {
    if (typeof dir !== 'string' || !dir || dir.startsWith('-') || /[\u0000-\u001f\u007f]/.test(dir) ||
        !isAbsolute(dir) || resolve(dir) !== dir || parse(dir).root === dir ||
        dir.split(/[\\/]/).some(part => ['.agent-runtime', '.git', '.claude'].includes(part.toLowerCase())) ||
        redactText(dir, secrets) !== dir) {
      throw new Error('Invalid read-only QA directory');
    }
  }
  if (!request.model || request.model.startsWith('-') || /[\u0000-\u001f\u007f]/.test(request.model) ||
      redactText(request.model, secrets) !== request.model) {
    throw new Error('Invalid configured model ID');
  }
  if (request.toolProfile.allowed_tools.some((tool) => !/^[A-Za-z0-9_:.()-]+$/.test(tool))) {
    throw new Error('Tool Profile entries must be individual tool IDs');
  }
  if (redactText(request.prompt, secrets) !== request.prompt) {
    throw new Error('Prompt contains unredacted sensitive text');
  }
}

/** Map the adapter's single recognized capability without accepting CLI flags from a model. */
export async function nativeWriteAllowed(request: AgentRequest): Promise<boolean> {
  const { allowed_tools: tools } = request.toolProfile;
  if (tools.length === 0 || tools.every(tool => ['Read', 'Glob', 'Grep'].includes(tool))) return false;
  if (tools.length !== 1 || tools[0] !== 'workspace-write') {
    throw new Error('This native launcher supports an empty tool profile, read-only tools, or the workspace-write capability');
  }
  if ((request.stage !== 'develop' && request.stage !== 'fix') || !request.worktreeRoot) {
    throw new Error('Workspace writes require a develop/fix stage in an approved isolated worktree');
  }
  const root = await realpath(request.worktreeRoot);
  if (await realpath(request.cwd) !== root) throw new Error('Agent cwd must equal the isolated worktree root');
  await assertIsolatedWorktree(root);
  return true;
}

// Keep workflow credentials and project-specific environment out of synthetic probes.
function probeEnvironment({ kind, config_dir }: RuntimeSpec, env = process.env): NodeJS.ProcessEnv {
  const allowed = new Set(['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP']);
  const provider = kind === 'codex' ? ['CODEX_HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL']
    : kind === 'claude' ? ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
      ...(config_dir === undefined ? [] : ['CLAUDE_CODE_EFFORT_LEVEL'])]
    : kind === 'agy' ? ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] : [];
  return Object.fromEntries(Object.entries(env).filter(([key]) => allowed.has(key.toUpperCase()) || provider.includes(key)));
}

export async function probeRuntime(runtime: RuntimeSpec, cwd: string): Promise<{ available: boolean; detail: string }> {
  if (runtime.kind === 'mock') return { available: true, detail: 'fixture adapter; no native executable' };
  try {
    const { binary, prefix } = launcher(runtime, cwd);
    const probe = runtime.probe_args ?? ['--help'];
    const [flag] = probe;
    if (probe.length !== 1 || (flag !== '--help' && flag !== '--version')) {
      return { available: false, detail: 'probe must be one --help or --version argument' };
    }
    const result = await runProcess({
      binary, args: [...prefix, ...probe], cwd, timeoutMs: 5_000,
      stdoutLimitBytes: FILE_OUT_LIMIT_BYTES
    });
    const heading = result.stdout.trim().split('\n')[0]?.slice(0, 160);
    const warning = result.stderr.trim().split('\n')[0]?.slice(0, 160);
    const detail = (result.timedOut ? 'timeout' : `exit=${result.exitCode ?? result.signal ?? 'unknown'}`) +
      (heading ? ` | ${heading}` : '') + (warning ? ` | ${warning}` : '');
    return { available: result.exitCode === 0 && !result.timedOut, detail };
  } catch (error) {
    return { available: false, detail: error instanceof Error ? error.message : 'probe failed' };
  }
}

interface NativeInvocation { args: string[]; stdin?: string; env?: NodeJS.ProcessEnv; from: 'file' | 'stdout' }

function safeFileOut(value: string, secrets: readonly string[], privateStage?: AgentRequest['stage']): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(REDACTED) || redactText(trimmed, secrets) !== trimmed) return undefined;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); }
    catch { return trimmed; }
    try {
      let output = trimmed;
      if (privateStage === 'fix' && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const reply = parsed as Record<string, unknown>;
        if (reply.completed === false && typeof reply.blocked_reason === 'string' && reply.blocked_reason.trim() &&
            Array.isArray(reply.blocked_files)) {
          // Optional diagnostic paths can be discarded before returning the blocked receipt.
          const files = reply.blocked_files.filter(path => typeof path === 'string' &&
            !path.includes(REDACTED) && redactText(path, secrets) === path);
          if (files.length !== reply.blocked_files.length) {
            reply.blocked_files = files;
            output = JSON.stringify(reply);
          }
        }
      }
      const decoded = JSON.stringify(parsed);
      if (decoded.includes(REDACTED) || JSON.stringify(redactJsonValue(parsed, secrets)) !== decoded ||
          (output !== trimmed && redactText(output, secrets) !== output)) return undefined;
      return output;
    } catch { return undefined; }
  }
  return trimmed;
}

async function readFileOut(path: string, secrets: readonly string[], stage: AgentRequest['stage']): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(FILE_OUT_LIMIT_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > FILE_OUT_LIMIT_BYTES) return undefined;
      return safeFileOut(buffer.subarray(0, bytesRead).toString('utf8'), secrets, stage);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

const usageCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function usageFields(usage: Record<string, unknown> | undefined, cached: string) {
  return {
    inputTokens: usageCount(usage?.input_tokens),
    outputTokens: usageCount(usage?.output_tokens),
    cachedInputTokens: usageCount(usage?.[cached]),
  };
}

export async function runNative(
  request: AgentRequest,
  makeInvocation: (privateOutputPath: string) => NativeInvocation | Promise<NativeInvocation>
): Promise<AgentResult> {
  validateRequest(request);
  const { stallTimeoutMs, floodLimit = DEFAULT_FLOOD_LIMIT } = request;
  if (stallTimeoutMs !== undefined &&
      (!Number.isSafeInteger(stallTimeoutMs) || stallTimeoutMs < 1 || stallTimeoutMs > 2_147_483_647)) {
    throw new Error('Invalid stage stall timeout');
  }
  if (!Number.isSafeInteger(floodLimit.maxLines) || floodLimit.maxLines < 1 ||
      !Number.isSafeInteger(floodLimit.windowMs) || floodLimit.windowMs < 1) {
    throw new Error('Invalid stream flood limit');
  }
  for (const dir of request.readOnlyDirs ?? []) {
    const canonical = await lstat(dir).then(stat => stat.isDirectory() ? realpath(dir) : undefined).catch(() => undefined);
    if (canonical !== dir) throw new Error('Read-only QA directory must exist at its canonical path');
  }
  const { binary, prefix } = launcher(request.runtime, request.cwd);
  const scratch = await mkdtemp(join(tmpdir(), 'agent-workflow-fileout-'));
  try {
    const output = join(scratch, 'reply.json');
    const invocation = await makeInvocation(output);
    const secrets = environmentSecrets(invocation.env);
    const args = [...prefix, ...invocation.args];
    if ([binary, ...args].some(arg => redactText(arg, secrets) !== arg)) throw new Error('Runtime arguments contain sensitive text');
    if (invocation.stdin && redactText(invocation.stdin, secrets) !== invocation.stdin) throw new Error('Prompt contains unredacted sensitive text');
    const kind = request.runtime.kind;
    const emit = (type: TranscriptEntry['type'], text?: string, sessionId?: string) =>
      request.onTranscript?.({ type, text: text === undefined ? undefined : redactText(text, secrets), sessionId,
        runtime: kind, model: request.model });
    const guardController = new AbortController();
    const stage = request.stage ?? kind;
    let abortCause: AbortCause | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const recordAbort = (cause: AbortCause) => {
      if (abortCause) return false;
      abortCause = cause;
      clearTimeout(stallTimer);
      return true;
    };
    const tripFuse = (cause: AbortCause) => {
      if (!recordAbort(cause)) return;
      guardController.abort();
      try { emit('workflow', cause.message); }
      catch { /* Preserve the first abort cause if the transcript observer fails. */ }
    };
    const resetStallTimer = () => {
      if (stallTimeoutMs === undefined) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => tripFuse({ kind: 'stage_stall',
        message: `[AW_STAGE_STALL] ${stage} had no structured runtime progress for ${stallTimeoutMs} ms` }), stallTimeoutMs).unref();
    };
    const anomalies: number[] = [];
    const recordAnomaly = () => {
      const now = performance.now();
      const cutoff = now - floodLimit.windowMs;
      while (anomalies[0] !== undefined && anomalies[0] <= cutoff) anomalies.shift();
      anomalies.push(now);
      if (anomalies.length < floodLimit.maxLines) return false;
      tripFuse({ kind: 'stream_flood',
        message: `[AW_STREAM_FLOOD] ${stage} emitted ${floodLimit.maxLines} consecutive non-progress stdout lines within ${floodLimit.windowMs} ms` });
      return true;
    };
    let sessionId: string | undefined;
    let envelope = false;
    let failure: RuntimeFailure | undefined, assistantFailure: RuntimeFailure | undefined;
    const diagnose = (line: string) => {
      const issue = runtimeFailure(line);
      if (issue && failure !== 'quota') failure = issue;
      return issue;
    };
    let terminal: string | undefined;
    const codexTurns = new Map<string, ReturnType<typeof usageFields>>();
    let turnNumber = 0;
    let claudeUsage: ReturnType<typeof usageFields> | undefined;
    const models = new Set<string>();
    const observeModel = (value: unknown) => {
      if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:/_.-]{0,127}$/u.test(value) &&
          redactText(value, secrets) === value) models.add(value);
    };
    const onLine = (stream: 'stdout' | 'stderr', line: string) => {
      if (abortCause) return;
      if (line === TRUNCATED_LINE) {
        if (stream === 'stdout' && (kind === 'codex' || kind === 'claude') && recordAnomaly()) return;
        return emit('truncated', line);
      }
      if (stream === 'stderr') {
        if (!withoutRuntimeWarnings(line)) return;
        const issue = diagnose(line);
        return emit(stream, issue ? runtimeAdvice[issue] : line);
      }
      if (kind !== 'codex' && kind !== 'claude') return emit(stream, line);
      if (withoutRuntimeWarnings(line) !== line) return;
      let event;
      try { event = JSON.parse(line); } catch {
        if (!recordAnomaly()) emit('stdout', line);
        return;
      }
      const id = kind === 'codex' ? event?.thread_id : event?.session_id;
      const validId = typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.exec(id)?.[0] === id && redactText(id, secrets) === id;
      if (isProgressEvent(kind, event, validId)) {
        anomalies.length = 0;
        resetStallTimer();
      } else if (recordAnomaly()) return;
      if (!sessionId && validId) {
        sessionId = id;
        emit('session', undefined, id);
      }
      if (kind === 'codex' && event?.type === 'turn.started') turnNumber++;
      if (kind === 'codex' && event?.type === 'turn.completed' && event.usage) {
        const usage = usageFields(event.usage, 'cached_input_tokens');
        const turn = event.turn_id ?? event.turn?.id;
        const key = typeof turn === 'string' ? 'id:' + turn : turnNumber ? 'turn:' + turnNumber : JSON.stringify(usage);
        codexTurns.set(key, usage);
        observeModel(event.model ?? event.turn?.model);
      }
      if (kind === 'codex' && ['turn.failed', 'error'].includes(event?.type)) {
        diagnose(line);
        return emit('result', event.type);
      }
      if (kind === 'claude') {
        envelope ||= ['system', 'assistant', 'user', 'result', 'stream_event'].includes(event?.type);
        if (event?.type === 'assistant') observeModel(event.message?.model);
        if (event?.type === 'result') {
          claudeUsage = event.usage ? usageFields(event.usage, 'cache_read_input_tokens') : undefined;
          observeModel(event.model);
          if (event.modelUsage && typeof event.modelUsage === 'object' && !Array.isArray(event.modelUsage)) {
            for (const model of Object.keys(event.modelUsage)) observeModel(model);
          }
          if (event.is_error) {
            diagnose(JSON.stringify([event.result, event.error, event.errors]));
            if (assistantFailure === 'quota' || !failure) failure = assistantFailure;
          }
          terminal = !event.is_error && typeof event.result === 'string' ? event.result : undefined;
          return emit('result', event.is_error ? 'error' : 'completed');
        }
        if (Array.isArray(event?.message?.content)) for (const item of event.message.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            // Some providers put the only error details in the preceding assistant event.
            assistantFailure = /^API Error:/iu.test(item.text) || event.error ? runtimeFailure(item.text) : undefined;
            emit('assistant', assistantFailure ? runtimeAdvice[assistantFailure] : item.text);
          }
          if (item?.type === 'tool_use' || item?.type === 'tool_result') emit('tool', typeof item.name === 'string' ? item.name : item.type);
        }
        if (!envelope) emit('stdout', line);
      } else if (event?.item?.type === 'agent_message' && typeof event.item.text === 'string') emit('assistant', event.item.text);
      else if (event?.item && typeof event.item.type === 'string') emit('tool', event.item.type);
      else if (event?.type === 'turn.completed') emit('result', event.type);
      else if (event?.type !== 'thread.started' && event?.type !== 'turn.started') emit('stdout', line);
    };
    const onExternalAbort = () => recordAbort({ kind: 'external_abort', message: `${stage} runtime cancelled` });
    const throwAbortCause = () => {
      if (abortCause?.kind === 'stream_flood' || abortCause?.kind === 'stage_stall') throw new Error(abortCause.message);
    };
    const signal = request.signal ? AbortSignal.any([guardController.signal, request.signal]) : guardController.signal;
    request.signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (request.signal?.aborted) onExternalAbort();
    else resetStallTimer();
    let result;
    try {
      result = await runProcess({
        binary, args, cwd: request.cwd,
        stdin: invocation.stdin, signal, timeoutMs: request.timeoutMs,
        env: request.qaProbe ? probeEnvironment(request.runtime, invocation.env) : invocation.env,
        stdoutLimitBytes: invocation.from === 'stdout' ? FILE_OUT_LIMIT_BYTES : LOG_LIMIT_BYTES,
        onLine, onTimeout: () => recordAbort({ kind: 'stage_timeout', message: `${stage} runtime timed out` }),
      });
    } catch (error) {
      throwAbortCause();
      throw error;
    } finally {
      request.signal?.removeEventListener('abort', onExternalAbort);
      clearTimeout(stallTimer);
    }
    throwAbortCause();
    const fileOut = result.exitCode === 0 && !result.timedOut && !result.aborted
      ? invocation.from === 'file'
        ? await readFileOut(output, secrets, request.stage)
        : envelope ? safeFileOut(terminal ?? '', secrets) : result.stdoutTruncated ? undefined : safeFileOut(result.stdout, secrets)
      : undefined;
    if (fileOut || result.timedOut || result.aborted) failure = undefined;
    else if (!failure) {
      diagnose(result.stderr);
      if (!failure && result.exitCode !== 0 && !envelope && kind !== 'codex') diagnose(result.stdout);
    }
    const total = (field: keyof ReturnType<typeof usageFields>) => {
      const counts = [...codexTurns.values()].flatMap(turn => turn[field] === null ? [] : [turn[field]]);
      return counts.length > 0 ? usageCount(counts.reduce((sum, count) => sum + count, 0)) : null;
    };
    const counts = claudeUsage ?? { inputTokens: total('inputTokens'), outputTokens: total('outputTokens'),
      cachedInputTokens: total('cachedInputTokens') };
    const usage: AgentUsage = {
      ...counts, observedModel: models.size === 1 ? [...models][0]! : null,
      source: Object.values(counts).every(count => count === null) ? 'unavailable'
        : kind === 'codex' ? 'codex:turn.completed' : 'claude:result.usage',
    };
    const stdoutOversize = Buffer.byteLength(result.stdout) > LOG_LIMIT_BYTES;
    // A structured response has a separate bounded data channel. It is not a diagnostic log.
    return {
      ...result, stdout: envelope || stdoutOversize || fileOut === result.stdout.trim() ? '' : result.stdout,
      truncated: result.truncated || stdoutOversize, fileOut, sessionId, usage,
      stderr: withoutRuntimeWarnings(result.stderr),
      quotaExceeded: failure === 'quota',
      ...(failure ? { runtimeFailure: failure, stdout: '', stderr: runtimeAdvice[failure] } : {}),
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function templateInvocation(request: AgentRequest, output: string): NativeInvocation {
  const template = request.runtime.args ?? [];
  const substitutions: Record<string, string> = {
    '{{model}}': request.model,
    '{{effort}}': request.effort ?? '',
    '{{prompt}}': request.prompt,
    '{{output_path}}': output,
    '{{cwd}}': request.cwd,
    '{{allowed_tools}}': request.toolProfile.allowed_tools.join(',')
  };
  const args = template.map((arg) => {
    const mapped = Object.hasOwn(substitutions, arg) ? substitutions[arg] : undefined;
    if (mapped !== undefined) return mapped;
    if (arg.includes('{{') || arg.includes('}}')) throw new Error('Unknown runtime argument slot or slot is not a standalone argument');
    if (redactText(arg, environmentSecrets()) !== arg) throw new Error('Runtime arguments contain sensitive text');
    return arg;
  });
  return {
    args,
    stdin: template.includes('{{prompt}}') ? undefined : request.prompt,
    from: template.includes('{{output_path}}') ? 'file' : 'stdout'
  };
}
