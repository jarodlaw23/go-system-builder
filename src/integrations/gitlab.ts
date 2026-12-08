import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import yaml from 'yaml';
import { environmentSecrets, protectProcessEnvironment, redactText } from '../adapters/process-tree.js';
import { validateGitLabConfig } from '../contracts/validator.js';
import { parseTestCommand, type TestNote } from '../engine/dispatcher.js';
import { designGate } from '../engine/gates.js';
import { withLease } from '../engine/lease.js';
import { FileStateStore } from '../engine/store.js';
import { checkGraph, ready, validatePlan, type DesignApproval, type LocalTask, type TaskBackend, type TaskSpec } from './task-backend.js';

export interface GitLabConfig {
  api_base_url: string; project_id: number | string; token_env: string; timeout_ms?: number; allow_insecure_http?: boolean;
}
type RequestOptions = { method?: 'GET' | 'POST' | 'PUT'; body?: unknown; signal?: AbortSignal; maxBytes?: number };
export class GitLabHttpError extends Error {
  constructor(readonly status: number) { super(`GitLab request failed (HTTP ${status})`); }
}
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const sha = /^[a-f0-9]{40}$/;
const maxResponseBytes = 1_048_576;
const exact = (pattern: RegExp, value: unknown): value is string =>
  typeof value === 'string' && pattern.exec(value)?.[0] === value;
export function gitlabId(value: string | number): string {
  const result = String(value);
  if (!exact(/^[1-9][0-9]*$/, result) || !Number.isSafeInteger(Number(result))) throw new Error('Invalid GitLab ID');
  return result;
}

export class GitLabClient {
  private readonly url: URL;
  private readonly loopback: boolean;
  private readonly config: GitLabConfig;
  constructor({ api_base_url, project_id, token_env, timeout_ms, allow_insecure_http }: GitLabConfig) {
    this.config = { api_base_url, project_id, token_env, ...(timeout_ms !== undefined && { timeout_ms }),
      ...(allow_insecure_http !== undefined && { allow_insecure_http }) };
    try {
      validateGitLabConfig(this.config);
      const base = new URL(api_base_url);
      this.loopback = base.protocol === 'http:' && (base.hostname === '127.0.0.1' || base.hostname === 'localhost');
      if (base.protocol === 'http:' && !this.loopback && !allow_insecure_http) throw new Error();
      const raw = decodeURIComponent(String(project_id));
      const project = /^\d+$/.test(raw) ? gitlabId(raw) : raw;
      const path = base.pathname.replace(/\/$/, '');
      base.pathname = (path.endsWith('/api/v4') ? path : path + '/api/v4') + '/projects/' + encodeURIComponent(project) + '/';
      if (this.loopback) base.hostname = '127.0.0.1';
      this.url = base;
      protectProcessEnvironment([token_env]);
    } catch {
      throw new Error('Invalid GitLab configuration');
    }
  }

  redact(value: string): string {
    return redactText(value, [...environmentSecrets(), process.env[this.config.token_env] ?? '']);
  }

  private scrub(value: unknown, depth = 0): unknown {
    if (depth > 50) throw new Error('GitLab payload exceeds nesting limit');
    if (typeof value === 'string') return this.redact(value);
    if (Array.isArray(value)) return value.map(item => this.scrub(item, depth + 1));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [this.redact(key), this.scrub(item, depth + 1)],
    ));
    return value;
  }

  private async read(path: string, options: RequestOptions): Promise<{ body: string; next: string | null }> {
    const url = new URL(path, this.url);
    if (url.origin !== this.url.origin || !url.pathname.startsWith(this.url.pathname) || url.hash ||
        !path.split('?')[0]?.split('/').every(part => {
          const decoded = decodeURIComponent(part);
          return decoded !== '.' && decoded !== '..' && !!decoded && !/[/%\\\x00-\x1f\x7f]/.test(decoded);
        })) throw new Error('Invalid GitLab API path');
    const token = process.env[this.config.token_env];
    if (token && decodeURIComponent(url.href).includes(token)) throw new Error('Sensitive GitLab API path');
    if (!token && !this.loopback) throw new Error('GitLab authentication environment variable is missing');
    const timeout = AbortSignal.timeout(this.config.timeout_ms ?? 15_000);
    const headers: Record<string, string> = {};
    if (token) headers['PRIVATE-TOKEN'] = token;
    const body = options.body === undefined ? undefined : JSON.stringify(this.scrub(options.body));
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const limit = Math.min(options.maxBytes ?? maxResponseBytes, maxResponseBytes);
    try {
      const response = await fetch(url, { method: options.method, body, headers, redirect: 'error',
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout });
      if (!response.ok || Number(response.headers.get('content-length')) > limit) {
        await response.body?.cancel();
        throw new GitLabHttpError(response.ok ? 413 : response.status);
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) { await reader.cancel(); throw new GitLabHttpError(413); }
        chunks.push(value);
      }
      let content: string;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
      catch { throw new GitLabHttpError(415); }
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(content)) throw new GitLabHttpError(415);
      return { body: content, next: response.headers.get('x-next-page') };
    } catch (error) {
      if (error instanceof GitLabHttpError) throw error;
      throw new Error('GitLab request interrupted or unavailable');
    }
  }

  private json<T>(body: string): T {
    try { return this.scrub(JSON.parse(body)) as T; }
    catch { throw new Error('Invalid GitLab JSON response'); }
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const { body } = await this.read(path, options);
    return body ? this.json<T>(body) : undefined as T;
  }

  async text(path: string, options: RequestOptions = {}): Promise<string> {
    return this.redact((await this.read(path, options)).body);
  }

  async pages<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; page <= 50; page++) {
      const { body, next } = await this.read(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, { signal });
      const batch = this.json<T[]>(body);
      if (!Array.isArray(batch) || batch.length > 100 || (next && next !== String(page + 1))) {
        throw new Error('Invalid GitLab pagination response');
      }
      result.push(...batch);
      if (next === '' || (next === null && batch.length < 100)) return result;
    }
    throw new Error('GitLab pagination limit exceeded');
  }
}

const start = '<!-- workflow-handoff:start -->', end = '<!-- workflow-handoff:end -->';
type Issue = { iid: number; description: string | null; labels: string[]; updated_at: string };
type Note = { id: number; body: string; author: { username: string }; created_at: string; system?: boolean };
type Routing = { candidate_sha?: string; request_id?: string; profile?: string };
type Entry = LocalTask & { routing: Routing; issue: Issue };
const active = new Set(['stage:ready-dev', 'stage:developing', 'stage:in-dev', 'stage:ready-test', 'stage:testing', 'stage:in-test', 'stage:ready-merge', 'stage:rework', 'stage:blocked']);
const local = ({ id, approval, task, stage }: Entry): LocalTask => ({ id, approval, task, stage });
const stages = (issue: Issue) => issue.labels.filter(label => label.startsWith('stage:'));
const issuePath = (iid: string | number) => 'issues/' + gitlabId(iid);

function handoff(issue: Issue): Entry | undefined {
  const content = issue.description ?? '';
  const before = content.indexOf(start), after = content.indexOf(end);
  if (before < 0 && after < 0) return;
  try {
    if (before !== 0 || after <= start.length || content.indexOf(start, start.length) >= 0 ||
        content.indexOf(end, after + end.length) >= 0) throw new Error();
    const { design_ref, candidate_sha, request_id, profile, ...task } = yaml.parse(content.slice(start.length, after),
      { schema: 'core', maxAliasCount: 0 }) as TaskSpec & Routing & { design_ref: string };
    if (!exact(sha, task.spec_revision) || typeof design_ref !== 'string' || !design_ref ||
        (candidate_sha !== undefined && !exact(sha, candidate_sha)) || (request_id !== undefined && !exact(id, request_id)) ||
        (profile !== undefined && !exact(id, profile))) throw new Error();
    const approval = { designRef: design_ref, specRevision: task.spec_revision };
    validatePlan(approval, [task]);
    const labels = stages(issue);
    const stage = labels.length === 1 ? labels[0] as LocalTask['stage'] : 'stage:backlog';
    return { id: gitlabId(issue.iid), approval, task, stage, routing: { candidate_sha, request_id, profile }, issue };
  } catch {
    throw new Error('Invalid GitLab issue handoff');
  }
}

export class GitLabTaskBackend extends GitLabClient implements TaskBackend {
  private readonly store: FileStateStore;
  private readonly scope: string;
  constructor(private readonly repo: string, config: GitLabConfig) {
    super(config);
    this.store = new FileStateStore(repo);
    this.scope = JSON.stringify([config.api_base_url, config.project_id]);
  }

  private key(kind: string, issue: string): string {
    return `gitlab-${kind}-` + createHash('sha256').update(JSON.stringify([this.scope, issue])).digest('hex');
  }

  private async assertPublished(item: LocalTask): Promise<void> {
    const approved = await this.store.readState(this.key('approval', item.id));
    if (!isDeepStrictEqual(approved, { task: item.task, approval: item.approval })) {
      throw new Error('GitLab handoff does not match a locally approved publication');
    }
  }

  private async index(): Promise<Map<string, Entry>> {
    const index = new Map<string, Entry>();
    for (const issue of await this.pages<Issue>('issues?scope=all&state=all')) {
      const item = handoff(issue);
      if (!item) continue;
      if (index.has(item.task.plan_key)) throw new Error('Duplicate GitLab issue plan_key');
      index.set(item.task.plan_key, item);
    }
    return index;
  }

  async get(planKey: string) {
    const item = (await this.index()).get(planKey);
    if (!item) return;
    await this.assertPublished(item);
    return local(item);
  }
  async assertReady(planKey: string) {
    const tasks = [...(await this.index()).values()].map(local);
    const item = ready(tasks, planKey, stage => active.has(stage));
    await this.assertPublished(item);
    for (const dependency of item.task.depends_on) await this.assertPublished(tasks.find(entry => entry.task.plan_key === dependency)!);
    return item;
  }
  async markDone(planKey: string): Promise<void> {
    const items = [...(await this.index()).values()];
    const done = items.find(item => item.task.plan_key === planKey && item.stage === 'stage:done');
    if (done) return this.assertPublished(done);
    await this.setStage((await this.assertReady(planKey)).id, 'stage:done');
  }

  async syncPlanByKey(approval: DesignApproval, tasks: readonly TaskSpec[]): Promise<LocalTask[]> {
    if (this.redact(approval.designRef) !== approval.designRef || this.redact(approval.specRevision) !== approval.specRevision ||
        tasks.some(task => {
          const json = JSON.stringify(task);
          return this.redact(json) !== json || json.includes(start) || json.includes(end);
        })) throw new Error('Sensitive issue handoff');
    await designGate(this.repo, 'HEAD', approval);
    validatePlan(approval, tasks);
    return withLease(this.repo, 'gitlab-plan-sync', async () => {
      const index = await this.index();
      const graph = new Map<string, LocalTask>(index);
      const inputs = tasks.map(input => {
        const task = { ...input, spec_revision: approval.specRevision };
        graph.set(task.plan_key, { id: '', approval, task, stage: 'stage:ready-dev' });
        return task;
      });
      checkGraph(graph);
      const result: LocalTask[] = [];
      for (const task of inputs) {
        const previous = index.get(task.plan_key);
        if (previous && isDeepStrictEqual(previous.task, task) && isDeepStrictEqual(previous.approval, approval)) {
          if (previous.stage === 'stage:backlog') {
            await this.setStage(previous.id, 'stage:ready-dev');
            previous.stage = 'stage:ready-dev';
          }
          result.push(local(previous));
          continue;
        }
        const payload = JSON.parse(JSON.stringify({ ...task, design_ref: approval.designRef }));
        const description = `${start}\n${yaml.stringify(payload)}${end}\n\n${task.description ?? ''}`;
        // Preserve unrelated labels. Clear old workflow stages when a task revision changes.
        const labels = previous ? stages(previous.issue).filter(label => label !== 'stage:ready-dev').join(',') : '';
        const body = { title: task.title ?? task.plan_key, description, add_labels: 'stage:ready-dev', remove_labels: labels };
        const saved = await this.request<Issue>(previous ? issuePath(previous.id) : 'issues', previous
          ? { method: 'PUT', body } : { method: 'POST', body: { title: body.title, description, labels: 'stage:ready-dev' } });
        result.push({ id: gitlabId(saved.iid), approval, task, stage: 'stage:ready-dev' });
      }
      for (const item of result) await this.store.writeState(this.key('approval', item.id), { task: item.task, approval });
      return result;
    });
  }

  async setStage(iid: string | number, stage: LocalTask['stage'], signal?: AbortSignal): Promise<void> {
    if (!exact(/^stage:[a-z]+(?:-[a-z]+)*$/, stage)) throw new Error('Invalid GitLab stage label');
    const path = issuePath(iid);
    await withLease(this.repo, this.key('stage', gitlabId(iid)), async () => {
      const labels = stages(await this.request<Issue>(path, { signal }));
      if ((labels.length === 1 && labels[0] === stage) || (stage !== 'stage:done' && labels.includes('stage:done'))) return;
      await this.request(path, { method: 'PUT', signal, body: { add_labels: stage,
        remove_labels: labels.filter(label => label !== stage).join(',') } });
    });
  }

  async fetchTestNotes(iid: string | number, options: {
    project: string; candidateSha?: string; profile: string; requestId?: string; signal?: AbortSignal;
  }): Promise<TestNote[]> {
    const path = issuePath(iid), issue = gitlabId(iid);
    const item = handoff(await this.request<Issue>(path, { signal: options.signal }));
    if (!item || item.id !== issue) throw new Error('GitLab issue handoff required for dispatch');
    await this.assertPublished(item);
    const candidate_sha = item.routing.candidate_sha ?? options.candidateSha;
    if (!exact(sha, candidate_sha)) throw new Error('GitLab dispatch requires a fixed candidate SHA');
    const binding = JSON.stringify([candidate_sha, item.approval.specRevision, item.routing.profile ?? options.profile,
      item.routing.request_id ?? options.requestId]);
    const key = this.key('binding', issue);
    const since = await withLease(this.repo, key, async () => {
      const current = await this.store.readState<{ binding: string; since: number }>(key);
      if (current?.binding === binding) return current.since;
      const updated = Date.parse(item.issue.updated_at);
      if (!Number.isFinite(updated)) throw new Error('GitLab handoff update timestamp is required');
      // A recipe-only change has no GitLab update timestamp. Require a fresh note after it is observed.
      const since = current && updated <= current.since ? Date.now() : updated;
      await this.store.writeState(key, { binding, since });
      return since;
    });
    return (await this.pages<Note>(path + '/notes?sort=asc&order_by=created_at', options.signal)).map(note => {
      const body = !note.system && Date.parse(note.created_at) >= since ? note.body : '';
      const profile = item.routing.profile ?? parseTestCommand(body)?.profile ?? options.profile;
      const request_id = item.routing.request_id ?? options.requestId ?? createHash('sha256')
        .update(JSON.stringify([options.project, issue, candidate_sha, item.approval.specRevision, profile])).digest('hex');
      return { note_id: gitlabId(note.id), actor: note.author?.username ?? '', body,
        request: { project: options.project, issue, request_id, candidate_sha, spec_revision: item.approval.specRevision, profile } };
    });
  }

  async postReply(iid: string | number, kind: string, body: string, signal?: AbortSignal): Promise<void> {
    if (!exact(/^[a-z][a-z_]{0,63}$/, kind)) throw new Error('Invalid GitLab reply kind');
    const text = body.replace(/^<!-- workflow-dispatcher:reply kind=[a-z_]+ -->\r?\n?/, '');
    await this.request(issuePath(iid) + '/notes', { method: 'POST', signal,
      body: { body: `<!-- workflow-dispatcher:reply kind=${kind} -->\n${this.redact(text)}` } });
  }

  async getMergeRequestStatus(iid: string | number, signal?: AbortSignal): Promise<{ headSha: string; state: string }> {
    const mr = await this.request<{ diff_refs?: { head_sha?: string }; sha?: string; state?: string }>(
      'merge_requests/' + gitlabId(iid), { signal });
    // GitLab can populate diff_refs asynchronously after the current MR SHA changes.
    const head = mr.sha ?? mr.diff_refs?.head_sha;
    if (!exact(sha, head)) throw new Error('Invalid GitLab merge request head SHA');
    return { headSha: head, state: exact(/^[a-z][a-z0-9_-]{0,31}$/, mr.state) ? mr.state : 'unknown' };
  }

  async getMergeRequestHeadSha(iid: string | number, signal?: AbortSignal): Promise<string> {
    return (await this.getMergeRequestStatus(iid, signal)).headSha;
  }
}
