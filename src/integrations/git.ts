import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { environmentSecrets, processEnvironment, redactText } from '../adapters/process-tree.js';

const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
export const isSha = (value: string): boolean => /^[a-f0-9]{40}$/.test(value) && value.length === 40;

function safeGitEnv(allowProtocol = ''): NodeJS.ProcessEnv {
  // Git control variables must not redirect the index, repository, or object reads.
  // Network pushes/fetches may rely on system/user credential helpers (e.g. osxkeychain).
  return {
    ...Object.fromEntries(Object.entries(processEnvironment()).filter(([key]) => !/^GIT_/i.test(key))),
    ...(!allowProtocol ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice } : {}),
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: allowProtocol,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

async function execGit(
  repo: string, args: readonly string[], options?: { signal?: AbortSignal; allowProtocol?: string; timeoutMs?: number },
): Promise<string> {
  const prefix = [
    '--no-pager', '-c', `core.hooksPath=${nullDevice}`, '-c', 'core.fsmonitor=false',
    '-c', 'core.quotePath=false',
  ];
  let stdout: Buffer;
  try {
    ({ stdout } = await exec('git', [...prefix, ...args], {
      cwd: repo, shell: false, env: safeGitEnv(options?.allowProtocol ?? ''), encoding: 'buffer',
      windowsHide: true, timeout: options?.timeoutMs ?? 30_000, maxBuffer: 16 * 1024 * 1024, signal: options?.signal,
    }));
  } catch (error) {
    const failure = error as { stdout?: Buffer; stderr?: Buffer; code?: number | string; signal?: string };
    // Porcelain puts the non-fast-forward status on stdout.
    const rejected = args[0] === 'push' &&
      /^!\t[^\r\n\t]+\t\[rejected\] \((non-fast-forward|fetch first)\)$/m.exec(failure.stdout?.toString('utf8') ?? '');
    const details = [failure.stderr?.toString('utf8').trim(), rejected && rejected[1]].filter(Boolean).join('\n');
    const summary = redactText(details, environmentSecrets()).slice(0, 4096);
    throw new Error(`Git ${args[0] ?? 'operation'} failed (${failure.code ?? failure.signal ?? 'unknown'})${summary ? ': ' + summary : ''}`);
  }
  try {
    return utf8.decode(stdout);
  } catch {
    throw new Error(`Git ${args[0] ?? 'operation'} returned invalid UTF-8`);
  }
}

export function git(repo: string, args: readonly string[], options?: { signal?: AbortSignal }): Promise<string> {
  return execGit(repo, args, options);
}

export function gitNetwork(
  repo: string, args: readonly string[], options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  return execGit(repo, args, { allowProtocol: 'ssh:https:http:file', timeoutMs: options?.timeoutMs ?? 60_000, signal: options?.signal });
}

const protectedExact = new Set(['HEAD', 'main', 'master', 'develop', 'pro', 'prod']);
const protectedPatterns = [/^prod\d+$/, /^pre-develop(?:[-/].*)?$/, /^release\/.+$/, /^feature\/test\d*$/];
const validRemote = (remote: string) => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(remote);

export function isProtectedBranch(branch: string, extraProtected?: Iterable<string>): boolean {
  if (protectedExact.has(branch) || protectedPatterns.some(pattern => pattern.test(branch))) return true;
  if (extraProtected) for (const item of extraProtected) if (item === branch) return true;
  return false;
}

export function assertSafeBranchName(branch: string): void {
  if (!branch || branch.length > 256 || branch.startsWith('-') || branch.startsWith('/') ||
      branch.endsWith('/') || branch.endsWith('.') || branch.includes('..') || branch.includes('//') ||
      branch.includes('@{') || /\.lock(?:\/|$)/.test(branch) || /[\x00-\x1f\x7f\s~^:?*\[\\]/.test(branch)) {
    throw new Error(`Unsafe Git branch name: ${branch}`);
  }
}

export async function currentBranch(repo: string, options?: { signal?: AbortSignal }): Promise<string | undefined> {
  try {
    const name = (await git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], options)).trim();
    return name || undefined;
  } catch (error) {
    if (error instanceof Error && error.message === 'Git symbolic-ref failed (1)') return undefined;
    throw error;
  }
}

export async function pushCandidateBranch(repo: string, options: {
  remote?: string; candidateSha: string; branch: string; extraProtected?: Iterable<string>; signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
}): Promise<void> {
  const remote = options.remote ?? 'origin';
  if (!validRemote(remote)) throw new Error(`Invalid Git remote name: ${remote}`);
  if (!isSha(options.candidateSha)) throw new Error('Push requires a full 40-character candidate SHA');
  assertSafeBranchName(options.branch);
  if (isProtectedBranch(options.branch, options.extraProtected)) {
    throw new Error(`Refusing to push candidate onto protected branch: ${options.branch}`);
  }
  const refspec = `${options.candidateSha}:refs/heads/${options.branch}`;
  const { signal, retryDelaysMs = [3000, 10000] } = options;
  const denied = /\b(?:401|403)\b|auth(?:entication|orization) failed|permission denied|access denied|protected branch|remote rejected|pre-receive hook declined/i;
  const nonFastForward = /non-fast-forward|fetch first/i;
  const transient = /HTTP (?:error )?5\d\d\b|returned error: 5\d\d\b|RPC failed|unexpected disconnect|sideband packet|remote end hung up|connection reset|timed out|temporary failure|could not resolve/i;
  const push = async (target: string) => {
    signal?.throwIfAborted();
    for (let attempt = 0; ; attempt++) {
      try {
        await gitNetwork(repo, ['push', '--porcelain', '--', remote, target], { signal });
        return;
      } catch (error) {
        const wait = retryDelaysMs[attempt];
        if (signal?.aborted || wait === undefined || !(error instanceof Error) ||
            denied.test(error.message) || nonFastForward.test(error.message) || !transient.test(error.message)) throw error;
        await delay(wait, undefined, { signal });
        signal?.throwIfAborted();
      }
    }
  };
  try {
    await push(refspec);
  } catch (error) {
    if (signal?.aborted || !(error instanceof Error) || denied.test(error.message) || !nonFastForward.test(error.message)) throw error;
    await push(`+${refspec}`);
  }
}

export interface RemoteBranchAudit {
  remote: string;
  targets: string[];
  protected: { branch: string; sha: string }[];
  merged: { branch: string; sha: string; mergedInto: string[] }[];
  unmerged: { branch: string; sha: string; ageDays: number; stale: boolean }[];
  deleted: string[];
}

export async function auditRemoteBranches(repo: string, options?: {
  remote?: string; targets?: readonly string[]; extraProtected?: readonly string[];
  staleDays?: number; fetch?: boolean; deleteMerged?: boolean; confirm?: boolean; signal?: AbortSignal;
}): Promise<RemoteBranchAudit> {
  const remote = options?.remote ?? 'origin';
  if (!validRemote(remote)) throw new Error(`Invalid Git remote name: ${remote}`);
  const staleDays = options?.staleDays ?? 30;
  if (!Number.isSafeInteger(staleDays) || staleDays < 0) throw new Error(`Invalid staleDays: ${staleDays}`);
  if (options?.fetch) await gitNetwork(repo, ['fetch', '--prune', '--', remote], { signal: options.signal });
  const targetNames = options?.targets?.length ? [...options.targets] : ['feature/test7', 'feature/test6', 'feature/test5', 'feature/test3', 'prod3', 'main', 'master'];
  const targets: { name: string; sha: string }[] = [];
  for (const name of targetNames) {
    assertSafeBranchName(name);
    const sha = await resolveCommit(repo, `refs/remotes/${remote}/${name}`).catch(() => resolveCommit(repo, `refs/heads/${name}`).catch(() => undefined));
    if (sha) targets.push({ name, sha });
  }
  const raw = await git(repo, ['for-each-ref', '--format=%(refname:short)\t%(objectname)\t%(committerdate:unix)', `refs/remotes/${remote}/`], { signal: options?.signal });
  const nowUnix = Math.floor(Date.now() / 1000);
  const protectedList: RemoteBranchAudit['protected'] = [];
  const merged: RemoteBranchAudit['merged'] = [];
  const unmerged: RemoteBranchAudit['unmerged'] = [];
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const [shortName, sha, unixText] = line.split('\t');
    if (!shortName || !sha || !isSha(sha)) continue;
    const prefix = `${remote}/`;
    const branch = shortName.startsWith(prefix) ? shortName.slice(prefix.length) : shortName;
    if (branch === 'HEAD') continue;
    if (isProtectedBranch(branch, options?.extraProtected)) {
      protectedList.push({ branch, sha });
      continue;
    }
    const mergedInto: string[] = [];
    for (const target of targets) {
      if (await assertDescendant(repo, sha, target.sha).then(() => true, () => false)) mergedInto.push(target.name);
    }
    if (mergedInto.length) {
      merged.push({ branch, sha, mergedInto });
    } else {
      const ageDays = Math.max(0, Math.floor((nowUnix - Number(unixText || nowUnix)) / 86_400));
      unmerged.push({ branch, sha, ageDays, stale: ageDays >= staleDays });
    }
  }
  const deleted: string[] = [];
  if (options?.deleteMerged && options?.confirm) {
    for (const entry of merged) {
      assertSafeBranchName(entry.branch);
      await gitNetwork(repo, ['push', '--porcelain', '--', remote, `:refs/heads/${entry.branch}`], { signal: options.signal });
      deleted.push(entry.branch);
    }
  }
  return { remote, targets: targets.map(t => t.name), protected: protectedList, merged, unmerged, deleted };
}

export async function resolveCommit(repo: string, ref: string): Promise<string> {
  if (typeof ref !== 'string' || !ref || ref.includes('\0')) throw new Error('Git commit reference required');
  const sha = (await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
  if (!isSha(sha)) throw new Error('Expected a full 40-character Git SHA');
  return sha;
}

export async function pinCandidate(repo: string, runId: string, sha: string, allowMissing = false): Promise<void> {
  if (!allowMissing || await resolveCommit(repo, sha).catch(() => undefined)) {
    await git(repo, ['update-ref', `refs/agent-workflow/runs/${runId}`, sha]);
  }
}

export function headSha(repo: string): Promise<string> {
  return resolveCommit(repo, 'HEAD');
}

export async function checkoutSha(repo: string, sha: string): Promise<void> {
  if (!isSha(sha)) throw new Error('Checkout requires a full candidate SHA');
  await git(repo, ['checkout', '--detach', await resolveCommit(repo, sha)]);
}

export async function assertDescendant(repo: string, base: string, head: string): Promise<void> {
  const [from, to] = await Promise.all([commitArg(repo, base), commitArg(repo, head)]);
  await git(repo, ['merge-base', '--is-ancestor', from, to]);
}

export async function assertCleanWorktree(repo: string): Promise<void> {
  const status = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status !== '') throw new Error('Candidate worktree contains uncommitted changes');
}

export async function assertCleanCandidate(repo: string, sha: string): Promise<void> {
  const [oid, branch, end, ...changes] = (await git(repo, [
    'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all',
  ])).split('\0');
  if (!isSha(sha) || oid !== `# branch.oid ${sha}`) throw new Error('Candidate SHA drift');
  if (branch !== '# branch.head (detached)' || end !== '' || changes.length) {
    throw new Error('Candidate worktree is not a clean detached checkout');
  }
}

async function commitArg(repo: string, ref: string): Promise<string> {
  // The consuming command verifies the exact object itself; avoid a separate process for locked SHAs.
  return (isSha(ref) ? ref : await resolveCommit(repo, ref)) + '^{commit}';
}

export interface GitDiffEntry { status: string; path: string }

export async function gitDiffEntries(repo: string, base: string, head: string): Promise<GitDiffEntry[]> {
  const [from, to] = await Promise.all([commitArg(repo, base), commitArg(repo, head)]);
  const output = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--ignore-submodules=none', '--name-status', '-z', from, to, '--']);
  if (!output) return [];
  const parts = output.split('\0');
  if (parts.pop() !== '' || parts.length % 2 !== 0) throw new Error('Invalid Git name-status response');
  const entries: GitDiffEntry[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const status = parts[i]!;
    const path = parts[i + 1]!;
    if (!/^[ADMTUXB]$/.test(status) || !path) throw new Error('Unsupported Git diff entry');
    entries.push({ status, path });
  }
  return entries;
}

function expectProjectPath(path: string): void {
  if (!path || /[\\\x00]/.test(path) || path.split('/').some(part => part === '' || part === '..' || part === '.')) {
    throw new Error('Expected a repository-relative path');
  }
}

export async function fileAt(repo: string, ref: string, path: string): Promise<string | undefined> {
  expectProjectPath(path);
  const sha = await commitArg(repo, ref);
  const entry = await git(repo, ['ls-tree', '-z', '--full-tree', sha, '--', `:(literal)${path}`]);
  if (entry === '') return undefined;
  const tab = entry.indexOf('\t');
  const header = /^(?:100644|100755) blob ([a-f0-9]{40})$/.exec(entry.slice(0, tab));
  if (!header?.[1] || entry.slice(tab + 1) !== path + '\0') throw new Error('Expected a regular committed file');
  return git(repo, ['cat-file', 'blob', header[1]]);
}

export async function readBlob(repo: string, ref: string, path: string): Promise<string> {
  const text = await fileAt(repo, ref, path);
  if (text === undefined) throw new Error('Committed file is missing');
  return text;
}
