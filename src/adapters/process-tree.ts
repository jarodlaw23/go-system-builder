import { spawn, type ChildProcess } from 'node:child_process';
import { win32 } from 'node:path';

export interface ProcessOptions {
  binary: string; args: readonly string[]; cwd: string; stdin?: string; env?: NodeJS.ProcessEnv; timeoutMs: number;
  signal?: AbortSignal; stdoutLimitBytes?: number; logLimitBytes?: number; secretValues?: readonly string[];
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void; lineLimitBytes?: number;
  onTimeout?: () => void;
}
export interface ProcessResult {
  exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; aborted: boolean;
  stdout: string; stderr: string; truncated: boolean; stdoutTruncated: boolean;
  tapSummary?: string; tapFailures?: string[];
  tapCounts?: { pass: number; fail: number; skipped: number; tests?: number; cancelled?: number };
}

export const LOG_LIMIT_BYTES = 4096;
export const REDACTED = '[REDACTED]';
export const TRUNCATED_LINE = '[truncated line]';
const FORCE_KILL_DELAY_MS = 250;
const isWindows = process.platform === 'win32';

const protectedEnv = new Set<string>();
export function protectProcessEnvironment(names: readonly string[]): void {
  for (const name of names) protectedEnv.add(isWindows ? name.toUpperCase() : name);
}
const protectedName = (name: string) => protectedEnv.has(isWindows ? name.toUpperCase() : name);
export function processEnvironment(env = process.env): NodeJS.ProcessEnv {
  return protectedEnv.size ? Object.fromEntries(Object.entries(env).filter(([name]) => !protectedName(name))) : env;
}

export function isSensitiveKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])(?=[A-Z][a-z])/g, '$1 ')
    .toLowerCase()
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((word, i) => /(?:(?:api|secret)keys?|tokens?|passwords?|passwd|secrets?|credentials?|authorizations?)$/.test(word) ||
    (word.endsWith('api') && /^keys?$/.test(words[i + 1] ?? '')));
}

export function environmentSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([key, value]) =>
    value && (protectedName(key) || (value.length >= 8 && isSensitiveKey(key)
      && !/(?:^|_)(?:enabled(?:_|$)|mode$|flag$)/i.test(key)
      && !/^(?:true|false|yes|no|on|off|null|none|enabled|disabled|undefined)$/i.test(value.trim())))
      ? [value]
      : []
  );
}

const usageKeys = new Set([
  'input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'total_tokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheReadTokens', 'totalTokens',
  'thinking_tokens', 'ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens', 'cacheReadInputTokens',
  'cacheCreationInputTokens', 'maxOutputTokens', 'thinkingTokens', 'cacheCreationEphemeral5mInputTokens',
  'cacheCreationEphemeral1hInputTokens', 'reasoning_tokens', 'reasoningTokens', 'cached_tokens', 'cachedTokens',
  'max_output_tokens', 'prompt_tokens', 'completion_tokens', 'promptTokens', 'completionTokens',
]);
const usageContainerKeys = new Set([
  'output_tokens_details', 'input_tokens_details', 'prompt_tokens_details', 'completion_tokens_details',
  'outputTokensDetails', 'inputTokensDetails', 'promptTokensDetails', 'completionTokensDetails',
]);
const stripAnsi = (value: string) => value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');

export function redactText(value: string, secretValues: readonly string[] = []): string {
  let text = stripAnsi(value);
  for (const secret of [...new Set(secretValues)].sort((a, b) => b.length - a.length)) {
    if (secret) text = text.split(secret).join(REDACTED);
  }
  text = text
    .replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/g, REDACTED)
    .replace(/\b(Bearer|Basic)\s+[a-zA-Z0-9._~+/=-]+/gi, `$1 ${REDACTED}`)
    .replace(/:\/\/[^\s\/@:]+:[^\s\/@]+@/g, `://${REDACTED}@`)
    .replace(/\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})\b/g, REDACTED);

  const prefixRe = /(?<![\w-])["']?([\w-]+)["']?\s*[:=]\s*/g;
  const valueRe = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;[\]{}]+/y;
  const parts: string[] = [];
  let copied = 0;
  for (let prefix = prefixRe.exec(text); prefix; prefix = prefixRe.exec(text)) {
    const key = prefix[1]!;
    if (!isSensitiveKey(key)) continue;
    const start = prefixRe.lastIndex;
    valueRe.lastIndex = start;
    const entry = valueRe.exec(text);
    if (!entry) continue;
    prefixRe.lastIndex = valueRe.lastIndex;
    if (usageKeys.has(key) && /^(?:0|[1-9][0-9]*|null)$/u.test(entry[0])) continue;
    parts.push(text.slice(copied, start), '"' + REDACTED + '"');
    copied = prefixRe.lastIndex;
  }
  parts.push(text.slice(copied));
  return parts.join('');
}

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function redactJsonValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 64) return REDACTED;
  if (typeof value === 'string') return redactText(value, secrets);
  if (Array.isArray(value)) return value.map(entry => redactJsonValue(entry, secrets, depth + 1));
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => {
    const safeKey = redactText(key, secrets);
    if (!isSensitiveKey(key) || (usageContainerKeys.has(key) && isJsonObject(entry))) {
      return [safeKey, redactJsonValue(entry, secrets, depth + 1)];
    }
    const usageCount = entry === null || (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0);
    return [safeKey, depth < 64 && usageKeys.has(key) && usageCount &&
      redactText(String(entry), secrets) === String(entry) ? entry : REDACTED];
  }));
}

class Capture {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly limit: number) {}

  add(chunk: Buffer): void {
    if (this.truncated) return;
    if (chunk.length > this.limit - this.size) {
      // The boundary could cut a credential in half. Omit the stream instead of logging a partial value.
      this.truncated = true;
      this.chunks.length = 0;
      return;
    }
    this.size += chunk.length;
    this.chunks.push(chunk);
  }

  safeText(secrets: readonly string[]): string {
    if (this.truncated) return '';
    const text = redactText(Buffer.concat(this.chunks).toString('utf8'), secrets);
    if (Buffer.byteLength(text) > this.limit) {
      this.truncated = true;
      return '';
    }
    return text;
  }
}

class Lines {
  private parts: Buffer[] = [];
  private size = 0;
  private inPrivateKey = false;
  private enteredInPrivateKey = false;
  private sensitiveLine = false;
  private suffix = '';
  constructor(private limit: number, private secrets: readonly string[], private emit: (line: string) => void) {}

  add(chunk: Buffer): void {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? undefined : end);
      const scan = this.suffix + part.toString('latin1');
      for (const match of scan.matchAll(/-----(BEGIN|END) [^-\r\n]{0,128}PRIVATE KEY-----/g)) {
        if (match.index + match[0].length <= this.suffix.length) continue;
        this.sensitiveLine = true;
        this.inPrivateKey = match[1] === 'BEGIN';
      }
      this.suffix = scan.slice(-160);
      this.size = Math.min(this.limit + 1, this.size + part.length);
      if (this.size > this.limit) this.parts = [];
      else if (part.length) this.parts.push(part);
      if (end < 0) break;
      this.finish();
      start = end + 1;
    }
  }

  finish(): void {
    const oversized = this.size > this.limit;
    const text = oversized ? '' : Buffer.concat(this.parts).toString('utf8').replace(/\r$/, '');
    const structured = !oversized && !this.enteredInPrivateKey ? this.safeJsonLine(stripAnsi(text).trim()) : undefined;
    if (structured !== undefined) {
      // Any PEM marker introduced by this bounded JSON line belongs to a JSON string.
      this.inPrivateKey = false;
      this.sensitiveLine = false;
    }
    const line = oversized ? TRUNCATED_LINE : this.sensitiveLine ? REDACTED : structured ?? redactText(text, this.secrets);
    this.parts = [];
    this.size = 0;
    this.enteredInPrivateKey = this.inPrivateKey;
    this.sensitiveLine = this.inPrivateKey;
    this.suffix = '';
    this.emit(line);
  }

  private safeJsonLine(cleaned: string): string | undefined {
    if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
      try {
        const parsed: unknown = JSON.parse(cleaned);
        if (isJsonObject(parsed)) {
          const output = JSON.stringify(redactJsonValue(parsed, this.secrets));
          if (!this.secrets.some(secret => secret && output.includes(secret))) return output;
        }
      } catch { /* Fall back to text redaction for malformed JSON. */ }
    }
  }

  flush(): void { if (this.size) this.finish(); }
}

function unixSignal(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

function windowsKill(child: ChildProcess, pid: number): Promise<void> {
  return new Promise((resolve) => {
    const systemRoot = process.env.SystemRoot;
    const taskkill = systemRoot ? win32.join(systemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      shell: false, stdio: 'ignore', windowsHide: true
    });
    const fallback = () => { child.kill('SIGKILL'); resolve(); };
    killer.once('error', fallback);
    killer.once('close', (code) => code === 0 ? resolve() : fallback());
  });
}

function rejectOpaqueShell(binary: string, args: readonly string[]): void {
  const program = win32.basename(binary).toLowerCase().replace(/\.exe$/, '');
  const shell = /^(?:sh|bash|dash|ash|zsh|ksh|fish|csh|tcsh)$/;
  if ((shell.test(program) && args.some((arg) => /^-[^-]*c/.test(arg) || arg === '--command')) ||
      (program === 'cmd' && args.some((arg) => /^\/[ck]$/i.test(arg))) ||
      (/^(?:powershell|pwsh)$/.test(program) && args.some((arg) => /^-(?:c|command|e|enc|encodedcommand)$/i.test(arg)))) {
    throw new Error('Inline shell commands are not allowed. Configure an executable or a script with explicit arguments.');
  }
}

export function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  rejectOpaqueShell(options.binary, options.args);
  const logLimit = options.logLimitBytes ?? LOG_LIMIT_BYTES;
  const stdoutLimit = options.stdoutLimitBytes ?? logLimit;
  const lineLimit = options.lineLimitBytes ?? 131_072;
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > 2_147_483_647 ||
      !Number.isSafeInteger(logLimit) || logLimit < 1 || logLimit > LOG_LIMIT_BYTES ||
      !Number.isSafeInteger(stdoutLimit) || stdoutLimit < 1 || stdoutLimit > 1_048_576 ||
      !Number.isSafeInteger(lineLimit) || lineLimit < 1 || lineLimit > 1_048_576) {
    throw new Error('Invalid timeout or output budget');
  }
  const env = options.env ?? process.env;
  const secretValues = [...environmentSecrets(env), ...(options.secretValues ?? [])];
  const stdout = new Capture(stdoutLimit);
  const stderr = new Capture(logLimit);
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null, signal: null, timedOut: false, aborted: true,
      stdout: '', stderr: '', truncated: false, stdoutTruncated: false
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(options.binary, [...options.args], {
      cwd: options.cwd, env: processEnvironment(env), shell: false, detached: !isWindows,
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
    });
    let timedOut = false;
    let aborted = false;
    let stopping: Promise<void> | undefined;

    const stop = (reason: 'timeout' | 'abort') => {
      if (timedOut || aborted) return;
      timedOut = reason === 'timeout';
      aborted = reason === 'abort';
      if (timedOut) options.onTimeout?.();
      const pid = child.pid;
      if (pid === undefined) return;
      stopping = (async () => {
        if (isWindows) {
          await windowsKill(child, pid);
        } else {
          try { unixSignal(pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
          await new Promise<void>((done) => setTimeout(done, FORCE_KILL_DELAY_MS));
          try { unixSignal(pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        }
        // A process outside the group may retain inherited pipes. Do not let that hold the runner open.
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      })();
    };

    const alarm = setTimeout(() => stop('timeout'), options.timeoutMs);
    const onAbort = () => stop('abort');
    const cleanup = () => {
      clearTimeout(alarm);
      options.signal?.removeEventListener('abort', onAbort);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    let observerFailed = false;
    let closed = false;
    const lineSecrets = secretValues.flatMap(secret => [JSON.stringify(secret).slice(1, -1), ...secret.split(/\r?\n/)]);
    const streamSecrets = [...secretValues, ...lineSecrets];
    let tap = false;
    let tapBudget = Math.min(logLimit, 1200);
    const tapFailures: string[] = [];
    const tapCounts = new Map<string, string>();
    const observeTap = (line: string) => {
      if (/^TAP version \d+$/u.test(line)) tap = true;
      if (!tap) return;
      const count = /^# (tests|pass|fail|skipped|cancelled) (\d{1,12})$/u.exec(line);
      if (count) tapCounts.set(count[1]!, count[2]!);
      const failure = line.trimStart();
      const size = Buffer.byteLength(failure) + 1;
      if (/^not ok \d+(?:\s|$)/u.test(failure) && size <= 512 && size <= tapBudget) {
        tapFailures.push(failure);
        tapBudget -= size;
      }
    };
    const observers = (['stdout', 'stderr'] as const).map(stream => {
      const capture = stream === 'stdout' ? stdout : stderr;
      const onLine = options.onLine;
      const lines = onLine ? new Lines(lineLimit, streamSecrets, line => {
        if (observerFailed) return;
        try { onLine(stream, line); }
        catch { observerFailed = true; if (!closed) stop('abort'); }
      }) : stream === 'stdout' ? new Lines(Math.min(lineLimit, 1024), streamSecrets, observeTap) : undefined;
      child[stream].on('data', (chunk: Buffer) => { capture.add(chunk); lines?.add(chunk); });
      return lines;
    });
    child.stdin.on('error', () => {
      // A command may exit without consuming stdin. Its process status is authoritative.
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(new Error(`Could not start configured executable (${error.code ?? 'UNKNOWN'})`));
    });
    child.once('close', (exitCode, signal) => {
      closed = true;
      if (!timedOut && !aborted && signal === null) for (const observer of observers) observer?.flush();
      cleanup();
      void Promise.resolve(stopping).then(() => {
        if (observerFailed) return reject(new Error('Process line observer failed'));
        const safeStdout = stdout.safeText(secretValues);
        const safeStderr = stderr.safeText(secretValues);
        // Keep diagnostics from complete, redacted TAP lines when the raw stream exceeds its budget.
        const pass = tapCounts.get('pass'), fail = tapCounts.get('fail'), skip = Number(tapCounts.get('skipped') ?? '0');
        const tests = tapCounts.get('tests'), cancelled = tapCounts.get('cancelled');
        const tap = stdout.truncated && pass !== undefined && fail !== undefined ? {
          tapSummary: `${pass} pass / ${fail} fail${skip > 0 ? ` / ${skip} skip` : ''}`,
          tapCounts: { pass: Number(pass), fail: Number(fail), skipped: skip,
            ...(tests !== undefined && { tests: Number(tests) }),
            ...(cancelled !== undefined && { cancelled: Number(cancelled) }) },
        } : undefined;
        resolve({
          exitCode, signal, timedOut, aborted, stdout: safeStdout, stderr: safeStderr,
          truncated: stdout.truncated || stderr.truncated, stdoutTruncated: stdout.truncated,
          ...tap,
          ...(stdout.truncated && exitCode !== 0 && tapFailures.length > 0 && { tapFailures }),
        });
      }, reject);
    });
    child.stdin.end(options.stdin);
  });
}
