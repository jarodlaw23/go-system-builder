import { createHash } from 'node:crypto';
import { assertDescendant, isSha } from '../integrations/git.js';
import { isSafeId } from './lease.js';
import type { DeliveryState, DeliveryInput } from './runner-delivery.js';
import type { FileStateStore } from './store.js';

const keys = ['productFixes', 'testFixes', 'selfFixes'] as const;
type Counts = Pick<DeliveryState, typeof keys[number]>;
const empty = (): Counts => ({ productFixes: 0, testFixes: 0, selfFixes: 0 });
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('[AW_REPAIR_HISTORY] 原单返修归属或历史计数不完整，请核对原运行、复验和返修记录。');
}
function add(sum: Counts, counts: Counts, sign = 1) {
  for (const key of keys) {
    ensure(Number.isSafeInteger(counts[key]) && counts[key] >= 0);
    sum[key] += counts[key] * sign;
    ensure(Number.isSafeInteger(sum[key]) && sum[key] >= 0);
  }
  return sum;
}

export function repairLeaseKey(plan: string, spec: string) {
  return 'repairs-' + createHash('sha256').update(JSON.stringify([plan, spec])).digest('hex');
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

type Recipe = { planKey: string; baseSha?: string; gitlabIssue?: string; mrIid?: number; reverify?: boolean; reworkOrigin?: string };
type Reservation = { planKey: string; reverifyFromRunId: string; candidateSha: string; reviewId?: string };
async function readNode(store: FileStateStore, id: string) {
  let damaged = false;
  async function read<T>(file: string) {
    try {
      const raw = await store.readArtifact(id, file);
      if (raw === undefined) return;
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as T;
    } catch { /* Only damage in the selected delivery should block it. */ }
    damaged = true;
  }
  const [state, manifest, saved, held, rework] = await Promise.all([
    read<DeliveryState>('state.json'), read<DeliveryInput>('delivery-input.json'),
    read<{recipe: Recipe}>('local-recipe.json'), read<Reservation>('reverify-reservation.json'),
    read<{parent: string}>('rework-source.json'),
  ]);
  const recipe = saved?.recipe;
  const parents = new Set([state?.reverifyFromRunId, state?.archivedReverify?.reverifyFromRunId, manifest?.reverifyFromRunId, held?.reverifyFromRunId,
    recipe?.reworkOrigin, rework?.parent].filter((p): p is string => p !== undefined));
  return { id, state, manifest, recipe, held, rework, parents, damaged };
}
type Node = Awaited<ReturnType<typeof readNode>>;
type Run = Node & { state: DeliveryState; manifest: DeliveryInput; recipe: Recipe };

// Follow both directions. Parent links survive a lost child index, and the
// index exposes an unreadable child that must not silently refund a repair.
// Separate starts of the same plan (and separate versions) are not siblings.
export async function repairHistory(store: FileStateStore, runId: string) {
  const nodes = new Map<string, Node>();
  const children = new Map<string, Set<string>>();
  for (const id of await store.listRunIds()) {
    const node = await readNode(store, id);
    nodes.set(id, node);
    for (const parent of node.parents) {
      if (!children.has(parent)) children.set(parent, new Set());
      children.get(parent)!.add(id);
    }
  }
  const target = nodes.get(runId);
  ensure(target?.state?.specRevision && target.recipe?.planKey);
  // A disconnected reverify of this exact task has no provable root.
  // Refuse to give it a fresh budget, even if the parent index is gone.
  for (const node of nodes.values()) {
    if (node.state?.specRevision === target.state.specRevision &&
        node.recipe?.planKey === target.recipe.planKey &&
        (node.recipe.gitlabIssue ?? null) === (target.recipe.gitlabIssue ?? null) &&
        node.recipe.mrIid === target.recipe.mrIid &&
        (node.state.reverifyDepth || node.manifest?.reverify || node.recipe.reverify)) {
      ensure(node.parents.size === 1 && node.state.reverifyFromRunId && nodes.get(node.state.reverifyFromRunId)?.state);
    }
  }
  const runs = new Map<string, Run>();
  const total = empty(), superseding: string[] = [];
  const pending: string[] = [];
  const queue = new Set([runId]);
  for (const id of queue) {
    const node = nodes.get(id);
    ensure(node);
    const { state, manifest, recipe, held, parents, rework } = node;
    ensure(!node.damaged && parents.size <= 1);
    if (!state) {
      // A reservation can be written before runDelivery's first checkpoint.
      // Events or sealed evidence mean that the checkpoint was subsequently lost.
      ensure((held || rework) && await store.readArtifact(id, 'events.jsonl') === undefined &&
        await store.readArtifact(id, 'handoff.json') === undefined);
      if (held?.reverifyFromRunId === runId && held.planKey === target.recipe.planKey &&
          held.candidateSha === target.state.candidateSha &&
          (!held.reviewId || held.reviewId === target.state.reviewPending?.last?.review_id)) pending.push(id);
      continue;
    }
    ensure(state.runId === id && state.stage &&
      recipe && recipe.planKey === target.recipe.planKey && (recipe.gitlabIssue ?? null) === (target.recipe.gitlabIssue ?? null) &&
      recipe.mrIid === target.recipe.mrIid && manifest && manifest.task?.plan_key === recipe.planKey &&
      manifest.approval?.specRevision === state.specRevision && (!held || held.planKey === recipe.planKey));
    // An approved design change keeps the same run ID. The old reservation
    // remains a consumed handoff and only its original charges belong there.
    const archived = state.archivedReverify;
    if (archived) {
      const prior = nodes.get(archived.reverifyFromRunId);
      ensure(!state.reverifyFromRunId && !recipe.reworkOrigin && !manifest.reverifyFromRunId &&
        !manifest.lineageFixes && archived.oldSpecRevision !== state.specRevision &&
        prior?.state?.specRevision === archived.oldSpecRevision && prior?.recipe?.planKey === recipe.planKey &&
        (prior.recipe.gitlabIssue ?? null) === (recipe.gitlabIssue ?? null) && prior.recipe.mrIid === recipe.mrIid &&
        isSha(archived.oldCandidateSha) && recipe.baseSha === state.specRevision &&
        state.history.some((s, i) => s === 'PausedDesign' && state.history[i + 1] === 'ReadyForDev'));
      if (archived.oldSpecRevision === target.state.specRevision) {
        add(total, archived);
        if (archived.reverifyFromRunId === runId) superseding.push(id);
        continue;
      }
    }
    ensure(state.specRevision === target.state.specRevision);
    const parent = state.reverifyFromRunId ?? recipe.reworkOrigin;
    ensure((archived || !parents.size || parent && parents.has(parent)) &&
      (!recipe.reverify && !manifest.reverify && !state.reverifyDepth || state.reverifyFromRunId) &&
      (!state.reworkLanding || recipe.reworkOrigin) && (!rework || recipe.reworkOrigin === rework.parent));
    if (parent) {
      ensure(isSafeId(parent) && nodes.get(parent)?.state && parent !== id);
      queue.add(parent);
    }
    if (state.reverifyFromRunId === runId) superseding.push(id);
    runs.set(id, { ...node, state, manifest, recipe });
    for (const child of children.get(id) ?? []) queue.add(child);
    const raw = await store.readArtifact(id, 'reverify-children.json');
    if (raw !== undefined) {
      let indexed: unknown;
      try { indexed = JSON.parse(raw); } catch { ensure(false); }
      ensure(Array.isArray(indexed));
      for (const child of indexed) {
        ensure(typeof child === 'string' && isSafeId(child) && child !== id);
        const saved = nodes.get(child);
        ensure(!saved?.state || (saved.state.reverifyFromRunId ?? saved.state.archivedReverify?.reverifyFromRunId) === id);
        queue.add(child);
      }
    }
  }

  // A rework run already starts with its predecessor's cumulative counts.
  // Older starts copied the direct reverify chain up to the previous rework.
  function ancestry(id: string) {
    const seen = new Set<string>(), counts = empty();
    for (;;) {
      const run = runs.get(id);
      ensure(run && !seen.has(id));
      seen.add(id);
      add(counts, run.state);
      if (!run.state.reverifyFromRunId) return { originId: id, counts };
      id = run.state.reverifyFromRunId;
    }
  }
  for (const run of runs.values()) {
    const { state, recipe } = run;
    ensure(state.productFixes <= 2 && state.testFixes <= 2 && state.selfFixes <= 1 &&
      state.productFixes + state.testFixes + state.selfFixes <= 3);
    const local = add(empty(), state);
    if (recipe.reworkOrigin) {
      ensure(state.reworkLanding && !state.reverifyFromRunId);
      const legacy = ancestry(recipe.reworkOrigin).counts;
      const inherited = state.reworkPriorFixes ?? legacy;
      add(add(empty(), inherited), legacy, -1);
      add(local, inherited, -1);
      ensure(local.productFixes >= 1);
    }
    add(total, local);
  }
  for (const run of runs.values()) {
    const others = add(add(empty(), total), run.state, -1);
    if (run.manifest.lineageFixes) add(others, run.manifest.lineageFixes, -1);
  }
  const { originId } = ancestry(runId);
  const passed = [...nodes.values()].find(({ id, state, recipe }) => id !== runId && state?.qa === 'passed' &&
    state.specRevision === target.state!.specRevision && recipe?.planKey === target.recipe!.planKey &&
    (state.stage === 'AwaitingMerge' || state.stage === 'Done'));
  return { originId, passed: passed?.id, total, lineageFixes: add(add(empty(), total), target.state, -1),
    children: superseding, pending };
}
