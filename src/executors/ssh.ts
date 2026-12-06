import { realpath } from 'node:fs/promises';
import { isIP } from 'node:net';
import { runProcess } from '../adapters/process-tree.js';
import {
  executionIdentity,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
  type ProcessRunner,
  type RemoteStatus,
  type SshTarget,
} from './interface.js';

const safePath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$/;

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
        safePath.exec(target.status_path)?.[0] !== target.status_path) {
      throw new Error('SSH target must provide an approved destination and safe absolute script paths');
    }
    if (target.port !== undefined && (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)) {
      throw new Error('SSH target port is invalid');
    }
    this.target = { ...target };
  }

  private async invoke(path: string, request: ExecutionRequest, identity: ReturnType<typeof executionIdentity>) {
    const args = [
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ForwardAgent=no',
      '-o', 'PermitLocalCommand=no',
      '-o', 'RequestTTY=no',
    ];
    if (this.target.port !== undefined) args.push('-p', String(this.target.port));
    // SSH joins remote argv internally. Only fixed safe path/SHA/ID tokens cross that boundary.
    args.push('--', this.target.destination, path, identity.candidateSha, identity.clientRequestId);
    return this.runner({
      binary: this.target.binary_path, args, cwd: await realpath(request.projectRoot),
      timeoutMs: request.timeoutMs, signal: request.signal,
    });
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const identity = executionIdentity(request);
    try {
      const result = await this.invoke(this.target.verify_path, request, identity);
      const uncertain = result.exitCode === null || result.exitCode === 255 || result.timedOut || result.aborted;
      return { ...result, ...identity, ...(uncertain && { transportUncertain: true as const }) };
    } catch {
      return {
        ...identity,
        exitCode: null, signal: null, timedOut: false, aborted: request.signal?.aborted ?? false,
        stdout: '', stderr: 'SSH process could not be reached or started',
        truncated: false, stdoutTruncated: false, transportUncertain: true,
      };
    }
  }

  async query(request: ExecutionRequest): Promise<RemoteStatus> {
    const identity = executionIdentity(request);
    const unknown = (reason: string): RemoteStatus => ({ ...identity, state: 'unknown', reason });
    try {
      const result = await this.invoke(this.target.status_path, request, identity);
      if (result.exitCode !== 0 || result.timedOut || result.aborted || result.stdoutTruncated) {
        return unknown('SSH status command did not return a complete successful response');
      }
      const receipt = JSON.parse(result.stdout) as Record<string, unknown> | null;
      if (!receipt || receipt.candidate_sha !== identity.candidateSha || receipt.client_request_id !== identity.clientRequestId) {
        return unknown('SSH status response does not match the requested SHA and request ID');
      }

      const jobId = receipt.job_id;
      const exitCode = receipt.exit_code;
      if (jobId !== undefined && (typeof jobId !== 'string' || !jobId.trim())) {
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
        return { ...identity, state: 'completed', exitCode, jobId };
      }
      return unknown('SSH status response has an unsupported state or malformed result');
    } catch {
      return unknown('SSH status connection or JSON parsing failed');
    }
  }
}
