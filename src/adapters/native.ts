import { constants } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertIsolatedWorktree } from '../integrations/worktree.js';
import type { RuntimeSpec } from '../types/index.js';
import type { AgentRequest, AgentResult } from './interface.js';
import { environmentSecrets, LOG_LIMIT_BYTES, REDACTED, redactText, runProcess } from './process-tree.js';

const FILE_OUT_LIMIT_BYTES = 65_536;

function launcher(runtime: RuntimeSpec, cwd: string): { binary: string; prefix: string[] } {
  if (runtime.node_script_path && !runtime.binary_path) {
    return { binary: runtime.node_binary_path ?? process.execPath, prefix: [resolve(cwd, runtime.node_script_path)] };
  }
  if (runtime.binary_path && !runtime.node_script_path && !runtime.node_binary_path) {
    return { binary: runtime.binary_path, prefix: [] };
  }
  throw new Error('Configure exactly one binary_path or node_script_path for this runtime');
}

export function validateRequest(request: AgentRequest): void {
  if (!request.model || request.model.startsWith('-') || /[\u0000-\u001f\u007f]/.test(request.model)) {
    throw new Error('Invalid configured model ID');
  }
  if (request.toolProfile.allowed_tools.some((tool) => !/^[A-Za-z0-9_:.()-]+$/.test(tool))) {
    throw new Error('Tool Profile entries must be individual tool IDs');
  }
  if (redactText(request.prompt, environmentSecrets()) !== request.prompt) {
    throw new Error('Prompt contains unredacted sensitive text');
  }
}

/** Map the adapter's single recognized capability without accepting CLI flags from a model. */
export async function nativeWriteAllowed(request: AgentRequest): Promise<boolean> {
  const { allowed_tools: tools } = request.toolProfile;
  if (tools.length === 0) return false;
  if (tools.length !== 1 || tools[0] !== 'workspace-write') {
    throw new Error('This native launcher supports an empty tool profile or the workspace-write capability');
  }
  if ((request.stage !== 'develop' && request.stage !== 'fix') || !request.worktreeRoot) {
    throw new Error('Workspace writes require a develop/fix stage in an approved isolated worktree');
  }
  const root = await realpath(request.worktreeRoot);
  if (await realpath(request.cwd) !== root) throw new Error('Agent cwd must equal the isolated worktree root');
  await assertIsolatedWorktree(root);
  return true;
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

function safeFileOut(value: string, secrets = environmentSecrets()): string | undefined {
  const trimmed = value.trim();
  const sanitized = redactText(trimmed, secrets);
  if (!trimmed || sanitized !== trimmed || trimmed.includes(REDACTED)) return undefined;
  return trimmed;
}

async function readFileOut(path: string, secrets = environmentSecrets()): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await handle.stat()).isFile()) return undefined;
      const buffer = Buffer.alloc(FILE_OUT_LIMIT_BYTES + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead > FILE_OUT_LIMIT_BYTES) return undefined;
      return safeFileOut(buffer.subarray(0, bytesRead).toString('utf8'), secrets);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

export async function runNative(
  request: AgentRequest,
  makeInvocation: (privateOutputPath: string) => NativeInvocation
): Promise<AgentResult> {
  validateRequest(request);
  const { binary, prefix } = launcher(request.runtime, request.cwd);
  const scratch = await mkdtemp(join(tmpdir(), 'agent-workflow-fileout-'));
  try {
    const output = join(scratch, 'reply.json');
    const invocation = makeInvocation(output);
    const secrets = environmentSecrets(invocation.env);
    const result = await runProcess({
      binary, args: [...prefix, ...invocation.args], cwd: request.cwd,
      stdin: invocation.stdin, env: invocation.env, signal: request.signal, timeoutMs: request.timeoutMs,
      stdoutLimitBytes: invocation.from === 'stdout' ? FILE_OUT_LIMIT_BYTES : LOG_LIMIT_BYTES
    });
    const fileOut = result.exitCode === 0 && !result.timedOut && !result.aborted
      ? invocation.from === 'file'
        ? await readFileOut(output, secrets)
        : result.stdoutTruncated ? undefined : safeFileOut(result.stdout, secrets)
      : undefined;
    const stdoutOversize = Buffer.byteLength(result.stdout) > LOG_LIMIT_BYTES;
    // A structured response has a separate bounded data channel. It is not a diagnostic log.
    return {
      ...result, stdout: stdoutOversize || fileOut === result.stdout.trim() ? '' : result.stdout,
      truncated: result.truncated || stdoutOversize, fileOut
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function templateInvocation(request: AgentRequest, output: string): NativeInvocation {
  const template = request.runtime.args ?? [];
  if (!template.includes('{{model}}')) throw new Error('Runtime args must contain a standalone {{model}} slot');
  if (request.toolProfile.allowed_tools.length && !template.includes('{{allowed_tools}}')) {
    throw new Error('Runtime args must map the requested Tool Profile via {{allowed_tools}}');
  }
  const substitutions: Record<string, string> = {
    '{{model}}': request.model,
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
