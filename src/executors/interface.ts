import type { ProcessOptions, ProcessResult } from '../adapters/process-tree.js';
import type { GitLabConfig } from '../integrations/gitlab.js';

export type ProcessRunner = (options: ProcessOptions) => Promise<ProcessResult>;

export interface LocalCommand {
  binary_path: string;
  args: string[];
  cwd?: string;
}

export interface LocalTarget {
  kind: 'local';
  commands: Record<string, LocalCommand>;
}

export interface SshTarget {
  kind: 'ssh';
  binary_path: string;
  destination: string;
  verify_path: string;
  status_path: string;
  cancel_path?: string;
  port?: number;
}

export interface GitLabCiTarget extends GitLabConfig {
  kind: 'gitlab-ci';
  ref: string;
  job_name: string;
  artifact_paths: { path: string; level: 1 | 2 | 3 }[];
}

export type ExecutionTarget = { kind: 'mock' } | LocalTarget | SshTarget | GitLabCiTarget;

export interface ExecutionRequest {
  projectRoot: string;
  candidateSha: string;
  clientRequestId: string;
  commandId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

type Identity = Pick<ExecutionRequest, 'candidateSha' | 'clientRequestId'>;

export interface ExecutionResult extends ProcessResult, Identity {
  transportUncertain?: true;
  pipelineId?: string;
  jobId?: string;
}

export type RemoteStatus = Identity & (
  | { state: 'not_found' }
  | { state: 'running'; jobId?: string; pipelineId?: string }
  | { state: 'completed'; jobId?: string; pipelineId?: string; exitCode: number }
  | { state: 'unknown'; reason: string }
);

export interface ExecutionAdapter {
  execute(request: ExecutionRequest): Promise<ExecutionResult>;
  query?(request: ExecutionRequest, remoteId?: string): Promise<RemoteStatus>;
  cancel?(request: ExecutionRequest, remoteId?: string): Promise<boolean>;
}

export function executionIdentity(request: ExecutionRequest): Identity {
  const { candidateSha, clientRequestId } = request;
  if (candidateSha.length !== 40 || !/^[a-f0-9]{40}$/.test(candidateSha) ||
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(clientRequestId)?.[0] !== clientRequestId) {
    throw new Error('Execution requires a 40-character candidate SHA and a safe client request ID');
  }
  return { candidateSha, clientRequestId };
}
