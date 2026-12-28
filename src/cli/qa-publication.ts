import { isDeepStrictEqual } from 'node:util';
import { loadConfig, type ConfigOptions } from '../config/loader.js';
import { withLease } from '../engine/lease.js';
import { pendingPublication, publicationKey } from '../engine/publication.js';
import { checkRepairEvidence } from '../engine/runner-delivery.js';
import { assertNoPremerge, FileStateStore } from '../engine/store.js';
import { defaultHostLabel, GitLabTaskBackend } from '../integrations/gitlab.js';
import { checkHotfixMr, checkProduction } from './production.js';
import { authorizeReverify, readReverifyRun, requireRepairHandoff, reverifyAuthority } from './reverify.js';

export type PublicationRetry = { actor: string; entry: NonNullable<Awaited<ReturnType<GitLabTaskBackend['getEntry']>>> };

function requirePublication(ok: unknown): asserts ok {
  if (!ok) throw new Error('[AW_PUBLICATION] 原运行、授权、QA 证据或 GitLab 交接已变化，已停止补发。请核对原单。');
}

export async function verifyQaPublicationTicket(options: {
  repo: string;
  config: Awaited<ReturnType<typeof loadConfig>>['config'] | (Pick<Awaited<ReturnType<typeof loadConfig>>['config'], 'gitlab'> & Partial<Awaited<ReturnType<typeof loadConfig>>['config']>);
  api: GitLabTaskBackend;
  host: string;
  entry: Awaited<ReturnType<GitLabTaskBackend['getEntry']>>;
  issue: string;
  state: Awaited<ReturnType<typeof readReverifyRun>>['state'];
  recipe?: Partial<Awaited<ReturnType<typeof readReverifyRun>>['saved']['recipe']>;
  review: boolean;
  allowPublished: boolean;
  strictBranchCheck: boolean;
}) {
  const { repo, config, api, host, entry, issue, state, recipe, review, allowPublished, strictBranchCheck } = options;
  const { mrIid, workBranch, targetBranch, baseSha } = recipe ?? {};
  const owner = await api.deliveryOwner(issue);
  requirePublication(entry?.id === issue && entry.issue.state === 'opened' &&
    entry.approval.specRevision === state.specRevision && owner?.runId === state.runId);
  const route = entry.routing;
  const claims = entry.issue.labels.filter(label => label.startsWith('claimed:'));
  const published = review ? entry.stage === 'stage:rework'
    : entry.stage === 'stage:ready-merge' && route.passed_qa_sha === state.candidateSha;
  const activeInTest = entry.stage === 'stage:in-test' && claims.length === 1 && claims[0] === 'claimed:' + host;
  const unboundInitial = activeInTest && !route.passed_qa_sha &&
    ((!mrIid && !entry.task.hotfix && entry.task.task_mode === 'test_only' &&
      !route.candidate_sha && !route.base_sha && !route.work_branch) ||
      (!strictBranchCheck && (!route.candidate_sha || route.candidate_sha === state.candidateSha) &&
        (!baseSha || !route.base_sha || route.base_sha === baseSha)));
  requirePublication(entry.issue.labels.filter(label => label.startsWith('stage:')).length === 1 &&
    (activeInTest || (allowPublished && published && !claims.length)) &&
    (!route.passed_qa_sha || (!review && route.passed_qa_sha === state.candidateSha)) &&
    (unboundInitial || (route.candidate_sha === state.candidateSha && (!baseSha || !route.base_sha || route.base_sha === baseSha))) &&
    (!route.request_id || [state.runId, state.requestId, state.retryFromRequestId].includes(route.request_id)) &&
    ((route.mr_iid ?? null) === (mrIid ?? null) || (!strictBranchCheck && activeInTest && !route.mr_iid)));
  if (mrIid) {
    const finalTarget = recipe?.finalTargetBranch ?? route.final_target_branch;
    const externalTarget = recipe?.verificationOnly && !recipe.reverify ? owner.externalTarget : undefined;
    const expectedTarget = externalTarget ?? targetBranch ?? route.target_branch;
    requirePublication((!strictBranchCheck || Boolean(workBranch && targetBranch)) &&
      (!workBranch || !route.work_branch || route.work_branch === workBranch));
    if (targetBranch && route.target_branch && route.target_branch !== targetBranch) {
      requirePublication(await api.isAllowedMrTarget(entry.task.plan_key, route.target_branch, targetBranch, finalTarget));
    }
    if (entry.task.hotfix) {
      requirePublication(workBranch && (!targetBranch || !route.target_branch || route.target_branch === targetBranch));
      if (config.profiles && config.execution_targets) {
        await checkProduction(repo, config as Awaited<ReturnType<typeof loadConfig>>['config'], api, entry.task.hotfix, entry.approval);
      }
      await checkHotfixMr(repo, api, mrIid, workBranch, entry.task.hotfix, state.candidateSha);
    } else if (strictBranchCheck) {
      requirePublication(workBranch && targetBranch);
      const liveMr = await api.getMergeRequestStatus(mrIid, undefined, workBranch);
      requirePublication(await api.isAllowedMrTarget(entry.task.plan_key, liveMr.targetBranch, expectedTarget, finalTarget));
      const { mr } = await api.checkPublicationBranch(mrIid, workBranch, liveMr.targetBranch ?? targetBranch, state.candidateSha);
      requirePublication((await api.request<{id: number}>('')).id === mr.source_project_id);
    } else {
      const mr = await api.getMergeRequestStatus(mrIid, undefined, workBranch);
      requirePublication(mr.state === 'opened' && mr.headSha === state.candidateSha && expectedTarget &&
        await api.isAllowedMrTarget(entry.task.plan_key, mr.targetBranch, expectedTarget, finalTarget));
    }
  } else requirePublication(!entry.task.hotfix && entry.task.task_mode === 'test_only');
  return entry;
}

// Never run development or QA here. The run and the issue must still describe
// the very same sealed candidate, including when only a POST response was lost.
export async function recoverQaPublication(opts: Pick<ConfigOptions, 'projectRoot' | 'globalPath' | 'overridePath'>,
  runId: string, ticket?: { issue: string; plan: string }) {
  const repo = opts.projectRoot;
  const store = new FileStateStore(repo);
  const intent = await pendingPublication(store, runId);
  if (intent === undefined) return false;
  const authority = await reverifyAuthority(opts);
  const { config, config_hash } = await loadConfig({ ...opts, runId });
  const { saved: { recipe: { gitlabIssue: issue, planKey } } } = await readReverifyRun(repo, runId);
  requirePublication(config.gitlab && issue && (!ticket || (ticket.issue === issue && ticket.plan === planKey)));
  const api = new GitLabTaskBackend(repo, config.gitlab, authority.explicitTriggerUsers, config.delivery_policy);
  const host = defaultHostLabel(config.gitlab.host_label);
  return withLease(repo, api.deliveryKey(issue), async delivery => withLease(repo, runId, async lease => {
    const run = await readReverifyRun(repo, runId);
    const { state, saved } = run, { recipe } = saved;
    const locked = await pendingPublication(store, runId);
    if (locked === undefined) return false;
    const seal = await store.readArtifact(runId, 'result-seal.json');
    const review = state.reviewPending;
    requirePublication(seal && intent === publicationKey(state, seal) && intent === locked &&
      saved.configHash === config_hash && recipe.gitlabIssue === issue && recipe.planKey === planKey &&
      state.history.at(-1) === state.stage && state.requestId && (review
        ? state.stage === 'Paused' && state.paused_from_stage === 'Testing' && !state.passedQaSha &&
          (state.qa === 'product_defect' || state.qa === 'test_defect') && !review.last
        : state.stage === 'AwaitingMerge' && state.exitCode === 0 && state.qa === 'passed' && state.passedQaSha === state.candidateSha));
    await assertNoPremerge(store, runId);
    const auth = await authorizeReverify(repo, run, authority, config);
    requirePublication(auth.allowed && auth.source === 'gitlab' && auth.actor && (await api.deliveryOwner(issue))?.runId === runId);
    const manifest = await requireRepairHandoff(repo, run);
    const profile = config.profiles[recipe.testProfile];
    const target = profile && config.execution_targets[profile.execution_target];
    requirePublication(target && manifest.configHash === saved.configHash);
    if (review) {
      const { reviewEvidence } = await import('./review-qa.js');
      const { result } = await reviewEvidence(run, review.report);
      requirePublication(result.build_id === manifest.expectedBuildId && result.failure_kind === state.qa &&
        manifest.task.task_mode !== 'test_only' && recipe.mrIid &&
        ((!recipe.verificationOnly && !recipe.reverify) || Boolean(recipe.reverify && manifest.canReviewReverifyDefect)));
    } else await checkRepairEvidence(repo, store, state, manifest, target.kind === 'gitlab-ci' ? target.expected_ref_sha : undefined);
    const entry = await api.getEntry(planKey);
    requirePublication(entry && isDeepStrictEqual(entry.task, manifest.task) && isDeepStrictEqual(entry.approval, manifest.approval) &&
      (!recipe.baseSha || !entry.routing.base_sha || entry.routing.base_sha === recipe.baseSha));
    await verifyQaPublicationTicket({
      repo, config, api, host, entry, issue, state, recipe, review: Boolean(review),
      allowPublished: true, strictBranchCheck: true,
    });
    const { publishDelivery } = await import('./workflows.js');
    await delivery.assertCurrent();
    await publishDelivery(repo, config, planKey, state, lease, { actor: auth.actor, entry });
    requirePublication(await pendingPublication(store, runId) === undefined);
    return true;
  }));
}
