import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertDescendant, isSha } from '../integrations/git.js';
import { checkWriteScopeGate, relativePath, under, type WriteScope } from './gates.js';
import type { DeliveryInput, DeliveryState, QaReview } from './runner-delivery.js';
import type { FileStateStore } from './store.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const invalid = () => new Error('[AW_QA_REVIEW] 无法核实本轮返修授权，请核对原审批和交接记录。');

export function reviewPaths(review: QaReview) {
  if (!review.write_paths && !review.exclude_paths) return undefined;
  return {
    ...(review.write_paths && { write_paths: [...review.write_paths] }),
    ...(review.exclude_paths && { exclude_paths: [...review.exclude_paths] }),
  };
}

// The reason for an edit (e.g. self_check) is independent of its write authority.
// The legacy format has no active ID after the first commit. Recover only a
// matching persisted decision for the unfinished round, never a previous round.
export async function restoreRepairScope(store: FileStateStore, state: DeliveryState, input: DeliveryInput) {
  const start = state.history.lastIndexOf('ReadyForTest');
  const round = state.history.slice(start + 1);
  const fixing = round.find(s => s === 'FixingTest' || s === 'FixingProduct');
  if (!fixing) {
    if (state.activeReviewId || state.reviewedFix || state.activeReviewScope) throw invalid();
    return;
  }
  const kind = fixing === 'FixingTest' ? 'test_defect' : 'product_defect';
  if (state.scopeKind !== kind && !(state.scopeKind === 'development' && round.includes('Developing'))) throw invalid();
  state.scopeKind = kind;
  if (round.includes('Developing')) state.editKind = 'self_check';
  // A self-check resume skips StaticGating, including on legacy runs with
  // no review protocol. Check the last committed delta before trusting it.
  const verifyResume = async (base?: string, review?: QaReview) => {
    if (input.resumeStage !== 'SelfChecking' && input.resumeStage !== 'Developing') return;
    if (!base || !isSha(base)) throw invalid();
    await assertDescendant(input.repo, base, state.candidateSha);
    const delta = await checkWriteScopeGate(input.repo, base, state.candidateSha, editScope(input, kind, review));
    if (delta.exitCode) throw new Error(delta.reasons.join('; '));
  };
  if (!state.reviewedFix && !state.activeReviewId && !state.activeReviewScope &&
      !(input.reviewQaFindings && (kind === 'test_defect' || round.includes('Testing')))) {
    await verifyResume(state.gateBase);
    return;
  }
  let id = state.activeReviewId ?? state.reviewedFix?.approval.review_id;
  if (!id) {
    const events = await store.readEvents<{ decision?: string; review_id?: string; stage?: string }>(state.runId);
    const last = events.slice(events.findLastIndex(e => e.stage === 'ReadyForTest') + 1)
      .filter(e => e.decision === 'fix' && e.stage === fixing);
    if (last.length === 1) id = last[0]!.review_id;
  }
  if (!id || !/^[a-f0-9]{64}$/.test(id)) throw invalid();
  const record = JSON.parse(await store.readArtifact(state.runId, 'qa-review-' + id + '.json') ?? 'null');
  const review: QaReview = record?.review;
  if (record?.run !== state.runId || record.plan !== input.task.plan_key || record.spec !== input.approval.specRevision ||
      record.kind !== kind || review?.review_id !== id || review.decision !== 'fix' ||
      !isSha(record.candidate) || !isSha(state.gateBase!) || record.actor !== review.actor || record.source !== review.source ||
      !isDeepStrictEqual(state.activeReviewScope, reviewPaths(review)) ||
      (state.reviewedFix && (!isDeepStrictEqual(state.reviewedFix.approval, review) || state.reviewedFix.report !== record.report)) ||
      record.report !== digest(JSON.stringify([record.raw, record.seal]))) throw invalid();
  const result = JSON.parse(record.raw), seal = JSON.parse(record.seal);
  if (seal.digest !== digest(record.raw) || seal.requestId !== record.request || result.request_id !== record.request ||
      result.tested_commit !== record.candidate || result.status !== 'failed' || result.failure_kind !== kind) throw invalid();
  await assertDescendant(input.repo, record.candidate, state.gateBase!);
  await verifyResume(record.candidate, review);
  state.activeReviewId = id;
  return review;
}

export function editScope(input: DeliveryInput, kind: WriteScope['kind'], review?: QaReview): WriteScope {
  const { task, allowedFiles } = input;
  const paths = review?.write_paths ?? task.write_paths;
  if (review?.write_paths && (!paths.length || paths.some(path =>
    !task.write_paths.some(root => under(relativePath(path, true), relativePath(root, true)))))) {
    throw invalid();
  }
  return {
    kind, write_paths: paths,
    forbidden_paths: [...(task.forbidden_paths ?? []), ...(review?.exclude_paths ?? [])],
    allowed_files: allowedFiles,
  };
}
