import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadConfig } from '../config/loader.js';
import { isSafeId, readLeaseOwner } from '../engine/lease.js';
import { checkRepairEvidence, verifySealedPass } from '../engine/runner-delivery.js';
import { assertNoPremerge } from '../engine/store.js';
import { assertDescendant, isProtectedBranch, isSha } from '../integrations/git.js';
import { GitLabTaskBackend, gitlabId } from '../integrations/gitlab.js';
import { proveLanding, readPremerge, withRepairLeases } from './linked-repair.js';
import { readJournal, type Journal, type Pair } from './repair-journal.js';
import { authorizeReverify, readReverifyRun, requireRepairHandoff, reverifyAuthority } from './reverify.js';

type Run = Awaited<ReturnType<typeof readReverifyRun>>;
type Entry = Awaited<ReturnType<GitLabTaskBackend['readRepairIssue']>>;
type Binding = Pair['child'];
type Ticket = NonNullable<Journal['next']>;

function verify(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('[AW_REPAIR_CLOSE] ' + reason);
}

function reference({ state: s, saved: { recipe: r } }: Run): Binding {
  verify(r.gitlabIssue && r.mrIid && r.baseSha && r.workBranch && r.targetBranch &&
    r.baseBranch === r.targetBranch && s.requestId && s.specRevision && isSha(s.candidateSha), '原运行交接不完整。');
  return { issue: r.gitlabIssue, mr: r.mrIid, plan: r.planKey, base: r.baseSha, source: r.workBranch,
    target: r.targetBranch, request: s.requestId, spec: s.specRevision, candidate: s.candidateSha, run: s.runId };
}

function sameTask(run: Run, expected: Binding) {
  const ref = reference(run);
  verify(isDeepStrictEqual(ref, { ...expected, run: ref.run, request: ref.request, candidate: ref.candidate }),
    '后续运行与原任务、设计版本、分支或 MR 不符。');
}

async function checkTicket(run: Run, ticket: Ticket, parent: Binding, landed: string, child?: string) {
  const { state, saved, store } = run;
  verify(ticket.run === state.runId && ticket.config === saved.configHash &&
    (ticket.rework ? ticket.request === ticket.run : ticket.request === state.requestId || ticket.request === state.retryFromRequestId), '后续运行请求或配置不符。');
  if (ticket.rework) {
    const source = JSON.parse(await store.readArtifact(state.runId, 'rework-source.json') ?? 'null');
    verify(state.reworkLanding === landed && saved.recipe.reworkOrigin === parent.run && source?.parent === parent.run && source.child === child &&
      source.landed === landed && source.authorization && source.authorization === ticket.rework.authorization,
      '缺少对应的原单返修授权或返修起点。');
  } else {
    const source = JSON.parse(await store.readArtifact(state.runId, 'repair-source.json') ?? 'null');
    verify(child && source?.child === child && source.previous === parent.candidate && source.landed === landed &&
      state.reverifyFromRunId === parent.run && saved.recipe.reverify && state.candidateSha === landed,
      '合回后的复验交接不符。');
  }
}

// Follow actual ownership backwards through same-candidate QA retries and
// authorized pre-merge edits. An ancestor in Git alone cannot prove this handoff.
async function verifyContinuation(repo: string, current: Run, journal: Journal, ids: Set<string>) {
  const { pair: { parent, child }, next, landed } = journal;
  verify(next && landed, '尚未确认合回和原单重验。');
  const original = await readReverifyRun(repo, parent.run);
  ids.add(parent.run);
  verify(isDeepStrictEqual(reference(original), parent), '原始父运行与合回记录不符。');
  const seen = new Set<string>();
  let run = current;
  for (;;) {
    const { state, saved } = run;
    verify(!seen.has(state.runId), '运行交接存在循环。');
    seen.add(state.runId);
    ids.add(state.runId);
    sameTask(run, parent);
    if (state.runId === next.run) {
      await checkTicket(run, next, parent, landed, child.run);
      break;
    }
    const priorId = state.reverifyFromRunId ?? saved.recipe.reworkOrigin;
    verify(priorId && priorId !== parent.run, '无法追溯原单当前候选到合回后的运行。');
    const prior = await readReverifyRun(repo, priorId);
    if (state.reverifyFromRunId) {
      verify(saved.recipe.reverify && prior.state.candidateSha === state.candidateSha, '复验期间提交发生变化。');
    } else {
      const record = await readPremerge(prior);
      verify(record?.next, '缺少合并前返修记录。');
      await checkTicket(run, record.next, reference(prior), record.landed);
      await assertDescendant(repo, record.landed, state.candidateSha);
    }
    run = prior;
  }
  await assertDescendant(repo, landed, current.state.candidateSha);
}

type Options = { projectRoot: string; globalPath?: string };

// A later model switch may postdate the repair. Only the sealed QA model
// may be substituted in memory, and the entire original hash must still match.
async function closureConfig(opts: Options, { state, saved, store }: Run) {
  const current = await loadConfig({ ...opts, runId: state.runId });
  if (current.config_hash === saved.configHash) return current;
  const role = saved.recipe.testProfile;
  const pass = await verifySealedPass(store, state);
  const model = pass.result?.actual_model;
  const message = '原运行配置指纹已改变，请核对原配置和调度端。';
  verify(pass.ok && typeof model === 'string' && Object.hasOwn(current.config.profiles, role) &&
    current.config.profiles[role]!.model !== model, message);
  const override = current.overrideSnapshot() ?? {};
  const profiles = (override.profiles ?? {}) as Record<string, object>;
  const original = await loadConfig({ ...opts, override: { ...override, profiles: {
    ...profiles, [role]: { ...profiles[role], model },
  } } });
  verify(original.config_hash === saved.configHash, message);
  return original;
}

async function inspect(opts: Options, childId: string, rootId: string) {
  const repo = opts.projectRoot;
  const authority = await reverifyAuthority(opts);
  const config = authority.config.gitlab;
  verify(config?.target_branch && authority.explicitTriggerUsers?.length, '需要受信的 GitLab 调度端、集成分支和授权账号。');
  const backend = new GitLabTaskBackend(repo, config, authority.explicitTriggerUsers, authority.config.delivery_policy);
  const project = await backend.request<{ id: number; default_branch: string }>('');
  verify(Number.isSafeInteger(project.id) && project.id > 0 && project.default_branch, '无法核对原项目。');
  const ids = new Set<string>(), entries: Entry[] = [], seen = new Set<string>();
  const bindings: Binding[] = [];
  let actor: string | undefined;
  let run = await readReverifyRun(repo, childId);
  for (;;) {
    const { state, saved, store } = run;
    const ref = reference(run), root = ref.run === rootId;
    verify(!seen.has(ref.issue) && !bindings.some(b => b.mr === ref.mr || b.plan === ref.plan), '关联修复关系重复或循环。');
    ids.add(ref.run);
    seen.add(ref.issue);
    bindings.push(ref);
    await assertNoPremerge(store, ref.run);
    const snapshot = await closureConfig(opts, run);
    const auth = await authorizeReverify(repo, run, authority, snapshot.config);
    verify(auth.source === 'gitlab' && auth.allowed && auth.actor && (!actor || actor === auth.actor) &&
      (await backend.deliveryOwner(ref.issue))?.runId === ref.run, '当前账号或运行归属不符。');
    actor = auth.actor;
    const item = await backend.readRepairIssue(ref.issue, undefined, true);
    const route = item.routing;
    const manifest = await requireRepairHandoff(repo, run);
    verify(state.stage === 'Done' && state.history.at(-1) === 'Done' && state.exitCode === 0 &&
      state.qa === 'passed' && state.passedQaSha === ref.candidate && manifest.configHash === saved.configHash &&
      isDeepStrictEqual(item.task, manifest.task) && isDeepStrictEqual(item.approval, manifest.approval) &&
      !item.task.hotfix && item.task.task_mode !== 'test_only' && route.mr_iid === ref.mr &&
      route.work_branch === ref.source && route.target_branch === ref.target && route.base_sha === ref.base &&
      route.base_branch === ref.target && route.final_target_branch === config.target_branch &&
      saved.recipe.finalTargetBranch === config.target_branch && route.candidate_sha === ref.candidate &&
      route.passed_qa_sha === ref.candidate && (!route.request_id ||
        [ref.run, ref.request, state.retryFromRequestId].includes(route.request_id)), '任务审批、候选、原始分支或 QA 结论不符。');
    verify((item.stage === 'stage:done' && item.issue.state === 'closed') ||
      (!root && item.stage === 'stage:repair-landed' && item.issue.state === 'opened'), '根单未验收关闭或关联单阶段不符。');
    const profile = snapshot.config.profiles[saved.recipe.testProfile];
    const target = profile && snapshot.config.execution_targets[profile.execution_target];
    verify(target && (target.kind !== 'gitlab-ci' || (target.expected_ref_sha && isSha(target.expected_ref_sha))),
      '无法核对验收目标或 GitLab CI 版本。');
    const seal = await checkRepairEvidence(repo, store, state, manifest,
      target.kind === 'gitlab-ci' ? target.expected_ref_sha : undefined);
    const mr = await backend.request<{ iid: number; state: string; sha: string; target_project_id: number; source_project_id: number;
      source_branch: string; target_branch: string; merge_commit_sha?: string; squash_commit_sha?: string }>(
      'merge_requests/' + gitlabId(ref.mr));
    verify(mr.iid === ref.mr && mr.source_project_id === project.id && mr.target_project_id === project.id &&
      mr.state === 'merged' && mr.sha === ref.candidate && mr.source_branch === ref.source &&
      mr.target_branch === ref.target && ref.source === backend.canonicalWorkBranch(ref.issue, item.task) &&
      ref.source !== config.target_branch && ref.source !== project.default_branch && !isProtectedBranch(ref.source),
      '项目、已合并 MR、来源、目标或提交不符。');
    entries.push(item);
    const journal = await readJournal(run);
    if (root) {
      verify(entries.length > 1 && !journal && ref.target === config.target_branch, '必须指定实际合入集成分支的最终根单。');
      break;
    }
    verify(journal?.landed && journal.next && item.task.depth === 'bug_fix' && !item.task.depends_on.length &&
      ref.target !== config.target_branch && journal.pair.project === project.id &&
      journal.pair.config === saved.configHash && journal.pair.seal === seal &&
      isDeepStrictEqual(journal.pair.child, ref) && journal.pair.parent.source === ref.target &&
      journal.pair.parent.candidate === ref.base && ref.base !== ref.candidate &&
      journal.landed === (mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha),
      '缺少匹配的合回记录或指定的根单不正确。');
    await assertDescendant(repo, ref.base, ref.candidate);
    await proveLanding(repo, undefined, journal.pair, { sha: journal.landed, squash: mr.squash_commit_sha });
    const owner = await backend.deliveryOwner(journal.pair.parent.issue);
    verify(owner?.runId, '无法确认父单当前归属。');
    run = await readReverifyRun(repo, owner.runId);
    await verifyContinuation(repo, run, journal, ids);
  }
  const locks = [...Array.from(ids).sort(), ...entries.map(e => backend.deliveryKey(e.id)).sort()];
  return { backend, entries, locks, actor, bindings };
}

export async function closeRepairCli(args: string[]) {
  const { values } = parseArgs({ args, options: {
    project: { type: 'string' }, global: { type: 'string' }, run: { type: 'string' },
    'root-run': { type: 'string' }, evidence: { type: 'string' }, execute: { type: 'boolean' },
  } });
  const child = values.run, root = values['root-run'];
  verify(child && root && isSafeId(child) && isSafeId(root) && child !== root, '请指定 --run 修复单运行和 --root-run 根单最终运行。');
  const opts = { projectRoot: await realpath(values.project ?? '.'), globalPath: values.global };
  const initial = await inspect(opts, child, root);
  const finish = async (info: typeof initial, execute: boolean) => {
    const { backend, entries } = info;
    const item = entries[0]!, last = entries.at(-1)!;
    const closed = await backend.closeRepairIssue(item, last, entries, values.evidence, execute);
    console.log(JSON.stringify({ issue: item.id, root_issue: last.id, chain: entries.map(e => e.id),
      closed, preview: !execute, candidate: item.routing.candidate_sha }));
    return 0;
  };
  if (!values.execute) {
    for (const id of initial.locks) verify((await readLeaseOwner(opts.projectRoot, id)).status === 'none', '任务仍持锁，请稍后核实。');
    return finish(initial, false);
  }
  return withRepairLeases(opts.projectRoot, initial.locks, async check => {
    const current = await inspect(opts, child, root);
    verify(current.actor === initial.actor && isDeepStrictEqual(current.locks, initial.locks) &&
      isDeepStrictEqual(current.bindings, initial.bindings), '原运行或关联交接已更改。');
    await check();
    return finish(current, true);
  });
}
