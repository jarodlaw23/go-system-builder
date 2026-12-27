import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadConfig } from '../config/loader.js';
import { transition } from '../engine/state-machine.js';
import { clearTaskOverrides } from '../config/overrides.js';
import { isSafeId, withLease } from '../engine/lease.js';
import { checkRepairEvidence } from '../engine/runner-delivery.js';
import { assertNoPremerge } from '../engine/store.js';
import { assertDescendant, assertSafeBranchName, isSha } from '../integrations/git.js';
import { gitlabId, GitLabTaskBackend } from '../integrations/gitlab.js';
import { authorizeReverify, reverifyAuthority, readReverifyRun, requireRepairHandoff } from './reverify.js';

type Stage = 'unverified' | 'awaiting_merge' | 'awaiting_deployment' | 'rolled_back' | 'awaiting_sync' | 'verified';
type Branch = { branch: string; head: string; contains_fix: boolean };
type Status = {
  // contains_fix is the legacy ancestry flag. A revert can retain that ancestry.
  effect_verified: false;
  closed?: boolean; run_id: string; stage: Stage; next: string; rolled_back: boolean | null; rollback_ref?: string;
  issue?: string; mr_iid?: number; candidate_sha?: string; production_branch?: string; base_sha?: string;
  merged_sha?: string; environment?: string; deployment_id?: number; deployed_sha?: string;
  integration?: Branch; staging?: Branch;
};
type Deployment = {
  id: number; sha: string; environment: { name: string }; status: string; finished_at: string;
};
type Mr = {
  iid: number; source_project_id: number; target_project_id: number; source_branch: string; target_branch: string;
  state: string; sha: string; merge_commit_sha?: string | null; squash_commit_sha?: string | null; merged_at: string;
};
function requireProof(value: unknown): asserts value {
  if (!value) throw new Error('[AW_HOTFIX] 无法核实该生产环境的最新成功部署及版本。');
}

async function head(api: GitLabTaskBackend, branch: string, production = false) {
  assertSafeBranchName(branch);
  const b = await api.request<{ name: string; protected?: boolean; commit: { id: string } }>('repository/branches/' + encodeURIComponent(branch));
  requireProof(b.name === branch && isSha(b.commit.id) && (!production || b.protected === true));
  return b.commit.id;
}

async function inclusion(api: GitLabTaskBackend, branch: string, fixes: string[]): Promise<Branch> {
  const tip = await head(api, branch);
  for (const sha of new Set(fixes)) {
    if (sha !== tip) {
      const base = await api.request<{ id: string }>(`repository/merge_base?refs[]=${sha}&refs[]=${tip}`);
      requireProof(isSha(base.id));
      if (base.id !== sha) continue;
    }
    return { branch, head: tip, contains_fix: true };
  }
  return { branch, head: tip, contains_fix: false };
}

// A generated merge or squash must start at the approved production version
// and have exactly the same content as the sealed QA candidate.
async function landing(api: GitLabTaskBackend, mr: Mr, base: string, production: string) {
  const squash = mr.squash_commit_sha;
  const sha = mr.merge_commit_sha ?? squash ?? mr.sha;
  requireProof(isSha(sha) && sha === production && sha !== base);
  const parents = async (id: string, expected: string[]) => {
    const commit = await api.request<{ id: string; parent_ids: string[] }>('repository/commits/' + id);
    requireProof(commit.id === id && isDeepStrictEqual(commit.parent_ids, expected));
  };
  if (squash != null) {
    requireProof(isSha(squash) && squash !== base);
    await parents(squash, [base]);
  }
  if (sha !== mr.sha) {
    if (sha !== squash) await parents(sha, [base, squash ?? mr.sha]);
    const comparison = await api.request<{
      commit: { id: string }; compare_timeout: boolean; overflow?: boolean; diffs: unknown[];
    }>(`repository/compare?from=${mr.sha}&to=${sha}&straight=true`);
    requireProof(comparison.commit.id === sha && comparison.compare_timeout === false &&
      !comparison.overflow && Array.isArray(comparison.diffs) && comparison.diffs.length === 0);
  } else requireProof(!squash || squash === sha);
  return sha;
}

function timestamp(value: string) {
  requireProof(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value));
  const ms = Date.parse(value);
  requireProof(Number.isFinite(ms));
  return ms;
}

async function deployments(api: GitLabTaskBackend, environment: string) {
  const query = 'deployments?environment=' + encodeURIComponent(environment) + '&status=success&order_by=';
  // A deployment created first can finish last. Never assume that ordering by
  // ID alone proves which revision was actually deployed most recently.
  type Row = Omit<Deployment, 'finished_at'> & { finished_at?: string; deployable?: { finished_at?: string }; commit?: { id: string } };
  const latest = await api.request<Row[]>(query + 'id&sort=desc&per_page=1');
  const recent = await api.request<Row[]>(query + 'finished_at&sort=desc&per_page=2');
  requireProof(Array.isArray(latest) && latest.length === 1 && Array.isArray(recent) &&
    recent.length >= 1 && recent.length <= 2);
  const normalize = (row: Row): Deployment => {
    const { id, sha, status } = row;
    const finished_at = row.finished_at ?? row.deployable?.finished_at;
    requireProof(Number.isSafeInteger(id) && id > 0 && isSha(sha) && status === 'success' &&
      row.environment.name === environment && (!row.commit || row.commit.id === sha) && finished_at);
    timestamp(finished_at);
    return { id, sha, status, environment: { name: environment }, finished_at };
  };
  const [current, previous] = recent.map(normalize);
  requireProof(current && isDeepStrictEqual(normalize(latest[0]!), current) &&
    (!previous || (current.id > previous.id && timestamp(current.finished_at) > timestamp(previous.finished_at))));
  return { current, previous };
}

export async function latestProduction(backend: GitLabTaskBackend, environment: string): Promise<Deployment> {
  return (await deployments(backend, environment)).current;
}

export async function checkHotfixStatus(repo: string, runId: string, globalPath?: string, overridePath?: string): Promise<Status> {
  if (!isSafeId(runId)) throw new Error('Invalid run ID');
  const status: Status = { run_id: runId, effect_verified: false, stage: 'unverified', rolled_back: null,
    next: '核对原运行、项目配置指纹及热修审批。若使用过 --override，请提供原覆盖文件。' };
  const report = (stage: Stage, next: string): Status => ({ ...status, stage, next });
  try {
    const root = await realpath(repo);
    const run = await readReverifyRun(root, runId);
    const { state, saved, store } = run;
    await assertNoPremerge(store, runId);
    const loaded = await loadConfig({ projectRoot: root, globalPath, runId, overridePath });
    const { config } = loaded;
    const policy = config.delivery_policy?.hotfix;
    const { gitlab } = config;
    const { gitlabIssue: issue, mrIid: iid, workBranch: source, baseSha: base, planKey } = saved.recipe;
    requireProof(saved.configHash === loaded.config_hash && policy && gitlab?.target_branch && issue &&
      iid && source && base && isSha(base) && state.candidateSha !== base);
    const { production_branch: prod, staging_branch: stage, environment } = policy;
    const integration = gitlab.target_branch;
    requireProof(new Set([prod, stage, integration, source]).size === 4 && environment &&
      saved.recipe.baseBranch === prod && saved.recipe.targetBranch === prod && saved.recipe.finalTargetBranch === prod);
    status.next = '核对独立 QA 通过记录、交接、原始基线与封存回执。';
    requireProof(['AwaitingMerge', 'Done'].includes(state.stage) && state.history.at(-1) === state.stage &&
      state.qa === 'passed' && state.passedQaSha === state.candidateSha);
    const manifest = await requireRepairHandoff(root, run);
    const pin = manifest.task.hotfix;
    requireProof(pin && pin.production_branch === prod && pin.deployed_sha === base && pin.rollback_ref &&
      !manifest.task.depends_on.length && manifest.task.task_mode !== 'test_only');
    await assertDescendant(root, base, state.candidateSha);
    const target = config.execution_targets[config.profiles[saved.recipe.testProfile]!.execution_target];
    requireProof(target && (target.kind !== 'gitlab-ci' || (target.expected_ref_sha && isSha(target.expected_ref_sha))));
    await checkRepairEvidence(root, store, state, manifest, target.kind === 'gitlab-ci' ? target.expected_ref_sha : undefined);

    status.next = '核对 GitLab 原项目、审批、候选和当前运行归属。';
    const api = new GitLabTaskBackend(root, gitlab, loaded.explicitTriggerUsers, config.delivery_policy);
    requireProof((await api.deliveryOwner(issue))?.runId === runId && api.canonicalWorkBranch(issue, manifest.task) === source);
    // getEntry may initialize a local publication. Only an existing approval is evidence.
    const item = await api.readRepairIssue(issue, undefined, true);
    const route = item.routing;
    requireProof(isDeepStrictEqual(item.approval, manifest.approval) && isDeepStrictEqual(item.task, manifest.task) &&
      item.task.plan_key === planKey && ['stage:ready-merge', 'stage:done', gitlab.post_merge_stage].includes(item.stage) &&
      route.mr_iid === iid && route.work_branch === source && route.base_sha === base &&
      route.base_branch === prod && route.target_branch === prod && route.final_target_branch === prod &&
      route.candidate_sha === state.candidateSha && route.passed_qa_sha === state.candidateSha &&
      (!route.request_id || [state.requestId, runId, state.retryFromRequestId].includes(route.request_id)));
    const project = await api.request<{ id: number }>('');
    requireProof(Number.isSafeInteger(project.id) && project.id > 0 &&
      (!/^\d+$/.test(String(gitlab.project_id)) || Number(gitlab.project_id) === project.id) &&
      (item.issue.project_id === undefined || item.issue.project_id === project.id));
    Object.assign(status, { issue, closed: item.issue.state === 'closed' && item.stage === 'stage:done', mr_iid: iid, production_branch: prod, base_sha: base, candidate_sha: state.candidateSha,
      rollback_ref: pin.rollback_ref, environment });
    status.next = '核对生产 MR 的来源、目标、提交及生产分支是否漂移。';
    const mr = await api.request<Mr>('merge_requests/' + gitlabId(iid));
    requireProof(mr.iid === iid && mr.source_project_id === project.id && mr.target_project_id === project.id &&
      mr.source_branch === source && mr.target_branch === prod && mr.sha === state.candidateSha);
    const production = await head(api, prod, true);
    if (mr.state === 'opened') {
      requireProof(state.stage === 'AwaitingMerge' && item.stage === 'stage:ready-merge' &&
        item.issue.state === 'opened' && production === base && await head(api, source) === mr.sha);
    } else {
      requireProof(mr.state === 'merged');
      timestamp(mr.merged_at);
      status.next = '核对生产合并提交的父提交及与独立 QA 候选的差异。';
      status.merged_sha = await landing(api, mr, base, production);
    }
    status.next = '核对指定生产环境最近成功部署的时间和版本。禁止用测试环境或其他提交代替。';
    const { current, previous } = await deployments(api, environment);
    status.deployment_id = current.id;
    status.deployed_sha = current.sha;
    if (!status.merged_sha) {
      requireProof(current.sha === base);
      return report('awaiting_merge', '由发布负责人核准并手工合并生产 MR。');
    }
    const merged = status.merged_sha;
    const mergedAt = timestamp(mr.merged_at);
    if (current.sha === base) {
      if (timestamp(current.finished_at) < mergedAt) {
        return report('awaiting_deployment', '生产仍为原基线。由发布负责人核实回退方案并手工发布已核准的合并提交。');
      }
      requireProof(previous?.sha === merged && timestamp(previous.finished_at) >= mergedAt);
      status.rolled_back = true;
      return report('rolled_back', '热修上线后已回到原版本。停止关单，由发布负责人核对回滚原因。');
    }
    requireProof(current.sha === merged && timestamp(current.finished_at) >= mergedAt);
    status.rolled_back = false;
    status.next = '核对集成和测试分支的实际提交包含关系。';
    status.integration = await inclusion(api, integration, [merged, mr.sha]);
    status.staging = await inclusion(api, stage, [merged, mr.sha]);
    if (!status.integration.contains_fix || !status.staging.contains_fix) {
      return report('awaiting_sync', '按授权窗口同步缺失分支。仅认提交包含关系，无法证明的移植变更需另行核实。');
    }
    status.next = '重新核对生产版本、分支及运行归属，期间记录可能发生变化。';
    const again = await api.readRepairIssue(issue, undefined, true);
    requireProof(isDeepStrictEqual(again.routing, route) && again.stage === item.stage &&
      again.issue.state === item.issue.state && isDeepStrictEqual(again.approval, item.approval) &&
      isDeepStrictEqual(again.task, item.task) && await head(api, prod, true) === production &&
      await head(api, integration) === status.integration.head && await head(api, stage) === status.staging.head &&
      isDeepStrictEqual(await latestProduction(api, environment), current) && (await api.deliveryOwner(issue))?.runId === runId);
    await assertNoPremerge(store, runId);
    return report('verified', '已核实生产合并、生产发布及两个分支的提交包含关系。实际修复效果尚未验证，请在两个回流分支分别执行缺陷回归，核对后续提交是否撤销修复。本次查询未执行部署或关单。');
  } catch {
    // Keep local paths, responses and credentials out of the status JSON.
    return { ...report('unverified', status.next), rolled_back: null };
  }
}

// Only reconcile the local record after a human closes the released issue.
// No GitLab mutation, deploy hook or general merge permission is involved.
async function finalize(repo: string, runId: string, sha: string, globalPath?: string, overridePath?: string) {
  if (!isSafeId(runId) || !isSha(sha)) throw new Error('Expected run ID and full released SHA');
  const opts = { projectRoot: await realpath(repo), globalPath };
  const authority = await reverifyAuthority(opts);
  return withLease(opts.projectRoot, runId, async lease => {
    const original = await readReverifyRun(opts.projectRoot, runId);
    const { state, store, saved } = original;
    const loaded = await loadConfig({ ...opts, runId, overridePath });
    const actor = await authorizeReverify(opts.projectRoot, original, authority, loaded.config);
    if (actor.source !== 'gitlab' || !actor.allowed || loaded.config_hash !== saved.configHash)
      throw new Error('[AW_HOTFIX] 未获授权或项目配置已变化。');
    const status = await checkHotfixStatus(opts.projectRoot, runId, globalPath, overridePath);
    if (status.stage !== 'verified' || !status.closed || status.deployed_sha !== sha ||
        status.candidate_sha !== state.candidateSha)
      throw new Error('[AW_HOTFIX] 请核对发布、两个分支回同步、人工验收及 GitLab 已关闭的 stage:done 工单。');
    if (state.stage !== 'Done') {
      const next = transition(state, 'Done', { action: 'merge', mrHeadSha: state.candidateSha });
      next.history = [...state.history, 'Done'];
      next.stageStartedAt = new Date().toISOString();
      delete next.stageDeadlineAt;
      next.exitCode = 0;
      await lease.fenced(async () => {
        await assertNoPremerge(store, runId);
        await store.writeArtifact(runId, 'hotfix-release.json', JSON.stringify(status));
        await store.writeState(runId, next);
        await store.appendEvent(runId, { stage: 'Done', candidateSha: state.candidateSha, fencing_token: lease.fencing_token });
      });
      await clearTaskOverrides(opts.projectRoot, saved.recipe.planKey);
    }
    console.log(JSON.stringify({ run_id: runId, stage: 'Done', deployed_sha: sha, local_only: true }));
    return 0;
  }, { dispatcherHost: authority.config.dispatcher_host });
}

export async function hotfixCli(argv: string[]): Promise<number> {
  const [action, ...args] = argv;
  const { values } = parseArgs({ args, options: {
    'deployed-sha': { type: 'string' }, run: { type: 'string' }, project: { type: 'string' }, global: { type: 'string' }, override: { type: 'string' },
  } });
  if (action === 'finalize' && values.run && values['deployed-sha'])
    return finalize(values.project ?? '.', values.run, values['deployed-sha'], values.global, values.override);
  if (action !== 'status' || !values.run || values['deployed-sha']) throw new Error('Use hotfix status --run ID [--project DIR] [--global FILE] [--override FILE]');
  const status = await checkHotfixStatus(values.project ?? '.', values.run, values.global, values.override);
  console.log(JSON.stringify(status, null, 2));
  return status.stage === 'verified' ? 0 : 1;
}
