import { createHash, randomUUID } from 'node:crypto';
import type { GitLabTaskBackend } from '../integrations/gitlab.js';
import { isSafeId, readLeaseOwner, withLease } from './lease.js';
import type { DeliveryState } from './runner-delivery.js';
import { FileStateStore } from './store.js';

type Board = Pick<GitLabTaskBackend, 'deliveryOwner' | 'getEntry' | 'nextBoardTask'>;
type Task = NonNullable<Awaited<ReturnType<Board['nextBoardTask']>>>;
type Role = 'all' | 'dev' | 'qa';
type Ticket = { issue: string; plan: string; run: string; role: Role; scope: string; binding: string };
type PickTask = () => Promise<Task | undefined>;
type Dispatch = (task: Task) => Promise<DeliveryState>;

const key = 'gitlab-priority-queue';
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const binding = ({ id, stage, task, approval, routing }: Task, config: string) =>
  digest([id, stage, task, approval, routing, config]);
const stop = (message: string): never => { throw new Error('[AW_QUEUE] ' + message); };
const resume = (run: string): never => stop('保留原运行。先用 status --run ' + run +
  ' 核对归属、阶段及远端交接。允许续跑时用 resume --run ' + run + ' 恢复原运行，完成交接后重试队列。');
const finished = (state: DeliveryState) => (state.stage === 'AwaitingMerge' || state.stage === 'Done') &&
  state.exitCode === 0 && state.qa === 'passed' && !!state.passedQaSha && state.passedQaSha === state.candidateSha;

// The board remains the waiting list. Persist only one reservation. Never replay a
// run once it has a state, even if its lease has expired or its issue looks ready.
export async function withPriorityQueue<T>(options: {
  repo: string; dispatcherHost: string; role: Role; scope: unknown; backend: Board;
  checkScope(): Promise<void>;
  recoverPublication?(run: string, ticket: { issue: string; plan: string }): Promise<boolean>;
  prepare(task: Task): Promise<{ configHash: string; start(runId: string, recovering: boolean): Promise<DeliveryState> }>;
}, drain: (pick: PickTask, dispatch: Dispatch) => Promise<T>): Promise<T> {
  const { repo, dispatcherHost, role, backend } = options;
  const store = new FileStateStore(repo), scope = digest(options.scope);
  return withLease(repo, key, async lease => {
    const guard = async () => {
      await lease.assertCurrent();
      if (await lease.cancelRequested() || await lease.pauseRequested?.()) stop('队列在任务边界停止，重新执行 gitlab next 可继续。');
      await options.checkScope();
    };
    const save = (ticket: Ticket | null) => lease.fenced(() =>
      store.writeArtifact(key, 'cursor.json', JSON.stringify({ ticket })));
    const raw = await store.readArtifact(key, 'cursor.json');
    let pending: Ticket | null;
    try {
      pending = raw === undefined ? null : JSON.parse(raw).ticket;
      if (pending !== null && (!pending || typeof pending.run !== 'string' || !isSafeId(pending.run) ||
          !/^[1-9][0-9]*$/.test(pending.issue) || typeof pending.plan !== 'string' || !pending.plan ||
          !['dev', 'qa', 'all'].includes(pending.role) || !/^[a-f0-9]{64}$/.test(pending.binding))) throw new Error();
    } catch { return stop('队列记录损坏，请核对原调度端和备份。'); }

    // A missing state alone is insufficient. The manifest or other artifacts
    // can already exist before the first state write.
    const empty = async (run: string) => (await readLeaseOwner(repo, run)).status === 'none' &&
      await store.readState(run) === undefined && !(await store.listRunIds()).includes(run);
    const reconcile = async (ticket: Ticket) => {
      const owner = await backend.deliveryOwner(ticket.issue);
      const run = owner?.runId ?? ticket.run;
      if (!isSafeId(run)) return stop('原单归属记录异常。');
      const state = await store.readState<DeliveryState>(run);
      const status = (await readLeaseOwner(repo, run)).status;
      if (status !== 'none' && status !== 'dead') return resume(run);
      if (state === undefined && run === ticket.run) {
        if (!owner && !await empty(run)) return resume(run);
        return false;
      }
      if (!state || !owner || state.runId !== run) return resume(run);
      // An operator may have recovered the paused task through an authorized
      // reverify/rework. Only follow a recorded chain back to this reservation.
      const seen = new Set<string>();
      for (let id = run; id !== ticket.run;) {
        if (seen.has(id)) return resume(run);
        seen.add(id);
        const prior = await store.readState<DeliveryState>(id);
        const origin = prior?.reverifyFromRunId ??
          JSON.parse(await store.readArtifact(id, 'local-recipe.json') ?? '{}').recipe?.reworkOrigin;
        if (typeof origin !== 'string' || !isSafeId(origin)) return resume(run);
        id = origin;
      }
      if (state.stage !== 'Cancelled') {
        if (state.reviewPending) {
          await options.recoverPublication?.(run, ticket);
          if (state.reviewPending.last?.decision !== 'hold') {
            return stop('[AW_QA_REVIEW] 保留原运行，请由总控核实事实与必要性。review-qa --run ' + run);
          }
          await save(null);
          return true;
        }
        if (!finished(state)) return resume(run);
        if (state.stage === 'AwaitingMerge') await options.recoverPublication?.(run, ticket);
        const published = await backend.getEntry(ticket.plan);
        if (published?.id !== ticket.issue || published.routing.passed_qa_sha !== state.passedQaSha ||
            published.routing.candidate_sha !== state.candidateSha ||
            (state.specRevision && published.approval.specRevision !== state.specRevision) ||
            (published.routing.request_id && ![run, state.requestId, state.retryFromRequestId].includes(published.routing.request_id)) ||
            (state.stage === 'AwaitingMerge' && published.stage !== 'stage:ready-merge')) return resume(run);
      }
      await save(null);
      return true;
    };
    if (pending) {
      await guard();
      if (pending.scope !== scope) return stop('项目或授权已变化，请回原调度范围核对未完成交接。');
      if (await reconcile(pending)) pending = null;
      else if (pending.role !== role) return stop('未启动的预留须按原 --role ' + pending.role + ' 重试。');
    }
    const pick = async () => {
      await guard();
      if (!pending) return backend.nextBoardTask({ role, preferHotfix: true });
      // Resume a reservation made before the first state write, not a different
      // item that rose to the top while the dispatcher was offline.
      const entry = await backend.getEntry(pending.plan);
      if (!entry || entry.id !== pending.issue || entry.issue.state !== 'opened' ||
          entry.issue.labels.some(label => label.startsWith('claimed:'))) {
        return stop('预留的 GitLab 工作项已变化，请核对原单后重试。');
      }
      return { ...entry, priority: entry.task.priority ?? 'p2' };
    };
    const dispatch = async (next: Task) => {
      const prepared = await options.prepare(next);
      const current = await pick();
      const signature = binding(next, prepared.configHash);
      if (!current || binding(current, prepared.configHash) !== signature ||
          (pending && pending.binding !== signature)) return stop('队列、审批或配置已变化，请核对原单并重试 gitlab next。');
      const owner = await backend.deliveryOwner(next.id);
      if (owner && owner.runId !== pending?.run) return resume(owner.runId);
      const ticket = pending ?? { run: randomUUID(), issue: next.id, plan: next.task.plan_key, role, scope, binding: signature };
      await guard();
      if (!pending) await save(ticket);
      const state = await prepared.start(ticket.run, Boolean(pending)).catch(async error => {
        const detail = error instanceof Error ? error.message : '派单中断';
        // A rejected preflight, e.g. production drift, did not take ownership.
        // Avoid pinning the whole board to a task that now needs a new approval.
        if (await backend.deliveryOwner(ticket.issue) === undefined && await empty(ticket.run)) {
          await save(null);
          return stop(detail + '。预检未通过，尚未领取。请核对或暂缓原单后重新调度。');
        }
        return stop(detail + '。已保留运行 ' + ticket.run + '。用 status --run ' + ticket.run +
          ' 核对。若尚未启动，请用原参数重试 gitlab next --run。');
      });
      if (state.runId !== ticket.run) return resume(ticket.run);
      if (finished(state) || state.stage === 'Cancelled') {
        if (!await reconcile(ticket)) return resume(ticket.run);
        pending = null;
      } else pending = ticket;
      return state;
    };
    return drain(pick, dispatch);
  }, { dispatcherHost });
}
