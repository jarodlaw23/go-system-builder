import { isSafeId } from '../engine/lease.js';
import type { FileStateStore } from '../engine/store.js';
import { isSha } from '../integrations/git.js';
import type { ReworkPublication } from '../integrations/gitlab.js';

type Binding = {
  run: string; issue: string; mr: number; plan: string; source: string; target: string;
  request: string; candidate: string; base: string; spec: string;
};
export type Pair = { project: number; parent: Binding; child: Binding; config: string; seal: string };
export type Journal = {
  pair: Pair; actor: string; started: string; landed?: string;
  next?: { run: string; request: string; config: string;
    rework?: { authorization: string; publication: ReworkPublication } };
};
export const journalName = 'linked-repair.json';
export async function readJournal(child: { store: FileStateStore; state: {runId: string} }): Promise<Journal | undefined> {
  const raw = await child.store.readArtifact(child.state.runId, journalName);
  if (raw === undefined) return;
  const value = JSON.parse(raw) as Journal;
  if (!(value?.pair?.child?.run === child.state.runId && value.actor && value.started &&
    (!value.landed || isSha(value.landed)) && (!value.next || (value.landed &&
      isSafeId(value.next.run) && isSafeId(value.next.request))))) {
    throw new Error('[AW_LINKED_REPAIR] 合回记录损坏，请核对原调度端。');
  }
  return value;
}
