import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateContract } from '../contracts/validator.js';
import { designGate, type DesignApproval, type TestDiffJustification } from '../engine/gates.js';
import { errorCode, withLease } from '../engine/lease.js';
import type { DesignDepth } from '../engine/router.js';
import type { WorkflowTask } from '../types/index.js';

export type { DesignApproval } from '../engine/gates.js';
export interface TaskSpec extends WorkflowTask {
  hotfix?: { production_branch: string; deployed_sha: string; rollback_ref: string };
  depth: DesignDepth; title?: string; description?: string; risks: string[]; depends_on: string[];
  write_paths: string[]; forbidden_paths?: string[]; priority?: 'p0' | 'p1' | 'p2' | 'p3';
  task_mode?: 'dev_and_test' | 'test_only'; environment_note?: string; spec_revision?: string;
  test_diff_justification?: Omit<TestDiffJustification, 'approved'>;
}
export interface LocalTask { id: string; approval: DesignApproval; task: TaskSpec; stage: `stage:${string}`; }
export interface TaskBackend {
  syncPlanByKey(approval: DesignApproval, tasks: readonly TaskSpec[], options?: { environmentSummary?: string }): Promise<LocalTask[]>;
  get(planKey: string): Promise<LocalTask | undefined>;
  assertReady(planKey: string): Promise<LocalTask>;
  markDone(planKey: string): Promise<void>;
}

export function checkGraph(tasks: Map<string, LocalTask>): void {
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (key: string) => {
    if (visiting.has(key)) throw new Error(`Cyclic depends_on at ${key}`);
    if (visited.has(key)) return;
    const item = tasks.get(key);
    if (!item) throw new Error(`Unknown dependency: ${key}`);
    visiting.add(key);
    for (const dependency of item.task.depends_on) visit(dependency);
    visiting.delete(key); visited.add(key);
  };
  for (const key of tasks.keys()) visit(key);
}

export function ready(
  tasks: LocalTask[], planKey: string,
  allowed: (stage: string) => boolean = stage => stage === 'stage:ready-dev',
  depReady: (dep: LocalTask) => boolean = dep => dep.stage === 'stage:done',
): LocalTask {
  const item = tasks.find(entry => entry.task.plan_key === planKey);
  if (!item || !allowed(item.stage)) throw new Error(`Task is not ready: ${planKey}`);
  for (const dep of item.task.depends_on) {
    if (!tasks.some(entry => entry.task.plan_key === dep && depReady(entry))) throw new Error(`Task ${planKey} is waiting on ${dep}`);
  }
  return item;
}

export function validatePlan(approval: DesignApproval, tasks: readonly TaskSpec[]): void {
  const accepted = new Set<string>();
  for (const task of tasks) {
    validateContract('task', task);
    if (task.hotfix && (task.depends_on.length || task.task_mode === 'test_only' ||
        !['quick_change', 'bug_fix'].includes(task.depth))) {
      throw new Error('Hotfix requires a standalone development fix');
    }
    if (accepted.has(task.plan_key)) throw new Error(`Duplicate plan_key: ${task.plan_key}`);
    accepted.add(task.plan_key);
    const ids = task.acceptance?.map(ac => ac.id) ?? [];
    if (!task.acceptance?.some(ac => ac.required) || new Set(ids).size !== ids.length) {
      throw new Error(`Task ${task.plan_key} needs unique acceptance IDs and a required AC`);
    }
    if (task.spec_revision && task.spec_revision !== approval.specRevision) {
      throw new Error(`Task ${task.plan_key} has a different design revision`);
    }
    if (task.forbidden_paths?.length) {
      const clean = (p: string) => p.replace(/\/$/, '');
      const overlaps = task.write_paths.some(rawW => {
        const w = clean(rawW);
        return task.forbidden_paths!.some(rawF => {
          const f = clean(rawF);
          return w === f || w.startsWith(`${f}/`) || f.startsWith(`${w}/`);
        });
      });
      if (overlaps) throw new Error(`Task ${task.plan_key} has overlapping write_paths and forbidden_paths`);
    }
  }
}

export class LocalTaskBackend implements TaskBackend {
  constructor(private readonly projectRoot: string) {}

  private async directory(create: boolean): Promise<string | undefined> {
    let current = await realpath(this.projectRoot);
    for (const name of ['.agent-runtime', 'tasks']) {
      current = join(current, name);
      try {
        if (create) await mkdir(current, { mode: 0o700 }).catch(error => { if (errorCode(error) !== 'EEXIST') throw error; });
        if (!(await lstat(current)).isDirectory()) throw new Error('Unsafe local task directory');
      } catch (error) {
        if (!create && errorCode(error) === 'ENOENT') return undefined;
        throw error;
      }
    }
    return current;
  }

  async list(): Promise<LocalTask[]> {
    const dir = await this.directory(false);
    if (!dir) return [];
    const path = join(dir, 'tasks.json');
    let file;
    try {
      if (!(await lstat(path)).isFile()) throw new Error('Unsafe local task state');
      file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe local task state');
      return JSON.parse(await file.readFile('utf8')) as LocalTask[];
    } catch (error) { if (errorCode(error) === 'ENOENT') return []; throw error; }
    finally { await file?.close(); }
  }

  private async update<T>(change: (entries: LocalTask[]) => { entries: LocalTask[]; result: T }): Promise<T> {
    return withLease(this.projectRoot, 'local-tasks', lease => lease.fenced(async () => {
      const dir = (await this.directory(true))!;
      const before = await this.list();
      const { entries, result } = change(structuredClone(before));
      if (!isDeepStrictEqual(entries, before)) {
        const scratch = await mkdtemp(join(dir, '.writing-'));
        const temporary = join(scratch, 'tasks.json');
        try {
          await writeFile(temporary, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
          await rename(temporary, join(dir, 'tasks.json'));
        } finally { await rm(scratch, { recursive: true, force: true }); }
      }
      return result;
    }));
  }

  async get(planKey: string): Promise<LocalTask | undefined> {
    return (await this.list()).find(item => item.task.plan_key === planKey);
  }

  async assertReady(planKey: string): Promise<LocalTask> {
    return ready(await this.list(), planKey);
  }

  async markDone(planKey: string): Promise<void> {
    await this.update(entries => {
      if (!entries.some(item => item.task.plan_key === planKey && item.stage === 'stage:done')) {
        ready(entries, planKey).stage = 'stage:done';
      }
      return { entries, result: undefined };
    });
  }

  async syncPlanByKey(approval: DesignApproval, tasks: readonly TaskSpec[]): Promise<LocalTask[]> {
    await designGate(this.projectRoot, 'HEAD', approval);
    validatePlan(approval, tasks);
    return this.update(entries => {
      const indexed = new Map(entries.map(item => [item.task.plan_key, item]));
      const result = tasks.map((input): LocalTask => {
        const task = { ...input, spec_revision: approval.specRevision };
        const existing = indexed.get(task.plan_key);
        if (existing && isDeepStrictEqual(existing.task, task) && isDeepStrictEqual(existing.approval, approval)) {
          return existing;
        }
        const id = existing?.id ?? createHash('sha256').update(task.plan_key).digest('hex').slice(0, 24);
        const item: LocalTask = { id, approval, task, stage: 'stage:ready-dev' };
        indexed.set(task.plan_key, item);
        return item;
      });
      checkGraph(indexed);
      return { entries: [...indexed.values()], result };
    });
  }
}
