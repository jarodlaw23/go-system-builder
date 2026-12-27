import type { AgentConfig } from '../config/loader.js';
import { designGate } from '../engine/gates.js';
import { assertDispatcherHost } from '../engine/lease.js';
import { assertDescendant, gitNetwork, isSha } from '../integrations/git.js';
import { GitLabTaskBackend, type GitLabRouting } from '../integrations/gitlab.js';
import type { DesignApproval, TaskSpec } from '../integrations/task-backend.js';
import type { DeliveryRecipe } from './workflows.js';

function requirePin(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('[AW_HOTFIX] ' + message);
}

export async function checkProduction(repo: string, config: AgentConfig, api: GitLabTaskBackend,
  pin: NonNullable<TaskSpec['hotfix']>, approval: DesignApproval) {
  const policy = config.delivery_policy?.hotfix;
  requirePin(policy && pin.production_branch === policy.production_branch && isSha(pin.deployed_sha),
    '需要项目登记的生产分支和完整的线上版本。');
  assertDispatcherHost(config.dispatcher_host);
  requirePin(config.allowed_trigger_users.includes(await api.credentialUsername()), '需要已授权的 GitLab 操作账号。');
  const remote = config.gitlab?.remote ?? 'origin';
  const project = await api.request<{ id: number; http_url_to_repo?: string; ssh_url_to_repo?: string }>('');
  const urls = await gitNetwork(repo, ['remote', 'get-url', '--push', '--all', '--', remote]).catch(() => '');
  const destination = urls.replace(/\r?\n$/, '');
  requirePin(Number.isSafeInteger(project.id) && project.id > 0 && destination && !/[\r\n]/u.test(destination) &&
    [project.http_url_to_repo, project.ssh_url_to_repo].includes(destination), '推送地址必须唯一且与 GitLab 项目公布的仓库地址完全一致。');
  await designGate(repo, pin.deployed_sha, approval);
  const { latestProduction } = await import('./hotfix.js');
  const deployed = await latestProduction(api, policy.environment);
  const branch = await api.request<{ name: string; commit: { id: string }; protected: boolean }>(
    'repository/branches/' + encodeURIComponent(policy.production_branch));
  requirePin(branch.name === policy.production_branch && branch.protected === true &&
    branch.commit.id === pin.deployed_sha && deployed.sha === pin.deployed_sha,
    '生产分支保护、已部署版本或目标分支提交不符。请先核对实际线上版本。');
}

export function bindHotfix(api: GitLabTaskBackend, source: { id: string; task: TaskSpec; routing: GitLabRouting },
  recipe: DeliveryRecipe, starting: boolean): DeliveryRecipe {
  const { task, id, routing } = source;
  const pin = task.hotfix!, target = pin.production_branch;
  const branch = api.canonicalWorkBranch(id, task);
  requirePin(!task.depends_on.length && task.task_mode !== 'test_only' && !recipe.mergeRef &&
    routing.base_branch === target && routing.target_branch === target && routing.final_target_branch === target &&
    routing.base_sha === pin.deployed_sha && (!routing.work_branch || routing.work_branch === branch) &&
    (!recipe.workBranch || recipe.workBranch === branch) && (!recipe.baseSha || recipe.baseSha === pin.deployed_sha) &&
    [recipe.baseBranch, recipe.targetBranch, recipe.finalTargetBranch].every(x => x === undefined || x === target) &&
    (recipe.mrIid ?? null) === (routing.mr_iid ?? null), '审批、热修分支、MR 或生产基线不一致。');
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
}
