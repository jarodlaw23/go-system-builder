import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateGitLabTarget } from '../contracts/validator.js';
import { GitLabClient, GitLabHttpError, gitlabId } from '../integrations/gitlab.js';
import { executionIdentity, remoteBuildId, safeExecutionId, type ExecutionAdapter, type ExecutionRequest, type ExecutionResult, type GitLabCiTarget, type RemoteStatus } from './interface.js';

const receiptPath = 'workflow/receipt.json';
const active = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);
const final = new Set(['success', 'failed']);
const device = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
type Pipeline = { id: number; ref: string; status: string };
type Job = { id: number; name: string; status: string; pipeline?: { id: number } };
type Variable = { key: string; value: string };
type Artifact = GitLabCiTarget['artifact_paths'][number];

function requireArtifactPath(path: string) {
  if (path.length > 512 || path.split('/').some(part =>
    /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.exec(part)?.[0] !== part || part.endsWith('.') || device.test(part))) {
    throw new Error('Unsafe GitLab artifact path');
  }
}

function requestSignal(request: ExecutionRequest): AbortSignal {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  return request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
}

export class GitLabCIExecutor implements ExecutionAdapter {
  private readonly client: GitLabClient;
  private readonly target: GitLabCiTarget;

  constructor(target: GitLabCiTarget) {
    validateGitLabTarget(target);
    for (const { path } of target.artifact_paths) requireArtifactPath(path);
    if (new Set(target.artifact_paths.map(ref => ref.path.toLowerCase())).size !== target.artifact_paths.length) {
      throw new Error('Duplicate GitLab artifact paths');
    }
    this.target = structuredClone(target);
    this.client = new GitLabClient(this.target);
  }

  private variables(request: ExecutionRequest): Variable[] {
    const { candidateSha, clientRequestId } = executionIdentity(request);
    const command = request.commandId;
    if (!safeExecutionId(command)) throw new Error('Invalid GitLab verification command ID');
    return [
      { key: 'CANDIDATE_SHA', value: candidateSha },
      { key: 'CLIENT_REQUEST_ID', value: clientRequestId },
      { key: 'VERIFY_COMMAND_ID', value: command },
    ];
  }

  async start(request: ExecutionRequest): Promise<RemoteStatus> {
    const identity = executionIdentity(request);
    const variables = this.variables(request);
    try {
      const pipeline = await this.client.request<Pipeline>('pipeline', {
        method: 'POST', body: { ref: this.target.ref, variables }, signal: requestSignal(request),
      });
      if (pipeline.ref !== this.target.ref) throw new Error('Unexpected pipeline ref');
      return { ...identity, state: 'running', pipelineId: gitlabId(pipeline.id) };
    } catch {
      return { ...identity, state: 'unknown', reason: 'GitLab pipeline creation could not be confirmed' };
    }
  }

  private async findPipeline(expected: Variable[], signal: AbortSignal, known?: string): Promise<Pipeline | undefined> {
    const candidates = known
      ? [await this.client.request<Pipeline>('pipelines/' + gitlabId(known), { signal })]
      : await this.client.pages<Pipeline>('pipelines?ref=' + encodeURIComponent(this.target.ref) + '&source=api', signal);
    if (known && gitlabId(candidates[0]!.id) !== known) throw new Error('Unexpected pipeline ID');
    let match: Pipeline | undefined;
    for (const pipeline of candidates) {
      if (pipeline.ref !== this.target.ref) throw new Error('Unexpected pipeline ref');
      const variables = await this.client.request<Variable[]>('pipelines/' + gitlabId(pipeline.id) + '/variables', { signal });
      if (!Array.isArray(variables)) throw new Error('Unexpected pipeline variables');
      if (!variables.some(item => item.key === 'CLIENT_REQUEST_ID' && item.value === expected[1]!.value)) continue;
      if (match || expected.some(item => {
        const found = variables.filter(variable => variable.key === item.key);
        return found.length !== 1 || found[0]!.value !== item.value;
      })) throw new Error('Ambiguous GitLab pipeline identity');
      match = pipeline;
    }
    if (known && !match) throw new Error('Pipeline does not match the request');
    if (!known && match) {
      const id = gitlabId(match.id);
      const exact = await this.client.request<Pipeline>('pipelines/' + id, { signal });
      if (gitlabId(exact.id) !== id || exact.ref !== this.target.ref) throw new Error('Unexpected pipeline details');
      return exact;
    }
    return match;
  }

  private async findJob(pipelineId: string, signal: AbortSignal): Promise<Job | undefined> {
    const jobs = await this.client.pages<Job>('pipelines/' + pipelineId + '/jobs?include_retried=false', signal);
    const matches = jobs.filter(item => item.name === this.target.job_name);
    if (matches.length > 1 || (matches[0]?.pipeline && gitlabId(matches[0].pipeline.id) !== pipelineId)) {
      throw new Error('Ambiguous GitLab verification job');
    }
    return matches[0];
  }

  async query(request: ExecutionRequest, pipelineId?: string): Promise<RemoteStatus> {
    const identity = executionIdentity(request);
    const variables = this.variables(request);
    try {
      const signal = requestSignal(request);
      const pipeline = await this.findPipeline(variables, signal, pipelineId);
      if (!pipeline) return { ...identity, state: 'not_found' };
      const id = gitlabId(pipeline.id);
      const job = await this.findJob(id, signal);
      const jobId = job && gitlabId(job.id);
      if (active.has(pipeline.status)) return { ...identity, state: 'running', pipelineId: id, jobId };
      if (!jobId || !final.has(pipeline.status) || !final.has(job!.status)) throw new Error('No completed verification job');
      const raw = await this.client.text('jobs/' + jobId + '/artifacts/' + receiptPath, { signal, maxBytes: 4096 });
      const receipt = JSON.parse(raw);
      const exitCode = receipt.exit_code;
      if (receipt.candidate_sha !== identity.candidateSha || receipt.client_request_id !== identity.clientRequestId ||
          receipt.verify_command_id !== request.commandId || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
          (job!.status === 'success') !== (exitCode === 0)) throw new Error('Invalid verification receipt');
      return { ...identity, state: 'completed', pipelineId: id, jobId, exitCode, ...remoteBuildId(receipt.build_id) };
    } catch {
      return { ...identity, state: 'unknown', reason: 'GitLab pipeline, job or candidate receipt could not be verified' };
    }
  }

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const identity = executionIdentity(request);
    const signal = requestSignal(request);
    const scoped = { ...request, signal };
    let status = await this.query(scoped);
    if (status.state === 'not_found') status = await this.start(scoped);
    try {
      while (status.state === 'running') {
        const next = await this.query(scoped, status.pipelineId);
        status = next;
        if (status.state === 'running') await delay(1000, undefined, { signal });
      }
    } catch {
      // A cancelled wait does not establish the remote job's final status.
    }
    const completed = status.state === 'completed';
    return { ...identity, exitCode: status.state === 'completed' ? status.exitCode : null, signal: null,
      timedOut: signal.aborted && !request.signal?.aborted, aborted: request.signal?.aborted ?? false,
      stdout: completed ? JSON.stringify(status) : '', stderr: completed ? '' : 'GitLab execution requires reconciliation',
      truncated: false, stdoutTruncated: false, ...(!completed && { transportUncertain: true }),
      ...(status.state === 'completed' && status.buildId !== undefined && { buildId: status.buildId }),
      ...('pipelineId' in status && { pipelineId: status.pipelineId, jobId: status.jobId }),
    };
  }

  async cancel(request: ExecutionRequest, pipelineId?: string, jobId?: string): Promise<boolean> {
    try {
      const signal = requestSignal(request);
      const pipeline = await this.findPipeline(this.variables(request), signal, pipelineId);
      if (!pipeline) return false;
      const id = gitlabId(pipeline.id);
      if (jobId !== undefined && gitlabId((await this.findJob(id, signal))?.id ?? 0) !== gitlabId(jobId)) return false;
      const endpoint = jobId === undefined ? 'pipelines/' + id : 'jobs/' + gitlabId(jobId);
      await this.client.request(endpoint + '/cancel', { method: 'POST', signal });
      return true;
    } catch {
      return false;
    }
  }

  async downloadArtifacts(
    jobId: string, targetDir: string, maxLevel: 1 | 2 | 3,
    artifactPaths: readonly Artifact[] = this.target.artifact_paths, signal?: AbortSignal,
  ): Promise<Artifact[]> {
    const id = gitlabId(jobId);
    if (![1, 2, 3].includes(maxLevel) || artifactPaths.length > 32) throw new Error('Invalid GitLab artifact scope');
    const paths = new Set<string>();
    for (const { path, level } of artifactPaths) {
      requireArtifactPath(path);
      if (this.client.redact(path) !== path || paths.has(path) ||
          !this.target.artifact_paths.some(ref => ref.path === path && ref.level === level)) throw new Error('Artifact is not allowlisted');
      paths.add(path);
    }
    if (!(await lstat(targetDir)).isDirectory()) throw new Error('Invalid GitLab artifact directory');
    const base = await realpath(targetDir);
    const written: Artifact[] = [];
    for (const ref of artifactPaths.filter(ref => ref.level <= maxLevel).sort((a, b) => a.level - b.level)) {
      const maxBytes = ref.level === 3 ? 65_536 : 4096;
      let body: string;
      try {
        body = await this.client.text('jobs/' + id + '/artifacts/' + ref.path, { maxBytes, signal });
      } catch (error) {
        if (error instanceof GitLabHttpError && [404, 413, 415].includes(error.status)) continue;
        throw error;
      }
      if (Buffer.byteLength(body) > maxBytes) continue;
      const parts = ref.path.split('/');
      const name = parts.pop()!;
      let directory = base;
      for (const part of parts) {
        directory = join(directory, part);
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
        });
        if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe GitLab artifact directory');
      }
      const output = join(directory, name);
      const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing && !existing.isFile()) throw new Error('Unsafe GitLab artifact file');
      const temporary = join(directory, '.' + randomUUID());
      try {
        await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
        await rename(temporary, output);
      } finally {
        await rm(temporary, { force: true });
      }
      written.push(ref);
    }
    return written;
  }
}
