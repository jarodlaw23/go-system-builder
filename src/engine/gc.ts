import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { git } from '../integrations/git.js';
import { errorCode, isSafeId, readLeaseOwner } from './lease.js';
import type { WorkflowStage } from './state-machine.js';

type RunClassification = 'active_lease' | 'unknown_owner_host' | 'paused_retained' | 'non_terminal_unleased' |
  'terminal_clean' | 'terminal_orphan_worktree' | 'terminal_orphan_draft_ref' | 'unknown_state';
type StateKind = 'terminal' | 'paused' | 'non_terminal';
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
const draftPrefix = 'refs/agent-workflow/drafts/';

async function readDraftRefs(repo: string): Promise<{ status: GcReport['draftRefsStatus']; refs: Map<string, string> }> {
  const refs = new Map<string, string>();
  try {
    const marker = await lstat(join(repo, '.git')).catch(error => {
      if (errorCode(error) !== 'ENOENT') throw error;
    });
    if (marker && !marker.isFile() && !marker.isDirectory()) return { status: 'error', refs };
    const top = await git(repo, ['rev-parse', '--show-toplevel']).catch(error => {
      if (!marker && /not a git repository/i.test(String(error))) return undefined;
      throw error;
    });
    if (top === undefined || top.replace(/\r?\n$/, '') !== await realpath(repo)) {
      return { status: marker ? 'error' : 'not_git', refs };
    }
    for (const name of (await git(repo, ['for-each-ref', '--format=%(refname)', draftPrefix])).split('\n')) {
      if (!name.startsWith(draftPrefix)) continue;
      const id = name.slice(draftPrefix.length);
      if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(id)?.[0] === id) refs.set(id, name);
    }
    return { status: 'ok', refs };
  } catch {
    return { status: 'error', refs };
  }
}

async function readRunState(path: string): Promise<{ value: string; kind: StateKind } | undefined> {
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
      const value = state?.stage === undefined ? state?.status : state.stage;
      const states: Record<string, StateKind> = state?.stage === undefined ? genericStates : workflowStates;
      if (typeof value === 'string' && Object.hasOwn(states, value)) return { value, kind: states[value]! };
    } finally {
      await file.close();
    }
  } catch {
    // A state being replaced or unreadable cannot authorize a terminal classification.
  }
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
  if (worktree) return 'terminal_orphan_worktree';
  if (draft) return 'terminal_orphan_draft_ref';
  return inventoryComplete ? 'terminal_clean' : 'unknown_state';
}

export async function inspectRuntimeGc(projectRoot: string): Promise<GcReport> {
  const repo = resolve(projectRoot), runtime = join(repo, '.agent-runtime');
  const report: GcReport = { draftRefsStatus: 'error', runs: [], unownedResources: [], skippedEntries: [] };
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
  const drafts = await readDraftRefs(repo);
  report.draftRefsStatus = drafts.status;
  const runtimeStatus = await directory(runtime);
  const runsRoot = join(runtime, 'runs'), treesRoot = join(runtime, 'worktrees'), leasesRoot = join(runtime, 'leases');
  const treeOwners = new Map<string, string>();
  const resourcesByRun = new Map<string, Resource[]>();
  const uncertainTrees = new Set<string>();
  const attach = (owner: string, resource: Resource) => {
    const resources = resourcesByRun.get(owner);
    if (resources) resources.push(resource);
    else report.unownedResources.push({ ...resource, classification: 'unowned_resource' });
  };

  let treesComplete = runtimeStatus !== 'error';
  if (runtimeStatus === 'ok') {
    for (const id of (await entries(runsRoot)).names) {
      const path = join(runsRoot, id);
      if (!isSafeId(id)) { skip(path, 'invalid run ID'); continue; }
      if (await directory(path) !== 'ok') continue;
      treeOwners.set(`qa-${createHash('sha256').update(id).digest('hex').slice(0, 32)}`, id);
      resourcesByRun.set(id, []);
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
      const owner = treeOwners.get(name) ?? name;
      if (await directory(path) !== 'ok') { uncertainTrees.add(owner); continue; }
      attach(owner, { type: 'worktree', name, ...await logicalSize(path, skip) });
    }
  }
  for (const [id, name] of drafts.refs) attach(id, { type: 'draft_ref', name, logicalBytes: '0', sizeIncomplete: false, sizeIssues: [] });

  for (const [runId, resources] of resourcesByRun) {
    const path = join(runsRoot, runId);
    const { status: leaseStatus } = await readLeaseOwner(repo, runId);
    const state = await readRunState(join(path, 'state.json'));
    const worktree = resources.some(resource => resource.type === 'worktree');
    const draft = resources.some(resource => resource.type === 'draft_ref');
    const classification = classifyRun(
      leaseStatus, state?.kind, worktree, draft, treesComplete && !uncertainTrees.has(runId) && drafts.status !== 'error',
    );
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
