import { realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { runProcess } from '../adapters/process-tree.js';
import {
  executionIdentity, remoteBuildId, safeExecutionId,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
  type ProcessRunner,
  type RemoteStatus,
  type SshTarget,
} from './interface.js';

const safePath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$/;

function checkedIdentity(request: ExecutionRequest, jobId?: string) {
  if (request.commandId !== undefined && !safeExecutionId(request.commandId)) throw new Error('Unsafe SSH verification command ID');
  if (jobId !== undefined && !safeExecutionId(jobId)) throw new Error('Unsafe remote job ID');
  return executionIdentity(request);
}

function readReceipt(stdout: string, request: ExecutionRequest, requireCommand = false): Record<string, unknown> {
  const receipt = JSON.parse(stdout) as Record<string, unknown> | null;
  if (!receipt || receipt.candidate_sha !== request.candidateSha || receipt.client_request_id !== request.clientRequestId ||
      ((requireCommand || receipt.verify_command_id !== undefined) && receipt.verify_command_id !== request.commandId)) {
    throw new Error('SSH receipt does not match the requested SHA, request and command');
  }
  return receipt;
}

function validDestination(destination: string): boolean {
  const match = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?([A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9a-fA-F:]+\])$/.exec(destination);
  const host = match?.[1];
  return match?.[0] === destination && !!host && (!host.startsWith('[') || isIP(host.slice(1, -1)) === 6);
}

export class SSHExecutor implements ExecutionAdapter {
  private readonly target: SshTarget;

  constructor(
    target: SshTarget,
    private readonly runner: ProcessRunner = runProcess,
  ) {
    if (!validDestination(target.destination) ||
        safePath.exec(target.verify_path)?.[0] !== target.verify_path ||
        [target.status_path, ...(target.cancel_path === undefined ? [] : [target.cancel_path])]
          .some(path => safePath.exec(path)?.[0] !== path)) {
      throw new Error('SSH target must provide an approved destination and safe absolute script paths');
    }
    if (target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) {
      throw new Error('SSH target port is invalid');
    }
    this.target = { ...target };
  }

  private baseArgs(connectTimeout?: number): string[] {
    const args = [
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no', '-o', 'PermitLocalCommand=no', '-o', 'RequestTTY=no',
      ...(connectTimeout ? ['-o', `ConnectTimeout=${connectTimeout}`] : []),
    ];
    if (this.target.port !== undefined) args.push('-p', String(this.target.port));
    return args;
  }

  private async invoke(
    path: string, request: ExecutionRequest, identity: ReturnType<typeof executionIdentity>, jobId?: string,
  ) {
    // SSH joins remote argv internally. Only fixed safe path/SHA/ID tokens cross that boundary.
    const args = [...this.baseArgs(), '--', this.target.destination, path, identity.candidateSha, identity.clientRequestId];
    if (request.commandId !== undefined) args.push(request.commandId);
    if (jobId !== undefined) args.push(jobId);
    return this.runner({
      binary: this.target.binary_path, args, cwd: await realpath(request.projectRoot),
      timeoutMs: request.timeoutMs, signal: request.signal,
    });
  }

  async probe(projectRoot: string, timeoutMs = 10_000): Promise<{ ok: boolean; detail: string }> {
    const scripts = [this.target.verify_path, this.target.status_path, ...(this.target.cancel_path ? [this.target.cancel_path] : [])];
    const checkArgs = scripts.flatMap((p, i) => (i ? ['&&', 'test', '-x', p] : ['test', '-x', p]));
    try {
      const res = await this.runner({
        binary: this.target.binary_path, args: [...this.baseArgs(8), '--', this.target.destination, ...checkArgs],
        cwd: await realpath(projectRoot), timeoutMs,
      });
      if (res.exitCode === 0 && !res.timedOut) return { ok: true, detail: `ssh connected; scripts executable (${scripts.join(', ')})` };
      const err = res.stderr.trim().split('\n')[0]?.slice(0, 160);
      if (res.timedOut || res.exitCode === null || res.exitCode === 255) {
        return { ok: false, detail: `SSH connection/auth/host-key failed (${res.timedOut ? 'timeout' : `exit=${res.exitCode ?? 'unknown'}`}${err ? ` | ${err}` : ''})` };
      }
      return { ok: false, detail: `SSH connected, but remote script is missing or not executable (${scripts.join(', ')})` };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : 'SSH probe failed' };
    }
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const identity = checkedIdentity(request);
    try {
      const result = await this.invoke(this.target.verify_path, request, identity);
      const uncertain = result.exitCode === null || result.exitCode === 255 || result.timedOut || result.aborted;
      if (uncertain) return { ...result, ...identity, transportUncertain: true };
      if (request.commandId === undefined) return { ...result, ...identity };
      if (result.stdoutTruncated) throw new Error('Incomplete SSH verification receipt');
      const receipt = readReceipt(result.stdout, request, true);
      if (receipt.exit_code !== result.exitCode) throw new Error('SSH verification exit code mismatch');
      return { ...result, ...identity, ...remoteBuildId(receipt.build_id) };
    } catch {
      return {
        ...identity,
        exitCode: null, signal: null, timedOut: false, aborted: request.signal?.aborted ?? false,
        stdout: '', stderr: 'SSH process or verification receipt could not be confirmed',
        truncated: false, stdoutTruncated: false, transportUncertain: true,
      };
    }
  }

  async cancel(request: ExecutionRequest, jobId?: string): Promise<boolean> {
    const identity = checkedIdentity(request, jobId);
    if (!this.target.cancel_path) return false;
    try {
      const result = await this.invoke(this.target.cancel_path, request, identity, jobId);
      return result.exitCode === 0 && !result.timedOut && !result.aborted;
    } catch {
      return false;
    }
  }

  async query(request: ExecutionRequest, knownJobId?: string): Promise<RemoteStatus> {
    const identity = checkedIdentity(request, knownJobId);
    const unknown = (reason: string): RemoteStatus => ({ ...identity, state: 'unknown', reason });
    try {
      const result = await this.invoke(this.target.status_path, request, identity, knownJobId);
      if (result.exitCode !== 0 || result.timedOut || result.aborted || result.stdoutTruncated) {
        return unknown('SSH status command did not return a complete successful response');
      }
      const receipt = readReceipt(result.stdout, request);
      const jobId = receipt.job_id;
      const exitCode = receipt.exit_code;
      if (jobId !== undefined && (!safeExecutionId(jobId) || (knownJobId !== undefined && jobId !== knownJobId))) {
        return unknown('SSH status response has an invalid job ID');
      }
      if (receipt.state === 'not_found' && jobId === undefined && exitCode === undefined) {
        return { ...identity, state: 'not_found' };
      }
      if (receipt.state === 'running' && exitCode === undefined) {
        return { ...identity, state: 'running', jobId };
      }
      if (receipt.state === 'completed' && typeof exitCode === 'number' &&
          Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255) {
        return { ...identity, state: 'completed', exitCode, jobId, ...remoteBuildId(receipt.build_id) };
      }
      return unknown('SSH status response has an unsupported state or malformed result');
    } catch {
      return unknown('SSH status connection or candidate receipt could not be verified');
    }
  }
}
