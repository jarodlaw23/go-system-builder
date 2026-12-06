import { lstat, mkdir, realpath, rmdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { git, headSha, isSha, resolveCommit } from './git.js';

const validTaskId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.exec(id)?.[0] === id &&
  !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(id);

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function directory(path: string, create: boolean): Promise<void> {
  if (create) {
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if (code(error) !== 'EEXIST') throw error; }
  }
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

export async function assertIsolatedWorktree(worktree: string): Promise<void> {
  await directory(worktree, false);
  const path = await realpath(worktree);
  const base = dirname(path);
  const runtime = dirname(base);
  if (!validTaskId(basename(path)) || basename(base) !== 'worktrees' || basename(runtime) !== '.agent-runtime') {
    throw new Error('Expected an isolated registered worktree');
  }
  const root = await mainRoot(dirname(runtime));
  const entries = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
  const registered = entries.some(entry => {
    const fields = entry.split('\0');
    return fields[0] === `worktree ${path}` && fields.includes('detached') &&
      !fields.some(field => field.startsWith('prunable') || field.startsWith('locked'));
  });
  const top = (await git(path, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, '');
  if (!registered || await realpath(top) !== path) throw new Error('Expected an isolated registered worktree');
}

export async function withWorktree<T>(
  repo: string, taskId: string, sha: string, callback: (path: string) => Promise<T>,
): Promise<T> {
  if (!validTaskId(taskId) || !isSha(sha)) throw new Error('Invalid isolated worktree task ID or candidate SHA');
  const root = await mainRoot(repo);
  const candidate = await resolveCommit(root, sha);
  const runtime = join(root, '.agent-runtime');
  const base = join(runtime, 'worktrees');
  await directory(runtime, true);
  await directory(base, true);
  const path = join(base, taskId);
  await mkdir(path, { mode: 0o700 }); // Exclusive reservation. Never remove a contender's checkout.
  try {
    await git(root, ['worktree', 'add', '--detach', '--', path, candidate]);
  } catch (error) {
    // A failed add usually unregisters itself. Only release our empty reservation.
    try { await rmdir(path); } catch (cleanup) {
      if (code(cleanup) !== 'ENOENT') throw new AggregateError([error, cleanup], 'Worktree creation failed; path retained');
    }
    throw error;
  }
  try {
    if (await headSha(path) !== candidate) throw new Error('Isolated worktree candidate mismatch');
    return await callback(path);
  } finally {
    await directory(path, false);
    await git(root, ['worktree', 'remove', '--force', '--', path]);
  }
}
