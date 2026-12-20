import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, readlink, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { errorCode } from '../engine/lease.js';
import { git, isSha } from '../integrations/git.js';
import { assertWorktreeCapability } from '../integrations/worktree.js';
import { defaultGlobalConfig, loadConfig, parseConfigMapping } from './loader.js';

const limit = 65536;
const hashPattern = /^[a-f0-9]{64}$/;
const uri = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const conflict = 'Conflicting project configuration: external project binding and in-repo .workflow configuration cannot both be active';
const mismatch = 'External project binding identity mismatch';

export type ProjectSource = { kind: 'external' | 'in-repo' | 'none'; path?: string; bindingPath?: string };
interface Location {
  canonicalRoot: string;
  projectsRoot: string;
  key: string;
  entryDir: string;
  bindingPath: string;
  path: string;
}
interface Identity {
  canonical_root: string;
  git_common_dir: string;
  root_commits: string[];
  remotes: { name: string; url: string }[];
}
interface Entry extends Location {
  identity: Identity;
  yaml: string;
  directory: Stats;
  configFile: Stats;
  bindingFile: Stats;
}
interface Owner { pid: number; host: string; fencing_token: string }
type Status = 'valid' | 'missing_directory' | 'identity_mismatch' | 'in_repo_conflict';

const vanished = (error: unknown) => { if (errorCode(error) !== 'ENOENT') throw error; };
const inspect = (path: string) => lstat(path).catch(vanished);

async function canonicalMissing(path: string, followDangling = false, visited = new Set<string>()): Promise<string> {
  try { return await realpath(path); }
  catch (error) { vanished(error); }
  if (followDangling && (await inspect(path))?.isSymbolicLink()) {
    if (visited.has(path)) throw new Error('Circular project directory alias');
    visited.add(path);
    return canonicalMissing(resolve(dirname(path), await readlink(path)), true, visited);
  }
  const parent = dirname(path);
  if (parent === path) throw new Error('Cannot resolve private project registry directory');
  return join(await canonicalMissing(parent, followDangling, visited), basename(path));
}

function location(projectsRoot: string, canonicalRoot: string): Location {
  const key = createHash('sha256').update(canonicalRoot).digest('hex');
  const entryDir = join(projectsRoot, key);
  return { canonicalRoot, projectsRoot, key, entryDir, bindingPath: join(entryDir, 'binding.json'), path: join(entryDir, 'project.yaml') };
}

const registryRoot = async (globalPath?: string) =>
  join(await canonicalMissing(dirname(resolve(globalPath ?? defaultGlobalConfig().path))), 'projects');

async function locate(projectRoot: string, globalPath?: string, missing = false): Promise<Location> {
  const root = resolve(projectRoot);
  const canonical = missing ? await canonicalMissing(root, true) : await realpath(root).catch(() => root);
  return location(await registryRoot(globalPath), canonical);
}

function assertSeparated({ projectsRoot, canonicalRoot }: Location): void {
  const contains = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  if (contains(projectsRoot, canonicalRoot) || contains(canonicalRoot, projectsRoot)) {
    throw new Error('Private projects directory and project checkout must not contain each other');
  }
}

const privateMode = (info: Stats) => process.platform === 'win32' || (info.mode & 0o077) === 0;
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

async function privateDirectory(path: string, create = false, recursive = false) {
  if (create) await mkdir(path, { mode: 0o700, recursive }).catch(error => {
    if (errorCode(error) !== 'EEXIST') throw error;
  });
  const info = await inspect(path);
  if (info && (!info.isDirectory() || !privateMode(info))) throw new Error('Unsafe private project registry directory');
  return info;
}

async function readFileChecked(path: string, isPrivate = true) {
  const check = (info: Stats) => {
    if (!info.isFile() || (isPrivate && (info.nlink !== 1 || !privateMode(info))) || info.size > limit) {
      throw new Error('Unsafe project configuration file (expected a private regular file within 65536 bytes)');
    }
  };
  check(await lstat(path));
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    check(stat);
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw new Error('Project configuration exceeds 65536 bytes');
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, length)), stat };
  } finally { await handle.close(); }
}

function decodeIdentity(raw: string): Identity {
  let info: Identity;
  try { info = JSON.parse(raw); }
  catch { throw new Error('Invalid external project binding metadata'); }
  if (!info || typeof info.canonical_root !== 'string' || !isAbsolute(info.canonical_root) ||
      resolve(info.canonical_root) !== info.canonical_root ||
      typeof info.git_common_dir !== 'string' || !isAbsolute(info.git_common_dir) ||
      !Array.isArray(info.root_commits) || !info.root_commits.length ||
      !info.root_commits.every(sha => typeof sha === 'string' && isSha(sha)) ||
      !Array.isArray(info.remotes) || !info.remotes.every(remote => remote &&
        typeof remote.name === 'string' && typeof remote.url === 'string')) {
    throw new Error('Invalid external project binding metadata');
  }
  return info;
}

async function readEntry(loc: Location, knownRoot = false): Promise<Entry | undefined> {
  if (!knownRoot && !await privateDirectory(loc.projectsRoot)) return undefined;
  const directory = await privateDirectory(loc.entryDir);
  if (!directory) return undefined;
  await privateDirectory(join(loc.projectsRoot, '.locks'));
  try {
    const [binding, config] = await Promise.all([readFileChecked(loc.bindingPath), readFileChecked(loc.path)]);
    const [bindingNow, configNow] = await Promise.all([lstat(loc.bindingPath), lstat(loc.path)]);
    if (!sameFile(binding.stat, bindingNow) || !sameFile(config.stat, configNow)) {
      throw new Error('External project configuration changed during read');
    }
    return { ...loc, directory, configFile: config.stat, bindingFile: binding.stat, identity: decodeIdentity(binding.text), yaml: config.text };
  } catch (error) {
    vanished(error);
    // Unbinding atomically renames the entire entry away.
    if (!await privateDirectory(loc.entryDir)) return undefined;
    throw new Error('Incomplete external project binding');
  }
}

function sanitizeRemote(raw: string, secrets: string[]): string {
  if (uri.test(raw)) {
    const url = new URL(raw);
    url.username = url.password = url.search = url.hash = '';
    raw = url.toString();
  } else {
    const at = raw.lastIndexOf('@');
    const host = raw.slice(at + 1);
    if (at >= 0 && (raw.startsWith('//') || /^(?:\[[^\]]+\]|[^:/\\]+):/u.test(host))) {
      raw = raw.slice(at + 1);
    }
    raw = raw.split(/[?#]/u, 1)[0]!;
  }
  return redactText(raw, secrets);
}

async function collectIdentity(root: string): Promise<Identity> {
  try {
    const [dirs, commits, remotes] = await Promise.all([
      git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']),
      git(root, ['rev-list', '--max-parents=0', 'HEAD']),
      git(root, ['config', '--local', '--null', '--get-regexp', '^remote\\..*\\.url$']).catch(error => {
        if (error instanceof Error && error.message === 'Git config failed (1)') return '';
        throw error;
      }),
    ]);
    const [top, common, local, end] = dirs.split(/\r?\n/u);
    if (!top || !common || !local || end !== '' || await realpath(top) !== root) throw new Error(mismatch);
    const commonDir = await realpath(common);
    if (await realpath(local) !== commonDir) throw new Error(mismatch);
    const rootCommits = [...new Set(commits.trim().split('\n'))].sort();
    if (!rootCommits.every(isSha)) throw new Error(mismatch);
    const secrets = environmentSecrets();
    if ([root, commonDir].some(path => redactText(path, secrets) !== path)) throw new Error(mismatch);
    const urls = remotes.split('\0').filter(Boolean).map(item => {
      const split = item.indexOf('\n');
      const name = /^remote\.(.+)\.url$/u.exec(item.slice(0, split))?.[1];
      if (split < 0 || !name) throw new Error(mismatch);
      return { name: redactText(name, secrets), url: sanitizeRemote(item.slice(split + 1), secrets) };
    });
    const compare = (a: string, b: string) => a < b ? -1 : Number(a > b);
    urls.sort((a, b) => compare(a.name, b.name) || compare(a.url, b.url));
    return { canonical_root: root, git_common_dir: commonDir, root_commits: rootCommits, remotes: urls };
  } catch {
    throw new Error(mismatch);
  }
}

async function inRepoConflict(root: string): Promise<boolean> {
  const workflow = join(root, '.workflow');
  if (await inspect(join(workflow, 'project.yaml')) || await inspect(join(workflow, 'agents.yaml'))) return true;
  const names = await readdir(workflow).catch(error => { vanished(error); return []; });
  return names.some(name => name.endsWith('.yaml'));
}

async function checkIdentity(entry: Entry): Promise<void> {
  assertSeparated(entry);
  if (await inRepoConflict(entry.canonicalRoot)) throw new Error(conflict);
  if (!isDeepStrictEqual(await collectIdentity(entry.canonicalRoot), entry.identity)) throw new Error(mismatch);
}

const tokenEnvKey = /\btoken_env(?=["']?\s*:\s*["']?[A-Za-z_][A-Za-z0-9_]*["']?(?:\s|[,}\]]|$))/gu;

export function requireCredentialFree(yaml: string): void {
  // token_env names a variable without embedding its value.
  const probe = yaml.replace(tokenEnvKey, 'environment_variable');
  const urls = probe.match(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>]+/gu) ?? [];
  if (redactText(probe, environmentSecrets()) !== probe || urls.some(url => /:\/\/[^/]*@|[?#]/u.test(url)) ||
      /[^\s"'@:]+:[^\s"'@]+@[^\s"'/:]+:/u.test(probe)) {
    throw new Error('External project configuration contains credentials or sensitive values');
  }
}

function externalMapping(yaml: string): Record<string, unknown> {
  requireCredentialFree(yaml);
  let mapping: Record<string, unknown>;
  try { mapping = parseConfigMapping(yaml, 'external project configuration'); }
  catch { throw new Error('Invalid external project configuration YAML'); }
  requireCredentialFree(JSON.stringify(mapping));
  return mapping;
}

export async function verifyExternalBinding(projectRoot: string, globalPath?: string) {
  const entry = await readEntry(await locate(projectRoot, globalPath));
  if (!entry) return undefined;
  await checkIdentity(entry);
  return { entry, projectConfig: externalMapping(entry.yaml), projectSource: {
    kind: 'external', path: entry.path, bindingPath: entry.bindingPath,
  } satisfies ProjectSource };
}

async function writePrivate(path: string, payload: string): Promise<void> {
  if (Buffer.byteLength(payload) > limit) throw new Error('External project registry file exceeds 65536 bytes');
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(payload);
    await file.sync();
  } finally { await file.close(); }
}

const removeEmpty = (path: string) => rmdir(path).catch(error => {
  if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error;
});

async function readOwner(path: string): Promise<{ record: Owner; file: string } | undefined> {
  if (!await privateDirectory(path)) return undefined;
  const names = await readdir(path).catch(error => { vanished(error); return []; });
  if (!names.length) return undefined;
  const token = /^owner-([a-f0-9-]{36})\.json$/u.exec(names[0]!)?.[1];
  if (!token || names.length !== 1) throw new Error('Invalid private project registry lease');
  const file = join(path, names[0]!);
  try {
    const record = JSON.parse((await readFileChecked(file)).text) as Owner;
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0 || record.pid > 2_147_483_647 ||
        typeof record.host !== 'string' || !record.host || record.fencing_token !== token) {
      throw new Error('Invalid private project registry lease owner');
    }
    return { record, file };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new Error('Invalid private project registry lease owner');
  }
}

function dead(owner: Owner): boolean {
  if (owner.host !== hostname()) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (error) { return errorCode(error) === 'ESRCH'; }
}

async function withRegistryLease<T>(loc: Location, action: (fence: () => Promise<void>) => Promise<T>): Promise<T> {
  assertSeparated(loc);
  const locks = join(loc.projectsRoot, '.locks');
  await privateDirectory(loc.projectsRoot, true, true);
  await privateDirectory(locks, true);
  const path = join(locks, loc.key), token = randomUUID(), name = `owner-${token}.json`;
  const owner = { pid: process.pid, host: hostname(), fencing_token: token };
  const scratch = await mkdtemp(join(locks, '.new-'));
  let acquired = false;
  try {
    await writePrivate(join(scratch, name), JSON.stringify(owner));
    for (let attempt = 0; attempt < 4; attempt++) {
      await privateDirectory(path);
      try { await rename(scratch, path); acquired = true; break; }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(errorCode(error) ?? '')) throw error; }
      const existing = await readOwner(path);
      if (existing) {
        if (!dead(existing.record)) throw new Error('External project registry lease is already held');
        await unlink(existing.file).catch(vanished);
      }
      await removeEmpty(path);
    }
    if (!acquired) throw new Error('Could not acquire external project registry lease');
    const fence = async () => {
      await privateDirectory(loc.projectsRoot);
      await privateDirectory(locks);
      if (!isDeepStrictEqual((await readOwner(path))?.record, owner)) throw new Error('Stale fencing_token: lease owner changed');
    };
    try { return await action(fence); }
    finally {
      await fence();
      await unlink(join(path, name));
      await removeEmpty(path);
    }
  } finally {
    if (!acquired) {
      await unlink(join(scratch, name)).catch(vanished);
      await removeEmpty(scratch);
    }
  }
}

async function verifySnapshot(loc: Location, expected: Entry | undefined): Promise<void> {
  const current = await readEntry(loc);
  if (expected && current && sameFile(expected.directory, current.directory) && sameFile(expected.configFile, current.configFile) &&
      sameFile(expected.bindingFile, current.bindingFile) && expected.yaml === current.yaml &&
      isDeepStrictEqual(expected.identity, current.identity)) return;
  if (expected || current) throw new Error('External project configuration changed during apply');
}

async function publish(loc: Location, expected: Entry | undefined, files: { name: string; body: string }[],
  fence: () => Promise<void>): Promise<void> {
  const scratch = await mkdtemp(join(loc.projectsRoot, expected ? '.tmp-' : '.staging-'));
  try {
    for (const { name, body } of files) await writePrivate(join(scratch, name), body);
    await verifySnapshot(loc, expected);
    await fence();
    if (expected) {
      for (const { name } of files) {
        await fence();
        await rename(join(scratch, name), join(loc.entryDir, name));
      }
    } else {
      await rename(scratch, loc.entryDir);
    }
  } finally {
    for (const { name } of files) await unlink(join(scratch, name)).catch(vanished);
    await removeEmpty(scratch);
  }
}

export async function bindProject(projectRoot: string, options: { globalPath?: string; from?: string; force?: boolean; apply?: boolean }) {
  const loc = await locate(projectRoot, options.globalPath);
  assertSeparated(loc);
  if (await inRepoConflict(loc.canonicalRoot)) throw new Error(conflict);
  await assertWorktreeCapability(loc.canonicalRoot);
  const prior = await readEntry(loc);
  if (prior && prior.identity.canonical_root !== loc.canonicalRoot) throw new Error(mismatch);
  if (prior && !options.force) throw new Error('Project is already externally bound; pass --force to replace it');
  const yaml = options.from === undefined ? prior?.yaml ?? '{}\n' : (await readFileChecked(options.from, false)).text;
  const projectConfig = externalMapping(yaml);
  await loadConfig({
    projectRoot: loc.canonicalRoot, globalPath: options.globalPath, projectConfig,
    projectLayerName: 'external-project', ignoreExternalBinding: true,
  });
  // Loading the contract registers custom credential environment variable names.
  externalMapping(yaml);
  const identity = await collectIdentity(loc.canonicalRoot);
  const files = [{ name: 'binding.json', body: JSON.stringify(identity, null, 2) + '\n' }];
  if (!prior || options.from !== undefined) files.unshift({ name: 'project.yaml', body: yaml });
  if (options.apply) {
    await withRegistryLease(loc, async fence => {
      if (await inRepoConflict(loc.canonicalRoot)) throw new Error(conflict);
      if (!isDeepStrictEqual(await collectIdentity(loc.canonicalRoot), identity)) throw new Error(mismatch);
      await publish(loc, prior, files, fence);
    });
  }
  return { applied: !!options.apply, path: loc.path, bindingPath: loc.bindingPath, identity };
}

export async function updateExternalProject(entry: Entry, yaml: string): Promise<void> {
  externalMapping(yaml);
  await withRegistryLease(entry, async fence => {
    await checkIdentity(entry);
    await publish(entry, entry, [{ name: 'project.yaml', body: yaml }], fence);
  });
}

export async function unbindProject(projectRoot: string, options: { globalPath?: string; apply?: boolean }) {
  const loc = await locate(projectRoot, options.globalPath, true);
  assertSeparated(loc);
  const entry = await readEntry(loc);
  if (!entry) throw new Error('No external project binding for this directory');
  if (entry.identity.canonical_root !== loc.canonicalRoot) throw new Error(mismatch);
  if (options.apply) {
    await withRegistryLease(loc, async fence => {
      await verifySnapshot(loc, entry);
      const files = await readdir(loc.entryDir);
      if (files.length !== 2 || !files.includes('project.yaml') || !files.includes('binding.json')) {
        throw new Error('Unexpected external project binding contents');
      }
      const scratch = await mkdtemp(join(loc.projectsRoot, '.tmp-'));
      const retired = join(scratch, 'entry');
      try {
        await fence();
        await rename(loc.entryDir, retired);
        for (const file of files) await unlink(join(retired, file));
        await rmdir(retired);
      } finally { await removeEmpty(scratch); }
    });
  }
  return { applied: !!options.apply, path: loc.path, bindingPath: loc.bindingPath };
}

export async function listExternalProjects(globalPath?: string) {
  const root = await registryRoot(globalPath);
  if (!await privateDirectory(root)) return [];
  const result: { projectRoot: string; path: string; bindingPath: string; status: Status }[] = [];
  for (const name of (await readdir(root)).sort()) {
    if (name === '.locks' || name.startsWith('.tmp-') || name.startsWith('.staging-')) {
      await privateDirectory(join(root, name));
      continue;
    }
    if (!hashPattern.test(name)) throw new Error('Unexpected private project registry entry');
    const entryDir = join(root, name);
    const entry = await readEntry({
      canonicalRoot: '', projectsRoot: root, key: name, entryDir,
      path: join(entryDir, 'project.yaml'), bindingPath: join(entryDir, 'binding.json'),
    }, true);
    if (!entry) continue;
    const projectRoot = entry.identity.canonical_root;
    const loc = location(root, projectRoot);
    if (loc.key !== name) throw new Error(mismatch);
    assertSeparated(loc);
    let status: Status = 'valid';
    if (!await inspect(projectRoot)) status = 'missing_directory';
    else if (await inRepoConflict(projectRoot)) status = 'in_repo_conflict';
    else if (!await collectIdentity(projectRoot).then(identity => isDeepStrictEqual(identity, entry.identity), () => false)) status = 'identity_mismatch';
    result.push({ projectRoot, path: entry.path, bindingPath: entry.bindingPath, status });
  }
  return result;
}
