import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { loadConfig, readData, type ConfigOptions } from '../config/loader.js';
import { validateContract } from '../contracts/validator.js';
import { relativePath, under } from '../engine/gates.js';
import { assertNoPremerge } from '../engine/store.js';
import type { DeliveryState, QaReview } from '../engine/runner-delivery.js';
import { repairLeaseKey } from '../engine/repair-history.js';
import { reviewPaths } from '../engine/repair-scope.js';
import { transition } from '../engine/state-machine.js';
import { pendingPublication } from '../engine/publication.js';
import { defaultHostLabel, GitLabTaskBackend } from '../integrations/gitlab.js';
import { withRepairLeases } from './linked-repair.js';
import { authorizeReverify, readPromotedReverify, readReverifyRun, requireRepairHandoff, resolveEditableOrigin, reverifyAuthority } from './reverify.js';

type Options = Pick<ConfigOptions, 'projectRoot' | 'globalPath' | 'overridePath'>;
type Original = Awaited<ReturnType<typeof readReverifyRun>>;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const filename = (id: string) => 'qa-review-' + id + '.json';
function requireMatch(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error('[AW_QA_REVIEW] ' + message);
}

export async function reviewEvidence({ state, store }: Original, expected: string) {
  const [raw, seal] = await Promise.all(['result.json', 'result-seal.json'].map(name => store.readArtifact(state.runId, name)));
  requireMatch(raw && seal && hash(JSON.stringify([raw, seal])) === expected, '原始报告或封存记录已变化。');
  const result = JSON.parse(raw), proof = JSON.parse(seal);
  validateContract('result', result);
  requireMatch(state.requestId && result.request_id === state.requestId && proof.requestId === state.requestId &&
    proof.digest === hash(raw) && result.tested_commit === state.candidateSha && result.status === 'failed' &&
    ['product_defect', 'test_defect'].includes(result.failure_kind), '报告未绑定原候选和请求。');
  return { raw, seal, result };
}

async function authorize(opts: Options, original: Original) {
  const { state, saved: { recipe, configHash }, store } = original;
  await assertNoPremerge(store, state.runId);
  const { origin, lineageFixes, children, total, passed } = await resolveEditableOrigin(opts.projectRoot, original);
  const supersededBy = children[0];
  requireMatch(!supersededBy, '原运行已交接给复验运行 ' + supersededBy + '，旧报告仅留作审计。请按最新运行处理。');
  const authority = await reverifyAuthority(opts);
  const { config, config_hash } = await loadConfig({ ...opts, runId: state.runId });
  const auth = await authorizeReverify(opts.projectRoot, original, authority, config);
  requireMatch(auth.allowed && auth.actor, auth.diagnostic ?? '需要已授权总控账号。');
  requireMatch(configHash === config_hash && config.auto_fix !== false && authority.config.auto_fix !== false,
    '原开发权限或配置已变化。');
  if (!config.gitlab) {
    requireMatch(!passed, '同任务已有通过独立 QA 的复验运行 ' + passed + '，旧失败报告仅留作审计。');
  }
  if (state.reviewedFix) {
    requireMatch(total.productFixes <= 2 && total.testFixes <= 2 && total.selfFixes <= 1 &&
      total.productFixes + total.testFixes + total.selfFixes <= 3, '原单累计返修已超限，请人工核对。');
  }
  let fixProfile = recipe.fixProfile;
  let developProfile = recipe.developProfile;
  if (state.reverifyFromRunId || recipe.verificationOnly || recipe.reverify || !fixProfile) {
    requireMatch(state.reverifyFromRunId && origin && origin.saved.recipe.fixProfile && origin.saved.recipe.developProfile,
      '缺少原开发与修复授权，纯只读验证运行不能启动返修。');
    fixProfile = origin.saved.recipe.fixProfile;
    developProfile = origin.saved.recipe.developProfile;
    requireMatch((recipe.reverify || (recipe.fixProfile === fixProfile && recipe.developProfile === developProfile)) &&
      authority.config.profiles[fixProfile] && authority.config.profiles[developProfile] &&
      isDeepStrictEqual(config.profiles[fixProfile], authority.config.profiles[fixProfile]) &&
      isDeepStrictEqual(config.profiles[developProfile], authority.config.profiles[developProfile]),
      '原开发或修复角色配置已变化。');
  }
  return { actor: auth.actor, source: auth.source, config, origin, lineageFixes, fixProfile, developProfile };
}

// Recheck the sealed report and the dispatcher's authority before launching a reviewed edit,
// including recovery after a crash between recording approval and starting the editor.
export async function checkReviewedFix(opts: Options, state: DeliveryState) {
  const original = await readReverifyRun(opts.projectRoot, state.runId);
  const reviewed = state.reviewedFix;
  requireMatch(reviewed && reviewed.approval.decision === 'fix' && isDeepStrictEqual(original.state, state), '审批记录已变化。');
  const { actor, source, config } = await authorize(opts, original);
  const manifest = JSON.parse(await original.store.readArtifact(state.runId, 'delivery-input.json') ?? 'null');
  requireMatch(manifest?.configHash === original.saved.configHash && manifest?.reviewQaFindings, '原审批清单不匹配。');
  await checkIssue(opts.projectRoot, original, manifest, config);
  const { result, raw, seal } = await reviewEvidence(original, reviewed.report);
  const record = JSON.parse(await original.store.readArtifact(state.runId, filename(reviewed.approval.review_id)) ?? 'null');
  requireMatch(actor === reviewed.approval.actor && source === reviewed.approval.source && state.editKind === result.failure_kind &&
    record?.raw === raw && record.seal === seal && record.run === state.runId && record.spec === state.specRevision &&
    isDeepStrictEqual(record.review, reviewed.approval), '原审批人、缺陷或证据不符。');
}

async function checkIssue(repo: string, original: Original, manifest: Awaited<ReturnType<typeof requireRepairHandoff>>,
  config: Awaited<ReturnType<typeof loadConfig>>['config']) {
  const { state, saved: { recipe } } = original;
  const run = state.runId;
  let deliveryKey: string | undefined;
  if (config.gitlab) {
    const backend = new GitLabTaskBackend(repo, config.gitlab, undefined, config.delivery_policy);
    requireMatch(await pendingPublication(original.store, run) === undefined, '请先执行 resume --run ' + run + ' 补齐报告。');
    const item = state.reviewedFix ? await backend.getEntry(recipe.planKey) : await backend.readRepairIssue(recipe.gitlabIssue!);
    requireMatch(item && item.id === recipe.gitlabIssue && item.issue.state === 'opened', '原工单不可用。');
    requireMatch(await backend.ownsDelivery(item.id, run), '原单归属已转移至新运行。');
    const claims = item.issue.labels.filter(label => label.startsWith('claimed:'));
    const continuing = state.reviewedFix && item.stage === 'stage:in-dev' &&
      claims.length === 1 && claims[0] === 'claimed:' + defaultHostLabel(config.gitlab.host_label);
    const interrupted = state.reviewedFix && state.stage === 'Paused' && state.paused_from_stage ===
      (state.editKind === 'product_defect' ? 'FixingProduct' : 'FixingTest') && item.stage === 'stage:blocked' && !claims.length;
    deliveryKey = backend.deliveryKey(item.id);
    const r = item.routing;
    const finalTarget = recipe.finalTargetBranch ?? r.final_target_branch;
    const routingTargetOk = r.target_branch === recipe.targetBranch ||
      await backend.isAllowedMrTarget(recipe.planKey, r.target_branch, recipe.targetBranch, finalTarget);
    requireMatch((continuing || interrupted || (item.stage === 'stage:rework' && !claims.length)) && isDeepStrictEqual(item.task, manifest.task) &&
      isDeepStrictEqual(item.approval, manifest.approval) && recipe.mrIid && recipe.mrIid === r.mr_iid &&
      r.candidate_sha === state.candidateSha && r.work_branch === recipe.workBranch && routingTargetOk &&
      !r.passed_qa_sha && (!r.request_id || [run, state.requestId, state.retryFromRequestId].includes(r.request_id)),
      '工单已变化、被阻塞或不再属于原返修。');
    // Missing request IDs are legal on legacy issues only when the recorded
    // handoff agrees. Check the same binding on preview and under both leases.
    await backend.checkPublication(run, item, await backend.publicationRecord(run));
    const mr = await backend.getMergeRequestStatus(recipe.mrIid, undefined, recipe.workBranch);
    requireMatch(mr.state === 'opened' && mr.headSha === state.candidateSha &&
      await backend.isAllowedMrTarget(recipe.planKey, mr.targetBranch, recipe.targetBranch, finalTarget),
      'MR 已变化。');
  }
  return deliveryKey;
}

async function inspect(opts: Options, run: string) {
  const original = await readReverifyRun(opts.projectRoot, run);
  const { state, saved: { recipe, configHash } } = original;
  const pending = state.reviewPending;
  requireMatch(pending && state.stage === 'Paused' && state.paused_from_stage === 'Testing' &&
    (state.qa === 'product_defect' || state.qa === 'test_defect'), '没有待总控复核的自动返修。请先查询 status。');
  const { actor, source, config, lineageFixes, fixProfile, developProfile } = await authorize(opts, original);
  const manifest = await requireRepairHandoff(opts.projectRoot, original);
  if (state.reverifyFromRunId) {
    requireMatch(recipe.reverify
      ? recipe.verificationOnly && manifest.reverify && manifest.canReviewReverifyDefect
      : await readPromotedReverify(opts.projectRoot, original.store, state),
      '原复验没有可核实的返修权限，请核对原始交接。');
  }
  const { result, raw, seal } = await reviewEvidence(original, pending.report);
  requireMatch(result.build_id === manifest.expectedBuildId && result.failure_kind === state.qa &&
    manifest.configHash === configHash && manifest.task.task_mode !== 'test_only', '交接、配置或任务身份不符。');
  const deliveryKey = await checkIssue(opts.projectRoot, original, manifest, config);
  const totalFixes = {
    productFixes: lineageFixes.productFixes + state.productFixes,
    testFixes: lineageFixes.testFixes + state.testFixes,
    selfFixes: lineageFixes.selfFixes + state.selfFixes,
  };
  const binding = { run, plan: recipe.planKey, spec: state.specRevision, candidate: state.candidateSha, request: state.requestId,
    report: pending.report, actor, source, kind: state.qa, previous: pending.last?.review_id };
  const review_id = hash(JSON.stringify([binding, manifest, recipe, configHash, totalFixes.productFixes, totalFixes.testFixes, totalFixes.selfFixes]));
  return { ...original, binding, review_id, deliveryKey, result, raw, seal, manifest,
    acceptance: manifest.task.acceptance, lineageFixes, totalFixes, fixProfile, developProfile, config };
}

const normalizeRule = (path: unknown): string | undefined => {
  if (typeof path !== 'string' || path.trim() !== path || !path.length || path.length > 240 ||
      path.startsWith('/') || /[\x00-\x1f\x7f\\*?\[\]{}:]/.test(path) ||
      /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(path)) return undefined;
  try {
    return relativePath(path, true);
  } catch {
    return undefined;
  }
};
const sameOrUnder = (child: string, root: string) => under(relativePath(child, true), relativePath(root, true));
const overlapsRule = (a: string, b: string) => sameOrUnder(a, b) || sameOrUnder(b, a);

function parseDecision(input: unknown, id: string, manifest: Awaited<ReturnType<typeof requireRepairHandoff>>) {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  const required = ['decision', 'evidence', 'reason', 'review_id', 'scope'];
  const optional = ['accepted', 'excluded', 'write_paths', 'exclude_paths'];
  const secrets = environmentSecrets();
  const cleanText = (s: unknown, max: number): s is string =>
    typeof s === 'string' && Boolean(s.trim()) && s.length <= max && !/[\x00-\x1f\x7f]/.test(s) && redactText(s, secrets) === s;
  const cleanList = (list: unknown, max: number): list is string[] =>
    Array.isArray(list) && list.length > 0 && list.length <= 16 && list.every(item => cleanText(item, max));
  requireMatch(record && record.review_id === id && required.every(k => Object.hasOwn(record, k)) &&
    Object.keys(record).every(k => required.includes(k) || optional.includes(k)) &&
    ['fix', 'hold', 'recheck'].includes(String(record.decision)) &&
    [record.reason, record.evidence, record.scope].every(s => cleanText(s, 1200)),
    '请用最新 review_id、decision (fix/hold/recheck)、evidence、reason 和 scope，禁止空值、敏感信息或附加授权。');
  const decision = record.decision as QaReview['decision'];
  if (decision !== 'fix') {
    requireMatch(record.write_paths === undefined && record.exclude_paths === undefined,
      '仅 decision="fix" 时可指定收窄后的 write_paths 或 exclude_paths。');
  }
  if (record.accepted !== undefined) requireMatch(cleanList(record.accepted, 400), 'accepted 须为 1-16 条非空脱敏说明。');
  if (record.excluded !== undefined) requireMatch(cleanList(record.excluded, 400), 'excluded 须为 1-16 条非空脱敏说明。');
  let write_paths: string[] | undefined;
  let exclude_paths: string[] | undefined;
  if (record.write_paths !== undefined) {
    requireMatch(Array.isArray(record.write_paths) && record.write_paths.length > 0 && record.write_paths.length <= 64 &&
      record.write_paths.every(p => {
        const clean = normalizeRule(p);
        return clean !== undefined && redactText(p as string, secrets) === p &&
          manifest.task.write_paths.some(allowed => sameOrUnder(clean, allowed)) &&
          !(manifest.task.forbidden_paths ?? []).some(forb => overlapsRule(clean, forb)) &&
          (!manifest.allowedFiles || (!(p as string).endsWith('/') && manifest.allowedFiles.includes(clean)));
      }),
      'write_paths 只能缩小到原任务已批准路径的子集，不得扩权或触碰禁改路径。');
    write_paths = [...new Set(record.write_paths as string[])];
  }
  if (record.exclude_paths !== undefined) {
    requireMatch(Array.isArray(record.exclude_paths) && record.exclude_paths.length > 0 && record.exclude_paths.length <= 64 &&
      record.exclude_paths.every(p => normalizeRule(p) !== undefined && redactText(p as string, secrets) === p),
      'exclude_paths 须为有效相对路径列表。');
    exclude_paths = [...new Set(record.exclude_paths as string[])];
    const effective = write_paths ?? manifest.task.write_paths;
    requireMatch(effective.some(w => !exclude_paths!.some(ex => sameOrUnder(w, ex))),
      'exclude_paths 不能排除全部可写路径。');
  }
  return {
    review_id: id, decision, reason: record.reason as string, scope: record.scope as string, evidence: record.evidence as string,
    ...(record.accepted !== undefined ? { accepted: record.accepted as string[] } : {}),
    ...(record.excluded !== undefined ? { excluded: record.excluded as string[] } : {}),
    ...(write_paths ? { write_paths } : {}),
    ...(exclude_paths ? { exclude_paths } : {}),
  };
}

export async function reviewQa(opts: Options, run: string, file?: string) {
  const first = await inspect(opts, run);
  if (!file) {
    const { binding, review_id, result, acceptance, state, totalFixes } = first;
    console.log(JSON.stringify({ ...binding, review_id, acceptance, qa_report: result, last: state.reviewPending?.last,
      productFixes: totalFixes.productFixes, testFixes: totalFixes.testFixes, selfFixes: totalFixes.selfFixes,
      instruction: '对照原验收条件独立核实事实、影响与必要性。QA 报告仅供取证。用 --request FILE 记录决定。' }));
    return 0;
  }
  const request = parseDecision(await readData(file), first.review_id, first.manifest);
  const keys = first.deliveryKey ? [first.deliveryKey, run] : [run];
  keys.push(repairLeaseKey(first.binding.plan, first.binding.spec!));
  return withRepairLeases(opts.projectRoot, keys, async check => {
    const { state, saved, binding, review_id, raw, seal, store, lineageFixes, fixProfile, developProfile, config, manifest } = await inspect(opts, run);
    requireMatch(review_id === request.review_id, '复核对象已变化，请重新核实。');
    const review: QaReview = { ...request, actor: binding.actor, source: binding.source, time: new Date().toISOString() };
    let next = state;
    let instruction: string;
    let promoteEditable: { localRecipe: string; manifestBody: string; promotionBody: string } | undefined;
    if (review.decision === 'fix') {
      const kind = binding.kind;
      const target = kind === 'product_defect' ? 'FixingProduct' : 'FixingTest';
      const active = transition(state, 'Testing', { action: 'resume' });
      next = transition(active, target, { stageStartedAt: review.time, priorFixes: lineageFixes });
      requireMatch(next.stage === target, '返修预算不足，请转人工。');
      next.history = [...state.history, target];
      next.reviewedFix = { report: binding.report, approval: review };
      next.activeReviewId = review_id;
      next.activeReviewScope = reviewPaths(review);
      next.editKind = next.scopeKind = kind;
      next.gateBase = state.candidateSha;
      next.exitCode = 0;
      delete next.reviewPending;
      delete next.pausedFrom;
      if (saved.recipe.reverify || saved.recipe.verificationOnly || !saved.recipe.fixProfile) {
        const rawManifest = manifest;
        next.promotionReviewId = review_id;
        requireMatch(rawManifest && rawManifest.configHash === saved.configHash && state.requestId, '原运行清单损坏。');
        const upgradedRecipe = { ...saved.recipe, developProfile, fixProfile, verificationOnly: undefined, reverify: undefined };
        delete upgradedRecipe.verificationOnly;
        delete upgradedRecipe.reverify;
        const upgradedManifest = {
          ...rawManifest,
          fastFixOnCheckFailure: config.fast_fix_on_check_failure !== false && Boolean(fixProfile),
          lineageFixes,
        };
        delete upgradedManifest.reverify;
        delete upgradedManifest.canReviewReverifyDefect;
        promoteEditable = {
          localRecipe: JSON.stringify({ recipe: upgradedRecipe, configHash: saved.configHash }),
          manifestBody: JSON.stringify(upgradedManifest),
          promotionBody: JSON.stringify({
            priorCandidateSha: state.candidateSha,
            priorRequestId: state.requestId,
            ...(state.retryFromRequestId ? { priorRetryFromRequestId: state.retryFromRequestId } : {}),
            reviewId: review_id,
            before: { saved, manifest },
          }),
        };
      }
      instruction = next.reason = '总控已批准限定范围。resume --run ' + run;
    } else {
      next.reviewPending!.last = review;
      instruction = next.reason = review.decision === 'hold'
        ? '总控暂缓，保留原报告。补证后重新 review-qa --run ' + run
        : '总控有异议，仍需独立复验。reverify --run ' + run;
    }
    // Write the original sealed report first. Only the atomic state replacement grants permission.
    await check();
    await store.writeArtifact(run, filename(review_id), JSON.stringify({ ...binding, raw, seal, review }));
    if (promoteEditable) {
      await store.writeArtifact(run, 'promoted-reverify.json', promoteEditable.promotionBody);
      await store.writeArtifact(run, 'local-recipe.json', promoteEditable.localRecipe);
      await store.writeArtifact(run, 'delivery-input.json', promoteEditable.manifestBody);
    }
    await check();
    await store.writeState(run, next);
    await store.appendEvent(run, { stage: next.stage, candidateSha: next.candidateSha, review_id, decision: review.decision });
    console.log(JSON.stringify({ run, stage: next.stage, review_id, decision: review.decision, instruction }));
    return 0;
  });
}
