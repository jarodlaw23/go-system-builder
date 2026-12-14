import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { errorCode, isSafeId, withLease } from '../engine/lease.js';

export const roles = ['dev', 'qa', 'fix'] as const;
export type Role = typeof roles[number];
export type RolePatch = { runtime?: string; model?: string; effort?: string | null; where?: string };
export type TaskOverrides = Partial<Record<Role, RolePatch>>;
type OverrideSnapshot = Record<string, unknown>;

const fields = ['runtime', 'model', 'effort', 'where'] as const;
const mapping = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function checkValue(field: string, value: unknown): void {
  if (field === 'effort' && value === null) return;
  if (typeof value !== 'string' || !value.trim() || value.length > 256 ||
      /[\u0000-\u001f\u007f]/u.test(value) || redactText(value, environmentSecrets()) !== value) {
    throw new Error('Invalid or sensitive role override value');
  }
}

function validateRoles(value: unknown): TaskOverrides {
  if (!mapping(value)) throw new Error('Invalid managed role overrides');
  for (const [role, patch] of Object.entries(value)) {
    if (!roles.some(name => name === role) || !mapping(patch)) throw new Error('Invalid managed role override');
    for (const [field, entry] of Object.entries(patch)) {
      if (!fields.some(name => name === field)) throw new Error('Unsupported managed role field');
      checkValue(field, entry);
    }
  }
  return value as TaskOverrides;
}

export function snapshotOverrides(value: Record<string, unknown>): OverrideSnapshot {
  const result: OverrideSnapshot = {};
  const profiles: OverrideSnapshot = {};
  for (const role of roles) {
    for (const [source, destination, target] of [
      [value[role], result, 'where'],
      [mapping(value.profiles) ? value.profiles[role] : undefined, profiles, 'execution_target'],
    ] as const) {
      if (!mapping(source)) continue;
      const patch = Object.fromEntries(['runtime', 'model', 'effort', target].flatMap(field => {
        if (!Object.hasOwn(source, field)) return [];
        checkValue(field, source[field]);
        return [[field, source[field]]];
      }));
      if (Object.keys(patch).length) destination[role] = patch;
    }
  }
  if (Object.keys(profiles).length) result.profiles = profiles;
  return result;
}

function taskHash(planKey: string): string {
  if (!planKey.trim() || planKey.length > 256 || redactText(planKey, environmentSecrets()) !== planKey ||
      /[\u0000-\u001f\u007f]/u.test(planKey)) throw new Error('Invalid plan key');
  return createHash('sha256').update(planKey).digest('hex');
}

async function taskPath(root: string, planKey: string, create = false): Promise<string | undefined> {
  const filename = taskHash(planKey) + '.json';
  let directory = await realpath(root);
  for (const part of ['.agent-runtime', 'overrides', 'tasks']) {
    directory = join(directory, part);
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (errorCode(error) !== 'EEXIST') throw error;
    });
    const stat = await lstat(directory).catch(error => {
      if (!create && errorCode(error) === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) return undefined;
    if (!stat.isDirectory() || (part !== '.agent-runtime' && (stat.mode & 0o077) !== 0)) {
      throw new Error('Expected a private managed override directory');
    }
  }
  return join(directory, filename);
}

async function readPrivate(path: string): Promise<string | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)).catch(error => {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 32_768) {
      throw new Error('Expected a private managed override file');
    }
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}

export async function readTaskOverrides(root: string, planKey: string): Promise<TaskOverrides | undefined> {
  const path = await taskPath(root, planKey);
  const data = path ? await readPrivate(path) : undefined;
  if (data === undefined) return;
  const { planKey: storedKey, updatedAt, ...patches } = JSON.parse(data);
  if (storedKey !== planKey || typeof updatedAt !== 'string') throw new Error('Invalid managed override metadata');
  return validateRoles(patches);
}

export async function readRunOverrides(root: string, runId: string): Promise<OverrideSnapshot | undefined> {
  if (!isSafeId(runId)) throw new Error('Invalid run ID');
  let directory = await realpath(root);
  for (const part of ['.agent-runtime', 'runs', runId]) {
    directory = join(directory, part);
    const stat = await lstat(directory).catch(error => {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error('Unsafe run override directory');
  }
  const body = await readPrivate(join(directory, 'override.json'));
  if (body === undefined) return;
  const value: unknown = JSON.parse(body);
  if (!mapping(value)) throw new Error('Invalid run override snapshot');
  return snapshotOverrides(value);
}

export async function writeAtomic(path: string, body: string, mode = 0o600): Promise<void> {
  const scratch = await mkdtemp(join(dirname(path), '.role-'));
  try {
    const temporary = join(scratch, 'config');
    const handle = await open(temporary, 'wx', mode);
    try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, path);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function updateTaskOverrides(root: string, planKey: string,
  update: (previous: TaskOverrides) => TaskOverrides | Promise<TaskOverrides>): Promise<TaskOverrides> {
  const hash = taskHash(planKey);
  return withLease(root, 'role-' + hash, async lease => {
    const previous = await readTaskOverrides(root, planKey);
    const next = validateRoles(await update(previous ?? {}));
    await lease.fenced(async () => {
      if (Object.keys(next).length) {
        await writeAtomic((await taskPath(root, planKey, true))!,
          JSON.stringify({ planKey, updatedAt: new Date().toISOString(), ...next }, null, 2) + '\n');
      } else if (previous) {
        await rm((await taskPath(root, planKey))!, { force: true });
      }
    });
    return next;
  });
}

export async function clearTaskOverrides(root: string, planKey: string, role?: Role): Promise<TaskOverrides> {
  return updateTaskOverrides(root, planKey, previous => {
    if (!role) return {};
    delete previous[role];
    return previous;
  });
}
