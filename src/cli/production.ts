import { randomUUID } from 'node:crypto';
import type { FileStateStore } from '../engine/store.js';
import { isDeepStrictEqual } from 'node:util';
import type { AgentConfig } from '../config/loader.js';
import { designGate } from '../engine/gates.js';
import { assertDispatcherHost } from '../engine/lease.js';
import { developmentSnapshot, type DeliveryContext } from '../engine/runner-delivery.js';
import { assertDescendant, gitNetwork, isSha } from '../integrations/git.js';
import { GitLabTaskBackend, type GitLabRouting } from '../integrations/gitlab.js';
import type { DesignApproval, TaskSpec } from '../integrations/task-backend.js';
import type { DeliveryRecipe } from './workflows.js';

function requirePin(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('[AW_HOTFIX] ' + message);
}

export function checkProductionTargets(config: AgentConfig, dev?: string, qa?: string) {
  requirePin(!config.gitlab?.require_different_host,
    '当前热修交接不支持 require_different_host，请保留隔离要求并由发布负责人处理。');
  for (const name of [dev ?? config.default_profile, qa ?? config.default_profile]) {
    const profile = config.profiles[name];
    const target = profile && config.execution_targets[profile.execution_target];
    requirePin(target && (target.kind !== 'gitlab-ci' || (target.expected_ref_sha && isSha(target.expected_ref_sha))),
      'Production fixes require a pinned GitLab CI verifier (expected_ref_sha) for ' + name);
  }
}

export async function checkProduction(repo: string, config: AgentConfig, api: GitLabTaskBackend,
  pin: NonNullable<TaskSpec['hotfix']>, approval: DesignApproval) {
  const policy = config.delivery_policy?.hotfix;
  requirePin(policy && pin.production_branch === policy.production_branch && isSha(pin.deployed_sha),
    '需要项目登记的生产分支和完整的线上版本。');
  assertDispatcherHost(config.dispatcher_host);
  const actor = await api.credentialUsername();
  requirePin(config.allowed_trigger_users.includes(actor), '需要已授权的 GitLab 操作账号。');
  const remote = config.gitlab?.remote ?? 'origin';
  const project = await api.request<{ id: number; http_url_to_repo?: string; ssh_url_to_repo?: string }>('');
  const urls = await gitNetwork(repo, ['remote', 'get-url', '--push', '--all', '--', remote]).catch(() => '');
  const destination = urls.replace(/\r?\n$/, '');
  requirePin(Number.isSafeInteger(project.id) && project.id > 0 &&
    (!/^\d+$/.test(String(config.gitlab?.project_id)) || Number(config.gitlab?.project_id) === project.id) &&
    destination && !/[\r\n]/u.test(destination) &&
    [project.http_url_to_repo, project.ssh_url_to_repo].includes(destination), '推送地址必须唯一且与 GitLab 项目公布的仓库地址完全一致。');
  await designGate(repo, pin.deployed_sha, approval);
  const { latestProduction } = await import('./hotfix.js');
  const deployed = await latestProduction(api, policy.environment);
  const branch = await api.request<{ name: string; commit: { id: string }; protected: boolean }>(
    'repository/branches/' + encodeURIComponent(policy.production_branch));
  requirePin(branch.name === policy.production_branch && branch.protected === true &&
    branch.commit.id === pin.deployed_sha && deployed.sha === pin.deployed_sha,
    '生产分支保护、已部署版本或目标分支提交不符。请先核对实际线上版本。');
  return { project: project.id, actor };
}

export function bindHotfix(api: GitLabTaskBackend, source: { id: string; task: TaskSpec; routing: GitLabRouting },
  recipe: DeliveryRecipe, starting: boolean, pendingCreate = false): DeliveryRecipe {
  const { task, id, routing } = source;
  const pin = task.hotfix!, target = pin.production_branch;
  const branch = api.canonicalWorkBranch(id, task);
  requirePin(!task.depends_on.length && task.task_mode !== 'test_only' && !recipe.mergeRef &&
    routing.base_branch === target && routing.target_branch === target && routing.final_target_branch === target &&
    routing.base_sha === pin.deployed_sha && (!routing.work_branch || routing.work_branch === branch) &&
    (!recipe.workBranch || recipe.workBranch === branch) && (!recipe.baseSha || recipe.baseSha === pin.deployed_sha) &&
    [recipe.baseBranch, recipe.targetBranch, recipe.finalTargetBranch].every(x => x === undefined || x === target) &&
    ((recipe.mrIid ?? null) === (routing.mr_iid ?? null) ||
      (pendingCreate && !starting && recipe.mrIid && !routing.mr_iid && !routing.passed_qa_sha)), '审批、热修分支、MR 或生产基线不一致。');
  requirePin(!starting || (recipe.reverify && recipe.mrIid && recipe.candidateSha === routing.candidate_sha) ||
    (!recipe.candidateSha && !recipe.verificationOnly && !recipe.mrIid && !routing.candidate_sha),
    '热修只能新建独立开发单，或沿原运行续跑、复验。');
  return { ...recipe, gitlabIssue: id, workBranch: branch, baseSha: pin.deployed_sha, baseBranch: target,
    targetBranch: target, finalTargetBranch: target };
}

export async function checkHotfixMr(repo: string, api: GitLabTaskBackend, mr: number, source: string,
  pin: NonNullable<TaskSpec['hotfix']>, candidate: string, retry?: string) {
  requirePin(candidate !== pin.deployed_sha, '必须提交热修增量。');
  await assertDescendant(repo, pin.deployed_sha, candidate);
  const project = await api.request<{ id: number }>('');
  const current = await api.checkReworkBranch(mr, source, pin.production_branch, candidate, retry);
  requirePin(Number.isSafeInteger(project.id) && project.id > 0 && current.source_project_id === project.id,
    '热修 MR 不属于当前项目。');
  return current;
}

export const createIntent = 'hotfix-mr-create.json';

// A source branch alone cannot identify a POST whose response was lost. Bind
// a fresh nonce to this run before the first POST. On retry, list all states
// (including closed or retargeted MRs) and accept only the unique original.
export async function firstHotfixMr(store: FileStateStore, api: GitLabTaskBackend, ctx: DeliveryContext,
  input: { project: number; actor: string; issue: string; source: string; mr?: number }) {
  const { mr, ...origin } = input;
  const raw = await store.readArtifact(ctx.runId, createIntent);
  if (mr && (!raw || raw === 'null')) return;
  const pin = ctx.task.hotfix!;
  const key = { ...origin, run: ctx.runId, request: ctx.requestId, sha: ctx.candidateSha,
    revision: ctx.approval.specRevision, target: pin.production_branch, base: pin.deployed_sha };
  const prior = raw ? JSON.parse(raw) : undefined;
  requirePin(!raw || (prior && isDeepStrictEqual(prior.key, key) && typeof prior.nonce === 'string' &&
    /^[a-f0-9-]{36}$/.test(prior.nonce)), '首次建单记录与原热修不符。');
  const existing = await api.pages<{ iid: number }>(
    'merge_requests?source_branch=' + encodeURIComponent(input.source), ctx.signal, 20);
  requirePin(existing.length <= 1 && (!existing.length || prior) && (!mr || mr === existing[0]?.iid),
    '无法确认唯一的原热修 MR，请核对创建记录和源分支。');
  const nonce = prior?.nonce ?? randomUUID();
  if (prior && !existing.length) {
    // A retry may only reuse the already pushed candidate. Never resurrect
    // a branch an operator deleted or overwrite one they moved.
    const branch = await api.request<{ name: string; commit: { id: string }; protected: boolean; default: boolean; can_push: boolean }>(
      'repository/branches/' + encodeURIComponent(input.source));
    requirePin(branch.name === input.source && branch.commit?.id === ctx.candidateSha && branch.protected === false &&
      branch.default === false && branch.can_push === true, '首次建单时推送的热修分支已变更。');
  }
  return { marker: '热修交接编号 ' + nonce, iid: existing[0]?.iid,
    record: prior ? undefined : JSON.stringify({ key, nonce }) };
}

export async function checkHotfixPublication(repo: string, api: GitLabTaskBackend, ctx: DeliveryContext,
  binding: { project: number; actor: string; issue: string; mr: number; source: string; host: string; previous: string; stage?: string; first?: string }) {
  const { project, actor, issue, mr, source, host, previous, stage } = binding;
  const pin = ctx.task.hotfix!, candidate = ctx.candidateSha;
  const repair = previous !== pin.deployed_sha;
  requirePin(isSha(previous) && previous !== candidate && (!repair || stage === 'fix'), '热修返修起点不符。');
  if (repair) {
    await assertDescendant(repo, pin.deployed_sha, previous);
    await assertDescendant(repo, previous, candidate);
  }
  // A first publication's predecessor is the deployed baseline, never a valid MR head.
  const current = await checkHotfixMr(repo, api, mr, source, pin, candidate, repair ? previous : undefined);
  if (binding.first) {
    requirePin(!repair && current.description?.split(/\r?\n/).includes(binding.first) &&
      current.author?.username === actor, '首次热修 MR 创建标识或创建账号不符。');
  }
  const item = await api.getEntry(ctx.task.plan_key);
  requirePin(current.source_project_id === project && item?.id === issue && item.issue.state === 'opened' &&
    (item.issue.project_id === undefined || item.issue.project_id === project) &&
    ['stage:in-dev', 'stage:ready-test', 'stage:blocked'].includes(item.stage) &&
    !item.issue.labels.some(l => l.startsWith('claimed:') && l !== 'claimed:' + host) &&
    (await api.deliveryOwner(issue))?.runId === ctx.runId &&
    isDeepStrictEqual(item.task, ctx.task) && isDeepStrictEqual(item.approval, ctx.approval),
    '热修项目、原审批或运行归属已变更。');
  const route = item.routing;
  // An interrupted second push can advance the MR before its Issue is updated.
  // Only accept the recorded direct repair predecessor, never a foreign SHA.
  const pendingRepair = repair && current.sha === candidate && route.candidate_sha === previous;
  const pendingFirst = Boolean(binding.first && current.sha === candidate &&
    (!route.work_branch || route.work_branch === source) && (!route.mr_iid || route.mr_iid === mr) &&
    (!route.candidate_sha || route.candidate_sha === candidate));
  requirePin(source === api.canonicalWorkBranch(issue, ctx.task) &&
    (pendingFirst || (route.work_branch === source && route.mr_iid === mr)) && route.base_sha === pin.deployed_sha && route.base_branch === pin.production_branch &&
    route.target_branch === pin.production_branch && route.final_target_branch === pin.production_branch &&
    (route.candidate_sha === current.sha || pendingRepair || pendingFirst) && !route.passed_qa_sha &&
    (!route.request_id || [ctx.requestId, ctx.runId, ctx.retryFromRequestId].includes(route.request_id)),
    '热修分支、候选或 MR 交接已变更。');
  if (current.sha !== candidate) return; // A genuine repair still needs a push against the previous commit.

  // A 503 may have lost only the response. Match the dispatcher's exact run, request, MR and candidate.
  const snapshot = developmentSnapshot({ planKey: ctx.task.plan_key, gitlabIssue: issue, mrIid: mr }, ctx);
  const notes = await api.pages<{ body: string; author?: { username: string }; system?: boolean }>(
    `issues/${issue}/notes`, ctx.signal, 20);
  const replied = notes.some(note => !note.system && note.author?.username === actor &&
    note.body.startsWith('<!-- workflow-dispatcher:reply kind=dev_handoff -->\n') && note.body.split(/\r?\n/).includes(snapshot));
  return { iid: mr, replied, pendingRepair, pendingFirst, webUrl: 'web_url' in current && typeof current.web_url === 'string' ? current.web_url : undefined };
}
