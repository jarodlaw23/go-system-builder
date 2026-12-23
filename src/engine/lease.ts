import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { formatDiagnostic } from './recipe-checks.js';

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
export const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
export const isSafeId = (id: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.exec(id)?.[0] === id && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(id);
const code = errorCode;

export function assertDispatcherHost(configuredHost: string): void {
  if (!configuredHost || configuredHost !== hostname()) {
    throw new Error(formatDiagnostic('AW_WRONG_DISPATCHER_HOST', 'Automatic dispatch requires the configured dispatcher_host',
      'update dispatcher_host in project/global config or run on the owning host'));
  }
}
async function ensureDirectory(path: string): Promise<void> {
  try { await mkdir(path, { mode: 0o700 }); } catch (error) { if (code(error) !== 'EEXIST') throw error; }
  if (!(await lstat(path)).isDirectory()) throw new Error('Unsafe lease directory');
}

async function currentOwner(path: string, strict = false): Promise<{ owner: Owner; file: string } | undefined> {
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
      const content = strict ? new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile()) : await handle.readFile('utf8');
      const owner = JSON.parse(content) as Owner;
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
  try { process.kill(owner.pid, 0); return false; } catch (error) { return code(error) === 'ESRCH'; }
}

export async function readLeaseOwner(repo: string, id: string): Promise<{
  status: 'none' | 'live' | 'dead' | 'unknown_host' | 'invalid'; owner?: Owner;
}> {
  if (!isSafeId(id)) return { status: 'invalid' };
  const runtime = join(repo, '.agent-runtime'), leases = join(runtime, 'leases'), path = join(leases, id);
  for (const directory of [repo, runtime, leases, path]) {
    try {
      if (!(await lstat(directory)).isDirectory()) return { status: 'invalid' };
    } catch (error) {
      return { status: code(error) === 'ENOENT' ? 'none' : 'invalid' };
    }
  }
  try {
    const record = await currentOwner(path, true);
    if (!record || typeof record.owner.host !== 'string' || !record.owner.host.trim() ||
        /\p{Cc}/u.test(record.owner.host) ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(record.owner.fencing_token)) return { status: 'invalid' };
    const { owner } = record;
    if (owner.host !== hostname()) return { status: 'unknown_host', owner };
    try { process.kill(owner.pid, 0); }
    catch (error) {
      if (code(error) === 'ESRCH') return { status: 'dead', owner };
      if (code(error) !== 'EPERM') return { status: 'invalid' };
    }
    return { status: 'live', owner };
  } catch {
    return { status: 'invalid' };
  }
}
const removeEmpty = (path: string) => rmdir(path).catch(error => { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(code(error) ?? '')) throw error; });
const removeOwner = (file: string) => unlink(file).catch(error => { if (code(error) !== 'ENOENT') throw error; });
const assertId = (id: string) => { if (!isSafeId(id)) throw new Error('Invalid lease ID'); };
const markerPath = (kind: 'cancel' | 'pause', root: string, id: string, token: string) => join(root, `.${kind}-${id}-${token}`);
export class ManualPause extends Error { constructor() { super('Run pause requested'); } }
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
  const runtime = join(await realpath(repo), '.agent-runtime'), root = join(runtime, 'leases'), path = join(root, id);
  await ensureDirectory(runtime);
  await ensureDirectory(root);
  const token = randomUUID(), filename = `owner-${token}.json`, scratch = await mkdtemp(join(root, '.new-'));
  const ownRecord = { pid: process.pid, host: hostname(), fencing_token: token };
  let acquired = false;
  try {
    const handle = await open(join(scratch, filename), 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(ownRecord)); await handle.sync(); } finally { await handle.close(); }
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await rename(scratch, path); acquired = true; break; }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(code(error) ?? '')) throw error; }
      const record = await currentOwner(path);
      if (record) {
        if (!ownerIsDead(record.owner)) throw new Error(`Lease ${id} is already held`);
        await removeOwner(record.file);
        for (const kind of ['cancel', 'pause'] as const) await removeOwner(markerPath(kind, root, id, record.owner.fencing_token));
      }
      await removeEmpty(path);
    }
    if (!acquired) throw new Error(`Lease ${id} could not be acquired`);
  } finally { if (!acquired) await rm(scratch, { recursive: true, force: true }); }

  let released = false, queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
  const assertCurrent = async () => {
    const record = !released && await currentOwner(path);
    if (!record || record.owner.fencing_token !== token || record.owner.pid !== process.pid ||
        record.owner.host !== ownRecord.host) throw new Error('Stale fencing_token: lease owner changed');
  };
  const requested = (kind: 'cancel' | 'pause') => lstat(markerPath(kind, root, id, token))
    .then(s => s.isFile(), error => { if (code(error) === 'ENOENT') return false; throw error; });
  return {
    fencing_token: token, assertCurrent, cancelRequested: () => requested('cancel'), pauseRequested: () => requested('pause'),
    fenced: <T>(write: () => Promise<T>) => serial(async () => { await assertCurrent(); return write(); }),
    release: () => serial(async () => {
      if (released) return;
      await assertCurrent();
      await removeOwner(join(path, filename));
      released = true;
      await removeEmpty(path);
      for (const kind of ['cancel', 'pause'] as const) await removeOwner(markerPath(kind, root, id, token));
    }),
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
