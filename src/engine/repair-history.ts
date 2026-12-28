import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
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

type Recipe = { planKey: string; baseSha?: string; candidateSha?: string; gitlabIssue?: string; mrIid?: number; reverify?: boolean; reworkOrigin?: string };
type Reservation = {
  planKey: string; reverifyFromRunId: string; candidateSha: string; reviewId?: string;
  specRevision?: string; reverifyDepth: number; reverifyAttempts: number;
};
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
    read<DeliveryState>('state.json'), read<DeliveryInput & { base: string }>('delivery-input.json'),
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

function sameDelivery(recipe: Recipe | undefined, target: Recipe): recipe is Recipe {
  return recipe?.planKey === target.planKey && (recipe.gitlabIssue ?? null) === (target.gitlabIssue ?? null) &&
    recipe.mrIid === target.mrIid;
}

function validateCharges(counts: Counts) {
  const local = add(empty(), counts);
  ensure(local.productFixes <= 2 && local.testFixes <= 2 && local.selfFixes <= 1 &&
    local.productFixes + local.testFixes + local.selfFixes <= 3);
  return local;
}

function checkRun(node: Node | undefined, target: Recipe): asserts node is Run {
  ensure(node && !node.damaged && node.parents.size <= 1);
  const { state, manifest, recipe, held } = node;
  ensure(state?.runId === node.id && state.stage && state.specRevision && sameDelivery(recipe, target) &&
    manifest?.task?.plan_key === recipe.planKey && manifest.approval?.specRevision === state.specRevision);
  const archived = state.archivedReverify;
  if (held) ensure(held.planKey === recipe.planKey &&
    (held.specRevision === undefined || held.specRevision === (archived?.oldSpecRevision ?? state.specRevision)) &&
    held.reverifyFromRunId === (state.reverifyFromRunId ?? archived?.reverifyFromRunId));
  if (archived) {
    ensure(!state.reverifyFromRunId && !recipe.reworkOrigin && !manifest.reverifyFromRunId &&
      !manifest.lineageFixes && archived.oldSpecRevision !== state.specRevision &&
      isSha(archived.oldCandidateSha) && recipe.baseSha === state.specRevision &&
      Array.isArray(state.history) && state.history.some((s, i) => s === 'PausedDesign' && state.history[i + 1] === 'ReadyForDev'));
    validateCharges(archived);
  }
}

// A local launch can stop after reserving an attempt but before the first
// state checkpoint. Only the reservation and pre-start files can exist then.
async function checkReservation(store: FileStateStore, node: Node | undefined, parent: Run,
  spec = parent.state.specRevision, candidate = parent.state.candidateSha, review = parent.state.reviewPending?.last?.review_id) {
  ensure(node && !node.damaged && !node.state && !node.rework && node.parents.size === 1 && !parent.recipe.gitlabIssue);
  const { held, recipe, manifest } = node;
  ensure(held && held.planKey === parent.recipe.planKey && held.reverifyFromRunId === parent.id &&
    held.candidateSha === candidate && (held.specRevision === undefined || held.specRevision === spec) &&
    (held.reviewId === undefined || held.reviewId === review) &&
    Number.isSafeInteger(held.reverifyAttempts) && held.reverifyAttempts > 0 &&
    held.reverifyDepth === (parent.state.reverifyDepth ?? parent.held?.reverifyDepth ?? 0) + 1);
  const files = await readdir(await store.artifactDirectory(node.id));
  ensure(files.includes('reverify-reservation.json') && files.every(name =>
    ['reverify-reservation.json', 'delivery-input.json', 'local-recipe.json', 'override.json'].includes(name)));
  if (files.includes('delivery-input.json')) ensure(manifest?.reverify && manifest.reverifyFromRunId === parent.id &&
    manifest.approval?.specRevision === spec && manifest.task?.plan_key === held.planKey &&
    manifest.reverifyDepth === held.reverifyDepth && manifest.reverifyAttempts === held.reverifyAttempts);
  if (files.includes('local-recipe.json')) ensure(manifest && sameDelivery(recipe, parent.recipe) &&
    recipe.reverify && recipe.candidateSha === candidate);
}

// A child ID is historical only if a committed design transition sealed that
// exact edge. Recheck both ends even when the separate child index was lost.
async function archivedChildren(store: FileStateStore, run: Run, nodes: Map<string, Node>) {
  const { state, recipe } = run;
  const sealed = new Map<string, string>();
  const versions = state.archivedDesigns;
  if (versions === undefined) return sealed;
  ensure(Array.isArray(versions) && versions.length && recipe.baseSha === state.specRevision &&
    Array.isArray(state.history) &&
    state.history.filter((s, i) => s === 'PausedDesign' && state.history[i + 1] === 'ReadyForDev').length >= versions.length);
  const seen = new Set([state.specRevision]);
  let next = state.specRevision;
  for (const version of [...versions].reverse()) {
    ensure(version && version.newBaseSha === next && isSha(version.oldSpecRevision) && isSha(version.oldCandidateSha) &&
      !seen.has(version.oldSpecRevision) && Array.isArray(version.children));
    validateCharges(version);
    next = version.oldSpecRevision;
    seen.add(next);
    const incoming = state.archivedReverify;
    if (incoming?.oldSpecRevision === next) {
      ensure(incoming.oldCandidateSha === version.oldCandidateSha && keys.every(key => incoming[key] === version[key]));
    }
    ensure(version.reservations === undefined || Array.isArray(version.reservations));
    for (const id of version.reservations ?? []) {
      ensure(!sealed.has(id));
      await checkReservation(store, nodes.get(id), run, next, version.oldCandidateSha, '');
      sealed.set(id, next);
    }
    for (const id of version.children) {
      const child = nodes.get(id);
      checkRun(child, recipe);
      ensure(child.parents.has(state.runId) && !sealed.has(id));
      const source = child.state.archivedReverify;
      ensure(source ? source.reverifyFromRunId === state.runId && source.oldSpecRevision === next
        : child.state.reverifyFromRunId === state.runId && child.state.specRevision === next);
      validateCharges(source ?? child.state);
      sealed.set(id, next);
    }
  }
  return sealed;
}

// Follow both directions. Parent links survive a lost child index, and the
// index exposes an unreadable child that must not silently refund a repair.
// Separate starts of the same plan (and separate versions) are not siblings.
export async function repairHistory(store: FileStateStore, runId: string, revisingTo?: string) {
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
  if (revisingTo) {
    ensure(target.state.stage === 'PausedDesign' && target.manifest && isSha(revisingTo));
    // Resume may have replaced the manifest before the state rename. Only
    // the matching journal lets us validate the still-paused old graph.
    if (target.manifest.approval?.specRevision !== target.state.specRevision) {
      let journal;
      try { journal = JSON.parse(await store.readArtifact(runId, 'design-resume.json') ?? 'null'); }
      catch { ensure(false); }
      ensure(journal?.oldSpecRevision === target.state.specRevision && journal.oldCandidateSha === target.state.candidateSha &&
        journal.newBaseSha === revisingTo && target.manifest.base === revisingTo &&
        target.manifest.approval?.specRevision === revisingTo);
      target.manifest.approval.specRevision = target.state.specRevision;
      target.recipe.baseSha = target.state.specRevision;
    }
  }
  // A disconnected reverify of this exact task has no provable root.
  // Refuse to give it a fresh budget, even if the parent index is gone.
  for (const node of nodes.values()) {
    if (node.state?.specRevision === target.state.specRevision &&
        sameDelivery(node.recipe, target.recipe) &&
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
    const { held, parents, rework } = node;
    if (!node.state) {
      ensure(!node.damaged && parents.size <= 1);
      if (revisingTo && parents.has(runId)) {
        checkRun(target, target.recipe);
        await checkReservation(store, node, target);
      }
      // A reservation can be written before runDelivery's first checkpoint.
      // Events or sealed evidence mean that the checkpoint was subsequently lost.
      ensure((held || rework) && await store.readArtifact(id, 'events.jsonl') === undefined &&
        await store.readArtifact(id, 'handoff.json') === undefined);
      if (held?.reverifyFromRunId === runId && held.planKey === target.recipe.planKey &&
          held.candidateSha === target.state.candidateSha &&
          (!held.reviewId || held.reviewId === target.state.reviewPending?.last?.review_id)) pending.push(id);
      continue;
    }
    checkRun(node, target.recipe);
    const { state, manifest, recipe } = node;
    const sealed = await archivedChildren(store, node, nodes);
    const active = new Set(children.get(id));
    const raw = await store.readArtifact(id, 'reverify-children.json');
    if (raw !== undefined) {
      let indexed: unknown;
      try { indexed = JSON.parse(raw); } catch { ensure(false); }
      ensure(Array.isArray(indexed));
      for (const child of indexed) {
        ensure(typeof child === 'string' && isSafeId(child) && child !== id);
        const saved = nodes.get(child);
        const owner = saved?.state ? saved.state.reverifyFromRunId ?? saved.state.archivedReverify?.reverifyFromRunId
          : saved?.held?.reverifyFromRunId;
        ensure(owner === id);
        active.add(child);
      }
    }
    for (const child of sealed.keys()) active.delete(child);
    // Another promoted child may already have started this revision.
    if (revisingTo) ensure(state.specRevision !== revisingTo && state.archivedReverify?.oldSpecRevision !== revisingTo &&
      !state.archivedDesigns?.some(v => v.oldSpecRevision === revisingTo));
    // An approved design change keeps the same run ID. The old reservation
    // remains a consumed handoff and only its original charges belong there.
    const archived = state.archivedReverify;
    if (archived) {
      const prior = nodes.get(archived.reverifyFromRunId);
      checkRun(prior, recipe);
      ensure(prior.state.specRevision === archived.oldSpecRevision ||
        (await archivedChildren(store, prior, nodes)).get(id) === archived.oldSpecRevision);
      if (archived.oldSpecRevision === target.state.specRevision) {
        // An unsealed old child cannot be omitted from the old budget.
        for (const child of active) {
          const saved = nodes.get(child);
          if (!saved?.state) {
            await checkReservation(store, saved, node);
            continue;
          }
          checkRun(saved, recipe);
          ensure((saved.state.archivedReverify?.oldSpecRevision ?? saved.state.specRevision) === state.specRevision);
        }
        add(total, archived);
        for (const [child, spec] of sealed) if (spec === archived.oldSpecRevision && nodes.get(child)?.state) queue.add(child);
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
    runs.set(id, node);
    for (const child of active) queue.add(child);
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
    const local = validateCharges(state);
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
