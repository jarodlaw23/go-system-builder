import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';

export interface LeaseOptions { dispatcherHost?: string }
export interface Lease {
  readonly fencing_token: string;
  assertCurrent(): Promise<void>;
  cancelRequested(): Promise<boolean>;
  pauseRequested?(): Promise<boolean>;
  fenced<T>(write: () => Promise<T>): Promise<T>;
  release(): Promise<void>;
}

type Owner = { pid: number; host: string; fencing_token: string };
const ownerName = /^owner-([0-9a-f-]{36})\.json$/;
const code = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

export function assertDispatcherHost(configuredHost: string): void {
  if (!configuredHost || configuredHost !== hostname()) {
    throw new Error('Automatic dispatch requires the configured dispatcher_host');
  }
}

async function ensureDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); }
  catch (error) { if (code(error) !== 'EEXIST') throw error; }
  if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe lease directory');
}

async function currentOwner(path: string): Promise<{ owner: Owner; file: string } | undefined> {
  try {
    if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe lease path');
    const names = await readdir(path);
    if (!names.length) return undefined;
    const match = names.length === 1 && ownerName.exec(names[0]!);
    if (!match || match[0] !== names[0]) throw new Error('Unrecognized lease directory contents');
    const file = join(path, match[0]);
    if (!(await lstat(file)).isFile()) throw new Error('Unsafe lease owner record');
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid lease owner record');
      const owner = JSON.parse(await handle.readFile('utf8')) as Owner;
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || owner.pid > 2_147_483_647 ||
          !owner.host || owner.fencing_token !== match[1]) throw new Error('Invalid lease owner identity');
      return { owner, file };
    } finally { await handle.close(); }
  } catch (error) {
    if (code(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function ownerIsDead(owner: Owner): boolean {
  if (owner.host !== hostname()) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return code(error) === 'ESRCH'; }
}

async function removeEmpty(path: string): Promise<void> {
  try { await rmdir(path); }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(error) ?? '')) throw error; }
}

async function removeOwner(file: string): Promise<void> {
  try { await unlink(file); }
  catch (error) { if (code(error) !== 'ENOENT') throw error; }
}

function assertId(id: string): void {
  if (/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(id)?.[0] !== id ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(id)) throw new Error('Invalid lease ID');
}

const markerPath = (kind: 'cancel' | 'pause', root: string, id: string, token: string) => join(root, `.${kind}-${id}-${token}`);
export class ManualPause extends Error {
  constructor() { super('Run pause requested'); }
}

export const requestLeaseCancellation = (repo: string, id: string) => requestControl('cancel', repo, id);
export const requestLeasePause = (repo: string, id: string) => requestControl('pause', repo, id);

async function requestControl(kind: 'cancel' | 'pause', repo: string, id: string): Promise<boolean> {
  assertId(id);
  const runtime = join(await realpath(repo), '.agent-runtime');
  const root = join(runtime, 'leases');
  for (const directory of [runtime, root]) {
    try { if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe lease directory'); }
    catch (error) { if (code(error) === 'ENOENT') return false; throw error; }
  }
  const path = join(root, id);
  const current = await currentOwner(path);
  if (!current || ownerIsDead(current.owner)) return false;
  const token = current.owner.fencing_token;
  const marker = markerPath(kind, root, id, token);
  try {
    const handle = await open(marker, 'wx', 0o600);
    try { await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    if (code(error) !== 'EEXIST') throw error;
    try { if (!(await lstat(marker)).isFile()) throw new Error('Unsafe run control marker'); }
    catch (missing) { if (code(missing) === 'ENOENT') return false; throw missing; }
  }
  if ((await currentOwner(path))?.owner.fencing_token === token) return true;
  await removeOwner(marker);
  return false;
}

export async function acquireLease(repo: string, id: string, options: LeaseOptions = {}): Promise<Lease> {
  if (options.dispatcherHost !== undefined) assertDispatcherHost(options.dispatcherHost);
  assertId(id);
  const runtime = join(await realpath(repo), '.agent-runtime');
  await ensureDirectory(runtime);
  const root = join(runtime, 'leases');
  await ensureDirectory(root);
  const path = join(root, id);
  const token = randomUUID();
  const filename = `owner-${token}.json`;
  const scratch = await mkdtemp(join(root, '.new-'));
  const ownRecord = { pid: process.pid, host: hostname(), fencing_token: token };
  let acquired = false;
  try {
    const handle = await open(join(scratch, filename), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(ownRecord)); await handle.sync(); }
    finally { await handle.close(); }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await rename(scratch, path);
        acquired = true;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(code(error) ?? '')) throw error;
      }
      const record = await currentOwner(path);
      if (record) {
        if (!ownerIsDead(record.owner)) throw new Error(`Lease ${id} is already held`);
        // Only delete the exact dead generation. An old reaper cannot unlink a newer token.
        await removeOwner(record.file);
        for (const kind of ['cancel', 'pause'] as const) await removeOwner(markerPath(kind, root, id, record.owner.fencing_token));
      }
      await removeEmpty(path);
    }
    if (!acquired) throw new Error(`Lease ${id} could not be acquired`);
  } finally {
    if (!acquired) await rm(scratch, { recursive: true, force: true });
  }

  let released = false;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
  const assertCurrent = async () => {
    const record = !released && await currentOwner(path);
    if (!record || record.owner.fencing_token !== token || record.owner.pid !== process.pid ||
        record.owner.host !== ownRecord.host) throw new Error('Stale fencing_token: lease owner changed');
  };
  const requested = async (kind: 'cancel' | 'pause') => {
    try { return (await lstat(markerPath(kind, root, id, token))).isFile(); }
    catch (error) { if (code(error) === 'ENOENT') return false; throw error; }
  };
  return {
    fencing_token: token,
    assertCurrent,
    cancelRequested: () => requested('cancel'),
    pauseRequested: () => requested('pause'),
    fenced<T>(write: () => Promise<T>): Promise<T> { return serial(async () => { await assertCurrent(); return write(); }); },
    release(): Promise<void> {
      return serial(async () => {
        if (released) return;
        await assertCurrent();
        await removeOwner(join(path, filename));
        released = true;
        await removeEmpty(path);
        for (const kind of ['cancel', 'pause'] as const) await removeOwner(markerPath(kind, root, id, token));
      });
    },
  };
}

export async function withLease<T>(
  repo: string, id: string, work: (lease: Lease) => Promise<T>, options?: LeaseOptions,
): Promise<T> {
  const lease = await acquireLease(repo, id, options);
  try { return await work(lease); } finally { await lease.release(); }
}

export async function withCancellation<T>(
  lease: Lease, work: (signal: AbortSignal) => Promise<T>, outerSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let pending = false;
  const poll = async () => {
    if (pending || controller.signal.aborted) return;
    pending = true;
    try {
      if (await lease.cancelRequested()) controller.abort(new Error('Run cancellation requested'));
      else if (await lease.pauseRequested?.()) controller.abort(new ManualPause());
    }
    catch (error) { controller.abort(error); }
    finally { pending = false; }
  };
  const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal;
  await poll();
  const timer = setInterval(() => void poll(), 35);
  timer.unref();
  try { return await work(signal); } finally { clearInterval(timer); }
}
