import { realpath } from 'node:fs/promises';
import { isSafeId } from '../engine/lease.js';
import type { DeliveryState } from '../engine/runner-delivery.js';
import { FileStateStore } from '../engine/store.js';
import type { GitLabTaskBackend } from '../integrations/gitlab.js';
import type { SavedRecipe } from './workflows.js';

type Owner = Awaited<ReturnType<GitLabTaskBackend['deliveryOwner']>>;

async function claimedTestRuns(repo: string) {
  const store = new FileStateStore(await realpath(repo));
  const runs = new Set<string>();
  for (const id of await store.listRunIds()) {
    if (!/^test-claims-[a-f0-9]{64}$/u.test(id)) continue;
    const ledger = await store.readState<{ requests: Record<string, unknown> }>(id);
    if (ledger === undefined) continue;
    if (!ledger?.requests || typeof ledger.requests !== 'object' || Array.isArray(ledger.requests)) throw new Error();
    for (const run of Object.keys(ledger.requests)) runs.add(run);
  }
  return runs;
}

export async function requireMergeTargetProof(
  repo: string, store: FileStateStore, state: DeliveryState, saved: SavedRecipe, owner: Owner,
): Promise<void> {
  const original = state.runId;
  try {
    if (owner?.externalTarget !== undefined) {
      if (owner.handoffTracked === true && typeof owner.externalTarget === 'string' && owner.externalTarget.length > 0) return;
    } else {
      const visited = new Set([original]);
      const binding = saved.recipe;
      let recipe = binding;
      while (state.reverifyFromRunId !== undefined) {
        const parent = state.reverifyFromRunId;
        if (!isSafeId(parent) || visited.has(parent)) throw new Error();
        visited.add(parent);
        const prior = await store.readState<DeliveryState>(parent);
        const raw = await store.readArtifact(parent, 'local-recipe.json');
        const priorRecipe = raw && (JSON.parse(raw) as SavedRecipe).recipe;
        if (prior?.runId !== parent || !priorRecipe || !prior.specRevision || prior.specRevision !== state.specRevision ||
            !priorRecipe.gitlabIssue || priorRecipe.gitlabIssue !== binding.gitlabIssue || !priorRecipe.mrIid ||
            priorRecipe.mrIid !== binding.mrIid || !priorRecipe.planKey || priorRecipe.planKey !== binding.planKey) throw new Error();
        state = prior;
        recipe = priorRecipe;
      }

      const { runId, requestId, retryFromRequestId, history } = state;
      const events = await store.readEvents<{ stage: string }>(runId);
      const developed = history[0] === 'Developing' && events[0]?.stage === 'Developing';
      const submitted = history[0] === 'StaticGating' && events[0]?.stage === 'StaticGating' &&
        events[1]?.stage === 'SelfChecking' && recipe.candidateSha === state.candidateSha;
      if (!recipe.verificationOnly) {
        if (recipe.reworkOrigin && state.reworkLanding && developed && owner?.reverifyFrom === recipe.reworkOrigin) return;
        if (!recipe.reworkOrigin && runId !== requestId && runId !== retryFromRequestId) {
          if ((developed || submitted) && !(await claimedTestRuns(repo)).has(runId)) return;
          if (visited.size === 1 && owner?.handoffTracked === undefined && history.length === 2 &&
              history[0] === 'Testing' && history[1] === 'AwaitingMerge' &&
              await store.readArtifact(runId, 'events.jsonl') === undefined &&
              await store.readArtifact(runId, 'handoff.json') === undefined) return;
        }
      }
    }
  } catch {
    // Unreadable lineage or provenance cannot authorize a new merge.
  }
  throw new Error(`[AW_QA_TARGET] 无法确认 QA 实测目标。请在获准目标分支重新执行 agent-workflow reverify --run ${original} 后再合并。`);
}
