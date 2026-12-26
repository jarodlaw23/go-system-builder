import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig, type ConfigOptions } from '../config/loader.js';
import { assertDesignUnchanged, checkStaticDelta } from '../engine/gates.js';
import { isSafeId, readLeaseOwner, withLease, type Lease } from '../engine/lease.js';
import { checkRepairEvidence, type DeliveryInput } from '../engine/runner-delivery.js';
import { transition } from '../engine/state-machine.js';
import { assertDescendant, assertSafeBranchName, git, gitNetwork, isProtectedBranch, isSha, resolveCommit } from '../integrations/git.js';
import { gitlabId, GitLabClient, GitLabTaskBackend } from '../integrations/gitlab.js';
import { authorizeReverify, readReverifyRun, requireRepairHandoff, reserveReverify, reverifyAuthority } from './reverify.js';
import { assertIndependentQaHost, beginDelivery, deriveDeliveryRecipe, validateReverifyQa } from './workflows.js';

type Options = Pick<ConfigOptions, 'projectRoot' | 'globalPath'>;
type Original = Awaited<ReturnType<typeof readReverifyRun>>;
type Authority = Awaited<ReturnType<typeof reverifyAuthority>>;
type Binding = {
  run: string; issue: string; mr: number; plan: string; source: string; target: string;
  request: string; candidate: string; base: string; spec: string;
};
type Pair = { project: number; parent: Binding; child: Binding; config: string; seal: string };
type Journal = {
  pair: Pair; actor: string; started: string; landed?: string;
  next?: { run: string; request: string; config: string };
};
const journalName = 'linked-repair.json';
const fail = (message: string): never => { throw new Error('[AW_LINKED_REPAIR] ' + message); };
function requireMatch(ok: unknown, message: string): asserts ok { if (!ok) fail(message); }

async function readJournal(child: Original): Promise<Journal | undefined> {
  const raw = await child.store.readArtifact(child.state.runId, journalName);
  if (raw === undefined) return;
  const value = JSON.parse(raw) as Journal;
  requireMatch(value?.pair?.child?.run === child.state.runId && value.actor && value.started &&
    (!value.landed || isSha(value.landed)) && (!value.next || (value.landed &&
      isSafeId(value.next.run) && isSafeId(value.next.request))), '合回记录损坏，请核对原调度端。');
  return value;
}

async function locked<T>(repo: string, ids: string[], work: (check: () => Promise<void>) => Promise<T>) {
  const held: Lease[] = [];
  const enter = async (index: number): Promise<T> => {
    if (index === ids.length) return work(async () => {
      for (const lease of held) await lease.assertCurrent();
    });
    return withLease(repo, ids[index]!, async lease => { held.push(lease); return enter(index + 1); });
  };
  return enter(0);
}

function confirmation(pair: Pair, actor: string, time: number) {
  const digest = createHash('sha256').update(JSON.stringify([pair, actor, time])).digest('hex');
  return time + '-' + digest;
}

async function binding(repo: string, backend: GitLabTaskBackend, run: Original, main: string, child: boolean, landed: boolean) {
  const { state, saved: { recipe: r } } = run;
  const { gitlabIssue: issue, mrIid: mr, workBranch: source, targetBranch: target, baseSha: base } = r;
  requireMatch(issue && mr && source && target && base && state.requestId && state.specRevision &&
    r.finalTargetBranch === main && r.baseBranch === target && source !== target && source !== main,
    '原始父子交接缺失，或分支关系与项目不符。');
  assertSafeBranchName(source);
  assertSafeBranchName(target);
  const item = await backend.readRepairIssue(issue);
  const manifest = await requireRepairHandoff(repo, run);
  const route = item.routing;
  requireMatch(isDeepStrictEqual(item.task, manifest.task) && isDeepStrictEqual(item.approval, manifest.approval) &&
    item.task.plan_key === r.planKey && item.task.task_mode !== 'test_only' &&
    backend.canonicalWorkBranch(issue, item.task) === source && !isProtectedBranch(source) &&
    route.mr_iid === mr && route.work_branch === source && route.target_branch === target &&
    route.final_target_branch === main && route.base_branch === target && route.base_sha === base &&
    route.candidate_sha === state.candidateSha && (!route.request_id || route.request_id === state.requestId),
    '任务审批、请求、分支或候选交接已变更。');
  if (child) {
    requireMatch(item.task.depth === 'bug_fix' && !item.task.depends_on.length &&
      (item.stage === 'stage:ready-merge' || (landed && item.stage === 'stage:repair-landed')) &&
      (state.stage === 'AwaitingMerge' || (landed && state.stage === 'Done')) &&
      state.history.at(-1) === state.stage && state.qa === 'passed' && route.passed_qa_sha === state.candidateSha,
      '关联修复必须是无堆叠依赖且独立 QA 已通过的修复单。');
  } else {
    requireMatch(state.stage === 'Paused' && ['Testing','ReadyForTest'].includes(state.paused_from_stage ?? '') &&
      ['stage:rework','stage:blocked','stage:ready-test'].includes(item.stage) && !route.passed_qa_sha,
      '原单必须在可交接的验收节点暂停。');
  }
  return {
    ref: { run: state.runId, issue, mr, plan: r.planKey, source, target, base,
      candidate: state.candidateSha, request: state.requestId, spec: state.specRevision },
    manifest: manifest as typeof manifest & Pick<DeliveryInput,'fixedCheckCommands'|'supplementCommands'|'buildChecks'|'allowedFiles'>,
  };
}

type RemoteMr = {
  iid: number; source_project_id: number; target_project_id: number; source_branch: string;
  target_branch: string; state: string; sha: string; merge_commit_sha?: string; squash_commit_sha?: string;
};

async function remote(backend: GitLabTaskBackend, pair: Pair, submitted: boolean) {
  const { child, parent, project } = pair;
  const mr = async (ref: Binding) => {
    const m = await backend.request<RemoteMr>('merge_requests/' + gitlabId(ref.mr));
    requireMatch(m.iid === ref.mr && m.source_project_id === project && m.target_project_id === project &&
      m.source_branch === ref.source && m.target_branch === ref.target && isSha(m.sha),
      'MR 项目、源或目标分支已改变。');
    return m;
  };
  const branch = async (ref: Binding, sha: string) => {
    const b = await backend.request<{name: string; protected: boolean; default: boolean; commit: {id: string}}>(
      'repository/branches/' + encodeURIComponent(ref.source));
    requireMatch(b.name === ref.source && b.protected === false && b.default === false && b.commit.id === sha,
      '开发分支已漂移或受到保护。');
  };
  const c = await mr(child), p = await mr(parent);
  requireMatch(p.state === 'opened' && c.sha === child.candidate, '原单未打开或修复候选已变更。');
  await branch(parent, p.sha);
  if (c.state === 'opened') {
    requireMatch(p.sha === parent.candidate, '原开发分支 HEAD 已变化。');
    await branch(child, c.sha);
    return;
  }
  requireMatch(submitted && c.state === 'merged' && (c.merge_commit_sha ?? c.squash_commit_sha ?? c.sha) === p.sha,
    '合回尚未得到 GitLab 确认，或父提交已变化。');
  return { sha: p.sha, squash: c.squash_commit_sha };
}

// A GitLab merge commit has a different ID from its source. Prove the first
// parent, any squash, and the exact tested tree before advancing the handoff.
async function proveLanding(repo: string, remoteName: string, pair: Pair, landing: {sha: string; squash?: string}) {
  const { child, parent } = pair;
  const { sha, squash } = landing;
  if (sha === child.candidate) return;
  if (!await resolveCommit(repo, sha).catch(() => undefined)) {
    requireMatch(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(remoteName), '无效的 Git 远端。');
    await gitNetwork(repo, ['fetch', '--no-tags', '--', remoteName, 'refs/heads/' + parent.source]);
  }
  const tree = async (id: string) => (await git(repo, ['rev-parse', '--verify', id + '^{tree}'])).trim();
  const parents = async (id: string) => (await git(repo, ['show', '-s', '--format=%P', id])).trim();
  const expected = await tree(child.candidate);
  if (squash) requireMatch(isSha(squash) && await tree(squash) === expected && await parents(squash) === parent.candidate,
    '无法核实压缩合并的来源。');
  requireMatch(await tree(sha) === expected && (sha === squash ||
    await parents(sha) === parent.candidate + ' ' + (squash || child.candidate)), '实际合回的代码或父提交不符。');
}

async function checkCi(authority: Authority, testProfile: string) {
  const { config } = authority;
  const qa = config.profiles[testProfile];
  const target = qa && config.execution_targets[qa.execution_target];
  requireMatch(target, '原 QA 配置不存在。');
  if (target.kind !== 'gitlab-ci') return;
  const pin = target.expected_ref_sha;
  requireMatch(pin && isSha(pin), '关联修复要求固定 GitLab CI 验证脚本版本。');
  const ref = await new GitLabClient(target).request<{commit:{id:string}}>('repository/branches/' + encodeURIComponent(target.ref));
  requireMatch(ref.commit?.id === pin, 'GitLab CI 验证脚本已变更，请按新配置重新验收。');
  return pin;
}

async function inspect(opts: Options, parentId: string, childId: string) {
  const repo = opts.projectRoot;
  const authority = await reverifyAuthority(opts);
  const config = authority.config.gitlab;
  requireMatch(config?.target_branch, '需要已登记目标分支的 GitLab 项目。');
  const backend = new GitLabTaskBackend(repo, config, authority.explicitTriggerUsers);
  const child = await readReverifyRun(repo, childId), parent = await readReverifyRun(repo, parentId);
  const journal = await readJournal(child);
  const snapshot = await loadConfig({ ...opts, runId: childId });
  requireMatch(snapshot.config_hash === child.saved.configHash,
    '修复单配置已变更。请对修复单当前候选 reverify，使用新通过的运行。');
  const auth = await authorizeReverify(repo, child, authority, snapshot.config);
  requireMatch(auth.allowed && auth.actor, auth.diagnostic ?? 'GitLab 用户未授权。');
  const owner = await authorizeReverify(repo, parent, authority, authority.config);
  requireMatch(owner.allowed && owner.actor === auth.actor, '无法确认父子单归属。');
  const p = await binding(repo, backend, parent, config.target_branch, false, false);
  const c = await binding(repo, backend, child, config.target_branch, true, Boolean(journal?.landed));
  requireMatch(p.ref.issue !== c.ref.issue && p.ref.mr !== c.ref.mr && p.ref.plan !== c.ref.plan &&
    p.ref.source === c.ref.target && p.ref.candidate === c.ref.base && p.ref.target !== c.ref.source &&
    c.ref.candidate !== c.ref.base, '只允许合回修复基线对应的直接父开发分支。');
  await assertDescendant(repo, c.ref.base, c.ref.candidate);
  await assertDesignUnchanged(repo, p.ref.base, c.ref.candidate, p.manifest.approval.designRef);
  const {task, approval} = p.manifest;
  const delta = await checkStaticDelta(repo, p.ref.base, c.ref.candidate, {
    kind: 'development', write_paths: task.write_paths, forbidden_paths: task.forbidden_paths,
    allowed_files: p.manifest.allowedFiles,
  }, task.test_diff_justification ? { ...task.test_diff_justification, approved: approval } : undefined);
  requireMatch(!delta.exitCode, '累计改动未通过原单范围或测试保护检查。');
  const pin = await checkCi(snapshot, child.saved.recipe.testProfile);
  const seal = await checkRepairEvidence(repo, child.store, child.state, c.manifest, pin);
  const project = await backend.request<{id:number; default_branch:string}>('');
  requireMatch(Number.isSafeInteger(project.id) && project.id > 0 && project.default_branch &&
    ![p.ref.source, c.ref.source].includes(project.default_branch), '禁止合回项目默认分支。');
  const pair: Pair = { project: project.id, parent: p.ref, child: c.ref, config: snapshot.config_hash, seal };
  requireMatch(!journal || isDeepStrictEqual(journal.pair, pair), '交接与既有合回记录不符。');
  const landing = await remote(backend, pair, !!journal);
  requireMatch(!journal?.landed || landing?.sha === journal.landed, '实际落地 SHA 已变化。');
  return { parent, child, backend, authority, actor: auth.actor, pair, journal, landing, manifest: p.manifest };
}

type Inspection = Awaited<ReturnType<typeof inspect>>;
async function restartParent(opts: Options, info: Inspection, check: () => Promise<void>) {
  const { parent, child, authority, pair, manifest, journal, landing } = info;
  requireMatch(journal?.landed && landing && child.state.stage === 'Done', '请先完成并核实关联修复合回。');
  const repo = opts.projectRoot, prior = parent.saved.recipe;
  const effective = await loadConfig({ ...opts, planKey: prior.planKey });
  const auth = await authorizeReverify(repo, parent, authority, effective.config);
  requireMatch(auth.allowed && auth.actor === info.actor, '当前账号无原单复验权限。');
  const selected = deriveDeliveryRecipe(effective.config, prior.planKey, { task: manifest.task }, journal.landed);
  validateReverifyQa(effective.config, selected.testProfile);
  const hosts = [...new Set([parent.state.developer!.actual_host, child.state.developer!.actual_host,
    ...(prior.repairHosts ?? []), ...(child.saved.recipe.repairHosts ?? [])])];
  for (const host of hosts) assertIndependentQaHost(effective.config, host);
  const { config_hash, config } = effective;
  const ticket = journal.next ?? { run: randomUUID(), request: randomUUID(), config: config_hash };
  requireMatch(ticket.config === config_hash, '原单已有复验预留，请先核对配置。');
  await check();
  if (!journal.next) await child.store.writeArtifact(pair.child.run, journalName, JSON.stringify({ ...journal, next: ticket }));
  await child.store.writeArtifact(ticket.run, 'repair-source.json', JSON.stringify({
    child: pair.child.run, previous: pair.parent.candidate, landed: landing.sha,
  }));
  const original = { ...parent, state: { ...parent.state, candidateSha: landing.sha } };
  const next = await beginDelivery(repo, config, config_hash, {
    ...prior, ...selected, candidateSha: landing.sha, developer: parent.state.developer,
    repairHosts: hosts, fixProfile: undefined, reverify: true, verificationOnly: true,
  }, {
    runId: ticket.run, requestId: ticket.request, overrideSnapshot: effective.overrideSnapshot(),
    reverifyFrom: { runId: pair.parent.run, requestId: pair.parent.request, specRevision: pair.parent.spec,
      repairBase: pair.parent.candidate, task: manifest.task, approval: manifest.approval },
    reserveReverify: (run, before) => reserveReverify(repo, original, run, authority.config.max_reverify ?? 2, false,
      async () => {
        await before?.();
        await check();
        const verified = await inspect(opts, pair.parent.run, pair.child.run);
        requireMatch(verified.journal?.next?.run === ticket.run && verified.landing?.sha === landing.sha &&
          verified.actor === info.actor, '原单验收前归属或提交已变化。');
      }, true),
  });
  console.log(JSON.stringify(next));
  return next.exitCode;
}

export async function linkedRepair(opts: Options, parentId: string, childId: string,
  action: 'preview' | 'execute' | 'verify', token?: string) {
  const repo = opts.projectRoot;
  requireMatch(isSafeId(parentId) && isSafeId(childId) && parentId !== childId, '需要两个不同的运行。');
  const read = () => inspect(opts, parentId, childId);
  const ids = [parentId, childId].sort();
  const prior = await readJournal(await readReverifyRun(repo, childId));
  if (action === 'verify' && prior?.next && prior.pair.parent.run === parentId) {
    const stored = await readReverifyRun(repo, childId);
    const existing = await stored.store.readState<{stage:string}>(prior.next.run);
    if (existing) {
      console.log(JSON.stringify({ runId: prior.next.run, stage: existing.stage, already_started: true }));
      return existing.stage === 'AwaitingMerge' || existing.stage === 'Done' ? 0 : 1;
    }
  }
  if (action === 'verify') return locked(repo, ids, async check => restartParent(opts, await read(), check));
  const first = await read();
  const { pair, backend } = first;
  ids.push(...[backend.deliveryKey(pair.child.issue), backend.deliveryKey(pair.parent.issue)].sort());
  if (action === 'preview') {
    for (const id of ids) requireMatch((await readLeaseOwner(repo, id)).status === 'none', '任务仍持锁，稍后重试。');
    const enabled = first.authority.config.gitlab!.auto_merge !== false;
    console.log(JSON.stringify({ parent: pair.parent, child: pair.child,
      merge_check: prior ? 'reconcile_only' : enabled ? 'ready_for_exclusive_confirmation' : 'automation_disabled',
      ...(enabled ? { confirm_exclusive: confirmation(pair, first.actor, Date.now()) } : {}),
      message: '仅合回直接父分支。五分钟内确认两分支和 MR 编辑独占后再执行。原单须按落地提交重新验收。' }));
    return 0;
  }
  return locked(repo, ids, async check => {
    const current = await read();
    const { actor, authority, child } = current;
    requireMatch(authority.config.gitlab?.auto_merge !== false, '项目禁止自动合并。');
    const time = Number(token?.split('-')[0]);
    requireMatch(isDeepStrictEqual(current.pair, pair) && Number.isSafeInteger(time) && time <= Date.now() &&
      Date.now() - time <= 300_000 && token === confirmation(pair, actor, time),
      '请先预检，并在确保独占后使用本次 --confirm-exclusive 确认值。');
    const journal: Journal = current.journal ?? { pair, actor, started: new Date().toISOString() };
    const write = async () => {
      await check();
      await child.store.writeArtifact(childId, journalName, JSON.stringify(journal));
    };
    let landing = current.landing;
    if (!current.journal) {
      await write();
      await check();
      await backend.mergeMergeRequest(pair.child.mr, { expectedHeadSha: pair.child.candidate });
      landing = await remote(backend, pair, true);
    }
    requireMatch(landing, '已登记合并意图但结果未确认。请核对 GitLab，禁止重复发送合并。');
    await proveLanding(repo, authority.config.gitlab?.remote ?? 'origin', pair, landing);
    requireMatch((await remote(backend, pair, true))?.sha === landing.sha, '合回提交已变化。');
    journal.landed = landing.sha;
    await write();
    await backend.setStage(pair.child.issue, 'stage:repair-landed', { claimHost: null });
    if (child.state.stage !== 'Done') {
      const done = transition(child.state, 'Done', { action: 'merge', mrHeadSha: pair.child.candidate });
      await check();
      await child.store.writeState(childId, { ...done, history: [...child.state.history, 'Done'], exitCode: 0 });
      await child.store.appendEvent(childId, { stage: 'Done', action: 'repair-landed', parent: parentId, landed: landing.sha });
    }
    console.log(JSON.stringify({ repair: childId, parent: parentId, landed: landing.sha, stage: 'repair-landed',
      message: '仅已合回父开发分支。下一步 reverify --run ' + parentId + ' --after-repair ' + childId }));
    return 0;
  });
}
