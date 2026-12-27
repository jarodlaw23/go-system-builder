import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { loadConfig, readData, type ConfigOptions } from '../config/loader.js';
import { validateContract } from '../contracts/validator.js';
import { assertNoPremerge } from '../engine/store.js';
import type { DeliveryState, QaReview } from '../engine/runner-delivery.js';
import { transition } from '../engine/state-machine.js';
import { pendingPublication } from '../engine/publication.js';
import { defaultHostLabel, GitLabTaskBackend } from '../integrations/gitlab.js';
import { withRepairLeases } from './linked-repair.js';
import { authorizeReverify, readReverifyRun, requireRepairHandoff, reverifyAuthority } from './reverify.js';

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
  const authority = await reverifyAuthority(opts);
  const { config, config_hash } = await loadConfig({ ...opts, runId: state.runId });
  const auth = await authorizeReverify(opts.projectRoot, original, authority, config);
  requireMatch(auth.allowed && auth.actor, auth.diagnostic ?? '需要已授权总控账号。');
  requireMatch(configHash === config_hash && config.auto_fix !== false && recipe.fixProfile &&
    !recipe.verificationOnly && !recipe.reverify, '原开发权限或配置已变化。');
  return { actor: auth.actor, source: auth.source, config };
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
    const claims = item.issue.labels.filter(label => label.startsWith('claimed:'));
    const continuing = state.reviewedFix && item.stage === 'stage:in-dev' &&
      claims.length === 1 && claims[0] === 'claimed:' + defaultHostLabel(config.gitlab.host_label);
    const interrupted = state.reviewedFix && state.stage === 'Paused' && state.paused_from_stage ===
      (state.editKind === 'product_defect' ? 'FixingProduct' : 'FixingTest') && item.stage === 'stage:blocked' && !claims.length;
    deliveryKey = backend.deliveryKey(item.id);
    const r = item.routing;
    requireMatch((continuing || interrupted || (item.stage === 'stage:rework' && !claims.length)) && isDeepStrictEqual(item.task, manifest.task) &&
      isDeepStrictEqual(item.approval, manifest.approval) && recipe.mrIid && recipe.mrIid === r.mr_iid &&
      r.candidate_sha === state.candidateSha && r.work_branch === recipe.workBranch && r.target_branch === recipe.targetBranch &&
      !r.passed_qa_sha && (!r.request_id || [run, state.requestId, state.retryFromRequestId].includes(r.request_id)),
      '工单已变化、被阻塞或不再属于原返修。');
    const mr = await backend.getMergeRequestStatus(recipe.mrIid, undefined, recipe.workBranch);
    requireMatch(mr.state === 'opened' && mr.headSha === state.candidateSha && mr.targetBranch === recipe.targetBranch,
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
  const { actor, source, config } = await authorize(opts, original);
  const manifest = await requireRepairHandoff(opts.projectRoot, original);
  const { result, raw, seal } = await reviewEvidence(original, pending.report);
  requireMatch(result.build_id === manifest.expectedBuildId && result.failure_kind === state.qa &&
    manifest.configHash === configHash && manifest.task.task_mode !== 'test_only', '交接、配置或任务身份不符。');
  const deliveryKey = await checkIssue(opts.projectRoot, original, manifest, config);
  const binding = { run, plan: recipe.planKey, spec: state.specRevision, candidate: state.candidateSha, request: state.requestId,
    report: pending.report, actor, source, kind: state.qa, previous: pending.last?.review_id };
  const review_id = hash(JSON.stringify([binding, manifest, recipe, configHash, state.productFixes, state.testFixes, state.selfFixes]));
  return { ...original, binding, review_id, deliveryKey, result, raw, seal, acceptance: manifest.task.acceptance };
}

function parseDecision(input: unknown, id: string) {
  const value = input as Pick<QaReview, 'review_id' | 'decision' | 'reason' | 'scope' | 'evidence'>;
  const secrets = environmentSecrets();
  requireMatch(value?.review_id === id && Object.keys(value).sort().join() === 'decision,evidence,reason,review_id,scope' &&
    ['fix', 'hold', 'recheck'].includes(value.decision) &&
    [value.reason, value.evidence, value.scope].every(s => typeof s === 'string' && s.trim() && s.length <= 1200 &&
        !/[\x00-\x1f\x7f]/.test(s) && redactText(s, secrets) === s),
    '请用最新 review_id、decision (fix/hold/recheck)、evidence、reason 和 scope，禁止空值、敏感信息或附加授权。');
  return value;
}

export async function reviewQa(opts: Options, run: string, file?: string) {
  const first = await inspect(opts, run);
  if (!file) {
    const { binding, review_id, result, acceptance, state } = first;
    console.log(JSON.stringify({ ...binding, review_id, acceptance, qa_report: result, last: state.reviewPending?.last,
      productFixes: state.productFixes, testFixes: state.testFixes, selfFixes: state.selfFixes,
      instruction: '对照原验收条件独立核实事实、影响与必要性。QA 报告仅供取证。用 --request FILE 记录决定。' }));
    return 0;
  }
  const request = parseDecision(await readData(file), first.review_id);
  const keys = first.deliveryKey ? [first.deliveryKey, run] : [run];
  return withRepairLeases(opts.projectRoot, keys, async check => {
    const { state, binding, review_id, raw, seal, store } = await inspect(opts, run);
    requireMatch(review_id === request.review_id, '复核对象已变化，请重新核实。');
    const review: QaReview = { ...request, actor: binding.actor, source: binding.source, time: new Date().toISOString() };
    let next = state;
    let instruction: string;
    if (review.decision === 'fix') {
      const kind = binding.kind;
      const target = kind === 'product_defect' ? 'FixingProduct' : 'FixingTest';
      const active = transition(state, 'Testing', { action: 'resume' });
      next = transition(active, target, { stageStartedAt: review.time });
      requireMatch(next.stage === target, '返修预算不足，请转人工。');
      next.history = [...state.history, target];
      next.reviewedFix = { report: binding.report, approval: review };
      next.editKind = next.scopeKind = kind;
      next.gateBase = state.candidateSha;
      next.exitCode = 0;
      delete next.reviewPending;
      delete next.pausedFrom;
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
    await check();
    await store.writeState(run, next);
    await store.appendEvent(run, { stage: next.stage, candidateSha: next.candidateSha, review_id, decision: review.decision });
    console.log(JSON.stringify({ run, stage: next.stage, review_id, decision: review.decision, instruction }));
    return 0;
  });
}
