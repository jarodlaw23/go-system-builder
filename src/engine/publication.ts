import { createHash } from 'node:crypto';
import type { DeliveryState } from './runner-delivery.js';
import type { FileStateStore } from './store.js';

export async function requirePublished(store: FileStateStore, state: DeliveryState) {
  if ((state.stage === 'AwaitingMerge' || state.reviewPending) && await pendingPublication(store, state.runId) !== undefined) {
    throw new Error('[AW_PUBLICATION] GitLab 交接未完成，请先执行 resume --run ' + state.runId + ' 补齐原 QA 报告。');
  }
}

export const publicationFile = 'qa-publication.json';
export const publicationKey = (state: DeliveryState, seal: string) => JSON.stringify({
  run: state.runId, request: state.requestId, candidate: state.candidateSha, revision: state.specRevision,
  seal: createHash('sha256').update(seal).digest('hex'),
});

// No journal on historic runs. Explicit null marks a completed or stale publication.
export async function pendingPublication(store: FileStateStore, run: string) {
  const raw = await store.readArtifact(run, publicationFile);
  return raw === 'null' ? undefined : raw;
}
