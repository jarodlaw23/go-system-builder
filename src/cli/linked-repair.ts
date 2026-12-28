import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { loadConfig, readData, type ConfigOptions } from '../config/loader.js';
import { assertDesignUnchanged, checkStaticDelta } from '../engine/gates.js';
import { isSafeId, readLeaseOwner, withLease, type Lease } from '../engine/lease.js';
import { checkRepairEvidence, type DeliveryInput } from '../engine/runner-delivery.js';
import { requirePublished } from '../engine/publication.js';
import { validateRecipeTargetCommands, validateRecipeTaskCoverage } from '../engine/recipe-checks.js';
import { assertNoPremerge, premergeName } from '../engine/store.js';
import { repairHistory } from '../engine/repair-history.js';
import { transition } from '../engine/state-machine.js';
import { assertDescendant, assertSafeBranchName, git, gitNetwork, isProtectedBranch, isSha, resolveCommit } from '../integrations/git.js';
import { gitlabId, GitLabClient, GitLabTaskBackend } from '../integrations/gitlab.js';
import { finalizeOrcaRun } from '../integrations/orca.js';
import { validatePlan, type TaskSpec } from '../integrations/task-backend.js';
import { requireMergeTargetProof } from './merge-target.js';
import { journalName, readJournal, type Journal, type Pair } from './repair-journal.js';
import { authorizeReverify, readReverifyRun, requireRepairHandoff, reserveReverify, retainedBuildChecks, retainedMandatoryChecks, reverifyAuthority, sealedRunConfig } from './reverify.js';
import { assertIndependentQaHost, beginDelivery, deriveDeliveryRecipe, formatTopologySummary, validateReverifyQa } from './workflows.js';

type Options = Pick<ConfigOptions, 'projectRoot' | 'globalPath'>;
type Original = Awaited<ReturnType<typeof readReverifyRun>>;
type Authority = Awaited<ReturnType<typeof reverifyAuthority>>;
const fail = (message: string): never => { throw new Error('[AW_LINKED_REPAIR] ' + message); };
function requireMatch(ok: unknown, message: string): asserts ok { if (!ok) fail(message); }

export async function withRepairLeases<T>(repo: string, ids: string[], work: (check: () => Promise<void>) => Promise<T>) {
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

async function binding(repo: string, backend: GitLabTaskBackend, run: Original, main: string, child: boolean, landed: boolean,
  pending?: Pick<Journal, 'landed' | 'next'>, premerge = false) {
  const { state, saved: { recipe: r } } = run;
  await requirePublished(run.store, state);
  requireMatch(!state.reviewPending && !state.reviewedFix, '总控须先完成原单 QA 复核或已批准的返修。');
  const { gitlabIssue: issue, mrIid: mr, workBranch: source, targetBranch: target, baseSha: base } = r;
  requireMatch(issue && mr && source && target && base && state.requestId && state.specRevision &&
    r.finalTargetBranch === main && r.baseBranch === target && source !== target && source !== main,
    '原始父子交接缺失，或分支关系与项目不符。');
  assertSafeBranchName(source);
  assertSafeBranchName(target);
  const manifest = await requireRepairHandoff(repo, run);
  requireMatch(!manifest.task.hotfix, '热修禁止关联叠单或切换目标。');
  const publication = pending?.next?.rework?.publication;
  const item = await backend.readRepairIssue(issue, publication ? { publication, previous: manifest.task } : undefined);
  const route = item.routing;
  const deliveryOwner = child ? await backend.deliveryOwner(issue) : undefined;
  const amended = publication && route.request_id === pending?.next?.run && route.candidate_sha === pending?.landed;
  requireMatch(isDeepStrictEqual(item.approval, manifest.approval) &&
    item.task.plan_key === r.planKey && item.task.task_mode !== 'test_only' &&
    backend.canonicalWorkBranch(issue, item.task) === source && !isProtectedBranch(source) &&
    route.mr_iid === mr && route.work_branch === source && route.target_branch === target &&
    route.final_target_branch === main && route.base_branch === target && route.base_sha === base &&
    (amended || (isDeepStrictEqual(item.task, manifest.task) && route.candidate_sha === state.candidateSha &&
      (!route.request_id || [state.runId, state.requestId, state.retryFromRequestId].includes(route.request_id)))),
    '任务审批、请求、分支或候选交接已变更。');
  if (!child && !amended) await backend.checkReverifyPosition(state.runId, item);
  if (premerge) {
    requireMatch(state.stage === 'AwaitingMerge' && state.history.at(-1) === state.stage &&
      state.qa === 'passed' && state.passedQaSha === state.candidateSha && target === main &&
      isDeepStrictEqual(item.task, manifest.task) && (amended
        ? item.stage === 'stage:rework' && !route.passed_qa_sha
        : item.stage === 'stage:ready-merge' && route.passed_qa_sha === state.candidateSha),
      '仅可返修当前独立 QA 已通过、等待合并的根开发单。');
  } else if (child) {
    requireMatch(deliveryOwner?.runId === state.runId &&
      (deliveryOwner.externalTarget === undefined || deliveryOwner.externalTarget === target),
      '关联修复的 QA 归属或实测目标与直接父分支不符。');
    if (item.stage === 'stage:ready-merge') await backend.checkMergePublication(item, deliveryOwner);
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
    item, deliveryOwner,
    ref: { run: state.runId, issue, mr, plan: r.planKey, source, target, base,
      candidate: state.candidateSha, request: state.requestId, spec: state.specRevision },
    manifest: manifest as typeof manifest & Pick<DeliveryInput,'selfCheckCommand'|'fixedCheckCommands'|'supplementCommands'|'buildChecks'|'quickFixPolicy'|'allowedFiles'>,
  };
}

type RemoteMr = {
  iid: number; source_project_id: number; target_project_id: number; source_branch: string;
  target_branch: string; state: string; sha: string; merge_commit_sha?: string; squash_commit_sha?: string;
};

async function remote(backend: GitLabTaskBackend, pair: Pair, submitted: boolean) {
  const { child, parent, project } = pair;
  const mr = async (ref: Pair['parent']) => {
    const m = await backend.request<RemoteMr>('merge_requests/' + gitlabId(ref.mr));
    requireMatch(m.iid === ref.mr && m.source_project_id === project && m.target_project_id === project &&
      m.source_branch === ref.source && m.target_branch === ref.target && isSha(m.sha),
      'MR 项目、源或目标分支已改变。');
    return m;
  };
  const branch = async (ref: Pair['parent'], sha: string) => {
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
export async function proveLanding(repo: string, remoteName: string | undefined, pair: Pair, landing: {sha: string; squash?: string}) {
  const { child, parent } = pair;
  const { sha, squash } = landing;
  if (sha === child.candidate) return;
  if (!await resolveCommit(repo, sha).catch(() => undefined)) {
    requireMatch(remoteName, '本地缺少合回提交，请先核实原调度仓库的完整提交记录。');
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
  const backend = new GitLabTaskBackend(repo, config, authority.explicitTriggerUsers, authority.config.delivery_policy);
  const child = await readReverifyRun(repo, childId), parent = await readReverifyRun(repo, parentId);
  await assertNoPremerge(child.store, childId);
  const journal = await readJournal(child);
  const snapshot = journal ? await sealedRunConfig(opts, child) : await loadConfig({ ...opts, runId: childId });
  requireMatch(snapshot.config_hash === child.saved.configHash,
    '修复单配置已变更。请对修复单当前候选 reverify，使用新通过的运行。');
  const auth = await authorizeReverify(repo, child, authority, snapshot.config);
  requireMatch(auth.allowed && auth.actor, auth.diagnostic ?? 'GitLab 用户未授权。');
  const owner = await authorizeReverify(repo, parent, authority, authority.config);
  requireMatch(owner.allowed && owner.actor === auth.actor, '无法确认父子单归属。');
  const p = await binding(repo, backend, parent, config.target_branch, false, false, journal);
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
  if (!landing) {
    await requireMergeTargetProof(repo, child.store, child.state, child.saved, c.deliveryOwner);
  }
  return { parent, child, backend, authority, actor: auth.actor, pair, journal, landing, manifest: p.manifest,
    childChecks: await retainedMandatoryChecks(repo, child, c.manifest), item: p.item };
}

type Inspection = Awaited<ReturnType<typeof inspect>>;
async function restartParent(opts: Options, info: Inspection, check: () => Promise<void>) {
  const { parent, child, authority, pair, manifest, journal, landing } = info;
  requireMatch(journal?.landed && landing && child.state.stage === 'Done', '请先完成并核实关联修复合回。');
  requireMatch(!journal.next?.rework, '已预留开发返修，不能改为只读复验。');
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
  // Re-run the approved child checks and any dynamically triggered parent/child checks on the actual landing, never copy receipts.
  const landedParent = { ...parent, state: { ...parent.state, candidateSha: landing.sha } };
  const fixed = [...new Set([
    ...await retainedMandatoryChecks(repo, parent, manifest),
    ...await retainedMandatoryChecks(repo, landedParent, manifest),
    ...(selected.fixedCheckCommands ?? []),
    ...info.childChecks,
  ])];
  const recipe = { ...prior, ...selected, reworkOrigin: undefined, candidateSha: landing.sha, developer: parent.state.developer,
    fixedCheckCommands: fixed, supplementCommands: selected.supplementCommands.filter(id => !fixed.includes(id)),
    repairHosts: hosts, fixProfile: undefined, reverify: true, verificationOnly: true };
  const target = config.execution_targets[config.profiles[recipe.testProfile]!.execution_target]!;
  validateRecipeTargetCommands(recipe, config.execution_targets[config.profiles[recipe.developProfile]!.execution_target]!, target);
  validateRecipeTaskCoverage(recipe, manifest.task, target);
  const ticket = journal.next ?? { run: randomUUID(), request: randomUUID(), config: config_hash };
  requireMatch(ticket.config === config_hash, '原单已有复验预留，请先核对配置。');
  await check();
  if (!journal.next) await child.store.writeArtifact(pair.child.run, journalName, JSON.stringify({ ...journal, next: ticket }));
  await child.store.writeArtifact(ticket.run, 'repair-source.json', JSON.stringify({
    child: pair.child.run, previous: pair.parent.candidate, landed: landing.sha,
  }));
  const original = { ...parent, state: { ...parent.state, candidateSha: landing.sha } };
  const next = await beginDelivery(repo, config, config_hash, recipe, {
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

async function startedSuccessor(store: Original['store'], runId: string) {
  const existing = await store.readState<Original['state']>(runId);
  if (!existing) return;
  requireMatch(existing.runId === runId, '后继运行归属不符，请核对原交接。');
  await requirePublished(store, existing);
  console.log(JSON.stringify({ runId, stage: existing.stage, already_started: true }));
  return existing.stage === 'AwaitingMerge' || existing.stage === 'Done' ? 0 : 1;
}

export async function linkedRepair(opts: Options, parentId: string, childId: string,
  action: 'preview' | 'execute' | 'verify', token?: string) {
  const repo = opts.projectRoot;
  requireMatch(isSafeId(parentId) && isSafeId(childId) && parentId !== childId, '需要两个不同的运行。');
  const read = () => inspect(opts, parentId, childId);
  const ids = [parentId, childId].sort();
  const prior = await readJournal(await readReverifyRun(repo, childId));
  requireMatch(!prior?.next?.rework, '此修复已交接开发返修，请查看新运行 ' + prior?.next?.run);
  if (action === 'verify' && prior?.next && prior.pair.parent.run === parentId) {
    const stored = await readReverifyRun(repo, childId);
    const result = await startedSuccessor(stored.store, prior.next.run);
    if (result !== undefined) return result;
  }
  if (action === 'verify') return withRepairLeases(repo, ids, async check => restartParent(opts, await read(), check));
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
  return withRepairLeases(repo, ids, async check => {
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
      await backend.mergeMergeRequest(pair.child.mr, { expectedHeadSha: pair.child.candidate,
        expectedSource: pair.child.source, expectedTarget: pair.child.target });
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
    await finalizeOrcaRun(repo, child.store, childId, pair.child.plan, 'completed');
    console.log(JSON.stringify({ repair: childId, parent: parentId, landed: landing.sha, stage: 'repair-landed',
      message: '仅已合回父开发分支。根单若仍有明确缺陷且获开发授权，先预检 rework。否则 reverify --run ' + parentId + ' --after-repair ' + childId }));
    return 0;
  });
}

// This is a new development approval, not a flag on the read-only QA command.
// Only additive changes to the original assignment are accepted.
async function reworkTask(repo: string, head: string, manifest: Inspection['manifest'], request: unknown) {
  const record = request as { reason?: unknown; add_write_paths?: unknown; add_acceptance?: unknown };
  requireMatch(record && typeof record.reason === 'string' && record.reason.trim() && record.reason.length <= 6000 &&
    Object.keys(record).every(k => ['reason', 'add_write_paths', 'add_acceptance'].includes(k)),
    '返修申请只接受 reason、add_write_paths 和 add_acceptance。');
  const { add_write_paths: paths = [], add_acceptance: ac = [] } = record;
  requireMatch(Array.isArray(paths) && Array.isArray(ac) && ac.every(row => row?.required === true && row.command),
    '仅允许追加有明确检查命令的必验项。');
  const { task, approval } = manifest;
  const revised: TaskSpec = { ...task,
    description: (task.description ?? task.title ?? task.plan_key) + '\n\n合回后的原单返修。从当前提交继续，勿重放历史恢复补丁。\n' + record.reason.trim(),
    write_paths: [...task.write_paths, ...paths], acceptance: [...(task.acceptance ?? []), ...ac] };
  validatePlan(approval, [revised]);
  for (const path of paths) {
    const row = await git(repo, ['ls-tree', '-z', head, '--', ':(literal)' + path]);
    requireMatch(!manifest.allowedFiles && !path.endsWith('/') && !/(^|\/)\.|[*?\[\]{}]|(^|\/)(AGENTS|CLAUDE)\.md$/i.test(path) &&
      path !== approval.designRef.split('#')[0] &&
      /^100(644|755) blob [a-f0-9]{40}\t/.test(row) && row.slice(row.indexOf('\t') + 1) === path + '\0',
      '新增范围必须是合回提交中已有的普通文件，不得越过原有文件限制或修改治理文件。');
  }
  return revised;
}

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');

async function priorBudget(parent: Original, premerge: boolean) {
  const { originId, total: counters } = await repairHistory(parent.store, parent.state.runId);
  const origin = await parent.store.readState<typeof parent.state>(originId);
  if (premerge) requireMatch(origin?.history.includes('Developing'),
    '未找到原开发运行，不能把只读验收转换为开发。');
  requireMatch(counters.productFixes < 2 && counters.productFixes + counters.testFixes + counters.selfFixes < 3,
    '已用尽原单返修次数。');
  return counters;
}

type Premerge = { parent: string; landed: string; actor: string; next?: Journal['next'] };

export async function readPremerge(parent: Original) {
  const { state, store } = parent;
  const raw = await store.readArtifact(state.runId, premergeName);
  if (raw === undefined) return;
  const record = JSON.parse(raw) as Premerge;
  requireMatch(record?.parent === state.runId && record.landed === state.candidateSha && record.actor &&
    record.next?.rework?.publication?.afterStage === 'stage:rework' &&
    record.next.run !== state.runId && isSafeId(record.next.run) && record.next.request === record.next.run,
    '合并前返修记录损坏，请核对原调度端。');
  return record;
}

async function inspectPremerge(opts: Options, parentId: string, request: unknown) {
  const repo = opts.projectRoot;
  const parent = await readReverifyRun(repo, parentId);
  const authority = await reverifyAuthority(opts);
  const config = authority.config.gitlab;
  requireMatch(config?.target_branch, '需要 GitLab 开发根单。');
  const backend = new GitLabTaskBackend(repo, config, authority.explicitTriggerUsers, authority.config.delivery_policy);
  const reason = (request as { reason?: unknown })?.reason;
  requireMatch(typeof reason === 'string' && reason.trim() && reason.length <= 6000 &&
    Object.keys(request as object).length === 1 && backend.redact(reason) === reason,
    '合并前返修只接受不含凭据的 reason，不能修改原批准范围。');
  const pending = await readPremerge(parent);
  const snapshot = await loadConfig({ ...opts, runId: parentId });
  requireMatch(snapshot.config_hash === parent.saved.configHash, '原配置已变化，请先对当前候选重新验收。');
  const auth = await authorizeReverify(repo, parent, authority, snapshot.config);
  requireMatch(auth.allowed && auth.actor && (!pending || pending.actor === auth.actor),
    auth.diagnostic ?? '请使用原预留返修的授权账号。');
  const actor = auth.actor;
  const { ref, item, manifest } = await binding(repo, backend, parent, config.target_branch, false, false, pending, true);
  const owner = await backend.deliveryOwner(ref.issue);
  requireMatch(owner && (owner.runId === parentId || owner.runId === pending?.next?.run), '原单已有其他交接。');
  const pin = await checkCi(snapshot, parent.saved.recipe.testProfile);
  const seal = await checkRepairEvidence(repo, parent.store, parent.state, manifest, pin);
  const project = await backend.request<{id:number; default_branch:string}>('');
  requireMatch(Number.isSafeInteger(project.id) && project.id > 0 && project.default_branch &&
    project.default_branch !== ref.source, '禁止返修项目默认分支。');
  const pair = { project: project.id, parent: ref, config: snapshot.config_hash, seal };
  const journal: Premerge = pending ?? { parent: parentId, landed: ref.candidate, actor };
  return { parent, backend, authority, actor, pair, journal, landing: { sha: ref.candidate },
    item, manifest, childChecks: [], premergeReason: reason.trim() };
}

async function inspectLanded(opts: Options, parentId: string, childId: string) {
  const info = await inspect(opts, parentId, childId);
  const { journal, actor, landing, item, authority, pair } = info;
  requireMatch(journal?.landed && landing && journal.actor === actor && info.child.state.stage === 'Done' &&
    (!journal.next || journal.next.rework) && pair.parent.target === authority.config.gitlab?.target_branch &&
    ['stage:blocked', 'stage:rework'].includes(item.stage), '只允许原合回操作者对待返修的根开发单发起一次返修。');
  return { ...info, journal, landing };
}

export async function reworkParent(opts: Options, parentId: string, childId: string | undefined, file: string, token?: string) {
  const repo = opts.projectRoot;
  requireMatch(isSafeId(parentId) && (childId === undefined || (isSafeId(childId) && parentId !== childId)), '运行 ID 无效。');
  const source = await readReverifyRun(repo, childId ?? parentId);
  const prior = childId ? await readJournal(source) : await readPremerge(source);
  if (childId) requireMatch(prior?.landed && 'pair' in prior && prior.pair.parent.run === parentId &&
    (!prior.next || prior.next.rework), '需要尚未启动复验的原单及已确认的合回记录。');
  if (prior?.next) {
    const result = await startedSuccessor(source.store, prior.next.run);
    if (result !== undefined) return result;
  }
  const request = await readData(file);
  const prepare = async () => {
    const info = childId ? await inspectLanded(opts, parentId, childId) : await inspectPremerge(opts, parentId, request);
    const { pair, actor, journal, landing, item, manifest, backend, authority, parent } = info;
    const p = pair.parent;
    const mr = await backend.checkReworkBranch(p.mr, p.source, p.target, landing.sha);
    requireMatch(mr.source_project_id === pair.project, 'MR 不属于原项目。');
    const budget = await priorBudget(parent, !childId);
    const task = childId ? await reworkTask(repo, landing.sha, manifest, request) : manifest.task;
    const effective = await loadConfig({ ...opts, planKey: p.plan });
    const { config, config_hash } = effective;
    const auth = await authorizeReverify(repo, parent, authority, config);
    const selected = deriveDeliveryRecipe(config, p.plan, { task });
    requireMatch(auth.allowed && auth.actor === actor && selected.developProfile === parent.saved.recipe.developProfile &&
      isDeepStrictEqual(config.profiles[selected.developProfile], authority.config.profiles[selected.developProfile]) &&
      (!selected.fixProfile || isDeepStrictEqual(config.profiles[selected.fixProfile], authority.config.profiles[selected.fixProfile])),
      '必须沿用调度端已批准的开发与修复角色。');
    validateReverifyQa(config, selected.testProfile);
    await checkCi(effective, selected.testProfile);
    const child = 'child' in info ? info.child : undefined;
    const hosts = [...new Set([parent.state.developer!.actual_host, ...(child ? [child.state.developer!.actual_host] : []),
      ...(parent.saved.recipe.repairHosts ?? []), ...(child?.saved.recipe.repairHosts ?? [])])];
    for (const host of hosts) assertIndependentQaHost(config, host);
    // The rework authorization includes the entire recipe. When the rules
    // are unchanged the engine already runs them, so keep existing tickets valid.
    const qaTarget = config.execution_targets[config.profiles[selected.testProfile]!.execution_target]!;
    const sameRules = isDeepStrictEqual(qaTarget.build_checks, manifest.buildChecks);
    const sameQuickPolicy = isDeepStrictEqual(config.delivery_policy?.quick_fix, manifest.quickFixPolicy);
    if (!childId) requireMatch(sameRules, '原单按路径触发的构建检查已变化。');
    const landedParent = { ...parent, state: { ...parent.state, candidateSha: landing.sha } };
    const retained = (childId || !sameRules || !sameQuickPolicy)
      ? [...await retainedMandatoryChecks(repo, parent, manifest), ...await retainedMandatoryChecks(repo, landedParent, manifest)]
      : await (sameRules ? Promise.resolve([] as string[]) : retainedBuildChecks(repo, parent, manifest));
    const fixed = [...new Set([...(manifest.fixedCheckCommands ?? []), ...(selected.fixedCheckCommands ?? []),
      ...info.childChecks, ...retained])];
    const recipe = { ...selected, gitlabIssue: p.issue, mrIid: p.mr, baseSha: p.base, baseBranch: p.target,
      targetBranch: p.target, finalTargetBranch: p.target, workBranch: p.source, repairHosts: hosts, reworkOrigin: parentId,
      ...('premergeReason' in info && { premergeReason: info.premergeReason }),
      allowedFiles: manifest.allowedFiles ? [...manifest.allowedFiles] : undefined,
      selfCheckCommand: manifest.selfCheckCommand, fixedCheckCommands: fixed,
      supplementCommands: [...new Set([...manifest.supplementCommands, ...selected.supplementCommands])].filter(id => !fixed.includes(id)) };
    validateRecipeTargetCommands(recipe, config.execution_targets[config.profiles[recipe.developProfile]!.execution_target]!, qaTarget);
    validateRecipeTaskCoverage(recipe, task, qaTarget);
    const summary = formatTopologySummary(config, recipe.developProfile, recipe.testProfile);
    const run = journal.next?.run ?? randomUUID();
    const publication = journal.next?.rework?.publication ??
      backend.reworkPublication(item, task, run, landing.sha, summary).publication;
    const authorization = hash(['development-rework', pair, actor, landing.sha, config_hash,
      publication.before, publication.stage, task, recipe, budget]);
    requireMatch(!journal.next || (journal.next.rework?.authorization === authorization &&
      journal.next.config === config_hash), '已预留的返修申请或配置发生变化。');
    const ticket = { run, request: run, config: config_hash, rework: { authorization, publication } };
    return { ...info, journal, landing, task, effective, recipe, ticket, summary, budget };
  };
  const first = await prepare();
  const ids = childId ? [parentId, childId].sort() : [parentId];
  const issues = [first.pair.parent.issue];
  if ('child' in first.pair) issues.push(first.pair.child.issue);
  const deliveryIds = issues.map(id => first.backend.deliveryKey(id)).sort();
  const confirm = (time: number) => time + '-' + hash([first.ticket.rework.authorization, time]);
  if (token === undefined) {
    for (const id of [...ids, ...deliveryIds]) requireMatch((await readLeaseOwner(repo, id)).status === 'none', '仍有任务持锁。');
    console.log(JSON.stringify({ parent: first.pair.parent, landed: first.landing.sha, request, budget: first.budget,
      checks: first.recipe.fixedCheckCommands, dev: first.recipe.developProfile, qa: first.recipe.testProfile,
      confirm_rework: confirm(Date.now()), message: '确认新开发权限后，使用 --confirm-rework 发起原单开发。' }));
    return 0;
  }
  const time = Number(token.split('-')[0]);
  const confirmCurrent = () => requireMatch(Number.isSafeInteger(time) && time <= Date.now() &&
    Date.now() - time <= 300_000 && token === confirm(time), '返修授权不匹配或已过期，请重新预检。');
  confirmCurrent();
  return withRepairLeases(repo, ids, async check => {
    const current = await withRepairLeases(repo, deliveryIds, async checkDelivery => {
      const info = await prepare();
      const { ticket, journal, task, backend, manifest, landing, summary, pair } = info;
      requireMatch(ticket.rework.authorization === first.ticket.rework.authorization, '原单或审批范围变化，请重新预检。');
      confirmCurrent();
      await check();
      await checkDelivery();
      if (!journal.next) await source.store.writeArtifact(childId ?? parentId, childId ? journalName : premergeName,
        JSON.stringify({ ...journal, next: ticket }));
      await source.store.writeArtifact(ticket.run, 'rework-source.json', JSON.stringify({
        parent: parentId, child: childId, landed: landing.sha, actor: info.actor, request, authorization: ticket.rework.authorization }));
      await backend.publishRework(pair.parent.issue, manifest.task, task, manifest.approval, ticket.rework.publication,
        ticket.run, landing.sha, summary);
      return info;
    });
    const { ticket, effective, recipe, task, manifest, landing, budget } = current;
    const state = await beginDelivery(repo, effective.config, effective.config_hash, recipe, {
      runId: ticket.run, requestId: ticket.run, overrideSnapshot: effective.overrideSnapshot(), recoverUnstarted: true,
      reworkStart: { landed: landing.sha, ...budget },
      reworkClaim: { parent: parentId, task, approval: manifest.approval, validate: async () => {
        await check();
        const next = await prepare();
        requireMatch(isDeepStrictEqual(next.ticket, ticket) && next.item.routing.request_id === ticket.run &&
          next.item.routing.candidate_sha === landing.sha, '返修交接发生变化。');
      } },
    });
    console.log(JSON.stringify(state));
    return state.exitCode;
  });
}
