import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { environmentSecrets, redactText, runProcess } from '../adapters/process-tree.js';
import { optionError, runtimeAdvice, runtimeFailure, type RuntimeFailure } from '../adapters/options.js';
import type { TranscriptEntry } from '../adapters/interface.js';
import { isSafeId } from '../engine/lease.js';
import type { FileStateStore } from '../engine/store.js';
import type { DesignApproval } from '../engine/gates.js';
import type { TaskSpec } from './task-backend.js';
import { assertDescendant, currentBranch, git, headSha } from './git.js';

interface OrcaBridgeState {
  terminalCreated?: boolean; terminalTarget?: 'main' | 'child';
  taskBranch?: string; taskWorktreePath?: string; taskWorktreeId?: string; taskWorktreeOwned?: boolean;
  devSettings?: string; qaSettings?: string;
  devSessionId?: string; qaSessionId?: string; qaSessionCandidateSha?: string; lastFallbackReason?: string;
}
export interface OrcaBridgeOptions { repo: string; runId: string; planKey: string; store: FileStateStore; }
export interface OrcaDraft { baseSha: string; treeSha: string; draftSha: string; stage: 'develop' | 'fix'; }
export interface OrcaChatStageInput {
  stage: 'develop' | 'fix' | 'test'; runtimeKind: 'codex' | 'claude' | 'agy'; model: string;
  effort?: string; allowedTools?: readonly string[];
  task: TaskSpec; approval: DesignApproval; candidateSha: string; persistSession?: boolean;
  promptPayload: string; allowedPaths: readonly string[]; targetCwd: string; timeoutMs: number;
  signal?: AbortSignal; onTranscript?: (entry: TranscriptEntry) => void;
}
const cliEntry = fileURLToPath(new URL('../cli/index.js', import.meta.url));
const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const cleanText = (value: string, max = 200) =>
  redactText(value, environmentSecrets()).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max);
const isOrcaEnabled = () => process.env.AGENT_WORKFLOW_ORCA !== '0' && Boolean(
  process.env.AGENT_WORKFLOW_ORCA_MODE === 'bridge' || process.env.AGENT_WORKFLOW_ORCA_BIN || process.env.AGENT_WORKFLOW_ORCA === '1' ||
  process.env.ORCA_CLI_COMMAND || process.env.ORCA_AGENT_SESSION_ID);

function orcaBinary(): string {
  return process.env.AGENT_WORKFLOW_ORCA_BIN || process.env.ORCA_CLI_COMMAND || 'orca';
}

function tagPrefix(planKey: string, issueRef?: string, mrRef?: string): string {
  if (issueRef && mrRef) return `[GitLab Issue ${issueRef} · MR ${mrRef} · ${planKey}]`;
  if (issueRef) return `[GitLab Issue ${issueRef} · ${planKey}]`;
  if (mrRef) return `[GitLab MR ${mrRef} · ${planKey}]`;
  return `[${planKey}]`;
}

function canonicalFallbackBranch(planKey: string): string {
  const slug = planKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'task';
  return `workflow/${slug}`;
}

const hasGit = (path: string) => lstat(join(path, '.git')).then(() => true, () => false);
const canonicalPath = (path: unknown) => typeof path === 'string' && isAbsolute(path)
  ? realpath(path).catch(() => undefined) : Promise.resolve(undefined);

async function secondaryWorktrees(repo: string): Promise<ReadonlySet<string>> {
  const paths = new Set<string>();
  const [canonicalRepo, listing] = await Promise.all([
    realpath(repo).catch(() => undefined), git(repo, ['worktree', 'list', '--porcelain', '-z']).catch(() => ''),
  ]);
  if (!canonicalRepo || !listing.endsWith('\0\0')) return paths;
  const [main, ...secondary] = listing.split('\0\0').map(row => row.split('\0', 1)[0]);
  const canonicalMain = main?.startsWith('worktree ') ? await canonicalPath(main.slice(9)) : undefined;
  if (!canonicalMain) return paths;
  for (const row of secondary) {
    const path = row?.startsWith('worktree ') ? await canonicalPath(row.slice(9)) : undefined;
    if (path && path !== canonicalRepo && path !== canonicalMain && await hasGit(path)) paths.add(path);
  }
  return paths;
}

async function registeredSecondary(path: unknown, registered: ReadonlySet<string>): Promise<string | undefined> {
  const canonical = await canonicalPath(path);
  return canonical && registered.has(canonical) ? canonical : undefined;
}

const draftRef = (runId: string) => `refs/agent-workflow/drafts/${runId}`;
const stageDraft = (cwd: string) => git(cwd, ['add', '--all', '--', '.', ':(glob,exclude)**/.DS_Store']);

export async function clearOrcaDraft(repo: string, store: FileStateStore, runId: string): Promise<void> {
  await git(repo, ['update-ref', '-d', draftRef(runId)]).catch(() => undefined);
  await store.readArtifact(runId, 'orca-draft.json').then(raw => {
    if (raw !== undefined && raw !== '{}') return store.writeArtifact(runId, 'orca-draft.json', '{}');
  }).catch(() => undefined);
}

class OrcaRuntimeError extends Error {
  constructor(readonly failure: RuntimeFailure) { super(runtimeAdvice[failure]); }
}

async function callOrcaRaw(
  cwd: string, args: readonly string[], timeoutMs = 10_000, signal?: AbortSignal,
): Promise<{ exitCode: number | null; parsed?: Record<string, unknown> }> {
  try {
    const res = await runProcess({ binary: orcaBinary(), args, cwd, timeoutMs, signal, stdoutLimitBytes: 1_048_576 });
    let parsed: Record<string, unknown> | undefined;
    try { parsed = JSON.parse(res.stdout); } catch { /* A CLI error may only have stderr. */ }
    if (args[0] === 'agent' && ['launch', 'send', 'wait'].includes(args[1]!)) {
      const result = parsed?.result as { error?: unknown; outcome?: string } | undefined;
      const error = parsed?.error ?? result?.error;
      if (error || res.exitCode !== 0 || parsed?.ok === false || result?.outcome === 'failed') {
        const detail = parsed ? JSON.stringify(error ?? result?.outcome ?? '') : res.stdout;
        const failure = runtimeFailure(res.stderr + '\n' + detail);
        if (failure) throw new OrcaRuntimeError(failure);
      }
    }
    return { exitCode: res.exitCode, parsed: parsed?.ok === true ? parsed : undefined };
  } catch (error) {
    if (error instanceof OrcaRuntimeError) throw error;
    return { exitCode: null };
  }
}

const callOrca = async (cwd: string, args: readonly string[], timeoutMs = 10_000, signal?: AbortSignal) => {
  const res = await callOrcaRaw(cwd, args, timeoutMs, signal);
  return res.exitCode === 0 ? res.parsed : undefined;
};

function extractSessionId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/^(?:orca_session_id:|structured-agent-session-)/, '');
  return /^[A-Za-z0-9][A-Za-z0-9_-]{3,127}$/.test(trimmed) ? trimmed : undefined;
}

export function parseJsonOutput(raw: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false };
  try { return { ok: true, value: JSON.parse(trimmed) }; } catch { /* fall through to single fence */ }
  const blocks = [...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gu)];
  const block = blocks[0];
  const other = /^ {0,3}(?:`{3,}[^`\r\n]*|~{3,}[^\r\n]*)\r?$/mu;
  if (!block || blocks.length !== 1 || other.test(trimmed.slice(0, block.index)) ||
      other.test(trimmed.slice(block.index + block[0].length))) return { ok: false };
  try { return { ok: true, value: JSON.parse(block[1]!) }; } catch { return { ok: false }; }
}

function parseChatReply(stage: 'develop' | 'fix' | 'test', raw: string): boolean {
  const parsed = parseJsonOutput(raw);
  const body = parsed.ok && parsed.value && typeof parsed.value === 'object' ? parsed.value as Record<string, unknown> : undefined;
  return Boolean(body) && (stage === 'test'
    ? typeof body!.status === 'string' || Array.isArray(body!.supplement_commands)
    : body!.completed === true);
}

function formatChatPrompt(input: OrcaChatStageInput): string {
  const skillName = input.stage === 'develop' ? 'project-dev' : input.stage === 'fix' ? 'project-fix' : 'project-test';
  const roleLabel = input.stage === 'develop' ? '开发工程师（严格只写允许路径）'
    : input.stage === 'fix' ? '返修工程师（定位根因最小修复）' : '独立 QA 审核员（严格只读审计与验收）';
  const acceptance = input.task.acceptance ?? [];
  const acLines = input.promptPayload.includes(JSON.stringify(acceptance)) ? '' : acceptance.map(ac => `- ${ac.id}: ${ac.description}`).join('\n');
  const guardLine = `本会话由 agent-workflow 引擎显式单阶段调用（${skillName}），方案已获批准：严禁进入 project-orchestrator，严禁提问等待人工确认，严禁调用 agent-workflow CLI。`;
  const ruleLine = input.stage === 'test'
    ? '禁止修改任何文件。核验候选与回执、写入边界、行为和测试断言。用自然中文表达结论，优先说明风险、覆盖缺口与复测方法。按证据区分模拟、真实集成和部署实测。回复末尾仅输出唯一一个 ```json 代码块（按 required_result_shape 或允许的补测请求）。'
    : `只修改允许写入路径，禁止执行 git commit 或 git push。完成自测后在末尾输出唯一一个 \`\`\`json 代码块，包含 completed: true。可用 handoff 对象简述 summary（返修时含根因）、behavior（行为变化）、limitations（边界与未验证项）、retest（步骤与预期）。按证据区分模拟、真实集成和部署实测。仍兼容 handoff 字符串。勿写入原对话、凭据、本机路径或 GitLab 指令。`;
  return [
    `## [agent-workflow] ${input.task.plan_key} · ${roleLabel}`,
    `- **候选 SHA**：\`${input.candidateSha}\``,
    `- **允许写入**：${input.allowedPaths.join(', ') || '无（只读）'}`,
    ...(input.task.forbidden_paths?.length ? [`- **禁止修改**：${input.task.forbidden_paths.join(', ')}`] : []),
    ...(acLines ? ['### 验收条件', acLines] : []),
    '', guardLine, ruleLine, '', '```json', input.promptPayload, '```',
  ].join('\n');
}

export class OrcaBridge {
  readonly observesMainWorktree = process.env.AGENT_WORKFLOW_ORCA_MODE === 'bridge';
  private readonly enabled: boolean;
  private checked = false;
  private available = false;
  private started = false;
  private cached: OrcaBridgeState = {};
  constructor(private readonly options: OrcaBridgeOptions) { this.enabled = isOrcaEnabled(); }

  private async ensureAvailable(): Promise<boolean> {
    if (!this.enabled) return false;
    if (this.checked) return this.available;
    this.checked = true;
    const res = await callOrca(this.options.repo, ['worktree', 'show', '--worktree', `path:${this.options.repo}`, '--json']);
    this.available = Boolean(res);
    if (this.available) this.cached = await this.readState();
    return this.available;
  }

  private async readState(): Promise<OrcaBridgeState> {
    try {
      const raw = await this.options.store.readArtifact(this.options.runId, 'orca-bridge.json');
      const saved = raw ? JSON.parse(raw) : undefined;
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as OrcaBridgeState : {};
    }
    catch { return {}; }
  }
  private async writeState(patch: Partial<OrcaBridgeState>): Promise<OrcaBridgeState> {
    this.cached = { ...this.cached, ...patch };
    await this.options.store.writeArtifact(this.options.runId, 'orca-bridge.json', JSON.stringify(this.cached, null, 2)).catch(() => undefined);
    return this.cached;
  }
  private linkArgs(issueRef?: string, mrRef?: string, clearUnset = false): string[] {
    if (process.env.AGENT_WORKFLOW_ORCA_GITLAB_LINKS === '1') {
      return [...(issueRef ? ['--gitlab-issue', cleanText(issueRef, 512)] : []), ...(mrRef ? ['--gitlab-mr', cleanText(mrRef, 512)] : [])];
    }
    return clearUnset ? ['--gitlab-mr', 'null', '--gitlab-issue', 'null'] : [];
  }
  private commentArgs(comment: string, issueRef?: string, mrRef?: string, clearLinks = false): string[] {
    return ['--comment', cleanText(comment), ...this.linkArgs(issueRef, mrRef, clearLinks), '--json'];
  }
  private setWorktree(target: string, status: string, comment: string, extra: string[] = [], issueRef?: string, mrRef?: string, clearLinks = false) {
    const repo = this.options.repo;
    const args = this.observesMainWorktree ? ['--comment', cleanText(comment), '--json']
      : [...extra, ...this.commentArgs(comment, issueRef, mrRef, clearLinks)];
    return callOrca(repo, ['worktree', 'set', '--worktree', `path:${this.observesMainWorktree ? repo : target}`,
      '--workspace-status', status, ...args]);
  }
  private async activeTaskWorktree(): Promise<string | undefined> {
    const path = this.cached.taskWorktreePath;
    if (!path || this.observesMainWorktree) return undefined;
    return registeredSecondary(path, await secondaryWorktrees(this.options.repo));
  }
  private async affectedWorktrees() {
    const path = await this.activeTaskWorktree();
    return path ? [this.options.repo, path] : [this.options.repo];
  }

  async onRunStart(info: { devLabel: string; taskBranch?: string; baseSha: string; issueRef?: string; mrRef?: string }): Promise<void> {
    if (this.started || !(await this.ensureAvailable())) return;
    this.started = true;
    const { repo, runId, planKey } = this.options, saved = this.cached;
    const note = `${tagPrefix(planKey, info.issueRef, info.mrRef)} ${this.observesMainWorktree ? '运行中' : '开发中'} (${info.devLabel})`;
    if (!this.observesMainWorktree) await callOrca(repo, ['repo', 'set', '--repo', `path:${repo}`, '--external-worktree-visibility', 'show', '--json']);
    await this.setWorktree(repo, 'in-progress', note, [], info.issueRef, info.mrRef, true);
    const child = this.observesMainWorktree ? undefined : await this.ensureTerminalWorktree(info, note);
    const terminalTarget = child ? 'child' : 'main';
    const previousTarget = saved.terminalTarget ?? (saved.taskWorktreePath ? 'child' : 'main');
    if (!saved.terminalCreated || previousTarget !== terminalTarget) {
      const cmd = `${shQuote(process.execPath)} ${shQuote(cliEntry)} logs --project ${shQuote(repo)} --run ${shQuote(runId)} -f`;
      if (await callOrca(repo, ['terminal', 'create', '--worktree', `path:${child ?? repo}`,
        '--title', cleanText(`Workflow · ${planKey}`, 64), '--keep-open', '--command', cmd, '--json'])) {
        await this.writeState({ terminalCreated: true, terminalTarget });
      }
    }
  }

  private async ensureTerminalWorktree(
    info: { taskBranch?: string; baseSha: string; issueRef?: string; mrRef?: string }, note: string,
  ): Promise<string | undefined> {
    const { repo, planKey } = this.options, saved = this.cached;
    const registered = await secondaryWorktrees(repo);
    const active = await registeredSecondary(saved.taskWorktreePath, registered);
    if (active) return active;
    const taskBranch = typeof saved.taskBranch === 'string' ? saved.taskBranch : info.taskBranch ?? canonicalFallbackBranch(planKey);
    if (saved.taskWorktreePath) {
      await this.writeState({ taskWorktreePath: undefined, taskWorktreeId: undefined, taskWorktreeOwned: undefined });
    }
    if (registered.size) {
      const list = await callOrca(repo, ['worktree', 'list', '--repo', `path:${repo}`, '--json']);
      const rows = (list?.result as { worktrees?: { path?: string; branch?: string }[] } | undefined)?.worktrees ?? [];
      for (const row of rows) {
        if (row.branch !== `refs/heads/${taskBranch}` && row.branch !== taskBranch) continue;
        const path = await registeredSecondary(row.path, registered);
        if (path && await currentBranch(path).catch(() => undefined) === taskBranch) {
          await this.writeState({ taskBranch, taskWorktreePath: path, taskWorktreeOwned: false });
          return path;
        }
      }
    }
    if (await currentBranch(repo).catch(() => undefined) === taskBranch) return undefined;
    const displayName = cleanText(taskBranch.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, ''), 48) || 'task';
    const created = await callOrca(repo, ['worktree', 'create', '--repo', `path:${repo}`, '--parent-worktree', `path:${repo}`,
      '--name', displayName, '--branch', taskBranch, '--base-branch', info.baseSha, '--setup', 'skip',
      ...this.commentArgs(note, info.issueRef, info.mrRef)], 20_000);
    const wt = (created?.result as { worktree?: { id?: string; path?: string } } | undefined)?.worktree;
    const path = wt?.path ? await registeredSecondary(wt.path, await secondaryWorktrees(repo)) : undefined;
    if (path && await currentBranch(path).catch(() => undefined) === taskBranch) {
      await this.writeState({ taskBranch, taskWorktreePath: path, taskWorktreeOwned: !registered.has(path),
        taskWorktreeId: typeof wt?.id === 'string' ? wt.id : undefined });
      return path;
    }
    return undefined;
  }
  async syncWorktreeHead(candidateSha: string): Promise<void> {
    const wt = await this.activeTaskWorktree(), branch = this.cached.taskBranch;
    if (!wt || !branch) return;
    await git(wt, ['checkout', '-f', '-B', branch, candidateSha]).then(() => git(wt, ['clean', '-fd'])).catch(() => undefined);
  }
  async onWorktreeActive(cwd: string, role: 'dev' | 'fix' | 'qa', modelLabel: string, issueRef?: string, mrRef?: string): Promise<void> {
    if (!(await this.ensureAvailable())) return;
    const label = role === 'qa' ? '独立 QA' : role === 'fix' ? '自动返修' : '隔离开发';
    const repo = this.options.repo;
    const worktree = await this.activeTaskWorktree() ?? (cwd !== repo && !this.observesMainWorktree
      ? await registeredSecondary(cwd, await secondaryWorktrees(repo)) : undefined);
    await this.setWorktree(worktree ?? cwd, role === 'qa' ? 'in-review' : 'in-progress',
      `${tagPrefix(this.options.planKey, issueRef, mrRef)} ${label} (${modelLabel})`,
      worktree ? ['--display-name', cleanText(this.cached.taskBranch ?? `${role} · ${this.options.planKey}`, 80)] : [], issueRef, mrRef);
  }
  async onHandoffReady(info: { workBranch?: string; shortSha: string; qaLabel: string; issueRef?: string; mrRef?: string }): Promise<void> {
    if (!(await this.ensureAvailable())) return;
    const msg = `${tagPrefix(this.options.planKey, info.issueRef, info.mrRef)} ${info.workBranch ? `已推送 ${info.workBranch}` : '已提交候选'} (${info.shortSha}) · QA (${info.qaLabel}) 验收中`;
    for (const target of await this.affectedWorktrees()) await this.setWorktree(target, 'in-review', msg, [], info.issueRef, info.mrRef);
  }

  async tryRunStageInOrcaChat(input: OrcaChatStageInput): Promise<{ fileOut?: string; sessionId?: string; timedOut?: boolean; quotaExceeded?: boolean; runtimeFailure?: RuntimeFailure } | undefined> {
    if (this.observesMainWorktree) return undefined;
    // Stock Orca chat has no tool allowlist. Only a trusted wrapper can opt in to this contract.
    if (input.stage === 'test' && (process.env.AGENT_WORKFLOW_ORCA_QA_STRICT !== '0' ||
        !process.env.AGENT_WORKFLOW_ORCA_BIN || !input.allowedTools || input.persistSession ||
        input.allowedTools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool)))) return undefined;
    const issue = optionError({ kind: input.runtimeKind }, input.effort, input.allowedTools, input.model);
    if (issue) throw new Error(issue);
    if (!(await this.ensureAvailable())) return undefined;
    const wt = await this.activeTaskWorktree();
    if (!wt) return undefined;

    const agentId = input.runtimeKind === 'agy' ? 'antigravity' : input.runtimeKind;
    const saved = await this.readState();
    const isGitWt = await hasGit(wt);
    const rollbackWt = async () => { if (isGitWt) await this.syncWorktreeHead(input.candidateSha); };
    const { repo, store, runId } = this.options;
    let syncedDraft = false;
    const cleanTarget = async () => {
      await git(input.targetCwd, ['reset', '--hard', input.candidateSha]);
      await git(input.targetCwd, ['clean', '-fd']);
    };
    const foldCommits = async () => {
      const sha = await headSha(wt);
      if (sha === input.candidateSha) return;
      await assertDescendant(wt, input.candidateSha, sha);
      await git(wt, ['reset', '--soft', input.candidateSha]);
    };
    const preserveDraft = async () => {
      const stage = input.stage;
      if (!isGitWt || stage === 'test') return;
      await foldCommits();
      // Rebuild the index from the worktree so even a force-staged .DS_Store stays out.
      await git(wt, ['reset']);
      await stageDraft(wt);
      const treeSha = (await git(wt, ['write-tree'])).trim();
      // A resumed turn can delete every incoming draft change. Seal that tree too.
      if (!syncedDraft && treeSha === (await git(wt, ['rev-parse', 'HEAD^{tree}'])).trim()) return;
      const draftSha = (await git(wt, ['-c', 'user.name=Agent Workflow', '-c', 'user.email=workflow@local.invalid',
        '-c', 'commit.gpgSign=false', 'commit-tree', treeSha, '-p', input.candidateSha, '-m', `Orca ${stage} draft`])).trim();
      const draft: OrcaDraft = { baseSha: input.candidateSha, treeSha, draftSha, stage };
      await git(repo, ['update-ref', draftRef(runId), draftSha]);
      await store.writeArtifact(runId, 'orca-draft.json', JSON.stringify(draft));
      input.onTranscript?.({ type: 'workflow', text: `[orca-chat] preserved draft snapshot ${draftSha.slice(0, 8)}` });
      if (syncedDraft) await cleanTarget();
    };
    const clearSession = input.stage === 'test'
      ? { qaSessionId: undefined, qaSessionCandidateSha: undefined }
      : { devSessionId: undefined, devSettings: undefined };

    if (isGitWt && this.cached.taskBranch) {
      await git(wt, ['checkout', '-f', '-B', this.cached.taskBranch, input.candidateSha]);
      await git(wt, ['clean', '-fd']);
    }
    try {
      if (isGitWt && input.stage !== 'test' && await git(input.targetCwd, ['status', '--porcelain', '-z'])) {
        await git(input.targetCwd, ['reset']);
        try {
          await stageDraft(input.targetCwd);
          const treeSha = (await git(input.targetCwd, ['write-tree'])).trim();
          await git(wt, ['read-tree', '--reset', '-u', treeSha]);
          syncedDraft = true;
          await git(wt, ['reset']);
        } finally {
          await git(input.targetCwd, ['reset']);
        }
      }
      const settings = JSON.stringify([input.runtimeKind, input.model, input.effort, input.allowedTools]);
      const sameDev = saved.devSettings === settings || (!saved.devSettings && !input.effort && !input.allowedTools);
      let sessionId = input.stage === 'fix' && input.persistSession && sameDev ? saved.devSessionId
        : input.stage === 'test' && saved.qaSessionCandidateSha === input.candidateSha &&
          saved.qaSettings === settings ? saved.qaSessionId : undefined;
      let priorKeys: string[] = [];
      if (sessionId) {
        const checkShow = await callOrca(wt, ['agent', 'show', `orca_session_id:${sessionId}`, '--json'], 10_000, input.signal);
        if (!checkShow) sessionId = undefined;
        else {
          const priorRead = await callOrca(wt, ['agent', 'read', `orca_session_id:${sessionId}`, '--limit', '100', '--json'], 10_000, input.signal);
          priorKeys = ((priorRead?.result as { entries?: unknown[] } | undefined)?.entries ?? []).map(e => JSON.stringify(e));
        }
      }
      if (!sessionId) {
        const beforeList = await callOrca(wt, ['agent', 'list', '--worktree', `path:${wt}`, '--json'], 10_000, input.signal);
        const beforeIds = new Set(
          ((beforeList?.result as { agents?: { orcaSessionId?: string }[] } | undefined)?.agents ?? [])
            .map(a => a.orcaSessionId).filter((v): v is string => Boolean(v)),
        );
        const launch = await callOrca(wt, [
          'agent', 'launch', '--agent', agentId, '--model', input.model,
          ...(input.effort ? ['--effort', input.effort] : []),
          ...(input.stage === 'test' ? ['--tools', input.allowedTools!.join(',')] : []),
          '--worktree', `path:${wt}`, '--surface', 'chat', '--json',
        ], 25_000, input.signal);
        if (!launch && input.effort) throw new OrcaRuntimeError('model');
        if (!launch && input.stage === 'test') throw new Error('Orca launch options not accepted');
        type LaunchOutcome = { kind?: string; sessionId?: string; orcaSessionId?: string; handle?: string };
        const resultObj = (launch?.result ?? {}) as {
          orcaSessionId?: string; sessionId?: string; outcome?: LaunchOutcome; launch?: { outcome?: LaunchOutcome };
        };
        const outcomeObj = resultObj.outcome ?? resultObj.launch?.outcome;
        if (outcomeObj?.kind && outcomeObj.kind !== 'structured') {
          throw new Error(`Orca launched ${outcomeObj.kind} instead of chat`);
        }
        sessionId = extractSessionId(resultObj.orcaSessionId) ?? extractSessionId(resultObj.sessionId) ??
          extractSessionId(outcomeObj?.sessionId) ?? extractSessionId(outcomeObj?.orcaSessionId) ??
          extractSessionId(outcomeObj?.handle);
        if (!sessionId) {
          const afterList = await callOrca(wt, ['agent', 'list', '--worktree', `path:${wt}`, '--json'], 10_000, input.signal);
          const created = ((afterList?.result as { agents?: { orcaSessionId?: string; kind?: string; agent?: string }[] } | undefined)?.agents ?? [])
            .find(a => a.kind === 'chat' && a.agent === agentId && a.orcaSessionId && !beforeIds.has(a.orcaSessionId));
          sessionId = created?.orcaSessionId;
        }
        if (!sessionId) throw new Error('Unable to resolve launched Orca chat session ID');
        await this.writeState(input.stage === 'test'
          ? { qaSessionId: sessionId, qaSessionCandidateSha: input.candidateSha, qaSettings: settings }
          : { devSessionId: sessionId, devSettings: settings });
      }

      input.onTranscript?.({ type: 'session', sessionId: `orca:${sessionId}` });
      const formatted = formatChatPrompt(input);
      const sendRes = await callOrca(wt, [
        'agent', 'send', '--id', `orca_session_id:${sessionId}`, '--text', formatted, '--json',
      ], 15_000, input.signal);
      const sendObj = (sendRes?.result ?? {}) as {
        requestId?: string; request_id?: string; id?: string;
        receipt?: { requestId?: string }; mutation?: { requestId?: string };
      };
      const requestId = sendObj.requestId ?? sendObj.request_id ?? sendObj.id ??
        sendObj.receipt?.requestId ?? sendObj.mutation?.requestId;
      if (!requestId || typeof requestId !== 'string') throw new Error('Orca agent send did not return requestId');

      const totalMs = Math.max(1_000, input.timeoutMs);
      const deadline = Date.now() + totalMs;
      const maxWaitAttempts = Math.max(10, Math.ceil(totalMs / 600_000) + 10);
      let waitRes: { exitCode: number | null; parsed?: Record<string, unknown> } = { exitCode: null };
      let timedOut = false;
      for (let attempt = 0; attempt < maxWaitAttempts; attempt++) {
        if (input.signal?.aborted) throw new Error('Orca agent turn aborted');
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) { timedOut = true; break; }
        const waitSecs = Math.min(600, Math.max(1, Math.ceil(remainingMs / 1000)));
        waitRes = await callOrcaRaw(wt, ['agent', 'wait', requestId, '--timeout', String(waitSecs), '--json'],
          (waitSecs + 15) * 1000, input.signal);
        const waitState = (waitRes.parsed?.result as { state?: string } | undefined)?.state;
        const chunkTimedOut = waitRes.exitCode === 2 || waitState === 'timed_out';
        if (chunkTimedOut) {
          if (Date.now() < deadline && !input.signal?.aborted && attempt + 1 < maxWaitAttempts) continue;
          timedOut = true;
          break;
        }
        break;
      }
      if (timedOut) {
        await preserveDraft().catch(() => undefined);
        await rollbackWt();
        await this.writeState({
          lastFallbackReason: 'Orca agent turn timed out',
          ...clearSession,
        });
        input.onTranscript?.({ type: 'workflow', text: '[orca-chat] stage timeout reached; pausing without headless fallback' });
        return { timedOut: true, sessionId: `orca:${sessionId}` };
      }
      const outcome = (waitRes.parsed?.result as { outcome?: string } | undefined)?.outcome;
      if (waitRes.exitCode !== 0 || !waitRes.parsed || (outcome && outcome !== 'success')) {
        throw new Error('Orca agent turn did not finish cleanly');
      }

      const readRes = await callOrca(wt, [
        'agent', 'read', `orca_session_id:${sessionId}`, '--limit', '100', '--json',
      ], 15_000, input.signal);
      const allEntries = (readRes?.result as { entries?: { kind?: string; name?: string; role?: string; text?: string }[] } | undefined)?.entries ?? [];
      const allKeys = priorKeys.length ? allEntries.map(e => JSON.stringify(e)) : [];
      let overlap = 0;
      for (let k = Math.min(priorKeys.length, allKeys.length); k > 0; k--) {
        if (priorKeys.slice(-k).every((v, i) => v === allKeys[i])) { overlap = k; break; }
      }
      const entries = allEntries.slice(overlap);
      for (const entry of entries) {
        if (entry.kind === 'tool' && entry.name) input.onTranscript?.({ type: 'tool', text: entry.name });
        else if (entry.kind === 'message' && entry.role === 'assistant' && entry.text) {
          input.onTranscript?.({ type: 'assistant', text: entry.text });
        }
      }
      const reply = [...entries].reverse().find(e => e.kind === 'message' && e.role === 'assistant' && e.text?.trim())?.text;
      if (!reply || !parseChatReply(input.stage, reply)) {
        throw new Error('Orca chat did not return expected structured JSON output');
      }

      if (isGitWt) {
        if (input.stage === 'test') {
          if (await headSha(wt) !== input.candidateSha || (await git(wt, ['status', '--porcelain', '-z'])) !== '') {
            throw new Error('Independent QA modified workspace files');
          }
        } else {
          await foldCommits();
          await git(wt, ['reset']);
          await stageDraft(wt);
          const treeSha = (await git(wt, ['write-tree'])).trim();
          await cleanTarget();
          await git(input.targetCwd, ['read-tree', '--reset', '-u', treeSha]);
        }
      }
      input.onTranscript?.({ type: 'result', text: 'orca_chat_completed' });
      return { fileOut: reply, sessionId: `orca:${sessionId}` };
    } catch (error) {
      const reason = cleanText(error instanceof Error ? error.message : String(error), 120);
      await preserveDraft().catch(() => undefined);
      await rollbackWt();
      await this.writeState({
        lastFallbackReason: reason,
        ...clearSession,
      });
      if (error instanceof OrcaRuntimeError) return { runtimeFailure: error.failure, quotaExceeded: error.failure === 'quota' };
      input.onTranscript?.({ type: 'workflow', text: `[orca-chat] fallback to headless sandbox (${reason})` });
      return undefined;
    }
  }

  async onRunSettled(info: {
    stage: string; qa?: string; devLabel?: string; qaLabel?: string;
    candidateSha: string; issueRef?: string; mrRef?: string; changedFiles?: readonly string[];
  }): Promise<void> {
    if (info.stage === 'Done' || info.stage === 'Cancelled') {
      const { repo, store, runId } = this.options;
      await clearOrcaDraft(repo, store, runId);
    }
    const available = await this.ensureAvailable();
    if (info.stage === 'Paused') {
      if (!available) this.cached = await this.readState();
      if (this.cached.devSessionId !== undefined || this.cached.devSettings !== undefined ||
          this.cached.qaSessionId !== undefined || this.cached.qaSessionCandidateSha !== undefined) {
        await this.writeState({
          devSessionId: undefined, devSettings: undefined, qaSessionId: undefined, qaSessionCandidateSha: undefined,
        });
      }
    }
    if (!available) return;
    const { repo, planKey } = this.options;
    const status = info.stage === 'AwaitingMerge' ? 'in-review' : info.stage === 'Done' ? 'completed' : 'in-progress';
    const prefix = tagPrefix(planKey, info.issueRef, info.mrRef);
    const summary = info.stage === 'AwaitingMerge'
      ? `${prefix} QA 通过 (${info.devLabel ?? 'dev'} → ${info.qaLabel ?? 'qa'}) · 待确认合并 (${info.candidateSha.slice(0, 8)})`
      : `${prefix} 停在 ${info.stage}${info.qa ? ` (${info.qa})` : ''}`;

    await this.syncWorktreeHead(info.candidateSha);
    for (const target of await this.affectedWorktrees()) await this.setWorktree(target, status, summary, ['--unread'], info.issueRef, info.mrRef);
    if (info.stage !== 'AwaitingMerge') return;
    const child = await this.activeTaskWorktree();
    if (!child) return;
    for (const file of (info.changedFiles ?? []).slice(0, 8)) {
      await callOrca(repo, ['file', 'open', file, '--worktree', `path:${child}`, '--json']);
    }
  }
}

async function inheritedTaskWorktree(store: FileStateStore, runId: string, preferredPath?: string): Promise<string | undefined> {
  const visited = new Set([runId]);
  for (;;) {
    const state = await store.readState<{ reverifyFromRunId?: unknown }>(runId);
    const raw = state?.reverifyFromRunId == null ? await store.readArtifact(runId, 'local-recipe.json') : undefined;
    const recipe = raw ? JSON.parse(raw) as { recipe?: { reworkOrigin?: unknown } } : undefined;
    const parent = state?.reverifyFromRunId ?? recipe?.recipe?.reworkOrigin;
    if (typeof parent !== 'string' || !isSafeId(parent) || visited.has(parent)) return;
    visited.add(parent);
    const bridge = await store.readArtifact(parent, 'orca-bridge.json');
    const saved = bridge ? JSON.parse(bridge) as OrcaBridgeState : undefined;
    const path = saved?.taskWorktreePath;
    if (saved?.taskWorktreeOwned === true && typeof path === 'string' && path.length > 0) {
      return preferredPath === undefined || preferredPath === path ? path : undefined;
    }
    runId = parent;
  }
}

export async function finalizeOrcaRun(
  repo: string, store: FileStateStore, runId: string, planKey: string, finalStatus: 'completed' | 'todo',
): Promise<void> {
  await clearOrcaDraft(repo, store, runId);
  if (!isOrcaEnabled()) return;
  const check = await callOrca(repo, ['worktree', 'show', '--worktree', `path:${repo}`, '--json']);
  if (!check) return;
  try {
    if (process.env.AGENT_WORKFLOW_ORCA_MODE !== 'bridge') {
      const raw = await store.readArtifact(runId, 'orca-bridge.json');
      const saved = raw ? JSON.parse(raw) as OrcaBridgeState : undefined;
      let path = saved?.taskWorktreePath;
      if (saved?.taskWorktreeOwned !== true) {
        path = finalStatus === 'completed' ? await inheritedTaskWorktree(store, runId, path) : undefined;
      }
      if (path) {
        const child = await registeredSecondary(path, await secondaryWorktrees(repo));
        if (child) await callOrca(repo, ['worktree', 'rm', '--worktree', `path:${child}`, '--force', '--delete-branch', '--json']);
      }
    }
  } catch { /* Non-fatal UI cleanup */ }
  const note = finalStatus === 'completed' ? `[${planKey}] 已合并收尾` : `[${planKey}] 已取消运行`;
  await callOrca(repo, ['worktree', 'set', '--worktree', `path:${repo}`, '--workspace-status', finalStatus, '--comment', cleanText(note), '--json']);
}
