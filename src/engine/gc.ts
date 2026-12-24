import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { git } from '../integrations/git.js';
import type { RemoteIntent } from './dispatcher.js';
import { errorCode, isSafeId, readLeaseOwner } from './lease.js';
import type { WorkflowStage } from './state-machine.js';

type RunClassification = 'active_lease' | 'unknown_owner_host' | 'paused_retained' | 'non_terminal_unleased' |
  'terminal_clean' | 'terminal_orphan_worktree' | 'terminal_orphan_draft_ref' | 'metadata_ledger' | 'unknown_state';
type StateKind = 'terminal' | 'paused' | 'non_terminal' | 'metadata_ledger';
type Size = { logicalBytes: string; sizeIncomplete: boolean; sizeIssues: string[] };
type Resource = Size & { type: 'worktree' | 'draft_ref'; name: string };
type GcRun = Size & {
  runId: string; classification: RunClassification; leaseStatus: Awaited<ReturnType<typeof readLeaseOwner>>['status'];
  state?: string; flags: ('hasOrphanWorktree' | 'hasOrphanDraftRef')[]; resources: Resource[];
};

export interface GcReport {
  draftRefsStatus: 'ok' | 'not_git' | 'error';
  runs: GcRun[];
  unownedResources: (Resource & { classification: 'unowned_resource' })[];
  unknownResources?: (Resource & { classification: 'unknown_state' })[];
  skippedEntries: { path: string; reason: string }[];
}

const workflowStates: Record<WorkflowStage, StateKind> = {
  Done: 'terminal', Cancelled: 'terminal',
  Paused: 'paused', PausedDesign: 'paused', PausedRedline: 'paused',
  Pending: 'non_terminal', Designing: 'non_terminal', AwaitingApproval: 'non_terminal',
  ReadyForDev: 'non_terminal', Developing: 'non_terminal', StaticGating: 'non_terminal',
  SelfChecking: 'non_terminal', ReadyForTest: 'non_terminal', Testing: 'non_terminal',
  FixingProduct: 'non_terminal', FixingTest: 'non_terminal', AwaitingMerge: 'non_terminal',
};
const genericStates: Record<string, StateKind> = { running: 'non_terminal', completed: 'terminal', failed: 'terminal' };
const remoteIntentStates: Record<RemoteIntent['status'], StateKind> = {
  completed: 'terminal', paused: 'paused', dispatching: 'non_terminal', running: 'non_terminal',
};
const draftPrefix = 'refs/agent-workflow/drafts/';
const legacyRemoteIntent = /^remote-[a-f0-9]{64}$/;
const metadataLedger = /^(?:gitlab-(?:adoption|approval|delivery|binding)|test-claims)-[a-f0-9]{64}$/;
const dispatchLedger = /^test-claims-[a-f0-9]{64}$/;
const dispatchTree = /^qa-[a-f0-9]{64}$/;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

async function readDraftRefs(repo: string, skip: (path: string, reason: string) => void): Promise<{
  status: GcReport['draftRefsStatus']; refs: Map<string, string>; absenceKnown: boolean;
}> {
  const refs = new Map<string, string>();
  try {
    const marker = await lstat(join(repo, '.git')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (marker && !marker.isFile() && !marker.isDirectory()) return { status: 'error', refs, absenceKnown: false };
    const top = await git(repo, ['rev-parse', '--show-toplevel']).catch(error => {
      if (!marker && /not a git repository/i.test(String(error))) return undefined;
      throw error;
    });
    if (top === undefined || top.replace(/\r?\n$/, '') !== repo) {
      return { status: marker ? 'error' : 'not_git', refs, absenceKnown: top === undefined };
    }
    for (const name of (await git(repo, ['for-each-ref', '--format=%(refname)', draftPrefix])).split('\n')) {
      if (!name.startsWith(draftPrefix)) continue;
      const id = name.slice(draftPrefix.length);
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(id)?.[0] === id) refs.set(id, name);
      else skip(name, 'invalid draft ref');
    }
    return { status: 'ok', refs, absenceKnown: true };
  } catch {
    return { status: 'error', refs, absenceKnown: false };
  }
}

async function readStateFile(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 1024 * 1024) return;
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== info.size) return;
      const state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
      if (state && typeof state === 'object' && !Array.isArray(state)) return state;
    } finally {
      await file.close();
    }
  } catch {
    // A state being replaced or unreadable cannot authorize a terminal classification.
  }
}

function readRunStage(id: string, state: Record<string, unknown> | undefined): { value: string; kind: StateKind } | undefined {
  if (legacyRemoteIntent.test(id) && typeof state?.status === 'string' &&
      typeof state.clientRequestId === 'string' && typeof state.commandId === 'string') {
    const value = state.status as RemoteIntent['status'];
    return Object.hasOwn(remoteIntentStates, value) ? { value, kind: remoteIntentStates[value] } : undefined;
  }
  const value = state?.stage === undefined ? state?.status : state.stage;
  const states: Record<string, StateKind> = state?.stage === undefined ? genericStates : workflowStates;
  if (typeof value === 'string' && Object.hasOwn(states, value)) return { value, kind: states[value]! };
}

function dispatcherWorktrees(ledgerId: string, state: Record<string, unknown> | undefined): string[] | undefined {
  const requests = state?.requests;
  if (!requests || typeof requests !== 'object' || Array.isArray(requests)) return;
  const names: string[] = [];
  for (const [id, request] of Object.entries(requests)) {
    if (!request || typeof request.project !== 'string' || request.request_id !== id ||
        ledgerId !== 'test-claims-' + digest(JSON.stringify([request.project]))) return;
    // The dispatcher hashes [project, requestId] and keeps its checkout under the dispatcher lease.
    names.push('qa-' + digest(JSON.stringify([request.project, id])));
  }
  return names;
}

async function logicalSize(path: string, onSkip: (path: string, reason: string) => void): Promise<Size> {
  const maxEntries = 20_000, maxDepth = 16;
  let count = 0, bytes = 0n;
  const issues = new Set<string>();
  async function visit(current: string, depth: number) {
    count++;
    try {
      const stat = await lstat(current, { bigint: true });
      if (stat.isFile() || stat.isSymbolicLink()) bytes += stat.size;
      if (stat.isSymbolicLink()) onSkip(current, 'symbolic link');
      else if (stat.isDirectory()) {
        for await (const entry of await opendir(current)) {
          if (depth >= maxDepth || count >= maxEntries) {
            issues.add(depth >= maxDepth ? 'depth_limit' : 'entry_limit');
            break;
          }
          await visit(join(current, entry.name), depth + 1);
        }
      } else if (!stat.isFile()) onSkip(current, 'special file');
    } catch (error) {
      issues.add(errorCode(error) ?? 'read_error');
    }
  }
  await visit(path, 0);
  return { logicalBytes: bytes.toString(), sizeIncomplete: issues.size > 0, sizeIssues: [...issues].sort() };
}

function classifyRun(
  lease: GcRun['leaseStatus'], state: StateKind | undefined, worktree: boolean, draft: boolean, inventoryComplete: boolean,
): RunClassification {
  if (lease === 'live') return 'active_lease';
  if (lease === 'unknown_host') return 'unknown_owner_host';
  if (lease === 'invalid' || state === undefined) return 'unknown_state';
  if (state === 'paused') return 'paused_retained';
  if (state === 'non_terminal') return 'non_terminal_unleased';
  if (state === 'metadata_ledger') {
    if (worktree || draft) return 'non_terminal_unleased';
    return inventoryComplete ? 'metadata_ledger' : 'unknown_state';
  }
  if (worktree) return 'terminal_orphan_worktree';
  if (draft) return 'terminal_orphan_draft_ref';
  return inventoryComplete ? 'terminal_clean' : 'unknown_state';
}

export async function inspectRuntimeGc(projectRoot: string): Promise<GcReport> {
  const report: GcReport = { draftRefsStatus: 'error', runs: [], unownedResources: [], skippedEntries: [] };
  let repo: string;
  try {
    repo = await realpath(resolve(projectRoot));
  } catch (error) {
    report.skippedEntries.push({ path: '.', reason: errorCode(error) ?? 'read_error' });
    return report;
  }
  const runtime = join(repo, '.agent-runtime');
  const skip = (path: string, reason: string) => { report.skippedEntries.push({ path: relative(repo, path) || '.', reason }); };
  const directory = async (path: string) => {
    try {
      const stat = await lstat(path);
      if (stat.isDirectory()) return 'ok';
      skip(path, stat.isSymbolicLink() ? 'symbolic link' : 'not a directory');
      return 'error';
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return 'absent';
      skip(path, errorCode(error) ?? 'read_error');
      return 'error';
    }
  };
  const entries = async (path: string) => {
    const status = await directory(path);
    if (status !== 'ok') return { names: [], status };
    try {
      return { names: (await readdir(path)).sort(), status };
    } catch (error) {
      skip(path, errorCode(error) ?? 'read_error');
      return { names: [], status: 'error' };
    }
  };
  if (await directory(repo) !== 'ok') return report;
  const drafts = await readDraftRefs(repo, (path, reason) => { report.skippedEntries.push({ path, reason }); });
  report.draftRefsStatus = drafts.status;
  const runtimeStatus = await directory(runtime);
  const runsRoot = join(runtime, 'runs'), treesRoot = join(runtime, 'worktrees'), leasesRoot = join(runtime, 'leases');
  const treeOwners = new Map<string, string>();
  const dispatcherTreeOwners = new Map<string, string>();
  const resourcesByRun = new Map<string, Resource[]>();
  const statesByRun = new Map<string, ReturnType<typeof readRunStage>>();
  const validLedgers = new Set<string>();
  const uncertainRuns = new Set<string>();
  const uncertainTrees = new Set<string>();
  let runsComplete = runtimeStatus !== 'error';
  let dispatcherClaimsComplete = true;
  const attach = (owner: string, resource: Resource) => {
    const resources = resourcesByRun.get(owner);
    if (resources) resources.push(resource);
    else if (!runsComplete || uncertainRuns.has(owner) ||
        (resource.type === 'worktree' && dispatchTree.test(resource.name) && !dispatcherClaimsComplete)) {
      (report.unknownResources ??= []).push({ ...resource, classification: 'unknown_state' });
    } else report.unownedResources.push({ ...resource, classification: 'unowned_resource' });
  };
  const dispatcherRuns = new Set<string>();

  let treesComplete = runtimeStatus !== 'error';
  if (runtimeStatus === 'ok') {
    const runs = await entries(runsRoot);
    runsComplete = runs.status !== 'error';
    for (const id of runs.names) {
      const path = join(runsRoot, id);
      if (!isSafeId(id)) {
        uncertainRuns.add(id);
        skip(path, 'invalid run ID');
        continue;
      }
      treeOwners.set(`qa-${digest(id).slice(0, 32)}`, id);
      const status = await directory(path);
      if (status !== 'ok') {
        uncertainRuns.add(id);
        if (status === 'absent') skip(path, 'ENOENT');
        if (dispatchLedger.test(id)) dispatcherClaimsComplete = false;
        continue;
      }
      resourcesByRun.set(id, []);
      const state = await readStateFile(join(path, 'state.json'));
      statesByRun.set(id, readRunStage(id, state));
      if (dispatchLedger.test(id)) {
        dispatcherRuns.add(id);
        const names = dispatcherWorktrees(id, state);
        if (names === undefined) {
          dispatcherClaimsComplete = false;
          skip(join(path, 'state.json'), 'invalid dispatcher claims');
          continue;
        }
        for (const name of names) dispatcherTreeOwners.set(name, id);
      }
      if (state && metadataLedger.test(id)) validLedgers.add(id);
    }
    for (const id of (await entries(leasesRoot)).names) {
      const path = join(leasesRoot, id);
      if (!isSafeId(id)) {
        const stat = await lstat(path).catch(() => undefined);
        if (!stat?.isFile()) skip(path, 'invalid lease entry');
        continue;
      }
      for (const name of (await entries(path)).names) {
        const owner = join(path, name);
        try {
          const stat = await lstat(owner);
          if (!stat.isFile()) skip(owner, stat.isSymbolicLink() ? 'symbolic link' : 'not an ordinary file');
        } catch (error) {
          skip(owner, errorCode(error) ?? 'read_error');
        }
      }
    }
    const trees = await entries(treesRoot);
    treesComplete = trees.status !== 'error';
    for (const name of trees.names) {
      const path = join(treesRoot, name);
      if (!isSafeId(name)) { skip(path, 'invalid worktree ID'); continue; }
      const dispatcherOwner = dispatcherTreeOwners.get(name);
      const owner = dispatcherOwner ?? treeOwners.get(name) ?? name;
      if (await directory(path) !== 'ok') { uncertainTrees.add(owner); continue; }
      attach(owner, { type: 'worktree', name, ...await logicalSize(path, skip) });
    }
  }
  for (const [id, name] of drafts.refs) attach(id, { type: 'draft_ref', name, logicalBytes: '0', sizeIncomplete: false, sizeIssues: [] });

  const dispatcherLease = dispatcherRuns.size ? await readLeaseOwner(repo, 'test-dispatch') : undefined;
  for (const [runId, resources] of resourcesByRun) {
    const path = join(runsRoot, runId);
    const { status: leaseStatus } = dispatcherRuns.has(runId) && dispatcherLease
      ? dispatcherLease : await readLeaseOwner(repo, runId);
    const state = statesByRun.get(runId);
    const worktree = resources.some(resource => resource.type === 'worktree');
    const draft = resources.some(resource => resource.type === 'draft_ref');
    const isLedger = metadataLedger.test(runId);
    const inventoryComplete = treesComplete && !uncertainTrees.has(runId) && drafts.absenceKnown;
    const classification = isLedger && !validLedgers.has(runId) ? 'unknown_state' :
      classifyRun(leaseStatus, isLedger ? 'metadata_ledger' : state?.kind, worktree, draft, inventoryComplete);
    const flags: GcRun['flags'] = [];
    if (classification.startsWith('terminal_orphan')) {
      if (worktree) flags.push('hasOrphanWorktree');
      if (draft) flags.push('hasOrphanDraftRef');
    }
    const sizes = [await logicalSize(path, skip), ...resources];
    report.runs.push({
      runId, classification, leaseStatus, state: state?.value, flags, resources,
      logicalBytes: sizes.reduce((total, size) => total + BigInt(size.logicalBytes), 0n).toString(),
      sizeIncomplete: sizes.some(size => size.sizeIncomplete),
      sizeIssues: [...new Set(sizes.flatMap(size => size.sizeIssues))].sort(),
    });
  }
  return report;
}
