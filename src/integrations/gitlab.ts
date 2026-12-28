import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import yaml from 'yaml';
import { environmentSecrets, protectProcessEnvironment, REDACTED, redactText } from '../adapters/process-tree.js';
import { validateGitLabConfig } from '../contracts/validator.js';
import { parseTestCommand, type TestNote, type TestRequest } from '../engine/dispatcher.js';
import type { DeliveryPolicy } from '../config/loader.js';
import { designGate } from '../engine/gates.js';
import { withLease } from '../engine/lease.js';
import { requirePublished } from '../engine/publication.js';
import type { DeliveryState } from '../engine/runner-delivery.js';
import { FileStateStore, premergeName } from '../engine/store.js';
import { environmentEvidence, relatedEvidence } from './environment-evidence.js';
import { assertSafeBranchName } from './git.js';
import { checkGraph, ready, validatePlan, type DesignApproval, type LocalTask, type TaskBackend, type TaskSpec } from './task-backend.js';

export interface GitLabConfig {
  api_base_url: string; project_id: number | string; token_env: string; timeout_ms?: number; allow_insecure_http?: boolean;
  remote?: string; base_branch?: string; target_branch?: string; auto_mr?: boolean; auto_merge?: boolean; remove_source_branch?: boolean;
  post_merge_stage?: `stage:${string}`; close_issue_on_done?: boolean; require_different_host?: boolean; host_label?: string;
  deployment_job?: { name: string; ref: string; environment: string };
  trust_issue_authors?: boolean; auto_classify_labels?: boolean; stack_on_ready_merge?: boolean;
}
// Only the managed editors in this module can request a same-object read/modify/write.
// All callers, logs and persisted snapshots still receive exclusively scrubbed data.
const editDescription = Symbol('editDescription');
type DescriptionEdit = {
  snapshot: { iid: number; description?: string | null; labels?: string[]; state?: string };
  render: (original: string) => string;
};
type RequestOptions = { method?: 'GET' | 'POST' | 'PUT'; body?: unknown; signal?: AbortSignal; maxBytes?: number;
  [editDescription]?: DescriptionEdit };
export class GitLabHttpError extends Error {
  constructor(readonly status: number) { super(`GitLab request failed (HTTP ${status})`); }
}
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const safeMeta = (value: unknown) => value === undefined ||
  (typeof value === 'string' && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value));
const sha = /^[a-f0-9]{40}$/;
const maxResponseBytes = 1_048_576;
const exact = (pattern: RegExp, value: unknown): value is string =>
  typeof value === 'string' && pattern.exec(value)?.[0] === value;
export function gitlabId(value: string | number): string {
  const result = String(value);
  if (!exact(/^[1-9][0-9]*$/, result) || !Number.isSafeInteger(Number(result))) throw new Error('Invalid GitLab ID');
  return result;
}
export function defaultHostLabel(configured?: string): string {
  if (configured) return configured;
  return process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux';
}

const gitlabConfigKeys = [
  'api_base_url', 'project_id', 'token_env', 'timeout_ms', 'allow_insecure_http', 'remote', 'base_branch',
  'target_branch', 'auto_mr', 'auto_merge', 'remove_source_branch', 'post_merge_stage', 'deployment_job', 'close_issue_on_done',
  'require_different_host', 'host_label', 'trust_issue_authors', 'auto_classify_labels', 'stack_on_ready_merge',
] as const;

export class GitLabClient {
  private readonly url: URL;
  private readonly loopback: boolean;
  protected readonly config: GitLabConfig;
  constructor(config: GitLabConfig) {
    this.config = Object.fromEntries(gitlabConfigKeys.flatMap(k =>
      config[k] !== undefined ? [[k, config[k]]] : [])) as unknown as GitLabConfig;
    const { api_base_url, project_id, token_env, allow_insecure_http } = this.config;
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
    const parts = path.split('?')[0]!.split('/');
    // GitLab takes the complete branch name as one URL-encoded segment.
    if (parts.length === 3 && parts[0] === 'repository' && parts[1] === 'branches' && !options.method) {
      parts.splice(2, 1, ...parts[2]!.split(/%2f/i));
    }
    if (path === '' && !options.method) url.pathname = this.url.pathname.slice(0, -1); // GET the configured project
    else if (url.origin !== this.url.origin || !url.pathname.startsWith(this.url.pathname) || url.hash ||
        !parts.every(part => {
          const decoded = decodeURIComponent(part);
          return decoded !== '.' && decoded !== '..' && !!decoded && !/[/%\\\x00-\x1f\x7f]/.test(decoded);
        })) throw new Error('Invalid GitLab API path');
    const edit = options[editDescription];
    if (!edit) return this.readUrl(url, options);
    if (options.method !== 'PUT' || !/^(issues|merge_requests)\/[1-9]\d*$/.test(path) ||
        parts[1] !== gitlabId(edit.snapshot.iid)) throw new Error('Invalid GitLab description update');
    // The display copy can contain false positives such as "Basic Plan". Re-render
    // against this object's original text, never by globally undoing redaction.
    const { body } = await this.readUrl(url, { signal: options.signal });
    let description: string;
    try {
      const live = JSON.parse(body), { snapshot } = edit;
      const original = live.description ?? '';
      if (live.iid !== snapshot.iid || typeof original !== 'string' || /^\s*\/[a-z]/imu.test(original) ||
          this.redact(original) !== (snapshot.description ?? '') ||
          (snapshot.state !== undefined && live.state !== snapshot.state) ||
          (snapshot.labels && !isDeepStrictEqual(this.scrub(live.labels), snapshot.labels))) throw new Error();
      // A machine header is reconstructed from the display copy. If any of
      // its own fields were masked, never write that header back over the source.
      if (parts[0] === 'issues') {
        const header = original.startsWith(start) ? original.slice(0, original.indexOf(end) + end.length)
          : /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(original)?.[0];
        if (header && this.redact(header) !== header) throw new Error();
      }
      description = edit.render(original);
      const safe = (options.body as { description: string }).description;
      if (this.redact(description) !== safe || hasQuickAction(description) || description.length > 1_000_000) throw new Error();
    } catch { throw new Error('Cannot safely preserve the GitLab description. Recheck the issue or MR before retrying'); }
    return this.readUrl(url, options, description);
  }

  private async readUrl(url: URL, options: RequestOptions, description?: string) {
    const token = process.env[this.config.token_env];
    if (token && decodeURIComponent(url.href).includes(token)) throw new Error('Sensitive GitLab API path');
    if (!token && !this.loopback) throw new Error('GitLab authentication environment variable is missing');
    const timeout = AbortSignal.timeout(this.config.timeout_ms ?? 15_000);
    const headers: Record<string, string> = {};
    if (token) headers['PRIVATE-TOKEN'] = token;
    const payload = this.scrub(options.body);
    const body = JSON.stringify(description === undefined ? payload : { ...(payload as object), description });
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

  // The token owner is an API-level resource. Keep caller-supplied paths project-scoped.
  private async authenticatedUserBody(): Promise<string> {
    return (await this.readUrl(new URL('../../user', this.url), {})).body;
  }

  protected async authenticatedUserId(): Promise<string> {
    return gitlabId(this.json<{ id: number }>(await this.authenticatedUserBody()).id);
  }

  async credentialUsername(): Promise<string> {
    if (!process.env[this.config.token_env]?.trim()) {
      throw new Error('[AW_GITLAB_IDENTITY] 缺少项目 GitLab 凭据。请在受信调度端检查项目配置 gitlab.token_env 指定的环境变量。');
    }
    try {
      const user = JSON.parse(await this.authenticatedUserBody()) as { id?: unknown; username?: unknown } | null;
      if (typeof user?.id !== 'number' || !Number.isSafeInteger(user.id) || user.id <= 0 ||
          !exact(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/, user.username) ||
          /(?:\.|\.git|\.atom)$/i.test(user.username)) throw new Error('Invalid GitLab user');
      return user.username;
    } catch {
      throw new Error('[AW_GITLAB_IDENTITY] 无法取得有效的 GitLab 凭据属主。请检查受信项目配置 gitlab 的连接、凭据有效期和账号读取权限。');
    }
  }

  async text(path: string, options: RequestOptions = {}): Promise<string> {
    return this.redact((await this.read(path, options)).body);
  }

  async pages<T>(path: string, signal?: AbortSignal, perPage = 100): Promise<T[]> {
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 100) throw new Error('Invalid GitLab perPage');
    const maxPages = Math.max(50, Math.ceil(5000 / perPage));
    const result: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const { body, next } = await this.read(`${path}${path.includes('?') ? '&' : '?'}per_page=${perPage}&page=${page}`, { signal });
      const batch = this.json<T[]>(body);
      if (!Array.isArray(batch) || batch.length > perPage || (next && next !== String(page + 1))) {
        throw new Error('Invalid GitLab pagination response');
      }
      result.push(...batch);
      if (next === '' || (next === null && batch.length < perPage)) return result;
    }
    throw new Error('GitLab pagination limit exceeded');
  }
}

// Untrusted model prose is never a source of GitLab commands, links or local paths.
export function publicText(value: string): string {
  return redactText(value, environmentSecrets())
    .replace(/(?:file:\/\/|(?<!\w)[A-Z]:[\\/]|~\/|\/(?:Users|home|root|tmp|private|var\/folders|var\/tmp)\/)[^\s`'"，。；）]*/giu, '[本机路径]')
    .replace(/^\s*\/[a-z][^\r\n]*/gimu, '[指令已移除]')
    .replace(/\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|implement(?:s|ed|ing)?)\b(?=[:\t ]+(?:[\w./-]*#\d|https?:\/\/\S+\/issues\/\d))/giu, 'Refs')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '');
}

// Render only the workflow-owned section. A malformed boundary must never consume human prose.
function managedSection(original: string, name: string, content: string): string {
  const open = `<!-- agent-workflow:${name}:start -->`, close = `<!-- agent-workflow:${name}:end -->`;
  const block = [open, content, close].join('\n');
  const start = original.indexOf(open), end = original.indexOf(close);
  if (content.includes(open) || content.includes(close) || (start < 0) !== (end < 0) || end < start ||
      original.lastIndexOf(open) !== start || original.lastIndexOf(close) !== end) {
    throw new Error('Ambiguous GitLab workflow section markers');
  }
  return start < 0 ? [original, block].filter(Boolean).join('\n\n')
    : original.slice(0, start) + block + original.slice(end + close.length);
}

const start = '<!-- workflow-handoff:start -->', end = '<!-- workflow-handoff:end -->';
const specPrefix = '<!-- workflow-handoff-spec:', specSuffix = '-->';
const originalMarker = '<!-- agent-workflow:original -->';
const historyHeading = '<details><summary>返修前的任务记录（仅供查阅）</summary>';
const hasQuickAction = (text: string) => /^\s*\/[a-z]/imu.test(text);
const unsafeIssueText = (text: string) => text.includes(REDACTED) || hasQuickAction(text);
type Issue = {
  iid: number; title?: string; description: string | null; labels: string[]; updated_at: string;
  id?: number; project_id?: number; references?: { full?: string }; issue_type?: string; assignee?: unknown; assignees?: unknown[];
  state?: string; web_url?: string; author?: { username?: string };
};
type Note = { id: number; body: string; author: { username: string }; created_at: string; system?: boolean };
type Label = { id: number; name: string; color?: string; description?: string | null };
type Board = { id: number; name: string; lists?: { id: number; label?: Label; position?: number }[] };
export type GitLabRouting = {
  candidate_sha?: string; base_sha?: string; passed_qa_sha?: string; request_id?: string; profile?: string;
  base_branch?: string; target_branch?: string; final_target_branch?: string; work_branch?: string; mr_iid?: number | null;
  last_dev_host?: string; last_dev_model?: string; last_test_host?: string; last_test_model?: string; retry_count?: number;
};
export type GitLabMergeStatus = { headSha: string; state: string; targetBranch?: string; mergeSha?: string; squashSha?: string };
type MergeReceipt = GitLabMergeStatus & { mrIid: number; baseSha?: string };
type PublicationOptions = { expectedPublication?: Entry; publicationRun?: string };
type StageOptions = AbortSignal | (PublicationOptions & { claimHost?: string | null; close?: boolean; reopen?: boolean; signal?: AbortSignal });
type IssueFormat = 'frontmatter' | 'web' | 'legacy';
type Entry = LocalTask & { routing: GitLabRouting; issue: Issue; format: IssueFormat; adopted?: boolean };
export type ReworkPublication = { before: string; after: string; stage: string; afterStage?: 'stage:rework' };
const issueRevision = (body: string) => createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex');
function mergeSummary(merge: MergeReceipt, close: boolean, stage: string, evidence?: string): string {
  return [
    '## 合入与环境验收',
    `- MR !${merge.mrIid} 已合入${merge.targetBranch ? ` \`${merge.targetBranch}\`` : ''}。${close ? '关单已确认。' : ''}`,
    `- 代码起点 \`${merge.baseSha ?? '未记录'}\`，独立测试通过的候选 \`${merge.headSha}\``,
    `- 合入提交 \`${merge.mergeSha ?? 'GitLab 未返回'}\``,
    evidence ?? (stage === 'stage:done' ? '- 环境实测结果以独立验收记录为准。' : `- 环境待验（\`${stage}\`），请回链实际环境版本与验收结果。`),
  ].join('\n');
}

const active = new Set([
  'stage:ready-dev', 'stage:developing', 'stage:in-dev', 'stage:ready-test', 'stage:testing',
  'stage:in-test', 'stage:ready-merge', 'stage:rework', 'stage:blocked',
]);
const local = ({ id, approval, task, stage }: Entry): LocalTask => ({ id, approval, task, stage });
const stages = (issue: Issue) => issue.labels.filter(label => label.startsWith('stage:'));
const handoffFile = 'gitlab-handoff.json';
const claimsOf = (issue: Issue) => issue.labels.filter(label => label.startsWith('claimed:')).sort();
// Only the machine-owned handoff belongs to the run. Never store human prose or
// unrelated labels, and never turn a PUT response into a new authorization.
const position = (entry: Entry) => ({
  issue: entry.id, plan: entry.task.plan_key, approval: entry.approval, stage: entry.stage,
  claims: claimsOf(entry.issue), routing: entry.routing,
});
type Position = ReturnType<typeof position>;
// After the sealed publication is complete, editing the displayed QA host
// or model does not grant or revoke merge authority. Keep every binding field.
function mergeBinding({ routing, ...handoff }: Position) {
  const { last_test_host, last_test_model, ...bound } = routing;
  return { ...handoff, routing: bound };
}
type HandoffRecord = { run: string; current: Position; pending?: Position };
function publicationConflict(): never {
  throw new Error('[AW_PUBLICATION] 原工单、认领、阶段或交接已变化，请核对原单及运行归属。');
}
const issuePath = (iid: string | number) => 'issues/' + gitlabId(iid);

const toSpecs = (rows: readonly [string, string, string][]) => rows.map(([name, color, description]) => ({ name, color, description }));
const stageLabelSpecs = toSpecs([
  ['stage:backlog', '#94A3B8', '已登记到任务清单，暂不开工（支持批量录入）'],
  ['stage:ready-dev', '#3B82F6', '已明确目标与验收条件，可安排开发'],
  ['stage:in-dev', '#6366F1', '正在隔离工作区开发中（配合 claimed:*）'],
  ['stage:ready-test', '#F59E0B', '开发已推送候选分支与 40 位 SHA，等待独立测试'],
  ['stage:in-test', '#D97706', '正在独立只读测试验收中（配合 claimed:*）'],
  ['stage:rework', '#EF4444', '独立测试打回待返修（优先级高于普通新单）'],
  ['stage:ready-merge', '#10B981', '独立测试通过，等待维护人复核并合并'],
  ['stage:done', '#059669', '已完成合并与验收收尾'],
  ['stage:blocked', '#64748B', '设计冲突、环境阻塞或返修超限，暂停待人工处理'],
]);
const extraLabelSpecs = toSpecs([
  ['prio:p0', '#DC2626', '紧急阻塞（阻断测试环境、核心主流程或交付）'], ['prio:p1', '#EA580C', '高优先级（当前批次必须完成）'],
  ['prio:p2', '#2563EB', '常规排期（默认）'], ['prio:p3', '#6B7280', '低优先级 / 顺手优化'],
  ['type:feat', '#7C3AED', '新功能需求（完整设计→开发→独立验收闭环）'], ['type:fix', '#E11D48', '缺陷修复（Bug 快捷流→独立复验）'],
  ['type:test-only', '#0D9488', '纯验证/排查路径'], ['type:chore', '#475569', '配置/文档/重构任务'],
  ['claimed:mac', '#14B8A6', '当前由 Mac 认领锁定（交接或阻塞时移除）'],
  ['claimed:win', '#0891B2', '当前由 Windows 认领锁定（交接或阻塞时移除）'],
  ['claimed:linux', '#0E7490', '当前由 Linux 认领锁定（交接或阻塞时移除）'],
]);
const validOptionalBranch = (v: unknown): v is string | undefined =>
  v === undefined || (typeof v === 'string' && (v === '' || (assertSafeBranchName(v), true)));

export function parseIssueHandoffHeader(description: string): Record<string, unknown> | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(description);
  if (fm?.[1]) return yaml.parse(fm[1], { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown>;
  if (description.startsWith(start)) {
    const after = description.indexOf(end);
    if (after > start.length) {
      return yaml.parse(description.slice(start.length, after), { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown>;
    }
  }
  return undefined;
}

const routingStrKeys = ['candidate_sha', 'base_sha', 'passed_qa_sha', 'request_id', 'profile', 'base_branch', 'target_branch', 'final_target_branch', 'work_branch',
  'last_dev_host', 'last_dev_model', 'last_test_host', 'last_test_model'] as const;

function validateAndPickRouting(raw: Record<string, unknown>): GitLabRouting {
  const picked: Record<string, unknown> = {};
  for (const key of routingStrKeys) {
    if (raw[key] !== undefined && raw[key] !== '') picked[key] = raw[key];
  }
  if (raw.mr_iid !== undefined) picked.mr_iid = raw.mr_iid;
  if (raw.retry_count !== undefined) picked.retry_count = raw.retry_count;
  const r = picked as GitLabRouting;
  if ([r.candidate_sha, r.base_sha, r.passed_qa_sha].some(value => value !== undefined && !exact(sha, value)) ||
      (r.request_id !== undefined && !exact(id, r.request_id)) ||
      (r.profile !== undefined && !exact(id, r.profile)) ||
      !validOptionalBranch(r.base_branch) || !validOptionalBranch(r.target_branch) || !validOptionalBranch(r.final_target_branch) || !validOptionalBranch(r.work_branch) ||
      (r.mr_iid !== undefined && r.mr_iid !== null && (!Number.isSafeInteger(r.mr_iid) || r.mr_iid < 1)) ||
      [r.last_dev_host, r.last_dev_model, r.last_test_host, r.last_test_model].some(v => !safeMeta(v)) ||
      (r.retry_count !== undefined && (!Number.isSafeInteger(r.retry_count) || r.retry_count < 0 || r.retry_count > 100))) {
    throw new Error();
  }
  return r;
}

function extractSection(body: string, headingPrefix: string): string {
  const lines = body.split(/\r?\n/);
  const startIdx = lines.findIndex(line => line.trim().startsWith(headingPrefix));
  if (startIdx < 0) return '';
  const out: string[] = [];
  for (let i = startIdx + 1; i < lines.length && !/^##\s/.test(lines[i]!); i++) out.push(lines[i]!);
  return out.join('\n').trim();
}

function parseWebAcceptance(body: string): NonNullable<TaskSpec['acceptance']> {
  const section = extractSection(body, '## 验收条件') || body;
  const items: NonNullable<TaskSpec['acceptance']> = [];
  for (const raw of section.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[(?: |x|X)\]\s+(?:\*\*([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\*\*|([A-Za-z0-9][A-Za-z0-9_.-]{0,127}))(?:\s*[（(](必选|可选)[)）])?(?:[:：]\s*|\s+)(.+)$/.exec(raw);
    if (m) { items.push({ id: m[1] ?? m[2]!, description: m[4]!.trim(), required: m[3] !== '可选' }); continue; }
    const plain = /^\s*[-*]\s+\[(?: |x|X)\]\s+(.+)$/.exec(raw);
    if (plain?.[1]) {
      const desc = plain[1].trim();
      items.push({ id: `AC-${items.length + 1}`, description: desc, required: !/[（(]可选[)）]/i.test(desc) });
    }
  }
  return items;
}

function buildTaskFromFrontmatter(fm: Record<string, unknown>, extra: Partial<TaskSpec>, generated: boolean): TaskSpec {
  return {
    plan_key: fm.plan_key as string,
    ...(fm.hotfix !== undefined && { hotfix: fm.hotfix as TaskSpec['hotfix'] }),
    depth: (typeof fm.depth === 'string' ? fm.depth : 'feature') as TaskSpec['depth'],
    ...(extra.title !== undefined ? { title: extra.title } : typeof fm.title === 'string' ? { title: fm.title } : {}),
    ...(extra.description !== undefined ? { description: extra.description } : typeof fm.description === 'string' ? { description: fm.description } : {}),
    risks: Array.isArray(fm.risks) ? fm.risks as string[] : [],
    depends_on: Array.isArray(fm.depends_on) ? fm.depends_on.map(String) : [],
    write_paths: Array.isArray(fm.write_paths) ? fm.write_paths as string[] : [],
    // Generated specs must round-trip exactly. Existing web approvals omit empty template defaults.
    ...(Array.isArray(fm.forbidden_paths) && (generated || fm.forbidden_paths.length) ? { forbidden_paths: fm.forbidden_paths as string[] } : {}),
    ...(typeof fm.priority === 'string' ? { priority: fm.priority as TaskSpec['priority'] } : {}),
    ...(typeof fm.task_mode === 'string' ? { task_mode: fm.task_mode as TaskSpec['task_mode'] } : {}),
    ...(extra.environment_note !== undefined ? { environment_note: extra.environment_note } : typeof fm.environment_note === 'string' ? { environment_note: fm.environment_note } : {}),
    ...(extra.test_diff_justification ? { test_diff_justification: extra.test_diff_justification } : {}),
    spec_revision: fm.spec_revision as string,
    ...(extra.acceptance?.length ? { acceptance: extra.acceptance } : {}),
  };
}
function handoff(issue: Issue): Entry | undefined {
  const content = issue.description ?? '', labels = stages(issue);
  const stage = labels.length === 1 ? labels[0] as LocalTask['stage'] : 'stage:backlog';
  if (content.startsWith(start) || content.includes(end)) {
    const before = content.indexOf(start), after = content.indexOf(end);
    if (before < 0 && after < 0) return;
    try {
      if (before !== 0 || after <= start.length || content.indexOf(start, start.length) >= 0 ||
          content.indexOf(end, after + end.length) >= 0) throw new Error();
      const parsed = yaml.parse(content.slice(start.length, after), { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown>;
      const routing = validateAndPickRouting(parsed), rawTask = { ...parsed };
      delete rawTask.design_ref;
      for (const key of [...routingStrKeys, 'mr_iid', 'retry_count']) delete rawTask[key];
      const task = rawTask as unknown as TaskSpec;
      if (!exact(sha, task.spec_revision) || typeof parsed.design_ref !== 'string' || !parsed.design_ref) throw new Error();
      const approval = { designRef: parsed.design_ref, specRevision: task.spec_revision };
      validatePlan(approval, [task]);
      return { id: gitlabId(issue.iid), approval, task, stage, routing, issue, format: 'legacy' };
    } catch { throw new Error('Invalid GitLab issue handoff'); }
  }
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!fmMatch) return;
  try {
    const fm = yaml.parse(fmMatch[1]!, { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown>;
    if (!fm || typeof fm !== 'object' || Array.isArray(fm)) return;
    const afterFm = content.slice(fmMatch[0].length);
    const adopted = fm.adopted === true;
    if (adopted !== afterFm.includes(originalMarker) || (adopted &&
        (afterFm.indexOf(originalMarker) !== afterFm.lastIndexOf(originalMarker) || hasQuickAction(afterFm)))) throw new Error();
    if (afterFm.includes(start) || afterFm.includes(end)) throw new Error();
    const specMatch = /^<!--\s*workflow-handoff-spec:\s*([A-Za-z0-9_-]+)\s*-->/m.exec(afterFm);
    const routing = validateAndPickRouting(fm);
    if (!exact(sha, fm.spec_revision) || typeof fm.design_ref !== 'string' || !fm.design_ref || typeof fm.plan_key !== 'string') {
      if (specMatch) throw new Error();
      return;
    }
    let extra: Partial<TaskSpec>;
    if (specMatch) {
      if (afterFm.indexOf(specPrefix, specMatch.index + specPrefix.length) >= 0) throw new Error();
      extra = JSON.parse(Buffer.from(specMatch[1]!, 'base64url').toString('utf8')) as Partial<TaskSpec>;
    } else {
      const goalText = extractSection(afterFm, '## 任务目标') || extractSection(afterFm, '## 验证目标');
      extra = { ...(issue.title ? { title: issue.title } : {}), ...(goalText ? { description: goalText } : {}),
        acceptance: Array.isArray(fm.acceptance) && fm.acceptance.length ? fm.acceptance as TaskSpec['acceptance'] : parseWebAcceptance(afterFm) };
    }
    const task = buildTaskFromFrontmatter(fm, extra, Boolean(specMatch)), approval = { designRef: fm.design_ref, specRevision: task.spec_revision! };
    validatePlan(approval, [task]);
    return { id: gitlabId(issue.iid), approval, task, stage, routing, issue, format: specMatch ? 'frontmatter' : 'web',
      ...(adopted ? { adopted } : {}) };
  } catch { throw new Error('Invalid GitLab issue handoff'); }
}

function buildFrontmatterObject(
  task: TaskSpec, approval: DesignApproval, routing: GitLabRouting, config: Pick<GitLabConfig, 'base_branch' | 'target_branch'>,
): Record<string, unknown> {
  return {
    plan_key: task.plan_key,
    ...(task.hotfix && { hotfix: task.hotfix }),
    ...(task.task_mode !== undefined ? { task_mode: task.task_mode } : {}),
    depth: task.depth,
    ...(task.priority !== undefined ? { priority: task.priority } : {}),
    design_ref: approval.designRef,
    spec_revision: approval.specRevision,
    base_branch: routing.base_branch ?? config.base_branch ?? 'main',
    target_branch: routing.target_branch ?? config.target_branch ?? 'main',
    depends_on: task.depends_on,
    write_paths: task.write_paths,
    ...(task.forbidden_paths !== undefined ? { forbidden_paths: task.forbidden_paths } : {}),
    risks: task.risks,
    work_branch: routing.work_branch ?? '', candidate_sha: routing.candidate_sha ?? '', mr_iid: routing.mr_iid ?? null,
    last_dev_host: routing.last_dev_host ?? '', last_dev_model: routing.last_dev_model ?? '',
    last_test_host: routing.last_test_host ?? '', last_test_model: routing.last_test_model ?? '',
    retry_count: routing.retry_count ?? 0,
    ...(routing.final_target_branch ? { final_target_branch: routing.final_target_branch } : {}),
    ...(routing.base_sha ? { base_sha: routing.base_sha } : {}),
    ...(routing.passed_qa_sha ? { passed_qa_sha: routing.passed_qa_sha } : {}),
    ...(routing.request_id ? { request_id: routing.request_id } : {}),
    ...(routing.profile ? { profile: routing.profile } : {}),
  };
}

// Only the visible text belongs in the archive. Do not duplicate a machine
// handoff or turn an old merge record into the new assignment's attestation.
function priorIssueText(item: Entry, current: string) {
  const [managed, original, duplicate] = current.split(originalMarker);
  if (duplicate !== undefined || Boolean(item.adopted) !== (original !== undefined)) {
    throw new Error('Invalid GitLab issue original section');
  }
  const history = (item.format === 'legacy' ? managed!.slice(managed!.indexOf(end) + end.length)
    : managed!.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
      .replace(/^<!--\s*workflow-handoff-spec:\s*[A-Za-z0-9_-]+\s*-->/m, '')).trim();
  return { original, history };
}

function formatIssueDescription(
  task: TaskSpec, approval: DesignApproval, routing: GitLabRouting, config: Pick<GitLabConfig, 'base_branch' | 'target_branch' | 'post_merge_stage'>,
  options?: { environmentSummary?: string; passedAcceptanceIds?: readonly string[] }, original?: string, history?: string,
): string {
  if (task.hotfix) routing = { ...routing, base_branch: task.hotfix.production_branch,
    target_branch: task.hotfix.production_branch, final_target_branch: task.hotfix.production_branch, base_sha: task.hotfix.deployed_sha };
  const fm = buildFrontmatterObject(task, approval, routing, config);
  if (original !== undefined) fm.adopted = true;
  const specObj = Object.fromEntries(Object.entries({
    title: task.title, description: task.description, acceptance: task.acceptance,
    environment_note: task.environment_note, test_diff_justification: task.test_diff_justification,
  }).filter(([, v]) => v !== undefined));
  const specB64 = Buffer.from(JSON.stringify(specObj), 'utf8').toString('base64url');
  const checked = new Set(options?.passedAcceptanceIds ?? []);
  const acLines = (task.acceptance ?? []).map(ac =>
    `- [${checked.has(ac.id) ? 'x' : ' '}] **${ac.id}**（${ac.required ? '必选' : '可选'}）：${ac.description}` +
    (ac.command ? `（检查 \`${ac.command}\`）` : '') + (ac.evidence ? `；证据：${ac.evidence}` : ''),
  );
  const body = [
    `${specPrefix} ${specB64} ${specSuffix}`, '',
    '## 任务目标', task.description ?? task.title ?? task.plan_key,
    `- **设计基线**：\`${approval.designRef}\` @ \`${approval.specRevision.slice(0, 8)}\``, '',
    '## 范围与约束',
    `- **允许写入路径**：${task.write_paths.length ? task.write_paths.map(p => `\`${p}\``).join('、') : '无（纯验证单）'}`,
    ...(task.forbidden_paths?.length ? [`- **禁止修改路径（物理红线）**：${task.forbidden_paths.map(p => `\`${p}\``).join('、')}`] : []),
    `- **风险标签**：${task.risks.length ? task.risks.map(r => `\`${r}\``).join('、') : '常规'}`,
    `- **前置依赖**：${task.depends_on.length ? task.depends_on.map(d => `\`${d}\``).join('、') : '无'}`, '',
    '## 执行与测试环境',
    `- **基线 → 目标分支**：\`${fm.base_branch}\` → \`${fm.target_branch}\``,
    `- **测试执行拓扑**：${options?.environmentSummary ?? '`local`（本机隔离工作区）'}${task.environment_note ? `（${task.environment_note}）` : ''}`,
    ...(task.hotfix ? ['- 生产热修仅创建独立 MR。由发布负责人核对生产版本、回退方案及审批，发布后跟踪回同步。']
      : config.post_merge_stage ? [`- **合入后验收阶段**：\`${config.post_merge_stage}\`（合入目标分支后需完成环境闭环再关单）`] : []), '',
    '## 验收条件（Given / When / Then / Evidence）',
    ...(acLines.length ? acLines : ['- [ ] 按任务目标完成开发与独立验收']),
  ].join('\n');
  const archive = history ? `\n\n${historyHeading}\n\n${history}\n\n</details>` : '';
  const tail = original === undefined ? '' : `\n\n${originalMarker}${original}`;
  return `---\n${yaml.stringify(fm)}---\n${body}${archive}${tail}`;
}

function updateManagedAcceptance(body: string, passedIds: readonly string[], item: Entry): string {
  const registered = new Set((item.task.acceptance ?? []).map(ac => ac.id));
  if (!registered.size) return body;
  const passed = new Set(passedIds);
  // Scan only the first explicit section. Keep line endings, indented code and
  // fenced Markdown examples byte-for-byte, even when they contain headings.
  let fence = '', managed = false, finished = false;
  return body.replace(/^[^\r\n]+/gmu, line => {
    if (finished) return line;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = '';
      return line;
    }
    if (marker) {
      fence = marker[1]!;
      return line;
    }
    if (!managed) {
      managed = /^##[ \t]+验收条件(?:[ \t]*[（(].*[）)])?[ \t]*$/u.test(line);
      return line;
    }
    if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:=+|-+)[ \t]*$)/u.test(line)) {
      finished = true;
      return line;
    }
    return line.replace(
      /^( {0,3}[-*][ \t]+)\[(?: |x|X)\]([ \t]+(?:\*\*([A-Za-z0-9][A-Za-z0-9_.-]{0,127})\*\*|([A-Za-z0-9][A-Za-z0-9_.-]{0,127}))(?:[ \t]*[（(](?:必选|可选)[)）])?(?:[:：]|[ \t]|$))/u,
      (full, prefix: string, rest: string, boldId?: string, plainId?: string) => {
        const id = boldId ?? plainId!;
        return registered.has(id) ? `${prefix}[${passed.has(id) ? 'x' : ' '}]${rest}` : full;
      },
    );
  });
}

function allowedReverifyStages(
  prior: { stage?: string; qa?: string; reviewPending?: unknown },
  hasRepairBase: boolean,
  priorReportStatus?: string,
): LocalTask['stage'][] {
  if (hasRepairBase) return ['stage:ready-test', 'stage:rework', 'stage:blocked'];
  if (prior.reviewPending) return ['stage:rework'];
  if (prior.stage === 'AwaitingMerge' && prior.qa === 'passed') return ['stage:ready-merge'];
  if (prior.qa === 'product_defect' || prior.qa === 'test_defect' || prior.qa === 'stale' || priorReportStatus === 'failed') {
    return ['stage:rework'];
  }
  return ['stage:ready-test', 'stage:blocked', 'stage:testing', 'stage:in-test'];
}

export class GitLabTaskBackend extends GitLabClient implements TaskBackend {
  private readonly store: FileStateStore;
  private readonly scope: string;
  constructor(private readonly repo: string, config: GitLabConfig, private readonly allowedActors?: readonly string[],
    private readonly policy?: DeliveryPolicy) {
    super(config);
    this.store = new FileStateStore(repo);
    this.scope = JSON.stringify([config.api_base_url, config.project_id]);
  }

  private key(kind: string, issue: string): string {
    return `gitlab-${kind}-` + createHash('sha256').update(JSON.stringify([this.scope, issue])).digest('hex');
  }

  async deliveryOwner(issue: string) {
    return this.store.readState<{ runId: string; reverifyFrom?: string; externalTarget?: string; handoffTracked?: boolean }>(this.key('delivery', gitlabId(issue)));
  }

  async publicationRecord(run: string): Promise<HandoffRecord | undefined> {
    const raw = await this.store.readArtifact(run, handoffFile);
    if (raw === undefined) return;
    const record = JSON.parse(raw) as HandoffRecord;
    if (record?.run !== run || !record.current) publicationConflict();
    return record;
  }

  private checkPosition(entry: Entry, record: HandoffRecord) {
    if (![record.current, record.pending].some(p => isDeepStrictEqual(position(entry), p))) publicationConflict();
  }

  // Reverify (also after a linked landing) may change the candidate, but the
  // original issue still has to match its last confirmed handoff before transfer.
  async checkReverifyPosition(run: string, entry: Entry) {
    const owner = await this.deliveryOwner(entry.id);
    if (!await this.matchesDeliveryOwner(owner, run)) publicationConflict();
    const record = await this.publicationRecord(run);
    if (record) this.checkPosition(entry, record);
    else if (owner?.handoffTracked) publicationConflict();
    else this.checkLegacyPosition(entry);
  }

  private checkLegacyPosition(entry: Entry) {
    const active = ['stage:in-test', 'stage:testing', 'stage:in-dev', 'stage:developing', 'stage:ready-test'];
    if (entry.stage === 'stage:blocked' || (active.includes(entry.stage) &&
        !isDeepStrictEqual(claimsOf(entry.issue), ['claimed:' + defaultHostLabel(this.config.host_label)]))) publicationConflict();
  }

  async checkPublication(run: string, entry: Entry | undefined, record: HandoffRecord | undefined) {
    if (!entry || entry.issue.state !== 'opened' || stages(entry.issue).length !== 1) publicationConflict();
    const owner = await this.deliveryOwner(entry.id);
    if (owner?.runId !== run || (owner.handoffTracked && !record)) publicationConflict();
    if (record) this.checkPosition(entry, record);
    return entry;
  }

  async readPublication(run: string, issue: string) {
    const entry = handoff(await this.request<Issue>(issuePath(issue)));
    if (entry?.id !== issue) publicationConflict();
    await this.assertPublished(entry, entry.issue);
    return this.checkPublication(run, entry, await this.publicationRecord(run));
  }

  // A lost response may leave either side of this exact operation on GitLab.
  // A blocked stage needs a confirmed write, never just an intention to block.
  private async savePosition(run: string, current: Entry, pending?: Entry) {
    await this.store.writeArtifact(run, handoffFile, JSON.stringify({
      run, current: position(current), ...(pending && { pending: position(pending) }),
    }));
  }

  // A lost stage response may leave GitLab exactly one write ahead. The
  // verified QA ticket, the live issue and the recorded intent must all agree.
  async confirmPublishedStage(entry: Entry, record: HandoffRecord) {
    const { run, current, pending } = record;
    if (!pending || !['stage:ready-merge', 'stage:rework'].includes(entry.stage) ||
        current.stage !== 'stage:in-test' ||
        !isDeepStrictEqual(current.claims, ['claimed:' + defaultHostLabel(this.config.host_label)]) ||
        !isDeepStrictEqual(pending, { ...current, stage: entry.stage, claims: [] }) ||
        !isDeepStrictEqual(position(entry), pending)) publicationConflict();
    const live = await this.readPublication(run, entry.id);
    if (!isDeepStrictEqual(position(live), pending) || !isDeepStrictEqual(await this.publicationRecord(run), record)) {
      publicationConflict();
    }
    await this.savePosition(run, live);
  }

  private async writePublication(run: string | undefined, before: Entry, after: Entry, write: () => Promise<Issue>) {
    if (run) {
      await this.checkPublication(run, before, await this.publicationRecord(run));
      // A failed fixed check may route to repair without ever entering QA.
      // Validate the same live MR for both exits from the ready-test handoff.
      const route = before.routing;
      if (before.stage === 'stage:ready-test' && route.mr_iid) {
        const owner = await this.deliveryOwner(before.id);
        const target = owner?.externalTarget ?? route.target_branch;
        const mr = await this.getMergeRequestStatus(route.mr_iid, undefined, route.work_branch);
        if (owner?.runId !== run || !target || mr.state !== 'opened' || mr.headSha !== route.candidate_sha ||
            !await this.isAllowedMrTarget(before.task.plan_key, mr.targetBranch, target, route.final_target_branch)) {
          publicationConflict();
        }
      }
      if (after.stage !== 'stage:blocked') await this.savePosition(run, before, after);
    }
    const saved = await write();
    this.assertPublication(after, saved);
    if (run) {
      if ((await this.deliveryOwner(after.id))?.runId !== run) publicationConflict();
      await this.savePosition(run, after);
    }
    return after;
  }

  // Only existing local approvals qualify. getEntry() can initialize a publication
  // cache, which would make a merge preview a write and trust the current issue.
  async readRepairIssue(issue: string, pending?: { publication: ReworkPublication; previous: TaskSpec }, allowClosed = false) {
    const iid = gitlabId(issue);
    const item = handoff(await this.request<Issue>(issuePath(iid)));
    const published = await this.store.readState(this.key('approval', iid));
    // Only a locally journalled exact publication can bridge a lost PUT response.
    const revision = item && issueRevision(item.issue.description!);
    const pub = pending?.publication;
    if (pub && !((revision === pub.before && item?.stage === pub.stage) ||
        (revision === pub.after && item?.stage === (pub.afterStage ?? pub.stage)))) {
      throw new Error('Original rework issue changed');
    }
    const recovering = pending && item && revision === pending.publication.after &&
      isDeepStrictEqual(published, { task: pending.previous, approval: item.approval });
    if (!item || item.id !== iid || (item.issue.state !== 'opened' && !(allowClosed && item.issue.state === 'closed')) ||
        item.issue.labels.some(label => label.startsWith('claimed:')) ||
        (!recovering && !isDeepStrictEqual(published, { task: item.task, approval: item.approval }))) {
      throw new Error('Cannot verify the original GitLab approval or claim for linked repair');
    }
    return item;
  }

  async checkReworkBranch(iid: number, source: string, target: string, expected: string, retryHead?: string) {
    const { mr, branch } = await this.checkPublicationBranch(iid, source, target, expected, retryHead);
    if (branch.can_push !== true || branch.protected !== false || branch.default !== false) {
      throw new Error('Rework needs push permission and the unchanged original development MR');
    }
    return mr;
  }

  async checkPublicationBranch(iid: number, source: string, target: string, expected: string, retryHead?: string) {
    const mr = await this.request<{ iid: number; state: string; source_branch: string; target_branch: string;
      description?: string | null; author?: { username?: string }; sha: string; source_project_id: number; target_project_id: number }>('merge_requests/' + gitlabId(iid));
    const branch = await this.request<{name:string; protected:boolean; default:boolean; can_push:boolean; commit:{id:string}}>(
      'repository/branches/' + encodeURIComponent(source));
    if (mr.iid !== iid || mr.state !== 'opened' || mr.source_branch !== source || mr.target_branch !== target ||
        !mr.source_project_id || mr.source_project_id !== mr.target_project_id ||
        branch.name !== source || !exact(sha, mr.sha) ||
        branch.commit?.id !== mr.sha || (mr.sha !== expected && mr.sha !== retryHead)) {
      throw new Error('Rework needs push permission and the unchanged original development MR');
    }
    return { mr, branch };
  }

  private renderRework(item: Entry, task: TaskSpec, run: string, landed: string, environmentSummary: string, current: string) {
    const { original, history } = priorIssueText(item, current);
    const routing = { ...item.routing, request_id: run, candidate_sha: landed,
      last_test_host: undefined, last_test_model: undefined, passed_qa_sha: undefined };
    // Let the same formatter emit both the adopted flag and the original text.
    return item.stage === 'stage:ready-merge' ? this.renderRouting(item, routing, [], current)
      : formatIssueDescription(task, item.approval, routing, this.config, { environmentSummary }, original, history);
  }

  reworkPublication(item: Entry, task: TaskSpec, run: string, landed: string, environmentSummary: string) {
    const current = item.issue.description!;
    const premerge = item.stage === 'stage:ready-merge';
    const description = this.renderRework(item, task, run, landed, environmentSummary, current);
    const decoded = handoff({ ...item.issue, description });
    if (decoded?.adopted !== item.adopted || !isDeepStrictEqual(decoded?.task, task) || decoded?.routing.request_id !== run ||
        decoded.routing.candidate_sha !== landed || this.redact(JSON.stringify(task)) !== JSON.stringify(task) ||
        unsafeIssueText(JSON.stringify(task)) || unsafeIssueText(environmentSummary) || hasQuickAction(description) ||
        description.length > 1_000_000 || this.redact(description) !== description) {
      throw new Error('Unsafe or invalid rework assignment');
    }
    return { description, publication: { before: issueRevision(current), after: issueRevision(description), stage: item.stage,
      ...(premerge && { afterStage: 'stage:rework' as const }) } };
  }

  async publishRework(issue: string, previous: TaskSpec, task: TaskSpec, approval: DesignApproval,
    publication: ReworkPublication, run: string, landed: string, summary: string) {
    const iid = gitlabId(issue);
    await withLease(this.repo, 'gitlab-plan-sync', () => withLease(this.repo, this.key('stage', iid), () =>
      withLease(this.repo, this.key('issue', iid), async lease => {
        const read = () => this.readRepairIssue(iid, { publication, previous });
        const current = await read();
        if (issueRevision(current.issue.description!) === publication.before) {
          const draft = this.reworkPublication(current, task, run, landed, summary);
          if (!isDeepStrictEqual(publication, draft.publication)) throw new Error('Rework publication changed');
          await lease.assertCurrent();
          await this.request(issuePath(iid), { method: 'PUT', body: { description: draft.description,
            ...(publication.afterStage && { add_labels: publication.afterStage, remove_labels: publication.stage }) },
            [editDescription]: { snapshot: current.issue,
              render: original => this.renderRework(current, task, run, landed, summary, original) } });
        }
        const saved = await read();
        if (!isDeepStrictEqual(saved.task, task) || !isDeepStrictEqual(saved.approval, approval) ||
            issueRevision(saved.issue.description!) !== publication.after) throw new Error('Rework approval not confirmed');
        await lease.fenced(() => this.store.writeState(this.key('approval', iid), { task, approval }));
      })));
  }

  deliveryKey(issue: string) { return this.key('delivery', gitlabId(issue)); }

  async ownsDelivery(issue: string, runId: string): Promise<boolean> {
    return this.matchesDeliveryOwner(await this.deliveryOwner(issue), runId);
  }

  private async matchesDeliveryOwner(owner: Awaited<ReturnType<GitLabTaskBackend['deliveryOwner']>>, runId: string): Promise<boolean> {
    return owner?.runId === runId ||
      (owner?.reverifyFrom === runId && !await this.store.readState(owner.runId));
  }

  private async reservedForRework(owner: Awaited<ReturnType<GitLabTaskBackend['deliveryOwner']>>) {
    if (!owner) return false;
    const id = owner.reverifyFrom && !await this.store.readState(owner.runId) ? owner.reverifyFrom : owner.runId;
    return await this.store.readArtifact(id, premergeName) !== undefined;
  }

  private async checkStackParent(entry: Entry) {
    if (await this.reservedForRework(await this.deliveryOwner(entry.id))) {
      throw new Error('[AW_PREMERGE_RESERVED] 上游已预留合并前返修，请等待新候选。');
    }
  }

  async isAllowedMrTarget(
    planKey: string,
    actualTarget: string | undefined,
    expectedTarget: string | undefined,
    finalTarget?: string,
  ): Promise<boolean> {
    if (!actualTarget) return false;
    if (!expectedTarget || actualTarget === expectedTarget) return true;
    const resolvedFinal = finalTarget ?? this.config.target_branch;
    if (resolvedFinal && actualTarget === resolvedFinal && expectedTarget !== resolvedFinal) {
      return (await this.assertDependenciesMerged(planKey).catch((): string[] => [])).includes(expectedTarget);
    }
    return false;
  }

  // A new test request for the same MR retains its merge authority. Both the
  // incoming YAML and the MR may have changed since the prior handoff.
  private async checkRetestTarget(item: Entry, run: string, tracked?: boolean) {
    const route = item.routing;
    if (!route.mr_iid) return;
    const record = await this.publicationRecord(run);
    if ((tracked && !record) || record?.pending) publicationConflict();
    const prior = record?.current;
    if (prior && (prior.issue !== item.id || prior.plan !== item.task.plan_key ||
        !isDeepStrictEqual(prior.approval, item.approval))) publicationConflict();
    // Older deliveries may have only the saved recipe. An external test
    // destination is never a fallback for a missing merge authorization.
    const raw = await this.store.readArtifact(run, 'local-recipe.json');
    const recipe: { gitlabIssue?: string; planKey?: string; mrIid?: number; targetBranch?: string; finalTargetBranch?: string } | undefined =
      raw ? JSON.parse(raw)?.recipe : undefined;
    const saved = recipe?.gitlabIssue === item.id && recipe.planKey === item.task.plan_key ? recipe : undefined;
    const mr = prior?.routing.mr_iid ?? saved?.mrIid;
    if (!mr || mr !== route.mr_iid) return;
    const target = prior?.routing.target_branch ?? saved?.targetBranch;
    const final = prior?.routing.final_target_branch ?? saved?.finalTargetBranch;
    const configured = item.task.hotfix?.production_branch ?? this.config.target_branch ?? route.final_target_branch ?? route.target_branch;
    if ((final && (configured !== final || (route.final_target_branch && route.final_target_branch !== final))) ||
        (target && route.target_branch !== target && (!final || this.config.stack_on_ready_merge === false ||
          !await this.isAllowedMrTarget(item.task.plan_key, route.target_branch, target, final)))) publicationConflict();
  }

  async assertReverifyReady(
    recipe: { planKey: string; gitlabIssue?: string | null; mrIid?: number; workBranch?: string; targetBranch?: string; finalTargetBranch?: string },
    prior: { runId: string; requestId?: string; retryFromRequestId?: string; candidateSha: string; specRevision?: string; stage?: string; qa?: string; reviewPending?: unknown },
    expected?: { task: TaskSpec; approval: DesignApproval },
  ): Promise<void> {
    if (!recipe.gitlabIssue) return;
    const iid = gitlabId(recipe.gitlabIssue);
    const item = handoff(await this.request<Issue>(issuePath(iid)));
    if (!item || item.id !== iid || item.task.plan_key !== recipe.planKey || item.issue.state !== 'opened') {
      throw new Error('Stale GitLab issue binding');
    }
    await this.assertPublished(item, item.issue);
    if (expected && (!isDeepStrictEqual(item.task, expected.task) || !isDeepStrictEqual(item.approval, expected.approval))) {
      throw new Error('Approved design or task changed since the candidate handoff');
    }
    const owner = await this.deliveryOwner(iid);
    const { routing } = item;
    if (!await this.matchesDeliveryOwner(owner, prior.runId) || item.approval.specRevision !== prior.specRevision ||
        routing.candidate_sha !== prior.candidateSha || !recipe.mrIid || routing.mr_iid !== recipe.mrIid ||
        (routing.request_id && ![prior.runId, prior.requestId, prior.retryFromRequestId].includes(routing.request_id))) {
      throw new Error('Reverify requires the current GitLab delivery owner and candidate handoff');
    }
    let priorReportStatus: string | undefined;
    try {
      const savedReport = JSON.parse(await this.store.readArtifact(prior.runId, 'result.json') ?? 'null');
      if (savedReport?.request_id === prior.requestId && savedReport?.tested_commit === prior.candidateSha) {
        priorReportStatus = savedReport.status;
      }
    } catch { /* Ignore absent or unreadable report. */ }
    const allowed = allowedReverifyStages(prior, false, priorReportStatus);
    const local = 'claimed:' + defaultHostLabel(this.config.host_label);
    const claims = item.issue.labels.filter(l => l.startsWith('claimed:'));
    const mustBeUnclaimed = prior.reviewPending || (prior.stage === 'AwaitingMerge' && prior.qa === 'passed');
    if (!allowed.includes(item.stage) || (mustBeUnclaimed ? claims.length > 0 : claims.some(l => l !== local))) {
      throw new Error('GitLab delivery stage or claim changed before reverify');
    }
    await this.checkReverifyPosition(prior.runId, item);
    const expectedSource = recipe.workBranch ?? routing.work_branch;
    const expectedTarget = owner?.externalTarget ?? recipe.targetBranch ?? routing.target_branch;
    if ((recipe.workBranch && routing.work_branch && recipe.workBranch !== routing.work_branch) ||
        (recipe.targetBranch && routing.target_branch && recipe.targetBranch !== routing.target_branch)) {
      throw new Error('GitLab handoff branch binding changed');
    }
    const mr = await this.getMergeRequestStatus(recipe.mrIid, undefined, expectedSource || undefined);
    if (mr.state !== 'opened' || mr.headSha !== prior.candidateSha) {
      throw new Error('GitLab MR or candidate is stale');
    }
    if (!await this.isAllowedMrTarget(recipe.planKey, mr.targetBranch, expectedTarget, recipe.finalTargetBranch ?? routing.final_target_branch)) {
      throw new Error('GitLab MR target branch changed');
    }
  }

  // One dispatcher directory. The run lease alone cannot exclude a second run ID.
  async withDeliveryLease<T>(binding: {
    planKey: string; gitlabIssue?: string | null; candidateSha?: string; mrIid?: number;
    workBranch?: string; targetBranch?: string; finalTargetBranch?: string;
  }, runId: string, resume: boolean, work: () => Promise<T>, request?: TestRequest, options?: {
    guardPublication?: boolean;
    reworkFrom?: string;
    reverifyFrom?: { runId: string; requestId: string; specRevision: string; repairBase?: string };
    preflight?: () => Promise<void>;
    beforeClaim?: (checkHandoff: () => Promise<void>) => Promise<void>;
  }): Promise<T> {
    const iid = binding.gitlabIssue ?? (await this.getEntry(binding.planKey))?.id;
    if (!iid) throw new Error('Missing approved GitLab issue');
    const key = this.key('delivery', gitlabId(iid));
    return withLease(this.repo, key, async lease => {
      const readBoundIssue = async () => {
        const item = handoff(await this.request<Issue>(issuePath(iid)));
        if (!item || item.id !== iid || item.task.plan_key !== binding.planKey ||
            (item.issue.state && item.issue.state !== 'opened')) throw new Error('Stale GitLab issue binding');
        await this.assertPublished(item, item.issue);
        return item;
      };
      const item = await readBoundIssue();
      const { routing } = item;
      const owner = await this.deliveryOwner(iid);
      if (resume && item.task.hotfix && owner?.runId !== runId)
        throw new Error('[AW_HOTFIX] 无法确认原热修运行归属，请核对原调度端。');
      const local = 'claimed:' + defaultHostLabel(this.config.host_label);
      const allowed = ['stage:ready-dev', 'stage:ready-test', 'stage:rework'];
      // Only the dispatcher supplies an authenticated request, never the project recipe.
      const reverify = options?.reverifyFrom;
      const rework = options?.reworkFrom;
      // A published request ID is not authority to take a reserved development handoff.
      if (!rework && await this.reservedForRework(owner)) {
        throw new Error('[AW_PREMERGE_RESERVED] 已预留合并前返修，请用原申请继续。');
      }
      // The dispatcher retries an interrupted request with resume=false.
      // Preserve the exact intake and tested destination until its first state.
      const restarting = !resume && request !== undefined && owner?.runId === runId && owner.handoffTracked;
      const recorded = resume || restarting ? await this.publicationRecord(runId) : undefined;
      if (restarting) {
        if (!recorded || recorded.pending || !isDeepStrictEqual(position(item), recorded.current) ||
            await this.store.readState(runId) !== undefined) publicationConflict();
        await this.checkRetestTarget(item, runId, true);
      }
      // An authenticated test request is not permission to discard a pending review or publication.
      if (!resume && owner && owner.runId !== runId) {
        const original = await this.store.readState<DeliveryState>(owner.runId);
        if (original?.runId !== owner.runId && owner.handoffTracked &&
            (request || (owner.externalTarget && !reverify && !rework))) publicationConflict();
        if (original?.runId === owner.runId) {
          await requirePublished(this.store, original);
          if (original.specRevision === item.approval.specRevision && (request || reverify || item.stage === 'stage:ready-test')) {
            await this.checkRetestTarget(item, owner.runId, owner.handoffTracked);
          }
          if (item.stage === 'stage:ready-test' && owner.handoffTracked) {
            const prior = await this.publicationRecord(owner.runId);
            if (!prior || prior.current.claims.length) publicationConflict();
          }
          if (original.stage !== 'Cancelled' && (original.reviewedFix || (original.reviewPending &&
              !(reverify?.runId === owner.runId && original.reviewPending.last?.decision === 'recheck')))) {
            throw new Error('[AW_QA_REVIEW] 原单待总控复核或返修，不能更换运行归属。' +
              (original.reviewedFix ? 'resume' : 'review-qa') + ' --run ' + original.runId);
          }
        }
      }
      // Recheck under the issue lease. A different run may have claimed the
      // ticket between selection and preflight, even before its first state.
      const protectedOwner = this.policy?.priority_queue || item.stage === 'stage:rework';
      if (protectedOwner && !resume && !request && !rework && !reverify &&
          (owner ? owner.runId !== runId : item.stage === 'stage:rework' && (routing.mr_iid || routing.candidate_sha))) {
        throw new Error('An existing delivery owns this task. Resume its run instead.' +
          (owner && exact(id, owner.runId) ? ' Check status --run ' + owner.runId + ' --summary.' : ''));
      }
      if (rework) {
        if (resume || reverify || request || !await this.matchesDeliveryOwner(owner, rework) ||
            routing.request_id !== runId || routing.candidate_sha !== binding.candidateSha ||
            !binding.mrIid || routing.mr_iid !== binding.mrIid || routing.passed_qa_sha) {
          throw new Error('Rework requires the original delivery owner and approved landing');
        }
        allowed.splice(0, allowed.length, 'stage:rework', 'stage:blocked');
      }
      if (!resume && !reverify && !rework && routing.request_id && request?.request_id !== routing.request_id) {
        throw new Error('Stale GitLab test request. For a bound request use agent-workflow dispatch --once --plan-key KEY ' +
          'after an authorized test comment, or agent-workflow run test --plan-key KEY --request FILE with the matching request.');
      }
      if (reverify) {
        const prior = await this.store.readState<{
          requestId?: string; retryFromRequestId?: string; candidateSha: string; specRevision?: string;
          stage?: string; qa?: string; reviewPending?: unknown;
        }>(reverify.runId);
        if (resume || request || reverify.runId === runId || !await this.matchesDeliveryOwner(owner, reverify.runId) ||
            !prior || prior.requestId !== reverify.requestId || prior.specRevision !== reverify.specRevision ||
            item.approval.specRevision !== reverify.specRevision ||
            prior.candidateSha !== (reverify.repairBase ?? binding.candidateSha) ||
            routing.candidate_sha !== prior.candidateSha || !binding.mrIid || routing.mr_iid !== binding.mrIid ||
            (routing.request_id && ![reverify.runId, reverify.requestId, prior.retryFromRequestId].includes(routing.request_id))) {
          throw new Error('Reverify requires the current GitLab delivery owner and candidate handoff');
        }
        if (!reverify.repairBase && (prior.reviewPending || (prior.stage === 'AwaitingMerge' && prior.qa === 'passed')) &&
            item.issue.labels.some(l => l.startsWith('claimed:'))) {
          throw new Error('GitLab delivery already claimed before reverify');
        }
        let priorReportStatus: string | undefined;
        try {
          const savedReport = JSON.parse(await this.store.readArtifact(reverify.runId, 'result.json') ?? 'null');
          if (savedReport?.request_id === prior.requestId && savedReport?.tested_commit === prior.candidateSha) {
            priorReportStatus = savedReport.status;
          }
        } catch { /* Ignore absent or unreadable report. */ }
        allowed.splice(0, allowed.length, ...allowedReverifyStages(prior, Boolean(reverify.repairBase), priorReportStatus));
      }
      if (request) {
        if (resume || request.issue !== iid || request.request_id !== runId ||
            request.spec_revision !== item.approval.specRevision || request.candidate_sha !== binding.candidateSha) {
          throw new Error('Stale GitLab test request');
        }
        if (routing.mr_iid && routing.candidate_sha === request.candidate_sha &&
            routing.passed_qa_sha === request.candidate_sha) allowed.push('stage:ready-merge');
      }
      if (resume) allowed.push('stage:blocked', 'stage:in-dev', 'stage:in-test', 'stage:developing', 'stage:testing');
      const assertAvailable = ({ stage, issue }: Entry) => {
        const claims = issue.labels.filter(l => l.startsWith('claimed:'));
        if (!allowed.includes(stage) || (resume && owner && owner.runId !== runId) || claims.length > 1 ||
            claims.some(label => (!resume && !reverify) || label !== local)) {
          const current = owner && exact(id, owner.runId) ? owner.runId : 'unknown';
          const hosts = claims.map(label => exact(id, label.slice(8)) ? label : 'claimed:unknown');
          throw new Error(this.redact(`GitLab delivery already claimed or advanced (#${iid}, ${stage}, owner run ${current}, ${hosts.join(', ') || 'unclaimed'}). ` +
            'Check status --run for the current owner on its dispatcher. Resume only that run with its original configuration.'));
        }
      };
      assertAvailable(item);
      const previous = resume ? await this.store.readState<{
        reviewPending?: unknown; reviewedFix?: unknown;
        candidateSha: string; stage: string; paused_from_stage?: string; requestId?: string; retryFromRequestId?: string;
      }>(runId) : undefined;
      if (resume && !previous) throw new Error('Delivery run not found');
      if ((previous?.reviewPending || previous?.reviewedFix) && owner?.runId !== runId) {
        throw new Error('[AW_QA_REVIEW] 无法核实原运行归属。');
      }
      if (previous && routing.request_id && ![runId, previous.requestId, previous.retryFromRequestId].includes(routing.request_id)) {
        let promotedMatches = false;
        try {
          const promoted = JSON.parse(await this.store.readArtifact(runId, 'promoted-reverify.json') ?? 'null');
          promotedMatches = Boolean(promoted && [promoted.priorRequestId, promoted.priorRetryFromRequestId].includes(routing.request_id));
        } catch { /* Unreadable promotion record cannot authorize a stale request. */ }
        if (!promotedMatches) {
          throw new Error('Stale GitLab test request. Resume only the bound request or start fresh QA for the current request.');
        }
      }
      const candidate = previous?.candidateSha ?? binding.candidateSha;
      const allowedRemoteCandidates = new Set<string>();
      const expected = candidate ?? routing.candidate_sha;
      if (exact(sha, expected)) allowedRemoteCandidates.add(expected);
      const source = previous?.paused_from_stage ?? previous?.stage;
      // An interrupted repair can still have its own pre-edit commit on the remote MR.
      if (exact(sha, candidate) && source && ['Developing', 'StaticGating', 'PausedRedline', 'SelfChecking'].includes(source)) {
        try {
          const edit = JSON.parse(await this.store.readArtifact(runId, `edit-handoff-${candidate}.json`) ?? 'null');
          if (edit?.candidateSha === candidate && exact(sha, edit.previousSha)) allowedRemoteCandidates.add(edit.previousSha);
        } catch { /* An unreadable handoff cannot authorize another remote candidate. */ }
      }
      if (source === 'ReadyForDev' || source === 'Developing') {
        try {
          const record = JSON.parse(await this.store.readArtifact(runId, 'design-resume.json') ?? 'null');
          if (exact(sha, record?.oldCandidateSha) && exact(sha, record.newBaseSha) &&
              (candidate === record.newBaseSha || candidate === record.oldCandidateSha)) {
            allowedRemoteCandidates.add(record.oldCandidateSha);
          }
        } catch { /* An unreadable journal cannot authorize another remote candidate. */ }
      }
      // An interrupted first self-check can still have the old Issue handoff.
      // The live MR must always match the new candidate, never the previous SHA.
      const predecessor = reverify?.repairBase ?? (resume && previous ? await this.repairPredecessor(runId, previous.candidateSha) : undefined);
      if ((binding.mrIid && routing.mr_iid && binding.mrIid !== routing.mr_iid) ||
          (binding.workBranch && routing.work_branch && binding.workBranch !== routing.work_branch) ||
          (routing.candidate_sha && routing.candidate_sha !== predecessor && !allowedRemoteCandidates.has(routing.candidate_sha))) {
        throw new Error(`GitLab handoff is stale (#${iid}, MR !${routing.mr_iid ?? '?'}, candidate ${routing.candidate_sha ?? 'unknown'}). ` +
          'Check the bound MR, branch and candidate. A different candidate requires a new QA request.');
      }
      const mrIid = binding.mrIid ?? routing.mr_iid;
      if (options?.guardPublication && !request && !resume && !reverify && item.stage === 'stage:ready-test' && mrIid &&
          (!routing.work_branch || !routing.target_branch)) publicationConflict();
      let externalTarget = resume || reverify || restarting ? owner?.externalTarget : undefined;
      if (restarting && mrIid && !externalTarget) publicationConflict();
      const checkHead = async () => {
        if (!mrIid) return;
        const expectedSource = binding.workBranch ?? routing.work_branch;
        // Legacy callers may acquire only an ownership lease, with no delivery target.
        const enforceTarget = !request && (binding.targetBranch || reverify ||
          (options?.guardPublication && item.stage === 'stage:ready-test'));
        const expectedTarget = binding.targetBranch ?? routing.target_branch;
        const mr = await this.getMergeRequestStatus(mrIid, undefined, expectedSource || undefined);
        if (mr.state !== 'opened' || (expected && !allowedRemoteCandidates.has(mr.headSha))) {
          throw new Error(`GitLab MR or candidate is stale (!${mrIid}, ${mr.state}, HEAD ${mr.headSha}, expected ${exact(sha, expected) ? expected : 'unknown'}). ` +
            'Check the original open MR. A different candidate requires a new QA request.');
        }
        // Only the authenticated dispatcher may test an MR outside the normal
        // destination. Pin the actual destination at intake, including on retry.
        if (request && !externalTarget) externalTarget = mr.targetBranch;
        if (request && !externalTarget) publicationConflict();
        const matchesTarget = () => this.isAllowedMrTarget(binding.planKey, mr.targetBranch, expectedTarget,
          binding.finalTargetBranch ?? routing.final_target_branch);
        const mismatch = externalTarget
          ? externalTarget !== mr.targetBranch && (request !== undefined || externalTarget !== expectedTarget ||
            this.config.stack_on_ready_merge === false || !await matchesTarget())
          : enforceTarget && previous?.stage !== 'PausedDesign' && !await matchesTarget();
        if (mismatch) {
          throw new Error(`GitLab MR target changed (!${mrIid}, target ${mr.targetBranch}, expected ${externalTarget ?? expectedTarget}). ` +
            'Check the original open MR target branch.');
        }
        // A fresh reverify tests the retargeted MR. Never treat a later
        // reversal to its old parent as a second authorized retarget.
        if (reverify || (!request && !resume && options?.guardPublication && item.stage === 'stage:ready-test')) {
          externalTarget = mr.targetBranch;
        }
      };
      await checkHead();
      if (options?.preflight) {
        await options.preflight();
        await checkHead();
      }
      if (reverify) await this.checkReverifyPosition(reverify.runId, item);
      await options?.beforeClaim?.(async () => {
        const latest = await readBoundIssue();
        assertAvailable(latest);
        if (!isDeepStrictEqual(latest.task, item.task) || !isDeepStrictEqual(position(latest), position(item))) {
          throw new Error('Reverify requires the current GitLab delivery owner and candidate handoff');
        }
        await checkHead();
      });
      if (previous?.stage === 'PausedDesign' && item.task.task_mode === 'test_only') {
        throw new Error('Verification-only design changed. Start a new QA run with a candidate bound to the revised approval.');
      }
      const revised = previous && ['PausedDesign', 'PausedRedline'].includes(previous.stage) &&
        item.stage === 'stage:ready-dev' && !claimsOf(item.issue).length;
      if (resume && (recorded || options?.guardPublication)) {
        if (owner?.runId !== runId || (owner.handoffTracked && !recorded)) publicationConflict();
        if (!revised) {
          if (recorded) await this.checkPublication(runId, item, recorded);
          else this.checkLegacyPosition(item);
        }
      }
      // Publish ownership last so an interrupted transfer always has either
      // the previous owner or a new owner with its durable intake.
      await lease.fenced(async () => {
        if (options?.guardPublication && (!recorded || revised)) await this.savePosition(runId, item);
        if (!resume && !restarting) await this.store.writeState(key, { runId, reverifyFrom: reverify?.runId ?? rework,
          externalTarget, handoffTracked: options?.guardPublication });
      });
      try { return await work(); }
      catch (error) {
        if (owner && !resume && !await this.store.readState(runId)) {
          await lease.fenced(() => this.store.writeState(key, owner));
        }
        throw error;
      }
    });
  }

  private async repairPredecessor(runId: string, candidate: string): Promise<string | undefined> {
    const raw = await this.store.readArtifact(runId, 'repair-source.json');
    if (!raw) return;
    const source = JSON.parse(raw);
    if (source.landed === candidate && exact(sha, source.previous)) return source.previous;
  }

  private async assertPublished(item: LocalTask, issue?: Issue): Promise<void> {
    const approved = await this.store.readState(this.key('approval', item.id));
    if (approved !== undefined) {
      if (!isDeepStrictEqual(approved, { task: item.task, approval: item.approval })) {
        throw new Error('GitLab handoff does not match a locally approved publication');
      }
      return;
    }
    if (item.task.hotfix || this.config.trust_issue_authors === false || !issue?.author?.username ||
        !this.allowedActors?.includes(issue.author.username)) {
      throw new Error('GitLab handoff does not match a locally approved publication');
    }
    await designGate(this.repo, 'HEAD', item.approval).catch(() => {
      throw new Error('GitLab handoff does not match a locally approved publication');
    });
    await this.store.writeState(this.key('approval', item.id), { task: item.task, approval: item.approval });
  }
  private async scanIndex(): Promise<{
    entries: Map<string, Entry>;
    brokenByKey: Map<string, string>;
    brokenUnkeyed: string[];
  }> {
    const entries = new Map<string, Entry>();
    const brokenByKey = new Map<string, string>();
    const brokenUnkeyed: string[] = [];
    for (const issue of await this.pages<Issue>('issues?scope=all&state=all', undefined, 20)) {
      let item: Entry | undefined;
      try {
        item = handoff(issue);
      } catch {
        const iid = gitlabId(issue.iid);
        let rawKey: string | undefined;
        try {
          const hdr = parseIssueHandoffHeader(issue.description ?? '');
          if (hdr && typeof hdr.plan_key === 'string' && hdr.plan_key.trim()) rawKey = hdr.plan_key.trim();
        } catch { /* Header itself is unreadable. */ }
        if (rawKey) {
          entries.delete(rawKey);
          if (!brokenByKey.has(rawKey)) brokenByKey.set(rawKey, iid);
        } else {
          brokenUnkeyed.push(iid);
        }
        continue;
      }
      if (!item) continue;
      const key = item.task.plan_key;
      if (brokenByKey.has(key)) { entries.delete(key); continue; }
      if (entries.has(key)) throw new Error('Duplicate GitLab issue plan_key');
      entries.set(key, item);
    }
    return { entries, brokenByKey, brokenUnkeyed };
  }
  private async hasLocalApproval(entry: Entry): Promise<boolean> {
    const approved = await this.store.readState(this.key('approval', entry.id));
    return isDeepStrictEqual(approved, { task: entry.task, approval: entry.approval });
  }
  private collectChain(planKey: string, scan: { entries: Map<string, Entry>; brokenByKey: Map<string, string> }): Entry[] {
    if (scan.brokenByKey.has(planKey)) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenByKey.get(planKey)})`);
    const root = scan.entries.get(planKey);
    if (!root) return [];
    const chain: Entry[] = [];
    const seen = new Set<string>();
    const visit = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      if (scan.brokenByKey.has(key)) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenByKey.get(key)})`);
      const entry = scan.entries.get(key);
      if (!entry) return;
      chain.push(entry);
      for (const dep of entry.task.depends_on) visit(dep);
    };
    visit(planKey);
    return chain;
  }
  private async verifyIsolatedEntry(
    planKey: string,
    scan: Awaited<ReturnType<GitLabTaskBackend['scanIndex']>>,
  ): Promise<Entry | undefined> {
    const chain = this.collectChain(planKey, scan);
    const root = scan.entries.get(planKey);
    if (!root) {
      if (scan.brokenUnkeyed.length) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenUnkeyed[0]})`);
      return undefined;
    }
    if (scan.brokenUnkeyed.length) {
      for (const entry of chain) {
        if (!await this.hasLocalApproval(entry)) {
          throw new Error(`Invalid GitLab issue handoff (#${scan.brokenUnkeyed[0]})`);
        }
      }
      for (const entry of chain) {
        if (entry.task.depends_on.some(dep => !scan.entries.has(dep))) {
          throw new Error(`Invalid GitLab issue handoff (#${scan.brokenUnkeyed[0]})`);
        }
      }
    }
    return root;
  }
  async getEntry(planKey: string): Promise<Entry | undefined> {
    const scan = await this.scanIndex();
    const item = await this.verifyIsolatedEntry(planKey, scan);
    if (!item) return;
    await this.assertPublished(item, item.issue);
    return item;
  }
  async get(planKey: string) { const item = await this.getEntry(planKey); return item ? local(item) : undefined; }
  private stackEnabled(): boolean { return this.config.stack_on_ready_merge !== false; }
  private isDepMerged(stage: string): boolean {
    return stage === 'stage:done' || (this.stackEnabled() && Boolean(this.config.post_merge_stage) && stage === this.config.post_merge_stage);
  }
  private isStackParent(entry: Entry | undefined): entry is Entry {
    return Boolean(entry && !entry.task.hotfix && entry.stage === 'stage:ready-merge' && entry.routing.work_branch && exact(sha, entry.routing.candidate_sha));
  }
  async assertMergeReady(snapshot: Entry, runId: string, mrIid: number, candidate: string, target: string) {
    const mr = await this.getMergeRequestStatus(mrIid, undefined, snapshot.routing.work_branch);
    if (mr.state !== 'opened' || mr.headSha !== candidate || mr.targetBranch !== target) {
      throw new Error('GitLab MR changed before merge. Recheck the current candidate and target');
    }
    const issue = await this.request<Issue>(issuePath(snapshot.id));
    const item = handoff(issue), owner = await this.deliveryOwner(snapshot.id);
    if (!item || item.id !== snapshot.id || item.stage !== 'stage:ready-merge' || issue.state !== 'opened' ||
        issue.labels.some(label => label.startsWith('claimed:')) || !isDeepStrictEqual(item.task, snapshot.task) ||
        !isDeepStrictEqual(item.approval, snapshot.approval) || !isDeepStrictEqual(item.routing, snapshot.routing) ||
        item.routing.mr_iid !== mrIid || item.routing.candidate_sha !== candidate || item.routing.passed_qa_sha !== candidate ||
        owner?.runId !== runId) {
      throw new Error('GitLab merge requires the original unclaimed, open stage:ready-merge issue, QA owner and candidate');
    }
    await this.assertPublished(item, issue);
    await this.checkMergePublication(item, owner);
    if (/^\s*\/[a-z]/imu.test(issue.description!)) throw new Error('Cannot safely preserve the GitLab issue text');
    managedSection(issue.description!, 'merge', '');
  }

  async checkMergePublication(item: Entry, owner: { runId: string; handoffTracked?: boolean }) {
    const record = await this.publicationRecord(owner.runId);
    if ((owner.handoffTracked && !record) || record?.pending ||
        (record && !isDeepStrictEqual(mergeBinding(position(item)), mergeBinding(record.current)))) publicationConflict();
  }

  async assertReady(planKey: string) {
    const scan = await this.scanIndex();
    await this.verifyIsolatedEntry(planKey, scan);
    const items = [...scan.entries.values()], byKey = scan.entries;
    const tasks = items.map(local);
    const allowed = (stage: string) => active.has(stage) || (Boolean(this.config.post_merge_stage) && stage === this.config.post_merge_stage);
    const stacked = this.stackEnabled();
    const depReady = stacked ? (dep: LocalTask) => {
      const entry = byKey.get(dep.task.plan_key);
      return this.isDepMerged(dep.stage) || this.isStackParent(entry);
    } : undefined;
    const item = ready(tasks, planKey, allowed, depReady);
    const matched = byKey.get(planKey)!;
    await this.assertPublished(item, matched.issue);
    let unmergedParents = 0;
    for (const dependency of item.task.depends_on) {
      const depEntry = byKey.get(dependency)!;
      await this.assertPublished(local(depEntry), depEntry.issue);
      if (stacked && !this.isDepMerged(depEntry.stage)) {
        await this.checkStackParent(depEntry);
        unmergedParents++;
      }
    }
    if (stacked && unmergedParents > 1) throw new Error(`Task ${planKey} cannot stack on multiple unmerged dependencies`);
    return item;
  }
  async resolveStackBase(planKey: string): Promise<{
    baseBranch: string; targetBranch: string; baseSha: string; parentPlanKey: string; parentMrIid?: number;
  } | undefined> {
    if (!this.stackEnabled()) return undefined;
    const scan = await this.scanIndex(), byKey = scan.entries;
    const entry = await this.verifyIsolatedEntry(planKey, scan);
    if (!entry) return undefined;
    const unmerged = entry.task.depends_on.map(dep => byKey.get(dep)).filter((d): d is Entry => Boolean(d && !this.isDepMerged(d.stage)));
    if (!unmerged.length) return undefined;
    if (unmerged.length > 1) throw new Error(`Task ${planKey} cannot stack on multiple unmerged dependencies`);
    const parent = unmerged[0]!, parentKey = parent.task.plan_key;
    if (!this.isStackParent(parent)) throw new Error(`Task ${planKey} is waiting on ${parentKey}`);
    await this.checkStackParent(parent);
    await this.assertPublished(local(parent), parent.issue);
    assertSafeBranchName(parent.routing.work_branch!);
    return {
      baseBranch: parent.routing.work_branch!, targetBranch: parent.routing.work_branch!,
      baseSha: parent.routing.candidate_sha!, parentPlanKey: parent.task.plan_key,
      ...(parent.routing.mr_iid ? { parentMrIid: parent.routing.mr_iid } : {}),
    };
  }
  async assertDependenciesMerged(planKey: string): Promise<string[]> {
    const branches: string[] = [];
    const scan = await this.scanIndex(), byKey = scan.entries;
    const entry = await this.verifyIsolatedEntry(planKey, scan);
    if (!entry) throw new Error(`Unknown task: ${planKey}`);
    for (const dep of entry.task.depends_on) {
      const depEntry = byKey.get(dep);
      if (!depEntry || !this.isDepMerged(depEntry.stage)) {
        throw new Error(`Upstream dependency ${dep} must be merged before ${planKey}`);
      }
      if (depEntry.routing.work_branch) branches.push(depEntry.routing.work_branch);
    }
    return branches;
  }

  private async verifyDeployment(jobId: number, expected: NonNullable<GitLabConfig['deployment_job']>, landed: string): Promise<string> {
    const job = await this.request<{
      id: number; status: string; name: string; ref: string; tag: boolean; commit?: { id?: string };
      pipeline?: { ref?: string; sha?: string }; environment?: { name?: string };
    }>(`jobs/${gitlabId(jobId)}`);
    const deployed = job?.commit?.id;
    if (job?.id !== jobId || job.status !== 'success' || job.name !== expected.name || job.ref !== expected.ref ||
        job.tag !== false || !exact(sha, deployed) || (job.environment && job.environment.name !== expected.environment) ||
        (job.pipeline && (job.pipeline.ref !== expected.ref || job.pipeline.sha !== deployed))) {
      throw new Error('GitLab deployment job does not match the configured successful branch job and commit');
    }
    if (deployed !== landed) {
      const base = await this.request<{ id?: string }>(`repository/merge_base?refs[]=${landed}&refs[]=${deployed}`);
      if (base?.id !== landed) throw new Error('GitLab deployment job commit does not include the landed MR commit');
    }
    return `- 已核对 GitLab 部署作业 ${jobId} 成功，作业提交 \`${deployed}\` 包含本单落地提交 \`${landed}\`。在线版本由验收人实测。`;
  }

  // The CLI has already proved each local repair journal and QA seal. The
  // environment gate belongs to the root landing, never the intermediate MR.
  async closeRepairIssue(item: Entry, root: Entry, chain: Entry[], evidenceFile: string | undefined, execute: boolean): Promise<boolean> {
    const last = chain.length - 1;
    if (last < 1 || !isDeepStrictEqual(item, chain[0]) || !isDeepStrictEqual(root, chain[last]) ||
        new Set(chain.map(entry => entry.id)).size !== chain.length) {
      throw new Error('Invalid GitLab repair closure chain');
    }
    const post = this.config.post_merge_stage, job = this.config.deployment_job;
    if (!post && (job || evidenceFile)) throw new Error('Repair environment evidence requires a configured post_merge_stage');
    const receipts: MergeReceipt[] = [];
    for (const [i, entry] of chain.entries()) {
      const closed = entry.stage === 'stage:done' && entry.issue.state === 'closed';
      if (entry.task.hotfix || (!closed && (i === last || entry.stage !== 'stage:repair-landed' || entry.issue.state !== 'opened'))) {
        throw new Error('Expected a closed stage:done root and landed or verified closed repairs');
      }
      const { mr_iid: mrIid, passed_qa_sha: tested, candidate_sha, base_sha: baseSha, target_branch } = entry.routing;
      const target = i === last ? this.config.target_branch ?? entry.routing.final_target_branch ?? target_branch
        : chain[i + 1]!.routing.work_branch;
      if (!mrIid || !tested || tested !== candidate_sha || !target || target !== target_branch) {
        throw new Error('Missing matching GitLab repair MR, QA candidate or target');
      }
      const mr = await this.getMergeRequestStatus(mrIid);
      if (mr.state !== 'merged' || mr.headSha !== tested || mr.targetBranch !== target) {
        throw new Error('The GitLab MR does not confirm the tested SHA on the intended repair chain');
      }
      receipts.push({ ...mr, mrIid, baseSha });
    }
    const landed = receipts[last]!;
    const sanitize = (text: string) => publicText(this.redact(text));
    const evidence = post ? await environmentEvidence(evidenceFile, post, item.task.plan_key, receipts[0]!.headSha, sanitize,
      job && { environment: job.environment, verify: id => this.verifyDeployment(id, job,
        landed.mergeSha ?? landed.squashSha ?? landed.headSha) }) : undefined;

    // Re-render each archived section verbatim. A free-form mention of the
    // version, a manual close, or another repair's record cannot attest it.
    const summary = (i: number, entry: Entry) => {
      const receipt = receipts[i]!;
      const body = entry.issue.description!.replace(/\r\n/g, '\n');
      const lines = body.split('\n');
      const proof = i && evidence ? relatedEvidence(evidence, entry.task.plan_key, receipt.headSha,
        lines[lines.indexOf('<!-- agent-workflow:merge:end -->') - 1], sanitize) : evidence;
      const link = i === last ? '' : '- 关联修复收尾（修复单至根单）' +
        chain.slice(i).map(node => 'Issue ' + gitlabId(node.id) + ' / MR !' + gitlabId(node.routing.mr_iid!)).join(' → ') +
        '，根单候选 ' + landed.headSha + '。\n';
      const expected = link + mergeSummary(receipt, true, 'stage:done', proof);
      if (entry.issue.state === 'closed') {
        // Without an environment stage, markDone can precede manual closure.
        if (managedSection(body, 'merge', expected) !== body && !(i === last && !post &&
            managedSection(body, 'merge', mergeSummary(receipt, false, 'stage:done')) === body)) {
          throw new Error('Cannot verify the managed GitLab merge record, repair chain or environment version');
        }
      } else if (body.includes('<!-- agent-workflow:merge:')) {
        throw new Error('Landed repair already has a conflicting GitLab merge record');
      }
      return expected;
    };
    for (let i = last; i > 0; --i) if (chain[i]!.issue.state === 'closed') summary(i, chain[i]!);
    const expected = summary(0, item);
    if (execute && chain.slice(1).some(parent => parent.issue.state !== 'closed')) {
      throw new Error('Close verified parent repairs first, starting from the accepted root');
    }
    if (item.issue.state === 'closed') return true;
    const description = managedSection(item.issue.description!, 'merge', expected);
    if (unsafeIssueText(expected) || hasQuickAction(description) || description.length > 1_000_000 || this.redact(description) !== description) {
      throw new Error('Cannot safely preserve the repair issue text');
    }
    if (!execute) return false;

    await this.#writeStage(item.id, 'stage:done', { claimHost: null, close: true }, {
      item, summary: expected, checkAncestors: async () => {
        for (const parent of chain.slice(1)) {
          const current = await this.readRepairIssue(parent.id, undefined, true);
          if (current.stage !== parent.stage || current.issue.state !== parent.issue.state ||
              current.issue.description !== parent.issue.description) {
            throw new Error('GitLab repair ancestor changed before closure');
          }
        }
      },
    });
    const saved = await this.readRepairIssue(item.id, undefined, true);
    if (saved.stage !== 'stage:done' || saved.issue.state !== 'closed' || summary(0, saved) !== expected) {
      throw new Error('GitLab repair closure could not be confirmed');
    }
    return true;
  }

  async closeMerged(planKey: string, evidenceFile?: string): Promise<void> {
    const item = await this.getEntry(planKey);
    if (item?.task.hotfix) throw new Error('Use hotfix status and the verified release handoff');
    if (!item || (item.stage !== 'stage:done' && item.stage !== this.config.post_merge_stage)) {
      throw new Error('Confirm the merged GitLab MR with approve --merge before closing the issue');
    }
    const post = this.config.post_merge_stage;
    if (item.stage === 'stage:done' && item.issue.state === 'closed') return;
    if (item.issue.state !== 'opened' || item.issue.labels.some(label => label.startsWith('claimed:'))) {
      throw new Error('GitLab closure requires an open and unclaimed issue');
    }
    const { mr_iid: mrIid, candidate_sha: candidate, passed_qa_sha: tested, base_sha: baseSha, target_branch } = item.routing;
    if (!mrIid || !tested || tested !== candidate) throw new Error('Missing GitLab MR or matching QA candidate for closure');
    // A project may close a verified handoff from another dispatcher. Where
    // this dispatcher has an owner, never close over an active or superseded run.
    const owner = await this.deliveryOwner(item.id);
    if (owner) {
      const state = await this.store.readState<DeliveryState>(owner.runId);
      if (!state || state.runId !== owner.runId || state.stage !== 'Done' || state.qa !== 'passed' ||
          state.candidateSha !== tested || state.passedQaSha !== tested || state.specRevision !== item.approval.specRevision ||
          (item.routing.request_id && ![state.runId, state.requestId, state.retryFromRequestId].includes(item.routing.request_id))) {
        throw new Error('GitLab closure conflicts with the current QA owner. Reconcile the merged run first');
      }
    }
    const mr = await this.getMergeRequestStatus(mrIid, undefined, item.routing.work_branch);
    const target = this.config.target_branch ?? item.routing.final_target_branch ?? target_branch;
    if (mr.state !== 'merged' || mr.headSha !== tested || !target || mr.targetBranch !== target) {
      throw new Error('The GitLab MR does not confirm the tested SHA on the intended target branch');
    }
    await this.assertDependenciesMerged(planKey);
    const merge = { ...mr, mrIid, baseSha };
    if (!post) return this.#writeStage(item.id, 'stage:done', { claimHost: null, close: true }, {
      item, summary: mergeSummary(merge, true, 'stage:done'),
    });
    if (item.stage !== 'stage:done') await this.assertReady(planKey);
    const job = this.config.deployment_job;
    const evidence = await environmentEvidence(evidenceFile, post, planKey, tested, text => publicText(this.redact(text)),
      job && { environment: job.environment, verify: id => this.verifyDeployment(id, job, mr.mergeSha ?? mr.squashSha ?? tested) });
    await this.#writeStage(item.id, 'stage:done', { claimHost: null, close: true }, {
      item, summary: mergeSummary(merge, true, 'stage:done', evidence),
    });
  }

  async markDone(planKey: string, options?: { close?: boolean; merge?: MergeReceipt }): Promise<void> {
    const merge = options?.merge;
    if (options?.close && (!merge || this.config.post_merge_stage)) return this.closeMerged(planKey);
    const item = await this.getEntry(planKey);
    if (!item) throw new Error(`Unknown task: ${planKey}`);
    if (item.task.hotfix) throw new Error('Production handoff must verify deployment and synchronization');
    const done = item.stage === 'stage:done';
    // A repeated merge confirmation must not overwrite an environment record or rewrite historical issues.
    if (done && (this.config.post_merge_stage || item.issue.state === 'closed')) return;
    if (merge && (item.issue.state !== 'opened' || item.issue.labels.some(label => label.startsWith('claimed:')) ||
        (!done && item.stage !== 'stage:ready-merge' && item.stage !== this.config.post_merge_stage))) {
      throw new Error('Recheck the GitLab issue stage, ownership and claim before confirming the merge');
    }
    if (!done) await this.assertReady(planKey);
    const stage = !done && !options?.close && this.config.post_merge_stage ? this.config.post_merge_stage : 'stage:done';
    const close = stage === 'stage:done' && Boolean(options?.close || this.config.close_issue_on_done || item.issue.state === 'closed');
    if (merge) {
      const { routing } = item;
      if (merge.state !== 'merged' || (routing.mr_iid && routing.mr_iid !== merge.mrIid) ||
          (routing.passed_qa_sha && (routing.passed_qa_sha !== merge.headSha || routing.candidate_sha !== merge.headSha))) {
        throw new Error('GitLab merge confirmation no longer matches the handoff');
      }
      const summary = mergeSummary(merge, close, stage);
      const patch = {
        mr_iid: merge.mrIid, candidate_sha: merge.headSha, passed_qa_sha: merge.headSha,
        ...(merge.baseSha ? { base_sha: merge.baseSha } : {}),
        ...(merge.targetBranch ? { target_branch: merge.targetBranch } : {}),
      };
      return this.#writeStage(item.id, stage, { claimHost: null, close }, { item, summary, patch });
    }
    await this.setStage(item.id, stage, { claimHost: null, close });
  }

  async nextBoardTask(options?: { role?: 'all' | 'dev' | 'qa'; host?: string; signal?: AbortSignal; preferHotfix?: boolean }): Promise<{
    id: string; stage: LocalTask['stage']; priority: string; task: TaskSpec; approval: DesignApproval;
    routing: GitLabRouting; webUrl?: string;
  } | undefined> {
    const scan = await this.scanIndex();
    const all = [...scan.entries.values()], byKey = scan.entries;
    const stageRank: Record<string, number> = { 'stage:rework': 0, 'stage:ready-test': 1, 'stage:ready-dev': 2 };
    const prioRank: Record<string, number> = { p0: 0, p1: 1, p2: 2, p3: 3 };
    const role = options?.role ?? 'all', hostTag = options?.host ?? defaultHostLabel(this.config.host_label);
    const getPriority = (entry: Entry) => entry.issue.labels.find(l => /^prio:p[0-3]$/.test(l))?.slice(5) ?? entry.task.priority ?? 'p2';
    const hasBrokenDependency = (entry: Entry) => {
      try {
        this.collectChain(entry.task.plan_key, scan);
        return false;
      } catch {
        return true;
      }
    };
    const candidates = all.filter(entry => {
      if (entry.issue.state === 'closed' || entry.issue.labels.some(l => l.startsWith('claimed:')) || !(entry.stage in stageRank)) return false;
      if ((role === 'qa' && entry.stage !== 'stage:ready-test') || (role === 'dev' && entry.stage !== 'stage:rework' && entry.stage !== 'stage:ready-dev')) return false;
      if (this.config.require_different_host && entry.stage === 'stage:ready-test' && entry.routing.last_dev_host === hostTag) return false;
      if (hasBrokenDependency(entry)) return false;
      const deps = entry.task.depends_on.map(dep => byKey.get(dep));
      if (!this.stackEnabled()) return deps.every(d => d?.stage === 'stage:done');
      let unmergedParents = 0;
      for (const dep of deps) {
        if (!dep) return false;
        if (this.isDepMerged(dep.stage)) continue;
        if (!this.isStackParent(dep)) return false;
        if (++unmergedParents > 1) return false;
      }
      return true;
    }).sort((a, b) => (options?.preferHotfix ? Number(!!b.task.hotfix) - Number(!!a.task.hotfix) : 0)
      || (stageRank[a.stage]! - stageRank[b.stage]!) || ((prioRank[getPriority(a)] ?? 2) - (prioRank[getPriority(b)] ?? 2)) || (Number(a.id) - Number(b.id)));
    for (const winner of candidates) {
      if (scan.brokenUnkeyed.length) {
        const chain = this.collectChain(winner.task.plan_key, scan);
        let verifiedAll = true;
        for (const node of chain) {
          if (!await this.hasLocalApproval(node)) { verifiedAll = false; break; }
        }
        if (!verifiedAll) continue;
      }
      if (winner.task.hotfix && !isDeepStrictEqual(await this.store.readState(this.key('approval', winner.id)),
        { approval: winner.approval, task: winner.task })) continue;
      if (this.policy?.priority_queue || winner.stage === 'stage:rework') {
        const owner = await this.deliveryOwner(winner.id);
        if (winner.stage === 'stage:rework' && await this.reservedForRework(owner)) continue;
        // Cancelling a paused run or explicitly placing a review on hold leaves the
        // old Issue and owner intact while allowing independent tasks to advance.
        if (owner) {
          const previous = await this.store.readState<{
            runId: string; stage: string; reviewPending?: { last?: { decision?: string } };
          }>(owner.runId);
          if (previous?.runId === owner.runId &&
              (previous.stage === 'Cancelled' || previous.reviewPending?.last?.decision === 'hold')) continue;
        }
      }
      const parent = winner.task.depends_on.map(dep => byKey.get(dep)).find(dep => this.isStackParent(dep));
      if (parent && await this.reservedForRework(await this.deliveryOwner(parent.id))) continue;
      await this.assertPublished(local(winner), winner.issue);
      return { id: winner.id, stage: winner.stage, priority: getPriority(winner), task: winner.task,
        approval: winner.approval, routing: winner.routing, webUrl: winner.issue.web_url };
    }
    return undefined;
  }

  private async preparePublication(approval: DesignApproval, tasks: readonly TaskSpec[]) {
    if (this.redact(approval.designRef) !== approval.designRef || this.redact(approval.specRevision) !== approval.specRevision ||
        tasks.some(task => {
          const json = JSON.stringify(task);
          return this.redact(json) !== json || json.includes(start) || json.includes(end) || json.includes(specPrefix);
        })) throw new Error('Sensitive issue handoff');
    await designGate(this.repo, 'HEAD', approval);
    validatePlan(approval, tasks);
    const scan = await this.scanIndex();
    if (scan.brokenUnkeyed.length) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenUnkeyed[0]})`);
    for (const task of tasks) {
      if (scan.brokenByKey.has(task.plan_key)) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenByKey.get(task.plan_key)})`);
      for (const dep of task.depends_on) {
        if (scan.brokenByKey.has(dep)) throw new Error(`Invalid GitLab issue handoff (#${scan.brokenByKey.get(dep)})`);
      }
    }
    const index = scan.entries;
    const graph = new Map<string, LocalTask>(index);
    const inputs = tasks.map(input => {
      const task = { ...input, spec_revision: approval.specRevision };
      if (task.hotfix && task.hotfix.production_branch !== this.policy?.hotfix?.production_branch) {
        throw new Error('Unregistered production branch for hotfix');
      }
      const previous = index.get(task.plan_key);
      if (previous && !isDeepStrictEqual(previous.task.hotfix, task.hotfix)) throw new Error('Cannot change a published production binding');
      const initStage = task.task_mode === 'test_only' ? 'stage:ready-test' : 'stage:ready-dev';
      graph.set(task.plan_key, { id: '', approval, task, stage: initStage });
      return task;
    });
    checkGraph(graph);
    return { index, inputs };
  }

  private async adoptionSource(iid: string): Promise<Issue> {
    const issue = await this.request<Issue>(issuePath(iid));
    const project = decodeURIComponent(String(this.config.project_id));
    if (gitlabId(issue.iid) !== iid ||
        (/^\d+$/.test(project) ? String(issue.project_id) !== project :
          issue.references?.full && issue.references.full.toLowerCase() !== (project + '#' + iid).toLowerCase())) {
      throw new Error('GitLab issue does not match the configured project and IID');
    }
    if (issue.state !== 'opened' || (issue.issue_type !== undefined && issue.issue_type !== 'issue') ||
        issue.assignee || issue.assignees?.length || issue.labels.some(label => label.startsWith('claimed:')) ||
        stages(issue).length !== 1 || !issue.title || !Number.isFinite(Date.parse(issue.updated_at)) ||
        [issue.title, ...issue.labels].some(value => value.includes(REDACTED))) {
      throw new Error('Expected an open, unclaimed GitLab backlog issue');
    }
    return issue;
  }

  // The preview is read-only. No trust in the issue author or remote handoff is needed or granted.
  async approveIssue(approval: DesignApproval, tasks: readonly TaskSpec[], options: {
    iid: string; digest?: string; environmentSummary?: string;
  }) {
    const iid = gitlabId(options.iid), { digest } = options;
    if (tasks.length !== 1) throw new Error('--issue requires exactly one approved task');
    if (digest !== undefined && !exact(/^[a-f0-9]{64}$/, digest)) throw new Error('Invalid --issue-digest');
    const inspect = async () => {
      const { index, inputs } = await this.preparePublication(approval, tasks);
      const task = inputs[0]!, previous = index.get(task.plan_key);
      if (previous && previous.id !== iid) throw new Error('GitLab plan_key is already bound to another issue');
      if ([...index.values()].some(entry => entry.id === iid && entry !== previous)) {
        throw new Error('GitLab issue is already bound to another plan_key');
      }
      const approvalKey = this.key('approval', iid), intentKey = this.key('adoption', iid);
      const approved = await this.store.readState(approvalKey);
      const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const content = (issue: Issue) => [this.scope, iid, issue.project_id, issue.id, issue.title,
        issue.description, [...issue.labels].sort(), task, approval];
      const revision = (issue: Issue) => hash([...content(issue), issue.updated_at, this.config.base_branch,
        this.config.target_branch, this.config.post_merge_stage, options.environmentSummary]);
      const stage = task.task_mode === 'test_only' ? 'stage:ready-test' : 'stage:ready-dev';
      let issue = await this.adoptionSource(iid);
      if (!previous && !handoff(issue)) {
        const original = issue.description ?? '';
        if (approved !== undefined || stages(issue)[0] !== 'stage:backlog' ||
            /^---(?:\r?\n|$)/.test(original) || /<!--\s*(?:workflow-handoff|agent-workflow:)/i.test(original) ||
            unsafeIssueText(original)) {
          throw new Error('Expected a plain stage:backlog issue without approval, commands or workflow markers');
        }
        const issue_digest = revision(issue);
        if (digest === undefined) return { issue: iid, project_id: this.config.project_id, issue_digest,
          title: issue.title, description: issue.description, labels: issue.labels, updated_at: issue.updated_at, plan_key: task.plan_key };
        if (digest !== issue_digest) throw new Error('The issue or approved task changed. Review --preview before retrying');
        const description = formatIssueDescription(task, approval, {}, this.config, options, '\n## 原始需求\n' + original);
        const planned = { ...issue, description, labels: [...issue.labels.filter(label => label !== 'stage:backlog'), stage] };
        const parsed = handoff(planned);
        if (!parsed?.adopted || !isDeepStrictEqual(parsed.task, task) || !isDeepStrictEqual(parsed.approval, approval) ||
            this.redact(description) !== description) {
          throw new Error('Unsafe or ambiguous GitLab adoption content');
        }
        // A lost PUT response can be reconciled locally without trusting a forged remote marker.
        await this.store.writeState(intentKey, { digest, expected: hash(content(planned)) });
        if (revision(await this.adoptionSource(iid)) !== digest) throw new Error('GitLab issue changed during approval');
        await this.request(issuePath(iid), { method: 'PUT', body: { description, add_labels: stage, remove_labels: 'stage:backlog' } });
        issue = await this.adoptionSource(iid);
      }
      const item = handoff(issue);
      if (!digest || !item?.adopted || item.stage !== stage || !isDeepStrictEqual(item.task, task) ||
          !isDeepStrictEqual(item.approval, approval) || (approved !== undefined && !isDeepStrictEqual(approved, { task, approval })) ||
          !isDeepStrictEqual(await this.store.readState(intentKey), { digest, expected: hash(content(issue)) })) {
        throw new Error('Conflicting GitLab issue binding or content. Check the original approval before retrying');
      }
      if (approved === undefined) await this.store.writeState(approvalKey, { task, approval });
      return local(item);
    };
    return digest === undefined ? inspect() : withLease(this.repo, 'gitlab-plan-sync', () =>
      withLease(this.repo, this.key('stage', iid), () => withLease(this.repo, this.key('issue', iid), inspect)));
  }

  async syncPlanByKey(approval: DesignApproval, tasks: readonly TaskSpec[], options?: { environmentSummary?: string }): Promise<LocalTask[]> {
    return withLease(this.repo, 'gitlab-plan-sync', async () => {
      const { index, inputs } = await this.preparePublication(approval, tasks);
      const result: LocalTask[] = [];
      for (const task of inputs) {
        const initStage: LocalTask['stage'] = task.task_mode === 'test_only' ? 'stage:ready-test' : 'stage:ready-dev';
        const previous = index.get(task.plan_key);
        if (previous && isDeepStrictEqual(previous.task, task) && isDeepStrictEqual(previous.approval, approval)) {
          if (previous.stage === 'stage:backlog') {
            await this.setStage(previous.id, initStage);
            previous.stage = initStage;
          }
          result.push(local(previous));
          continue;
        }
        const render = (text: string) => {
          const prior = previous && priorIssueText(previous, text);
          const history = prior?.history.replace(/<!-- agent-workflow:merge:(?:start|end) -->/g, '');
          return formatIssueDescription(task, approval, previous?.routing ?? {}, this.config, options, prior?.original, history);
        };
        const description = render(previous?.issue.description ?? '');
        if (previous?.adopted && !handoff({ ...previous.issue, description })?.adopted) throw new Error('Invalid adopted GitLab issue');
        const classify = !previous?.adopted && (this.config.auto_classify_labels === true || task.priority !== undefined || task.task_mode !== undefined);
        const typeLabel = task.task_mode === 'test_only' ? 'type:test-only' : task.depth === 'bug_fix' ? 'type:fix' : 'type:feat';
        const existingPrio = previous?.issue.labels.find(l => l.startsWith('prio:'));
        const prioLabel = task.priority ? `prio:${task.priority}` : existingPrio ?? 'prio:p2';
        const addList = [initStage, ...(classify ? [typeLabel, ...(existingPrio && !task.priority ? [] : [prioLabel])] : [])];
        const removeList = previous ? [
          ...stages(previous.issue).filter(label => label !== initStage),
          ...(classify ? previous.issue.labels.filter(l => l.startsWith('type:') && l !== typeLabel) : []),
          ...(classify && task.priority ? previous.issue.labels.filter(l => l.startsWith('prio:') && l !== prioLabel) : []),
        ] : [];
        const title = task.title ?? task.plan_key;
        const body = { ...(!previous?.adopted ? { title } : {}), description, add_labels: addList.join(','), remove_labels: removeList.join(',') };
        const saved = await this.request<Issue>(previous ? issuePath(previous.id) : 'issues', previous
          ? { method: 'PUT', body, [editDescription]: { snapshot: previous.issue, render } }
          : { method: 'POST', body: { title, description, labels: addList.join(',') } });
        result.push({ id: gitlabId(saved.iid), approval, task, stage: initStage });
      }
      for (const item of result) await this.store.writeState(this.key('approval', item.id), { task: item.task, approval });
      return result;
    });
  }

  // A new claim or a human stage change after preflight must survive a retry.
  private assertPublication(snapshot: Entry, current: Issue) {
    const item = handoff(current);
    if (!item || current.state !== 'opened' || stages(current).length !== 1 ||
        !isDeepStrictEqual(position(item), position(snapshot)) || !isDeepStrictEqual(item.task, snapshot.task)) {
      publicationConflict();
    }
  }

  async setStage(iid: string | number, stage: LocalTask['stage'], options?: StageOptions): Promise<void> {
    return this.#writeStage(iid, stage, options);
  }

  async #writeStage(
    iid: string | number, stage: LocalTask['stage'], options?: StageOptions,
    verified?: { item: Entry; summary: string; patch?: Partial<GitLabRouting>; checkAncestors?: () => Promise<void> },
  ): Promise<void> {
    if (!exact(/^stage:[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, stage)) throw new Error('Invalid GitLab stage label');
    const resolved = options instanceof AbortSignal ? { signal: options } : (options ?? {});
    if (this.config.post_merge_stage && (stage === 'stage:done' || resolved.close) && !verified) {
      throw new Error('Environment closure requires gitlab close --plan-key KEY --evidence FILE');
    }
    const path = issuePath(iid);
    await withLease(this.repo, this.key('stage', gitlabId(iid)), async () => {
      await verified?.checkAncestors?.();
      const current = await this.request<Issue>(path, { signal: resolved.signal });
      const labels = stages(current);
      const expected = resolved.expectedPublication ?? (resolved.publicationRun ? handoff(current) : undefined);
      if (resolved.publicationRun && !expected) publicationConflict();
      if (expected) {
        this.assertPublication(expected, current);
        await this.assertPublished(expected, current);
      }
      if (verified && (String(current.iid) !== verified.item.id || current.state !== 'opened' ||
          current.labels.some(label => label.startsWith('claimed:')) ||
          current.description !== verified.item.issue.description || current.state !== verified.item.issue.state ||
          labels.length !== 1 || labels[0] !== verified.item.stage)) {
        throw new Error('The GitLab issue changed during verification. Recheck before retrying closure');
      }
      if (stage !== 'stage:done' && labels.includes('stage:done') && !resolved.reopen) return;
      const claims = current.labels.filter(label => label.startsWith('claimed:'));
      const desiredClaim = resolved.claimHost ? `claimed:${resolved.claimHost}` : undefined;
      const addLabels = [...(labels.includes(stage) ? [] : [stage]), ...(desiredClaim && !claims.includes(desiredClaim) ? [desiredClaim] : [])];
      const removeLabels = [...labels.filter(label => label !== stage),
        ...(resolved.claimHost === null ? claims : desiredClaim ? claims.filter(label => label !== desiredClaim) : [])];
      const stateEvent = resolved.close && current.state !== 'closed' ? 'close'
        : resolved.reopen && current.state === 'closed' ? 'reopen' : undefined;
      const unchanged = !addLabels.length && !removeLabels.length && !stateEvent;
      const body: Record<string, string> = {};
      if (addLabels.length) body.add_labels = addLabels.join(',');
      if (removeLabels.length) body.remove_labels = removeLabels.join(',');
      if (stateEvent) body.state_event = stateEvent;
      // Keep the attestation, final label and close event together in one GitLab update.
      if (verified) {
        const render = (original: string) => managedSection(verified.patch
          ? this.renderRouting(verified.item, verified.patch, undefined, original) : original, 'merge', verified.summary);
        body.description = render(current.description!);
        if (unchanged && body.description === current.description) return;
        await this.request(path, { method: 'PUT', signal: resolved.signal, body, [editDescription]: { snapshot: current, render } });
      } else if (expected) {
        const projected = { ...expected, stage, issue: { ...expected.issue,
          labels: [...current.labels.filter(label => !removeLabels.includes(label)), ...addLabels] } };
        await this.writePublication(resolved.publicationRun, expected, projected, async () => unchanged ? current :
          this.request<Issue>(path, { method: 'PUT', signal: resolved.signal, body }));
      } else if (!unchanged) await this.request(path, { method: 'PUT', signal: resolved.signal, body });
    });
  }
  private renderRouting(item: Entry, patch: Partial<GitLabRouting>, passedAcceptanceIds?: readonly string[],
    original = item.issue.description!) {
    const merged: GitLabRouting = { ...item.routing, ...patch };
    const cleanedRouting = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
    let description: string;
    if (item.format === 'legacy') {
      const header = yaml.stringify(JSON.parse(JSON.stringify({ ...item.task, design_ref: item.approval.designRef, ...cleanedRouting })));
      if (this.redact(header) !== header || header.includes(start) || header.includes(end)) throw new Error('Sensitive issue handoff');
      description = `${start}\n${header}${end}${original.slice(original.indexOf(end) + end.length)}`;
    } else {
      const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(original);
      const fm = buildFrontmatterObject(item.task, item.approval, merged, this.config);
      if (item.adopted) fm.adopted = true;
      let tail = original.slice(fmMatch ? fmMatch[0].length : 0);
      if (item.format === 'web') {
        const origFm = fmMatch?.[1] ? yaml.parse(fmMatch[1], { schema: 'core', maxAliasCount: 0 }) as Record<string, unknown> : undefined;
        if (typeof origFm?.title === 'string' && item.task.title !== undefined) fm.title = item.task.title;
        if (typeof origFm?.description === 'string' && item.task.description !== undefined) fm.description = item.task.description;
        if (typeof origFm?.environment_note === 'string' && item.task.environment_note !== undefined) {
          fm.environment_note = item.task.environment_note;
        }
        if (Array.isArray(origFm?.acceptance) || (item.task.acceptance?.length && !parseWebAcceptance(tail).length)) {
          fm.acceptance = item.task.acceptance;
        }
      }
      const header = yaml.stringify(fm);
      if (this.redact(header) !== header || header.includes(start) || header.includes(end)) throw new Error('Sensitive issue handoff');
      if (passedAcceptanceIds !== undefined) {
        const history = tail.indexOf(historyHeading);
        const boundary = Math.min(history < 0 ? tail.length : history, item.adopted ? tail.indexOf(originalMarker) : tail.length);
        tail = updateManagedAcceptance(tail.slice(0, boundary), passedAcceptanceIds, item) + tail.slice(boundary);
      }
      description = `---\n${header}---\n${tail}`;
    }
    const check = handoff({ ...item.issue, description });
    if (!check || !isDeepStrictEqual(check.task, item.task) || !isDeepStrictEqual(check.approval, item.approval)) {
      throw new Error('Invalid GitLab issue handoff after routing update');
    }
    return description;
  }
  async updateHandoffRouting(
    iid: string | number, patch: Partial<GitLabRouting>,
    signalOrOptions?: AbortSignal | PublicationOptions & { passedAcceptanceIds?: readonly string[]; mergeSummary?: string; signal?: AbortSignal },
  ): Promise<Entry | undefined> {
    const resolved = signalOrOptions instanceof AbortSignal ? { signal: signalOrOptions } : (signalOrOptions ?? {});
    const issueKey = gitlabId(iid), path = issuePath(issueKey);
    return withLease(this.repo, this.key('issue', issueKey), async () => {
      const current = await this.request<Issue>(path, { signal: resolved.signal });
      const item = handoff(current);
      if (!item) throw new Error('GitLab issue handoff required');
      if (resolved.expectedPublication) this.assertPublication(resolved.expectedPublication, current);
      await this.assertPublished(item, current);
      const render = (original: string) => {
        const next = this.renderRouting(item, patch, resolved.passedAcceptanceIds, original);
        return resolved.mergeSummary ? managedSection(next, 'merge', resolved.mergeSummary) : next;
      };
      const description = render(current.description!);
      if (description !== current.description) {
        const projected = handoff({ ...current, description })!;
        const write = () => this.request<Issue>(path, { method: 'PUT', signal: resolved.signal, body: { description },
          [editDescription]: { snapshot: current, render } });
        if (resolved.expectedPublication || resolved.publicationRun) {
          return this.writePublication(resolved.publicationRun, item, projected, write);
        }
        return handoff(await write());
      }
      if (resolved.publicationRun) await this.checkPublication(resolved.publicationRun, item, await this.publicationRecord(resolved.publicationRun));
      return item;
    });
  }
  canonicalWorkBranch(issueIid: string | number, task: Pick<TaskSpec, 'plan_key' | 'depth' | 'hotfix'>): string {
    const prefix = task.hotfix ? 'hotfix' : task.depth === 'bug_fix' ? 'bugfix' : 'feature';
    return `${prefix}/${gitlabId(issueIid)}-${task.plan_key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task'}`;
  }
  webBaseUrl(): string | undefined {
    const project = decodeURIComponent(String(this.config.project_id));
    return /^\d+$/.test(project) ? undefined : `${new URL(this.config.api_base_url).origin}/${project}`;
  }

  assertMergeRoute(source: string, target: string, hotfix = false) {
    const production = this.policy?.hotfix?.production_branch;
    if (hotfix ? (!production || target !== production || !source.startsWith('hotfix/'))
        : production && [source, target].some(branch => branch === production || branch.startsWith('hotfix/'))) {
      throw new Error('Invalid production merge route');
    }
  }

  async boundCandidate(iid: number, source: string, target: string, expected: string, retry?: string) {
    const mr = await this.request<{ iid: number; state: string; source_branch: string; target_branch: string;
      description?: string | null; sha: string; source_project_id?: number; target_project_id?: number }>('merge_requests/' + gitlabId(iid));
    if (mr.iid !== iid || mr.state !== 'opened' || mr.source_branch !== source || mr.target_branch !== target ||
        mr.source_project_id !== mr.target_project_id || !exact(sha, mr.sha) || (mr.sha !== expected && mr.sha !== retry)) {
      throw new Error('The original development MR, target or candidate changed');
    }
    return mr;
  }

  async ensureMergeRequest(options: {
    issueIid: string | number; sourceBranch: string; targetBranch: string;
    title: string; description: string; removeSourceBranch?: boolean; signal?: AbortSignal;
    pinned?: { iid: number; sha: string; ordinary?: boolean }; hotfix?: boolean;
  }): Promise<{ iid: number; webUrl?: string }> {
    this.assertMergeRoute(options.sourceBranch, options.targetBranch, options.hotfix);
    assertSafeBranchName(options.sourceBranch);
    assertSafeBranchName(options.targetBranch);
    gitlabId(options.issueIid);
    if (/\bCloses\s+#/i.test(options.description)) throw new Error('MR description must use Refs #<id>, never Closes #<id>');
    const removeSource = options.removeSourceBranch ?? this.config.remove_source_branch ?? true;
    const title = publicText(this.redact(options.title)).replace(/[\r\n]+/gu, ' ').slice(0, 255);
    const generated = publicText(this.redact(options.description)).slice(0, 32_768);
    const query = `merge_requests?state=opened&source_branch=${encodeURIComponent(options.sourceBranch)}&target_branch=${encodeURIComponent(options.targetBranch)}`;
    const existing = options.pinned
      ? options.pinned.ordinary && !options.hotfix
        ? await this.boundCandidate(options.pinned.iid, options.sourceBranch, options.targetBranch, options.pinned.sha)
        : await this.checkReworkBranch(options.pinned.iid, options.sourceBranch, options.targetBranch, options.pinned.sha)
      : (await this.pages<{ iid: number; description?: string | null }>(query, options.signal))[0];
    if (options.hotfix && existing && !options.pinned) throw new Error('Existing hotfix MR requires its original binding');
    if (existing && existing.description === undefined) throw new Error('Missing GitLab MR description');
    const description = managedSection(existing?.description ?? '', 'delivery', generated);
    const saved = existing
      ? await this.request<{ iid: number; web_url?: string }>(`merge_requests/${gitlabId(existing.iid)}`, {
          method: 'PUT', signal: options.signal, body: { description, remove_source_branch: removeSource },
          [editDescription]: { snapshot: existing, render: original => managedSection(original, 'delivery', generated) },
        })
      : await this.request<{ iid: number; web_url?: string }>('merge_requests', {
          method: 'POST', signal: options.signal,
          body: { source_branch: options.sourceBranch, target_branch: options.targetBranch, title, description, remove_source_branch: removeSource },
        });
    if (!Number.isSafeInteger(saved?.iid) || saved.iid < 1 || (options.pinned && options.pinned.iid !== saved.iid)) {
      throw new Error('Invalid GitLab merge request response');
    }
    return { iid: saved.iid, webUrl: typeof saved.web_url === 'string' ? saved.web_url : undefined };
  }

  async bootstrapBoard(options?: { boardName?: string; signal?: AbortSignal }): Promise<{
    boardId: number; boardName: string; createdLabels: string[]; updatedLabels: string[]; addedLists: string[];
  }> {
    const postStage = this.config.post_merge_stage;
    const stagesOrder = [...stageLabelSpecs];
    if (postStage && !stagesOrder.some(spec => spec.name === postStage)) {
      const doneIdx = stagesOrder.findIndex(spec => spec.name === 'stage:done');
      stagesOrder.splice(doneIdx >= 0 ? doneIdx : stagesOrder.length, 0, {
        name: postStage, color: '#06B6D4', description: '已合入集成分支触发 CI/CD，待部署与验收',
      });
    }
    const hostTag = defaultHostLabel(this.config.host_label);
    const desiredLabels = [
      ...stagesOrder,
      ...extraLabelSpecs,
      ...(extraLabelSpecs.some(spec => spec.name === `claimed:${hostTag}`) ? [] : [{
        name: `claimed:${hostTag}`, color: '#0891B2', description: `当前由 ${hostTag} 认领锁定（交接或阻塞时移除）`,
      }]),
    ];
    const byName = new Map((await this.pages<Label>('labels', options?.signal)).map(label => [label.name, label]));
    const createdLabels: string[] = [], updatedLabels: string[] = [], addedLists: string[] = [];
    for (const spec of desiredLabels) {
      const prior = byName.get(spec.name);
      if (!prior) {
        byName.set(spec.name, await this.request<Label>('labels', { method: 'POST', signal: options?.signal, body: spec }));
        createdLabels.push(spec.name);
      } else if ((prior.color ?? '').toLowerCase() === '#6699cc' || !prior.description?.trim()) {
        byName.set(spec.name, await this.request<Label>(`labels/${gitlabId(prior.id)}`, {
          method: 'PUT', signal: options?.signal, body: { color: spec.color, description: spec.description },
        }));
        updatedLabels.push(spec.name);
      }
    }
    const boards = await this.pages<Board>('boards', options?.signal);
    let board = (options?.boardName ? boards.find(entry => entry.name === options.boardName) : undefined) ?? boards[0];
    if (!board) board = await this.request<Board>('boards', { method: 'POST', signal: options?.signal, body: { name: options?.boardName ?? '研发看板' } });
    else if (options?.boardName && board.name !== options.boardName) {
      const renamed = await this.request<Board>(`boards/${gitlabId(board.id)}`, { method: 'PUT', signal: options?.signal, body: { name: options.boardName } }).catch(() => undefined);
      if (renamed?.name) board.name = renamed.name;
    }
    const listed = new Set((board.lists ?? []).map(list => list.label?.name).filter((name): name is string => Boolean(name)));
    for (const spec of stagesOrder) {
      const label = byName.get(spec.name);
      if (listed.has(spec.name) || !label) continue;
      await this.request(`boards/${gitlabId(board.id)}/lists`, { method: 'POST', signal: options?.signal, body: { label_id: label.id } });
      listed.add(spec.name); addedLists.push(spec.name);
    }
    return { boardId: board.id, boardName: board.name, createdLabels, updatedLabels, addedLists };
  }

  async fetchTestNotes(iid: string | number, options: {
    project: string; candidateSha?: string; profile: string; requestId?: string; signal?: AbortSignal;
  }): Promise<TestNote[]> {
    const path = issuePath(iid), issue = gitlabId(iid);
    const item = handoff(await this.request<Issue>(path, { signal: options.signal }));
    if (!item || item.id !== issue) throw new Error('GitLab issue handoff required for dispatch');
    await this.assertPublished(item, item.issue);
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
    return (await this.pages<Note>(path + '/notes?sort=asc&order_by=created_at', options.signal, 20)).map(note => {
      const body = !note.system && Date.parse(note.created_at) >= since ? note.body : '';
      const profile = item.routing.profile ?? parseTestCommand(body)?.profile ?? options.profile;
      const request_id = item.routing.request_id ?? options.requestId ?? createHash('sha256')
        .update(JSON.stringify([options.project, issue, candidate_sha, item.approval.specRevision, profile])).digest('hex');
      return { note_id: gitlabId(note.id), actor: note.author?.username ?? '', body,
        request: { project: options.project, issue, request_id, candidate_sha, spec_revision: item.approval.specRevision, profile } };
    });
  }

  async postReply(iid: string | number, kind: string, body: string, signal?: AbortSignal, retryActor?: string, recheck?: () => Promise<void>): Promise<void> {
    if (!exact(/^[a-z][a-z_]{0,63}$/, kind)) throw new Error('Invalid GitLab reply kind');
    const text = body.replace(/^<!-- workflow-dispatcher:reply kind=[a-z_]+ -->\r?\n?/, '');
    const rendered = `<!-- workflow-dispatcher:reply kind=${kind} -->\n${publicText(this.redact(text))}`;
    if (retryActor) {
      const notes = await this.pages<Note>(issuePath(iid) + '/notes', signal, 20);
      const snapshot = rendered.split('\n').find(line => line.startsWith('- **交接快照**'));
      if (!snapshot) throw new Error('[AW_PUBLICATION] 缺少原 QA 交接快照。');
      const matching = notes.filter(n => !n.system && n.body.split(/\r?\n/).includes(snapshot));
      if (matching.length === 1 && matching[0]!.author?.username === retryActor &&
          matching[0]!.body.replaceAll('\r\n', '\n') === rendered) return;
      if (matching.length) throw new Error('[AW_PUBLICATION] 原 QA 评论的内容、作者或唯一性有变。');
    }
    await recheck?.();
    await this.request(issuePath(iid) + '/notes', { method: 'POST', signal, body: { body: rendered } });
  }

  async syncQaNote(binding: {
    issue: string; mrIid: number; workBranch?: string; candidateSha: string; runId: string; planKey: string;
    specRevision: string; stage: string; requestId?: string; recheck?: () => Promise<void>;
  }, summary: string): Promise<void> {
    const issue = gitlabId(binding.issue), path = 'merge_requests/' + gitlabId(binding.mrIid);
    const name = 'qa-issue-' + issue, marker = `<!-- agent-workflow:${name}:`;
    const author = await this.authenticatedUserId();
    const notes = await this.pages<Note & { author: { id: number } }>(path + '/notes', undefined, 20);
    const matches = notes.filter(n => !n.system && n.author?.id === Number(author) && n.body.includes(marker));
    const note = matches[0];
    // Never resubmit redacted human text or GitLab quick actions on edit.
    if (matches.length > 1 || (note && (!note.body.includes(marker + 'start -->') ||
        note.body.includes('[REDACTED]') || /^\s*\/[a-z]/imu.test(note.body)))) return;
    const body = managedSection(note?.body ?? '', name, summary);
    if (body === note?.body) return;
    const live = handoff(await this.request<Issue>(issuePath(issue)));
    if (!live || live.id !== issue || live.issue.state === 'closed' || live.stage !== binding.stage ||
        live.task.plan_key !== binding.planKey || live.approval.specRevision !== binding.specRevision ||
        live.routing.mr_iid !== binding.mrIid || live.routing.candidate_sha !== binding.candidateSha ||
        live.routing.work_branch !== binding.workBranch || live.routing.request_id !== binding.requestId ||
        live.issue.labels.some(label => label.startsWith('claimed:'))) return;
    const mr = await this.request<{ iid: number; state: string; source_branch?: string; sha?: string; diff_refs?: { head_sha?: string } }>(path);
    if (mr.iid !== binding.mrIid || mr.state !== 'opened' || (mr.sha ?? mr.diff_refs?.head_sha) !== binding.candidateSha ||
        (binding.workBranch && mr.source_branch !== binding.workBranch) ||
        (await this.deliveryOwner(issue))?.runId !== binding.runId) return;
    await binding.recheck?.();
    await this.request(path + '/notes' + (note ? '/' + gitlabId(note.id) : ''), {
      method: note ? 'PUT' : 'POST', body: { body },
    });
  }

  async retargetMergeRequest(iid: string | number, targetBranch: string, signal?: AbortSignal): Promise<void> {
    assertSafeBranchName(targetBranch);
    if (this.policy?.hotfix) {
      const live = await this.request<{ source_branch: string; target_branch: string }>('merge_requests/' + gitlabId(iid));
      this.assertMergeRoute(live.source_branch,live.target_branch);
      this.assertMergeRoute(live.source_branch,targetBranch);
    }
    await this.request(`merge_requests/${gitlabId(iid)}`, { method: 'PUT', signal, body: { target_branch: targetBranch } });
  }

  async mergeMergeRequest(iid: string | number, options: {
    expectedHeadSha: string; expectedTarget?: string; expectedSource?: string; removeSourceBranch?: boolean; signal?: AbortSignal;
  }): Promise<GitLabMergeStatus> {
    if (!exact(sha, options.expectedHeadSha)) throw new Error('Invalid GitLab merge request head SHA');
    if (this.config.auto_merge === false) throw new Error('Automated GitLab merge is disabled by project configuration');
    if (this.policy?.hotfix) {
      const live = await this.request<{ source_branch: string; target_branch: string }>('merge_requests/' + gitlabId(iid));
      if (!live.source_branch || !live.target_branch || live.source_branch.startsWith('hotfix/') ||
        live.target_branch.startsWith('hotfix/') || live.source_branch === this.policy.hotfix.production_branch ||
        live.target_branch === this.policy.hotfix.production_branch) throw new Error('Production merge must be approved externally');
    }
    if (options.expectedTarget) {
      const mr = await this.getMergeRequestStatus(iid, options.signal, options.expectedSource);
      if (mr.state !== 'opened' || mr.targetBranch !== options.expectedTarget || mr.headSha !== options.expectedHeadSha) {
        throw new Error('GitLab MR changed before merge. Recheck the current candidate and target');
      }
    }
    const removeSource = options.removeSourceBranch ?? this.config.remove_source_branch ?? true;
    await this.request(`merge_requests/${gitlabId(iid)}/merge`, {
      method: 'PUT', signal: options.signal, body: { sha: options.expectedHeadSha, should_remove_source_branch: removeSource },
    });
    return this.getMergeRequestStatus(iid, options.signal);
  }

  async getMergeRequestStatus(iid: string | number, signal?: AbortSignal, expectedSource?: string): Promise<GitLabMergeStatus> {
    const mr = await this.request<{ diff_refs?: { head_sha?: string }; sha?: string; state?: string; target_branch?: string;
      iid?: number; source_branch?: string; source_project_id?: number; target_project_id?: number;
      merge_commit_sha?: string; squash_commit_sha?: string }>(
      'merge_requests/' + gitlabId(iid), { signal });
    if ((mr.iid !== undefined && gitlabId(mr.iid) !== gitlabId(iid)) ||
        (expectedSource && (mr.source_branch !== expectedSource || mr.source_project_id !== mr.target_project_id))) {
      throw new Error('GitLab MR no longer matches its approved source branch or project');
    }
    // GitLab can populate diff_refs asynchronously after the current MR SHA changes.
    const head = mr.sha ?? mr.diff_refs?.head_sha;
    if (!exact(sha, head)) throw new Error('Invalid GitLab merge request head SHA');
    if (this.config.deployment_job && mr.state === 'merged' &&
        [mr.merge_commit_sha, mr.squash_commit_sha].some(value => value != null && !exact(sha, value))) {
      throw new Error('Invalid GitLab merge request landed SHA');
    }
    return {
      headSha: head, state: exact(/^[a-z][a-z0-9_-]{0,31}$/, mr.state) ? mr.state : 'unknown',
      ...(exact(sha, mr.merge_commit_sha) ? { mergeSha: mr.merge_commit_sha } : {}),
      ...(exact(sha, mr.squash_commit_sha) ? { squashSha: mr.squash_commit_sha } : {}),
      ...(typeof mr.target_branch === 'string' && mr.target_branch ? { targetBranch: mr.target_branch } : {}),
    };
  }

  async getMergeRequestHeadSha(iid: string | number, signal?: AbortSignal): Promise<string> {
    return (await this.getMergeRequestStatus(iid, signal)).headSha;
  }
}
