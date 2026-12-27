import { recoverQaPublication } from './qa-publication.js';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadConfig, loadGitLabDispatchAuthority, loadGitLabDispatchConfig, loadTaskBackendConfig, loadTriggerActors } from '../config/loader.js';
import { assertDispatcherHost } from '../engine/lease.js';
import { withPriorityQueue } from '../engine/priority-queue.js';
import { auditRemoteBranches } from '../integrations/git.js';
import { GitLabTaskBackend } from '../integrations/gitlab.js';
import { assertWorktreeCapability } from '../integrations/worktree.js';
import { beginDelivery, deriveDeliveryRecipe } from './workflows.js';

export async function gitlabCli(argv: string[]): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'close-repair') {
    const { closeRepairCli } = await import('./close-repair.js');
    return closeRepairCli(rest);
  }
  if (!subcommand || subcommand === '--help') {
    console.log([
      'agent-workflow gitlab close-repair --run CHILD --root-run ROOT [--evidence FILE] [--execute] [--project DIR] [--global FILE]',
      'agent-workflow gitlab bootstrap [--project DIR] [--board NAME] [--global FILE] [--override FILE]',
      'agent-workflow gitlab next [--role all|dev|qa] [--run [--drain [--max-tasks N]]] [--project DIR] [--global FILE] [--override FILE]',
      'agent-workflow gitlab branches [--project DIR] [--remote NAME] [--targets CSV] [--protect CSV] [--stale-days N] [--fetch] [--delete-merged] [--confirm] [--json]',
      'agent-workflow gitlab close --plan-key KEY [--evidence FILE] [--project DIR] [--global FILE] [--override FILE]',
    ].join('\n'));
    return 0;
  }
  const { values } = parseArgs({ args: rest, options: {
    project: { type: 'string' }, global: { type: 'string' }, override: { type: 'string' },
    board: { type: 'string' }, role: { type: 'string' }, run: { type: 'boolean' },
    drain: { type: 'boolean' }, 'max-tasks': { type: 'string' },
    remote: { type: 'string' }, targets: { type: 'string' }, protect: { type: 'string' },
    'stale-days': { type: 'string' }, fetch: { type: 'boolean' },
    'delete-merged': { type: 'boolean' }, confirm: { type: 'boolean' }, json: { type: 'boolean' },
    'plan-key': { type: 'string' }, evidence: { type: 'string' },
  } });
  const repo = await realpath(resolve(values.project ?? '.'));
  const opts = { projectRoot: repo, globalPath: values.global, overridePath: values.override, planKey: values['plan-key'] };
  if (subcommand === 'next') {
    const role = (values.role ?? 'all') as 'all' | 'dev' | 'qa';
    if (!['all', 'dev', 'qa'].includes(role)) throw new Error('gitlab next --role must be all, dev, or qa');
    if (values.drain && !values.run) throw new Error('gitlab next --drain requires --run');
    if (!values.run) {
      const { gitlab, priorityQueue } = await loadTaskBackendConfig(opts);
      if (!gitlab) throw new Error('GitLab configuration is required in .workflow/project.yaml (or external project binding)');
      const backend = new GitLabTaskBackend(repo, gitlab, await loadTriggerActors(opts), { priority_queue: priorityQueue });
      console.log(JSON.stringify(await backend.nextBoardTask({ role, preferHotfix: priorityQueue }) ?? null, null, 2));
      return 0;
    }
    type Next = NonNullable<Awaited<ReturnType<GitLabTaskBackend['nextBoardTask']>>>;
    const maxTasks = values['max-tasks'] !== undefined ? Number(values['max-tasks']) : 10;
    if (values.drain && (!Number.isSafeInteger(maxTasks) || maxTasks < 1 || maxTasks > 50)) {
      throw new Error('gitlab next --max-tasks must be an integer between 1 and 50');
    }
    const consume = async (nextTask: () => Promise<Next | undefined>,
      runTask: (next: Next) => ReturnType<typeof beginDelivery>) => {
      if (!values.drain) {
        const next = await nextTask();
        if (!next) { console.log('null'); return 0; }
        const state = await runTask(next);
        console.log(JSON.stringify(state, null, 2));
        return state.exitCode;
      }
      const runs: { planKey: string; issueId: string; runId: string; stage: string; qa?: string; exitCode: number }[] = [];
      const seen = new Set<string>();
      let stoppedReason = 'queue_empty';
      for (let i = 0; i < maxTasks; i++) {
        const next = await nextTask();
        if (!next) { stoppedReason = 'queue_empty'; break; }
        if (seen.has(next.task.plan_key)) { stoppedReason = 'repeated_task'; break; }
        seen.add(next.task.plan_key);
        const state = await runTask(next);
        runs.push({ planKey: next.task.plan_key, issueId: next.id, runId: state.runId, stage: state.stage, qa: state.qa, exitCode: state.exitCode });
        if (state.exitCode !== 0 || (state.stage !== 'AwaitingMerge' && state.stage !== 'Done')) {
          console.log(JSON.stringify({ drained: runs.length, stoppedReason: `stopped_${state.stage.toLowerCase()}`, runs }, null, 2));
          return state.exitCode || 1;
        }
        if (i + 1 === maxTasks) stoppedReason = 'max_tasks_reached';
      }
      console.log(JSON.stringify({ drained: runs.length, stoppedReason, runs }, null, 2));
      return 0;
    };
    const readDispatch = async () => {
      await assertWorktreeCapability(repo);
      const current = await loadGitLabDispatchConfig(opts);
      assertDispatcherHost(current.authorityHost);
      return current;
    };
    const dispatch = await readDispatch();
    if (!dispatch.priorityQueue) {
      let first = true;
      return consume(async () => {
        const { gitlab, actors, priorityQueue } = first ? dispatch : await readDispatch();
        first = false;
        if (priorityQueue) throw new Error('Queue policy changed. Restart gitlab next.');
        return new GitLabTaskBackend(repo, gitlab, actors).nextBoardTask({ role });
      }, async next => {
        const { config, config_hash, overrideSnapshot } = await loadConfig({ ...opts, planKey: next.task.plan_key });
        assertDispatcherHost(await loadGitLabDispatchAuthority(opts));
        return beginDelivery(repo, config, config_hash, deriveDeliveryRecipe(config, next.task.plan_key, next),
          { overrideSnapshot: overrideSnapshot() });
      });
    }
    // Pin the trusted project and dispatcher across a drain, including pauses
    // between tasks. A per-task model choice never widens dispatch authority.
    const authority = { projectRoot: repo, globalPath: values.global };
    const policy = (await loadConfig(authority)).config.delivery_policy;
    const checkScope = async () => {
      const current = await loadGitLabDispatchConfig(authority);
      assertDispatcherHost(current.authorityHost);
      if (!isDeepStrictEqual(dispatch, current) || !isDeepStrictEqual(dispatch, await loadGitLabDispatchConfig(opts))) {
        throw new Error('[AW_QUEUE] 调度项目或授权发生变化，已停止领取新任务。');
      }
    };
    return withPriorityQueue({
      repo, role, dispatcherHost: dispatch.authorityHost, scope: { dispatch, policy },
      backend: new GitLabTaskBackend(repo, dispatch.gitlab, dispatch.actors, policy),
      checkScope,
      recoverPublication: (run, ticket) => recoverQaPublication(opts, run, ticket),
      async prepare(next) {
        const loaded = await loadConfig({ ...opts, planKey: next.task.plan_key });
        const { config, config_hash, overrideSnapshot } = loaded;
        if (!config.delivery_policy?.priority_queue || !isDeepStrictEqual(config.delivery_policy, policy) ||
            !isDeepStrictEqual(config.gitlab, dispatch.gitlab) ||
            config.dispatcher_host !== dispatch.authorityHost || !isDeepStrictEqual(loaded.explicitTriggerUsers, dispatch.actors)) {
          throw new Error('[AW_QUEUE] 任务覆盖不得变更调度策略、项目或授权。');
        }
        const recipe = deriveDeliveryRecipe(config, next.task.plan_key, next);
        return { configHash: config_hash, start: (runId, recoverUnstarted) =>
          beginDelivery(repo, config, config_hash, recipe, { runId, recoverUnstarted, overrideSnapshot: overrideSnapshot() }) };
      },
    }, (pick, run) => consume(async () => {
      await assertWorktreeCapability(repo);
      return pick();
    }, run));
  }
  const { gitlab, protectedRefs = [] } = await loadTaskBackendConfig(opts, subcommand === 'branches');
  const actors = gitlab ? await loadTriggerActors(opts) : undefined;
  if (subcommand === 'bootstrap') {
    if (!gitlab) throw new Error('GitLab configuration is required in .workflow/project.yaml (or external project binding)');
    const result = await new GitLabTaskBackend(repo, gitlab, actors).bootstrapBoard({ boardName: values.board });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (subcommand === 'close') {
    if (!gitlab) throw new Error('GitLab configuration is required in .workflow/project.yaml (or external project binding)');
    const planKey = values['plan-key'];
    if (!planKey) throw new Error('gitlab close requires --plan-key KEY');
    await new GitLabTaskBackend(repo, gitlab, actors).closeMerged(planKey, values.evidence);
    console.log(JSON.stringify({ planKey, stage: 'stage:done', closed: true }, null, 2));
    return 0;
  }
  if (subcommand === 'branches') {
    const staleDays = values['stale-days'] !== undefined ? Number(values['stale-days']) : 30;
    const defaultTargets = [gitlab?.target_branch, gitlab?.base_branch, 'feature/test7', 'feature/test6', 'feature/test5', 'feature/test3', 'prod3', 'main', 'master']
      .filter((item): item is string => Boolean(item));
    const targets = values.targets ? values.targets.split(',').map(s => s.trim()).filter(Boolean) : [...new Set(defaultTargets)];
    const extraProtected = [...protectedRefs, ...(values.protect ?? '').split(',').map(s => s.trim()).filter(Boolean)];
    const deleteMerged = values['delete-merged'] === true;
    const confirm = values.confirm === true;
    const report = await auditRemoteBranches(repo, {
      remote: values.remote ?? gitlab?.remote ?? 'origin',
      targets, extraProtected, staleDays, fetch: values.fetch === true,
      deleteMerged, confirm,
    });
    if (values.json) {
      console.log(JSON.stringify({ ...report, ...(deleteMerged && !confirm ? { dryRun: true } : {}) }, null, 2));
    } else {
      console.log(`Remote: ${report.remote} (targets: ${report.targets.join(', ') || 'none'})`);
      console.log(`Protected (${report.protected.length}): ${report.protected.map(b => b.branch).join(', ') || 'none'}`);
      console.log(`Merged (${report.merged.length}): ${report.merged.map(b => `${b.branch} -> ${b.mergedInto.join('+')}`).join(', ') || 'none'}`);
      console.log(`Unmerged (${report.unmerged.length}): ${report.unmerged.map(b => `${b.branch} (${b.ageDays}d${b.stale ? ', stale' : ''})`).join(', ') || 'none'}`);
      if (deleteMerged && !confirm) console.log('Dry-run only: pass --delete-merged --confirm to delete merged short branches.');
      else if (report.deleted.length) console.log(`Deleted (${report.deleted.length}): ${report.deleted.join(', ')}`);
    }
    return 0;
  }
  throw new Error(`Unknown gitlab subcommand: ${subcommand}`);
}
