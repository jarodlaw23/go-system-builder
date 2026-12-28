import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLease, errorCode as code, isSafeId as validTaskId } from '../engine/lease.js';
import { basename, dirname, join } from 'node:path';
import { git, headSha, isSha } from './git.js';

const queues = new Map<string, Promise<unknown>>();

// Git scans all registrations during add/remove. Serialize only metadata mutations,
// while independent candidate checkouts continue executing in parallel.
async function withRegistry<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const previous = queues.get(root) ?? Promise.resolve();
  const running = previous.then(async () => {
    const deadline = Date.now() + 10_000;
    let lease;
    while (!lease) {
      try { lease = await acquireLease(root, 'git-worktree-registry'); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('already held') || Date.now() >= deadline) throw error;
        await delay(20);
      }
    }
    try { return await operation(); } finally { await lease.release(); }
  });
  const settled = running.catch(() => undefined);
  queues.set(root, settled);
  try { return await running; }
  finally { if (queues.get(root) === settled) queues.delete(root); }
}

async function directory(path: string, create: boolean): Promise<void> {
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (code(error) !== 'EEXIST') throw error; });
  if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe worktree directory');
}

async function mainRoot(repo: string): Promise<string> {
  const root = await realpath(repo);
  const [top, common, local, end] = (await git(root, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir',
  ])).split(/\r?\n/);
  if (!top || !common || !local || end !== '' ||
      await realpath(top) !== root || await realpath(common) !== await realpath(local)) {
    throw new Error('Expected the main checkout root');
  }
  return root;
}

export async function hasGitMarker(repo: string): Promise<boolean> {
  try {
    await lstat(join(repo, '.git'));
    return true;
  } catch (error) {
    if (code(error) === 'ENOENT') return false;
    throw new Error('Cannot inspect the project .git marker. Check access to the main checkout.');
  }
}

function listWorktrees(root: string): Promise<string> {
  return git(root, ['worktree', 'list', '--porcelain', '-z']);
}

// Read-only so callers can check before taking leases or even reading a task backend.
export async function assertWorktreeCapability(repo: string): Promise<void> {
  let root: string;
  try {
    root = await mainRoot(repo);
  } catch (error) {
    if (error instanceof Error && error.message === 'Git rev-parse failed (ENOENT)') {
      throw new Error('Git worktree preflight failed: Git executable not found. Install Git and make it available on PATH.');
    }
    throw new Error('Git worktree preflight failed: cannot verify the main checkout root. Use the main Git checkout and check Git access.');
  }
  try {
    const listing = await listWorktrees(root);
    const first = listing.split('\0', 1)[0];
    if (listing.endsWith('\0\0') && first?.startsWith('worktree ') && await realpath(first.slice(9)) === root) return;
  } catch {
    // Use a fixed diagnostic rather than printing repository metadata or subprocess output.
  }
  throw new Error('Git worktree preflight failed: cannot read the worktree registry with git worktree list --porcelain -z. Check repository access and use a Git version that supports this command.');
}

async function registeredWorktree(root: string, path: string): Promise<string[] | undefined> {
  const entries = (await listWorktrees(root)).split('\0\0');
  return entries.map(entry => entry.split('\0')).find(fields => fields[0] === `worktree ${path}`);
}

function isDetached(fields?: string[]): fields is string[] {
  return fields !== undefined && fields.includes('detached') &&
    !fields.some(field => field.startsWith('locked'));
}

export async function assertIsolatedWorktree(worktree: string): Promise<void> {
  await directory(worktree, false);
  const path = await realpath(worktree);
  const base = dirname(path);
  const runtime = dirname(base);
  if (!validTaskId(basename(path)) || basename(base) !== 'worktrees' || basename(runtime) !== '.agent-runtime') {
    throw new Error('Expected an isolated registered worktree');
  }
  const root = await mainRoot(dirname(runtime));
  const fields = await withRegistry(root, () => registeredWorktree(root, path));
  const registered = isDetached(fields) && !fields.some(field => field.startsWith('prunable'));
  const top = (await git(path, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  if (!registered || await realpath(top) !== path) throw new Error('Expected an isolated registered worktree');
}

/**
 * Remove only the exact detached candidate left by this run. Caller must hold the recovered run lease.
 * An unexpected SHA or an unregistered directory is retained for human review.
 */
export async function recoverOwnedWorktree(repo: string, taskId: string, expectedSha: string,
  options: { submittedSha?: string } = {}): Promise<boolean> {
  if (!validTaskId(taskId) || !isSha(expectedSha) ||
      (options.submittedSha !== undefined && !isSha(options.submittedSha))) throw new Error('Invalid worktree recovery identity');
  const root = await mainRoot(repo);
  const runtime = join(root, '.agent-runtime');
  const base = join(runtime, 'worktrees');
  const path = join(base, taskId);
  return withRegistry(root, async () => {
    let exists = true;
    try {
      for (const directoryPath of [runtime, base, path]) await directory(directoryPath, false);
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error;
      exists = false;
    }
    const fields = await registeredWorktree(root, path);
    if (!exists && !fields) return false;
    const actualSha = exists ? await headSha(path) : expectedSha;
    if (!isDetached(fields) || !fields.includes(`HEAD ${actualSha}`) ||
        (actualSha !== expectedSha && actualSha !== options.submittedSha)) {
      throw new Error('Worktree recovery identity mismatch; checkout retained');
    }
    await git(root, ['worktree', 'remove', '--force', '--', path]);
    return true;
  });
}

export const WORKTREE_GIT_TIMEOUT_MS = 180_000;

export async function withWorktree<T>(
  repo: string, taskId: string, sha: string, callback: (path: string) => Promise<T>,
  options: { reuseExisting?: boolean; preserveOnExit?: () => boolean; runGit?: typeof git } = {},
): Promise<T> {
  if (!validTaskId(taskId) || !isSha(sha)) throw new Error('Invalid isolated worktree task ID or candidate SHA');
  const root = await mainRoot(repo);
  const candidate = sha;
  const runGit = options.runGit ?? git;
  const runtime = join(root, '.agent-runtime');
  const base = join(runtime, 'worktrees');
  await directory(runtime, true);
  await directory(base, true);
  const path = join(base, taskId);
  if (options.reuseExisting) {
    await assertIsolatedWorktree(path);
    if (await headSha(path) !== candidate) throw new Error('Preserved worktree candidate mismatch');
  } else {
    await mkdir(path, { mode: 0o700 }); // Exclusive reservation. Never remove a contender's checkout.
    try {
      await withRegistry(root, () =>
        runGit(root, ['worktree', 'add', '--detach', '--', path, candidate + '^{commit}'], { timeoutMs: WORKTREE_GIT_TIMEOUT_MS }));
    } catch (error) {
      // A failed add usually unregisters itself. Only release our empty reservation.
      try { await rmdir(path); } catch (cleanup) {
        if (code(cleanup) !== 'ENOENT') throw new AggregateError([error, cleanup], 'Worktree creation failed; path retained');
      }
      throw error;
    }
  }
  try {
    if (!options.reuseExisting && await headSha(path) !== candidate) throw new Error('Isolated worktree candidate mismatch');
    return await callback(path);
  } finally {
    if (!options.preserveOnExit?.()) {
      await directory(path, false);
      await withRegistry(root, () =>
        runGit(root, ['worktree', 'remove', '--force', '--', path], { timeoutMs: WORKTREE_GIT_TIMEOUT_MS }));
    }
  }
}
