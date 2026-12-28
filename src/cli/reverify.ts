import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig, type ConfigOptions } from '../config/loader.js';
import { validateBuildChecks } from '../contracts/validator.js';
import { validateRecipeTargetCommands } from '../engine/recipe-checks.js';
import { checkProductionTargets } from './production.js';
import { requirePublished } from '../engine/publication.js';
import { repairHistory } from '../engine/repair-history.js';
import { handoffGate } from '../engine/gates.js';
import { assertDispatcherHost, errorCode, isSafeId, readLeaseOwner, withLease } from '../engine/lease.js';
import { candidateChecks, checkRepairEvidence, matchedBuildChecks, verifySealedPass, type DeliveryInput, type DeliveryState } from '../engine/runner-delivery.js';
import { countReverifyAttempts, resolveReverifyDepth } from '../engine/run-observability.js';
import { assertNoPremerge, FileStateStore } from '../engine/store.js';
import { assertCleanCandidate, assertDescendant, git, gitDiffEntries, isSha, resolveCommit } from '../integrations/git.js';
import { GitLabTaskBackend } from '../integrations/gitlab.js';
import { assertIsolatedWorktree } from '../integrations/worktree.js';
import { readJournal } from './repair-journal.js';
import { assertIndependentQaHost, beginDelivery, deriveDeliveryRecipe, savedRecipe, taskBackend, validateReverifyQa, type DeliveryRecipe } from './workflows.js';

type Loaded = Awaited<ReturnType<typeof loadConfig>>;
type AuthorityOptions = Pick<ConfigOptions, 'projectRoot' | 'globalPath'>;
type OriginalRun = { priorInput?: string; store: FileStateStore; state: DeliveryState; saved: Awaited<ReturnType<typeof savedRecipe>> };
type HandoffManifest = Pick<DeliveryInput, 'task' | 'approval' | 'expectedBuildId' |
  'fixedCheckCommands' | 'supplementCommands' | 'buildChecks' | 'configHash' | 'quickFixPolicy' | 'allowedFiles' |
  'canReviewReverifyDefect' | 'fastFixOnCheckFailure' | 'lineageFixes' | 'reverify'> & { base: string };
type Authorization = { source: 'gitlab' | 'local'; actor: string | null; allowed: boolean; diagnostic?: string };
const authorityLocation = '请在受信调度端核对全局配置、项目配置或外部项目绑定，并沿用原运行的 --global 来源。';
const resumeAdvice = '恢复原配置及其指纹后，可在可续跑节点按原 QA resume。';
const missingHandoff = 'Reverify requires a complete, approved candidate handoff';
const unsubmitted = 'Retained worktree has unsubmitted work or could not be verified. Save and submit your work or resume with the original configuration.';
const invalidStage = (stage: DeliveryState['stage']) => ['Done', 'Cancelled', 'PausedDesign', 'PausedRedline'].includes(stage);

export async function readReverifyRun(repo: string, runId: string): Promise<OriginalRun> {
  if (!isSafeId(runId)) throw new Error('Invalid run ID');
  const store = new FileStateStore(repo);
  const state = await store.readState<DeliveryState>(runId);
  if (!state?.stage || state.runId !== runId) throw new Error('Delivery run not found');
  const saved = await savedRecipe(repo, runId);
  // Promotion writes are staged before the atomic state transition. If it
  // never happened, preview/retry must see the original read-only handoff.
  if (state.reviewPending && state.reverifyFromRunId) {
    const raw = await store.readArtifact(runId, 'promoted-reverify.json');
    const staged = raw && JSON.parse(raw);
    if (staged && staged.priorCandidateSha === state.candidateSha && staged.priorRequestId === state.requestId) {
      const before = staged.before;
      const input = JSON.parse(await store.readArtifact(runId, 'delivery-input.json') ?? 'null');
      // Compare all immutable fields and preserve key order for the existing review_id.
      const stableRecipe = ({ developProfile, fixProfile, verificationOnly, reverify, ...rest }: DeliveryRecipe) => rest;
      const stableInput = ({ fastFixOnCheckFailure, lineageFixes, reverify, canReviewReverifyDefect, ...rest }: HandoffManifest) => rest;
      if (!before?.saved?.recipe?.reverify || !before.saved.recipe.verificationOnly || before.saved.recipe.fixProfile ||
          !before.manifest?.reverify || !input || before.saved.configHash !== saved.configHash ||
          !isDeepStrictEqual(stableRecipe(saved.recipe), stableRecipe(before.saved.recipe)) ||
          !isDeepStrictEqual(stableInput(input), stableInput(before.manifest))) {
        throw new Error('[AW_QA_REVIEW] 复验转返修记录未完成，请核对原只读交接。');
      }
      return { store, state, saved: before.saved as typeof saved, priorInput: JSON.stringify(before.manifest) };
    }
  }
  return { store, state, saved };
}

// A later model switch may postdate the repair. Only the sealed QA model
// may be substituted in memory, and the entire original hash must still match.
export async function sealedRunConfig(opts: AuthorityOptions, { state, saved, store }: OriginalRun) {
  const current = await loadConfig({ ...opts, runId: state.runId });
  if (current.config_hash === saved.configHash) return current;
  const role = saved.recipe.testProfile;
  const pass = await verifySealedPass(store, state);
  const model = pass.result?.actual_model;
  const message = '[AW_REPAIR_CONFIG] 原运行配置指纹已改变，请核对原配置和调度端。';
  if (!(pass.ok && typeof model === 'string' && Object.hasOwn(current.config.profiles, role))) {
    throw new Error(message);
  }
  const override = current.overrideSnapshot() ?? {};
  const profiles = (override.profiles ?? {}) as Record<string, object>;
  const candidates: Record<string, object>[] = [];
  if (current.config.profiles[role]!.model !== model) {
    candidates.push({ ...profiles, [role]: { ...profiles[role], model } });
  }
  if (role !== 'qa' && Object.hasOwn(current.config.profiles, 'qa') && current.config.profiles.qa!.model !== model) {
    candidates.push({ ...profiles, qa: { ...profiles.qa, model } });
    if (current.config.profiles[role]!.model !== model) {
      candidates.push({ ...profiles, [role]: { ...profiles[role], model }, qa: { ...profiles.qa, model } });
    }
  }
  for (const candidateProfiles of candidates) {
    const original = await loadConfig({ ...opts, override: { ...override, profiles: candidateProfiles } });
    if (original.config_hash === saved.configHash) return original;
  }
  throw new Error(message);
}

export async function reverifyAuthority(opts: AuthorityOptions) {
  const authority = await loadConfig({ projectRoot: opts.projectRoot, globalPath: opts.globalPath });
  assertDispatcherHost(authority.config.dispatcher_host);
  return authority;
}

export async function authorizeReverify(repo: string, original: OriginalRun, authority: Loaded, effective: Loaded['config']): Promise<Authorization> {
  const { config } = authority, { recipe } = original.saved;
  const gitlabRun = recipe.gitlabIssue != null;
  if (gitlabRun !== Boolean(config.gitlab) || gitlabRun !== Boolean(effective.gitlab)) {
    throw new Error('[AW_REVERIFY_BACKEND] Reverify requires the original task backend. ' + authorityLocation + resumeAdvice);
  }
  if (!config.gitlab) {
    const actor = userInfo().username;
    const allowed = config.allowed_trigger_users.includes(actor);
    return { source: 'local', actor, allowed, ...(!allowed && {
      diagnostic: '[AW_REVERIFY_LOCAL_ACTOR] Reverify requires an authorized trigger user. 本机系统用户 ' +
        actor + ' 不在权威配置的 allowed_trigger_users 中。' + authorityLocation + resumeAdvice,
    }) };
  }
  if (!isDeepStrictEqual(config.gitlab, effective.gitlab) ||
      !isDeepStrictEqual(config.allowed_trigger_users, effective.allowed_trigger_users) ||
      config.dispatcher_host !== effective.dispatcher_host || config.max_reverify !== effective.max_reverify) {
    throw new Error('[AW_REVERIFY_OVERRIDE] GitLab 复验的任务覆盖不能更改 GitLab 后端或授权策略。' + authorityLocation + resumeAdvice);
  }

  const backend = new GitLabTaskBackend(repo, config.gitlab, authority.explicitTriggerUsers);
  if (typeof recipe.gitlabIssue !== 'string' || !await backend.ownsDelivery(recipe.gitlabIssue, original.state.runId)) {
    throw new Error('[AW_REVERIFY_GITLAB_OWNER] Reverify requires the current GitLab delivery owner and candidate handoff. ' +
      '请核对原项目 API、项目标识、Issue 和调度端的归属记录。' + authorityLocation + resumeAdvice);
  }
  if (!authority.explicitTriggerUsers?.length) {
    return { source: 'gitlab', actor: null, allowed: false,
      diagnostic: '[AW_REVERIFY_GITLAB_ALLOWLIST] Reverify requires an authorized trigger user. 请由管理员在权威配置显式填写 GitLab 用户名 allowed_trigger_users。' +
        authorityLocation + resumeAdvice };
  }

  let username: string;
  try {
    username = await backend.credentialUsername();
  } catch (error) {
    return { source: 'gitlab', actor: null, allowed: false, diagnostic: (error as Error).message + resumeAdvice };
  }
  const allowed = authority.explicitTriggerUsers.includes(username);
  const actor = backend.redact(username);
  return { source: 'gitlab', actor, allowed, ...(!allowed && {
    diagnostic: '[AW_REVERIFY_GITLAB_ACTOR] Reverify requires an authorized trigger user. GitLab 凭据属主 ' +
      actor + ' 不在权威配置的 allowed_trigger_users 中。' + authorityLocation + resumeAdvice,
  }) };
}

async function checkRetainedDraft(repo: string, { state, store }: OriginalRun, readOnly: boolean) {
  const draft = resolve(repo, '.agent-runtime/worktrees', state.runId);
  try {
    const ref = 'refs/agent-workflow/drafts/' + state.runId;
    const [info, orcaDraft, draftRefs] = await Promise.all([
      lstat(draft).catch(error => {
        if (errorCode(error) !== 'ENOENT') throw error;
        return undefined;
      }),
      store.readArtifact(state.runId, 'orca-draft.json'),
      git(repo, ['for-each-ref', '--format=%(refname)', ref]),
    ]);
    if (draftRefs.split('\n').includes(ref) ||
        (orcaDraft !== undefined && !isDeepStrictEqual(JSON.parse(orcaDraft), {}))) throw new Error(unsubmitted);
    if (!info && !state.worktreePreserved) return;
    if (readOnly) {
      // Inspect the registry without creating or acquiring its write lease.
      const listing = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
      const entry = listing.split('\0\0').map(fields => fields.split('\0')).find(([path]) => path === 'worktree ' + draft);
      if (!info?.isDirectory() || !entry?.includes('detached') ||
          entry.some(value => value.startsWith('locked') || value.startsWith('prunable'))) throw new Error('Unverified worktree');
    } else {
      await assertIsolatedWorktree(draft);
    }
    await assertCleanCandidate(draft, state.candidateSha);
  } catch {
    throw new Error(unsubmitted);
  }
}

async function readCandidateHandoff(repo: string, original: OriginalRun, raw: string, manifest: string): Promise<HandoffManifest> {
  const { state, saved: { recipe } } = original;
  if (!state.developer || !state.requestId || !state.specRevision || !isSha(state.candidateSha)) throw new Error(missingHandoff);
  const handoff = JSON.parse(raw), prior = JSON.parse(manifest) as HandoffManifest;
  const phase = state.stage === 'Paused' ? state.paused_from_stage : state.stage;
  // A crash may leave a Testing or ReadyForTest candidate without a live lease.
  const handoffRequest = phase === 'Testing' && state.retryFromRequestId && handoff.request_id === state.retryFromRequestId
    ? state.retryFromRequestId : state.requestId;
  handoffGate(handoff, { requestId: handoffRequest, candidateSha: state.candidateSha, specRevision: state.specRevision,
    planKey: recipe.planKey, expectedBuildId: prior.expectedBuildId });
  for (const key of ['actual_runtime', 'actual_model', 'actual_host'] as const) {
    if (handoff[key] !== state.developer[key]) throw new Error('Developer identity no longer matches the candidate handoff');
  }
  if (!recipe.baseSha || prior.base !== recipe.baseSha || prior.task?.plan_key !== recipe.planKey ||
      prior.approval?.specRevision !== state.specRevision ||
      await resolveCommit(repo, state.candidateSha) !== state.candidateSha) {
    throw new Error('Reverify requires the original candidate and baseline');
  }
  return prior;
}

const handoffFiles = ({ state, store, priorInput }: OriginalRun) => Promise.all([
  store.readArtifact(state.runId, 'handoff.json'), priorInput ?? store.readArtifact(state.runId, 'delivery-input.json'),
]);

export async function requireRepairHandoff(repo: string, original: OriginalRun) {
  await checkRetainedDraft(repo, original, true);
  const [raw, manifest] = await handoffFiles(original);
  if (!raw || !manifest) throw new Error(missingHandoff);
  return readCandidateHandoff(repo, original, raw, manifest);
}

export async function readPromotedReverify(
  repo: string,
  store: FileStateStore,
  state: Pick<DeliveryState, 'runId' | 'candidateSha' | 'specRevision'>,
): Promise<{ priorCandidateSha: string; priorRequestId: string; priorRetryFromRequestId?: string; reviewId: string } | undefined> {
  try {
    const raw = await store.readArtifact(state.runId, 'promoted-reverify.json');
    if (!raw) return undefined;
    const promoted = JSON.parse(raw);
    if (!promoted || !isSha(promoted.priorCandidateSha) || !isSafeId(promoted.priorRequestId) ||
        typeof promoted.reviewId !== 'string' || !/^[a-f0-9]{64}$/.test(promoted.reviewId)) return undefined;
    const committed = await store.readState<DeliveryState>(state.runId);
    if (!committed || committed.runId !== state.runId ||
        (committed.promotionReviewId !== promoted.reviewId && committed.reviewedFix?.approval.review_id !== promoted.reviewId &&
          !(await store.readEvents<{ review_id?: string; decision?: string }>(state.runId))
            .some(e => e.decision === 'fix' && e.review_id === promoted.reviewId))) return undefined;
    const record = JSON.parse(await store.readArtifact(state.runId, `qa-review-${promoted.reviewId}.json`) ?? 'null');
    if (record?.run !== state.runId || record.spec !== state.specRevision ||
        record.candidate !== promoted.priorCandidateSha || record.request !== promoted.priorRequestId ||
        record.review?.decision !== 'fix') return undefined;
    await assertDescendant(repo, promoted.priorCandidateSha, state.candidateSha);
    return promoted;
  } catch {
    return undefined;
  }
}

// A 0.5.7 landing may have run only the original parent checks. Reconstruct
// the missing check IDs from the matching, sealed child, never from QA prose.
export async function landedChecks(repo: string, original: OriginalRun, backend: GitLabTaskBackend) {
  const { store, state, saved: { recipe } } = original;
  const promoted = await readPromotedReverify(repo, store, state);
  const raw = await store.readArtifact(state.runId, 'repair-source.json');
  if (raw === undefined) {
    // Ordinary same-commit retries retain the checks in the saved recipe.
    // Only an actual transition to a new landing without a reviewed promotion requires a child journal.
    if (state.reverifyFromRunId) {
      const parentState = await store.readState<DeliveryState>(state.reverifyFromRunId);
      const expectedSha = promoted?.priorCandidateSha ?? state.candidateSha;
      if (parentState?.candidateSha !== expectedSha) {
        throw new Error('Missing linked repair source for changed candidate');
      }
    }
    return [];
  }
  const source = JSON.parse(raw);
  const child = await readReverifyRun(repo, source.child);
  const journal = await readJournal(child);
  const matchesLanded = source.landed === state.candidateSha || promoted?.priorCandidateSha === source.landed;
  if (!journal || !journal.next || journal.next.rework || journal.next.run !== state.runId ||
      journal.pair.parent.run !== state.reverifyFromRunId || journal.pair.parent.issue !== recipe.gitlabIssue ||
      journal.pair.parent.mr !== recipe.mrIid || journal.pair.parent.plan !== recipe.planKey ||
      journal.pair.parent.candidate !== source.previous || journal.landed !== source.landed ||
      !matchesLanded || child.state.stage !== 'Done' || child.state.qa !== 'passed' ||
      journal.pair.child.candidate !== child.state.candidateSha || journal.pair.child.request !== child.state.requestId ||
      journal.pair.child.issue !== child.saved.recipe.gitlabIssue) {
    throw new Error('Cannot verify the original linked repair check list');
  }
  const manifest = await requireRepairHandoff(repo, child);
  const issue = await backend.readRepairIssue(journal.pair.child.issue);
  if (issue.stage !== 'stage:repair-landed' || !isDeepStrictEqual(issue.task, manifest.task) ||
      !isDeepStrictEqual(issue.approval, manifest.approval) ||
      await checkRepairEvidence(repo, store, child.state, manifest) !== journal.pair.seal) {
    throw new Error('Cannot verify the linked repair approval or QA seal');
  }
  return retainedMandatoryChecks(repo, child, manifest);
}

export async function activeSupersedingRun(store: FileStateStore, runId: string) {
  return (await repairHistory(store, runId)).children[0];
}

export async function resolveEditableOrigin(repo: string, target: OriginalRun) {
  const history = await repairHistory(target.store, target.state.runId);
  const source = history.originId === target.state.runId ? target : await readReverifyRun(repo, history.originId);
  const recipe = source.saved.recipe;
  const origin = !recipe.verificationOnly && !recipe.reverify && recipe.fixProfile ? source : undefined;
  return { origin, ...history };
}

async function readBudget({ store, state, saved }: OriginalRun, limit: number) {
  const { usedAttempts, damagedRunIds } = await countReverifyAttempts(store, saved.recipe.planKey, state.candidateSha);
  return { limit, usedAttempts, damagedRunCount: damagedRunIds.length };
}

type Budget = Awaited<ReturnType<typeof readBudget>>;
const budgetWarning = ({ damagedRunCount }: Budget) => damagedRunCount ? ` · 存疑运行记录 ${damagedRunCount} 份` : '';
const limitMessage = (budget: Budget) => `[AW_REVERIFY_LIMIT] 同一候选已使用 ${budget.usedAttempts} 次复验，上限 ${budget.limit}${budgetWarning(budget)}。需要人工授权后使用 --force-reverify。`;
const requireBudget = (budget: Budget, force: boolean) => {
  if (budget.usedAttempts >= budget.limit && !force) throw new Error(limitMessage(budget));
};

function qaDescription(loaded: Loaded, name: string) {
  const config = loaded.config;
  const profile = Object.hasOwn(config.profiles, name) ? config.profiles[name] : undefined;
  return profile ? { profile: name, runtime: profile.runtime, model: profile.model, requestedEffort: profile.effort ?? null,
    where: profile.execution_target, environment: profile.environment_target, host: profile.agent_host,
    allowedTools: config.tool_profiles[profile.tool_profile]!.allowed_tools } : null;
}

// Preserve the command IDs, never their previous receipts. A new QA target
// may add checks, but dropping an old path rule or escalated policy must not turn a failure green.
export async function retainedBuildChecks(repo: string, original: OriginalRun, prior: HandoffManifest) {
  if (!prior.buildChecks) return [];
  validateBuildChecks(prior.buildChecks);
  const changes = await gitDiffEntries(repo, prior.base, original.state.candidateSha);
  return [...matchedBuildChecks(prior.buildChecks, changes)];
}

export async function retainedMandatoryChecks(repo: string, original: OriginalRun, prior: HandoffManifest): Promise<string[]> {
  const builds = await retainedBuildChecks(repo, original, prior);
  const dynamic = await candidateChecks({
    repo, task: prior.task, quickFixPolicy: prior.quickFixPolicy, buildChecks: prior.buildChecks,
    fixedCheckCommands: prior.fixedCheckCommands, supplementCommands: prior.supplementCommands,
  }, prior.base, original.state);
  let persisted: string[] = [];
  try {
    const raw = await original.store.readArtifact(original.state.runId, 'check-selection.json');
    const parsed = raw ? JSON.parse(raw) : undefined;
    if (Array.isArray(parsed?.checks) && (!parsed.candidate || parsed.candidate === original.state.candidateSha)) {
      persisted = parsed.checks.filter((id: unknown): id is string => typeof id === 'string' && Boolean(id.trim()));
    }
  } catch { /* Fall back to deterministic reconstruction from the locked manifest. */ }
  return [...new Set([
    ...(original.saved.recipe.fixedCheckCommands ?? []),
    ...(prior.fixedCheckCommands ?? []),
    ...builds,
    ...dynamic.fixedCheckCommands,
    ...persisted,
  ])];
}

// Preview and execution must agree about local mandatory checks. Only the
// authorized execution path reconstructs additional checks from sealed landings.
async function reverifyChecks(repo: string, config: Loaded['config'], original: OriginalRun, prior: HandoffManifest,
  inherited: readonly string[] = []) {
  const { task } = prior;
  const retained = await retainedMandatoryChecks(repo, original, prior);
  const { state, saved: { recipe } } = original;
  const selected = deriveDeliveryRecipe(config, recipe.planKey, { task }, state.candidateSha, { skipSelfCheck: true });
  const quick = config.delivery_policy?.quick_fix;
  const fixedCheckCommands = [...new Set([...retained, ...selected.fixedCheckCommands ?? [],
    ...inherited, ...(quick?.enabled ? quick.standard_checks ?? [] : [])])];
  const supplementCommands = selected.supplementCommands.filter(id => !fixedCheckCommands.includes(id));
  const testProfile = selected.testProfile;
  const target = (name: string) => config.execution_targets[config.profiles[name]!.execution_target]!;
  validateRecipeTargetCommands({ ...selected, fixedCheckCommands, supplementCommands },
    target(recipe.developProfile), target(testProfile), { skipSelfCheck: true });
  if (task.hotfix) checkProductionTargets(config, recipe.developProfile, testProfile);
  return { testProfile, fixedCheckCommands, supplementCommands };
}

async function assertReviewAllowsRecheck({ store, state, saved }: OriginalRun) {
  if ((state.reviewPending && state.reviewPending.last?.decision !== 'recheck') || state.reviewedFix) {
    throw new Error('[AW_QA_REVIEW] 总控须先核实缺陷并选择 recheck。已有返修批准时请继续原运行。');
  }
  if (!state.reviewPending) return;
  const review = state.reviewPending.last!;
  const decision = JSON.parse(await store.readArtifact(state.runId, 'qa-review-' + review.review_id + '.json') ?? 'null');
  if (decision?.run !== state.runId || decision.plan !== saved.recipe.planKey || decision.spec !== state.specRevision ||
      decision.candidate !== state.candidateSha || decision.request !== state.requestId ||
      decision.report !== state.reviewPending.report || !isDeepStrictEqual(decision.review, review)) {
    throw new Error('[AW_QA_REVIEW] 请核对原复验决定和交接记录。');
  }
  const { children, pending } = await repairHistory(store, state.runId);
  if (children.length) throw new Error('[AW_QA_REVIEW] 原运行已交接给复验运行 ' + children.join('、') + '，旧报告仅留作审计。');
  // An interrupted local launch may have consumed the final reservation
  // before persisting a single run state. Retry that exact reservation.
  if (!saved.recipe.gitlabIssue) {
    if (pending.length > 1) throw new Error('[AW_QA_REVIEW] 原复验存在多个未完成预留，请核对运行记录。');
    return pending[0];
  }
}

export async function checkReverify(opts: AuthorityOptions, original: OriginalRun, authority: Loaded, effective: Loaded) {
  const { projectRoot: repo } = opts;
  const { state, saved } = original;
  const authorization = await authorizeReverify(repo, original, authority, effective.config);
  const proposedName = effective.config.profiles.qa ? 'qa' : effective.config.default_profile;
  validateReverifyQa(effective.config, proposedName);
  const old = await loadConfig({ ...opts, runId: state.runId }).catch(() => undefined);
  const originalQa = old?.config_hash === saved.configHash ? qaDescription(old, saved.recipe.testProfile) : null;
  const readiness = await checkHandoff();
  return {
    runId: state.runId, planKey: saved.recipe.planKey, stage: state.stage, originalQa,
    originalQaDetail: originalQa ? '已按运行快照和原配置指纹还原。' : '无法按原指纹还原原 QA。请核对原运行的配置和快照。',
    proposedQa: qaDescription(effective, proposedName), authorization, ...readiness,
    detail: '预检只读，未切换 QA。模型访问、额度和 QA 结果均未验证。正式执行仍须在锁内重新鉴权并核对最新审批、归属和 GitLab MR。',
  };

  async function checkHandoff(): Promise<{ handoff: { status: 'waiting' | 'ready' | 'invalid' | 'limit'; detail: string }; budget: Budget | null }> {
    const result = (status: 'waiting' | 'ready' | 'invalid' | 'limit', detail: string, budget: Budget | null = null) =>
      ({ handoff: { status, detail }, budget });
    if (invalidStage(state.stage)) return result('invalid', missingHandoff);
    try {
      await assertNoPremerge(original.store, state.runId);
      await requirePublished(original.store, state);
      const retry = await assertReviewAllowsRecheck(original);
      const lease = await readLeaseOwner(repo, state.runId);
      if (lease.status === 'invalid') return result('invalid', '无法核对原运行的锁。请在原调度端查看运行状态。');
      if (lease.status === 'live' || lease.status === 'unknown_host') {
        return result('waiting', '原运行仍持锁。请等待安全交接节点并保留当前设置。');
      }
      const [raw, manifest] = await handoffFiles(original);
      const phase = state.stage === 'Paused' ? state.paused_from_stage : state.stage;
      if (!raw && ['ReadyForDev', 'Developing', 'StaticGating', 'SelfChecking', 'FixingProduct', 'FixingTest'].includes(phase ?? '')) {
        return result('waiting', '开发交接尚未完成。请保留当前设置并在交接后重新预检。');
      }
      if (!raw || !manifest) return result('invalid', missingHandoff);
      try {
        await checkRetainedDraft(repo, original, true);
      } catch {
        return result('invalid', unsubmitted);
      }
      const prior = await readCandidateHandoff(repo, original, raw, manifest);
      try {
        assertIndependentQaHost(effective.config, state.developer!.actual_host);
      } catch {
        return result('invalid', '项目要求开发与 QA 分属不同主机。请在符合要求且持有原归属的受信调度端复验。');
      }
      await reverifyChecks(repo, effective.config, original, prior);
      const budget = await readBudget(original, authority.config.max_reverify ?? 2);
      if (budget.usedAttempts - Number(Boolean(retry)) >= budget.limit) return result('limit', limitMessage(budget), budget);
      return result('ready', '本地候选和开发交接可核对。请在正式复验前确认原运行仍处于可切换节点。', budget);
    } catch (error) {
      if (error instanceof Error && /^\[AW_(?:PREMERGE_RESERVED|QA_REVIEW|PUBLICATION)\]/.test(error.message)) return result('invalid', error.message);
      if (error instanceof Error && error.message.startsWith('[AW_UNKNOWN_CHECK_COMMAND]')) {
        return result('invalid', '[AW_UNKNOWN_CHECK_COMMAND] 拟选 QA 目标缺少原候选或当前任务所需的检查。请先登记对应命令。');
      }
      return result('invalid', '本地交接、候选、保留草稿或拟选检查配置无法核实。请核对原运行的交接与配置。');
    }
  }
}

export async function reverify(opts: AuthorityOptions & { overridePath?: string }, runId: string, probe: boolean, force: boolean) {
  const repo = opts.projectRoot;
  return withLease(repo, runId, async () => {
    const original = await readReverifyRun(repo, runId);
    await assertNoPremerge(original.store, runId);
    await requirePublished(original.store, original.state);
    const retry = await assertReviewAllowsRecheck(original);
    const { state, saved } = original;
    const authority = await reverifyAuthority(opts);
    await checkRetainedDraft(repo, original, false);
    const [raw, manifest] = await handoffFiles(original);
    if (invalidStage(state.stage) || !raw || !manifest) throw new Error(missingHandoff);
    const prior = await readCandidateHandoff(repo, original, raw, manifest);

    const { config, config_hash, overrideSnapshot } = await loadConfig({ ...opts, planKey: saved.recipe.planKey });
    const authorization = await authorizeReverify(repo, original, authority, config);
    if (!authorization.allowed) throw new Error(authorization.diagnostic);
    const limit = authority.config.max_reverify ?? 2;
    assertIndependentQaHost(config, state.developer!.actual_host);
    const budget = await readBudget(original, limit);
    requireBudget({ ...budget, usedAttempts: budget.usedAttempts - Number(Boolean(retry)) }, force);

    const backend = taskBackend(repo, config);
    const approved = await backend.assertReady(saved.recipe.planKey);
    if (!isDeepStrictEqual(approved.task, prior.task) || !isDeepStrictEqual(approved.approval, prior.approval)) {
      throw new Error('Approved design or task changed since the candidate handoff');
    }
    if (saved.recipe.gitlabIssue && saved.recipe.gitlabIssue !== approved.id) throw new Error('Reverify requires the original task backend');
    const inherited = backend instanceof GitLabTaskBackend && saved.recipe.repairHosts
      ? await landedChecks(repo, original, backend) : [];
    const checks = await reverifyChecks(repo, config, original, prior, inherited);
    validateReverifyQa(config, checks.testProfile);
    const { origin, lineageFixes: priorFixes } = await resolveEditableOrigin(repo, original);
    const nextLineageFixes = {
      productFixes: priorFixes.productFixes + state.productFixes,
      testFixes: priorFixes.testFixes + state.testFixes,
      selfFixes: priorFixes.selfFixes + state.selfFixes,
    };
    const originFix = origin?.saved.recipe.fixProfile;
    const originDev = origin?.saved.recipe.developProfile;
    const canReviewReverifyDefect = Boolean(origin && originFix && originDev &&
      config.auto_fix !== false && authority.config.auto_fix !== false && prior.task.task_mode !== 'test_only' &&
      authority.config.profiles[originFix] && authority.config.profiles[originDev] &&
      isDeepStrictEqual(config.profiles[originFix], authority.config.profiles[originFix]) &&
      isDeepStrictEqual(config.profiles[originDev], authority.config.profiles[originDev]));
    const recipe: DeliveryRecipe = {
      ...saved.recipe, reworkOrigin: undefined, ...checks,
      candidateSha: state.candidateSha, developer: state.developer, fixProfile: undefined, verificationOnly: true, reverify: true,
    };
    const next = await beginDelivery(repo, config, config_hash, recipe, {
      runId: retry, recoverUnstarted: Boolean(retry), requestId: randomUUID(), overrideSnapshot: overrideSnapshot(), probe,
      lineageFixes: nextLineageFixes, canReviewReverifyDefect,
      reverifyFrom: { runId, requestId: state.requestId!, specRevision: state.specRevision!, task: prior.task, approval: prior.approval },
      reserveReverify: (nextRunId, beforeReserve) => reserveReverify(repo, original, nextRunId, limit, force, beforeReserve, Boolean(retry)),
    });
    console.log(JSON.stringify(next, null, 2));
    return next.exitCode;
  });
}

export async function reserveReverify(repo: string, original: OriginalRun, nextRunId: string, limit: number, force: boolean,
  beforeReserve?: () => Promise<void>, recoverReservation = false) {
  const { store, state, saved } = original;
  const { planKey } = saved.recipe, { candidateSha, runId } = state;
  const id = 'reverify-' + createHash('sha256').update(JSON.stringify([planKey, candidateSha])).digest('hex').slice(0, 32);
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return await withLease(repo, id, async lease => {
        if (recoverReservation) {
          const raw = await store.readArtifact(nextRunId, 'reverify-reservation.json');
          if (raw) {
            const saved = JSON.parse(raw);
            if (saved.planKey !== planKey || saved.candidateSha !== candidateSha || saved.reverifyFromRunId !== runId ||
                !Number.isSafeInteger(saved.reverifyDepth) || !Number.isSafeInteger(saved.reverifyAttempts) ||
                saved.reverifyAttempts < 1 || (!force && saved.reverifyAttempts > limit) ||
                (saved.reviewId && saved.reviewId !== state.reviewPending?.last?.review_id)) throw new Error('Invalid linked QA reservation');
            await beforeReserve?.();
            return { reverifyFromRunId: runId, reverifyDepth: saved.reverifyDepth, reverifyAttempts: saved.reverifyAttempts };
          }
        }
        const budget = await readBudget(original, limit);
        requireBudget(budget, force);
        // Check the current budget before probing, and charge only after a successful probe and handoff recheck.
        await beforeReserve?.();
        const warning = budgetWarning(budget);
        if (warning) console.error('复验次数核对' + warning);
        const attempt = { reverifyFromRunId: runId, reverifyDepth: await resolveReverifyDepth(store, runId) + 1,
          reverifyAttempts: budget.usedAttempts + 1 };
        await lease.fenced(async () => {
          await store.writeArtifact(nextRunId, 'reverify-reservation.json',
            JSON.stringify({ planKey, candidateSha, ...attempt, reviewId: state.reviewPending?.last?.review_id }));
          let children: string[] = [];
          try {
            const parsed = JSON.parse(await store.readArtifact(runId, 'reverify-children.json') ?? '[]');
            if (Array.isArray(parsed)) children = parsed.filter((x): x is string => typeof x === 'string');
          } catch { /* Recreate child index if absent or unreadable. */ }
          if (!children.includes(nextRunId)) children.push(nextRunId);
          await store.writeArtifact(runId, 'reverify-children.json', JSON.stringify(children));
        });
        return attempt;
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `Lease ${id} is already held` || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}
