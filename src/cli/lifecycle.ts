import { pendingPublication, requirePublished } from '../engine/publication.js';
import { createIntent } from './production.js';
import { recoverQaPublication } from './qa-publication.js';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { clearTaskOverrides } from '../config/overrides.js';
import { loadConfig, readData } from '../config/loader.js';
import { consumeTestRequest, dispatchOnce, type Consume, type TestNote, type TestRequest } from '../engine/dispatcher.js';
import { mergeHeadGate } from '../engine/gates.js';
import { isSafeId, requestLeaseCancellation, requestLeasePause, withLease } from '../engine/lease.js';
import { assertManifestTimeoutsMatch, checkRepairEvidence, type DeliveryInput, type DeliveryState, runDelivery, runSnapshot, sessionSummary, verifySealedPass } from '../engine/runner-delivery.js';
import { assertObservabilityOptions, formatRunSummary, readRunObservability } from '../engine/run-observability.js';
import { isPauseSource, isTerminal, transition } from '../engine/state-machine.js';
import { assertNoPremerge, FileStateStore } from '../engine/store.js';
import { isAncestor, isSha, pinCandidate, resolveCommit } from '../integrations/git.js';
import { GitLabHttpError, GitLabTaskBackend } from '../integrations/gitlab.js';
import { assertWorktreeCapability, recoverOwnedWorktree } from '../integrations/worktree.js';
import { clearOrcaDraft, finalizeOrcaRun } from '../integrations/orca.js';
import { requireMergeTargetProof } from './merge-target.js';
import { reverify } from './reverify.js';
import { reviewQa, checkReviewedFix } from './review-qa.js';
import { linkedRepair, reworkParent } from './linked-repair.js';
import { beginDelivery, deliveryRecipe, deriveDeliveryRecipe, publishDelivery, readWorkflowInput, requireQaProbe, resolveApprovedTask, resolveEffectiveTimeouts, runWorkflowCommand, savedRecipe, taskBackend, type DeliveryRecipe } from './workflows.js';

export function assertMergeExecuteOption(command: string | undefined, argv: string[]): void {
  if (!(command === 'gitlab' && argv[0] === 'close-repair') &&
      (command !== 'approve' || !argv.includes('--merge')) &&
      argv.some(arg => arg === '--execute' || arg.startsWith('--execute='))) {
    throw new Error('--execute is only supported by approve --merge or gitlab close-repair');
  }
}

export async function lifecycle(command: string, argv: string[]): Promise<number> {
  assertObservabilityOptions(command, argv);
  assertMergeExecuteOption(command, argv);
  if (command !== 'resume' && argv.some(arg => arg === '--redline-reviewed' || arg.startsWith('--redline-reviewed='))) {
    throw new Error('--redline-reviewed is only supported by resume');
  }
  if (command === 'approve' && !argv.includes('--merge')) return runWorkflowCommand('design', [...argv, '--approve']);
  const { values } = parseArgs({ args: argv, options: {
    project: { type: 'string' }, run: { type: 'string' }, once: { type: 'boolean' }, 'plan-key': { type: 'string' },
    request: { type: 'string' }, notes: { type: 'string' }, recipe: { type: 'string' },
    commit: { type: 'string' }, to: { type: 'string' }, merge: { type: 'boolean' }, close: { type: 'boolean' }, execute: { type: 'boolean' },
    global: { type: 'string' }, override: { type: 'string' }, 'probe-qa': { type: 'boolean' }, 'redline-reviewed': { type: 'boolean' },
    summary: { type: 'boolean' }, 'force-reverify': { type: 'boolean' },
    'repair-of': { type: 'string' }, 'after-repair': { type: 'string' }, 'confirm-exclusive': { type: 'string' },
    'confirm-rework': { type: 'string' },
  } });
  const repo = await realpath(resolve(values.project ?? '.')), store = new FileStateStore(repo);
  const opts = { projectRoot: repo, globalPath: values.global, overridePath: values.override };
  if (command === 'review-qa') {
    if (!values.run || values.request === '' ||
        Object.keys(values).some(key => !['project', 'global', 'override', 'run', 'request'].includes(key))) {
      throw new Error('Use review-qa --run ID [--request FILE]');
    }
    return reviewQa(opts, values.run, values.request);
  }
  if (command === 'rework' || values['confirm-rework'] !== undefined) {
    const valid = new Set(['project', 'global', 'run', 'after-repair', 'request', 'confirm-rework']);
    if (command !== 'rework' || !values.run || values['after-repair'] === '' || !values.request ||
        Object.keys(values).some(k => !valid.has(k))) {
      throw new Error('Use rework --run CURRENT [--after-repair CHILD] --request FILE [--confirm-rework VALUE]');
    }
    return reworkParent(opts, values.run, values['after-repair'], values.request, values['confirm-rework']);
  }
  if (values['repair-of'] !== undefined || values['after-repair'] !== undefined || values['confirm-exclusive'] !== undefined) {
    const verify = command === 'reverify';
    const valid = new Set(['run', 'global', 'project', ...(verify ? ['after-repair'] : ['merge', 'execute', 'repair-of', 'confirm-exclusive'])]);
    if (!values.run || Object.keys(values).some(k => !valid.has(k)) ||
        (verify ? !values['after-repair'] : command !== 'approve' || !values.merge || !values['repair-of'] ||
          Boolean(values.execute) !== (values['confirm-exclusive'] !== undefined))) {
      throw new Error('Use approve --merge --run CHILD --repair-of PARENT [--execute --confirm-exclusive VALUE] or reverify --run PARENT --after-repair CHILD');
    }
    return verify ? linkedRepair(opts, values.run, values['after-repair']!, 'verify') :
      linkedRepair(opts, values['repair-of']!, values.run, values.execute ? 'execute' : 'preview', values['confirm-exclusive']);
  }
  const configured = () => loadConfig({ ...opts, runId: values.run, planKey: values['plan-key'] });
  if (values['probe-qa'] && !['dispatch', 'reverify'].includes(command)) {
    throw new Error('--probe-qa is supported by dispatch --once and reverify');
  }
  if (command === 'dispatch' || command === 'test') {
    const planKey = values['plan-key'];
    if (values.recipe === '' || planKey === '' || (command === 'dispatch' && !values.once) || (command === 'test' && !values.request)) {
      throw new Error('Expected --recipe or --plan-key and --once (or --request for run test)');
    }
    const requested = planKey ? undefined
      : await readWorkflowInput(repo, values.recipe, '--recipe', 'delivery') as DeliveryRecipe;
    if (!planKey && !requested?.developer) throw new Error('TestRequest consumption requires the developer identity in its handoff recipe');
    await assertWorktreeCapability(repo);
    const { config, config_hash, overrideSnapshot } = await loadConfig({ ...opts, planKey: planKey ?? requested?.planKey });
    const backend = taskBackend(repo, config);
    let recipe: DeliveryRecipe;
    if (planKey) {
      const entry = await resolveApprovedTask(repo, config, planKey);
      if (!entry) throw new Error(`Approved task not found for --plan-key ${planKey}`);
      const derived = deriveDeliveryRecipe(config, planKey, entry);
      recipe = derived.developer ? derived : {
        ...derived, developer: { actual_runtime: 'manual', actual_model: 'external', actual_host: entry.routing?.last_dev_host || 'external' },
      };
    } else {
      recipe = requested!;
    }
    if (command === 'dispatch' && backend instanceof GitLabTaskBackend && (await backend.get(recipe.planKey))?.stage === 'stage:done') {
      console.log('[]');
      return 0;
    }
    const approved = await backend.assertReady(recipe.planKey);
    const boundRequest = backend instanceof GitLabTaskBackend ? (await backend.getEntry(recipe.planKey))?.routing.request_id : undefined;
    const belongs = (record: TestRequest) => record?.spec_revision === approved.approval.specRevision &&
      (!boundRequest || record.request_id === boundRequest) &&
      (record.issue === approved.id || record.issue === recipe.planKey);
    const canonicalIssue = (request: TestRequest) => backend instanceof GitLabTaskBackend ? { ...request, issue: approved.id } : request;
    const options = { repo, project: repo, dispatcherHost: config.dispatcher_host,
      allowedActors: config.allowed_trigger_users, allowedProfiles: [recipe.testProfile],
      hasRun: async (id: string) => Boolean(await store.readState(id)) };
    let probe: Promise<void> | undefined;
    const consume: Consume = async (request, context) => {
      await beginDelivery(repo, config, config_hash, { ...recipe, candidateSha: request.candidate_sha },
        { requestId: request.request_id, runId: request.request_id, signal: context.signal, recoverUnstarted: context.recovering,
          overrideSnapshot: overrideSnapshot(),
          ...(values['probe-qa'] ? { probe: () => (probe ??= requireQaProbe(config, repo, recipe.testProfile, context.signal)) } : {}),
        }, request);
    };
    if (command === 'test') {
      const request = await readData(values.request!) as TestRequest;
      if (!belongs(request)) throw new Error('TestRequest does not match the approved task and design revision');
      const result = await consumeTestRequest(options, canonicalIssue(request), userInfo().username, consume);
      console.log(JSON.stringify(result));
      return result.state === 'rejected' ? 1 : 0;
    }
    const notes = values.notes ? await readData(values.notes) as TestNote[] : backend instanceof GitLabTaskBackend
      ? await backend.fetchTestNotes(approved.id, { project: repo, profile: recipe.testProfile, candidateSha: recipe.candidateSha }) : undefined;
    if (!Array.isArray(notes)) throw new Error('Expected a local note list');
    // Invalid task bindings are refused before claiming their request IDs.
    const admitted = notes.filter(note => belongs(note?.request)).map(note => ({ ...note, request: canonicalIssue(note.request) }));
    const outcomes = await dispatchOnce(options, admitted, consume);
    console.log(JSON.stringify([...outcomes, ...notes.filter(note => !belongs(note?.request)).map(note => ({ state: 'rejected', noteId: note?.note_id }))], null, 2));
    return 0;
  }

  const runId = values.run;
  if (!runId) throw new Error('A --run ID is required');
  if (command === 'reverify' || command === 'resume' || command === 'submit') {
    if (!isSafeId(runId)) throw new Error('Invalid run ID');
    if (command === 'submit') {
      if (!values.commit) throw new Error('Submit requires a new --commit SHA');
      if (!isSha(values.commit)) throw new Error('Submit requires a full candidate SHA');
    } else if (command === 'resume' && values.commit) {
      throw new Error('Use submit to supply a new commit');
    }
    await assertWorktreeCapability(repo);
  }
  const read = async () => {
    const state = await store.readState<DeliveryState>(runId);
    if (!state?.stage) throw new Error('Delivery run not found');
    return state;
  };
  const save = async (state: DeliveryState, stage: DeliveryState['stage'], token: string) => {
    state.stageStartedAt = new Date().toISOString();
    delete state.stageDeadlineAt;
    state.history = [...state.history, stage];
    await store.writeState(runId, state);
    await store.appendEvent(runId, { stage, candidateSha: state.candidateSha, fencing_token: token });
  };
  const stop = async (state: DeliveryState, stage: 'Paused' | 'Cancelled', token: string) => {
    state.exitCode = 1;
    await save(state, stage, token);
    await store.writeArtifact(runId, 'run-summary.md', [`# Delivery ${runId}`, `- Stage: ${stage}`, `- Candidate: ${state.candidateSha}`,
      await runSnapshot(store, state),
      ...(state.paused_from_stage ? [`- Paused from: ${state.paused_from_stage} (${state.pause_reason})`] : []), ...sessionSummary(state), ''].join('\n'));
  };
  if (command === 'status') {
    if (values.summary) {
      const summary = await readRunObservability(repo, store, runId);
      console.log(formatRunSummary(summary));
      if ((summary.stage === 'AwaitingMerge' || summary.stage === 'Paused') && await pendingPublication(store, runId) !== undefined) {
        console.log('GitLab 交接待补发，请使用 resume 补齐原 QA 报告。');
      }
    } else console.log(JSON.stringify(await read(), null, 2));
    return 0;
  }
  if (command === 'pause') {
    const canPause = (state: DeliveryState) => {
      if (state.stage === 'Paused' || state.stage === 'PausedDesign' || state.stage === 'PausedRedline') return false;
      if (!isPauseSource(state.stage)) throw new Error(`Cannot pause a run in ${state.stage}`);
      return true;
    };
    if (canPause(await read())) {
      if (await requestLeasePause(repo, runId)) { console.log('Pause requested'); return 0; }
      await withLease(repo, runId, async lease => {
        const state = await read();
        if (canPause(state)) await lease.fenced(() => stop(transition(state, 'Paused', { action: 'pause' }), 'Paused', lease.fencing_token));
      });
    }
    console.log('Paused'); return 0;
  }
  if (command === 'cancel') {
    if (await requestLeaseCancellation(repo, runId)) { console.log('Cancellation requested'); return 0; }
    let cancelledPlan = runId;
    await withLease(repo, runId, async lease => {
      const state = await read();
      if (state.stage === 'Cancelled') {
        cancelledPlan = (await savedRecipe(repo, runId)).recipe.planKey;
        await clearTaskOverrides(repo, cancelledPlan);
        return;
      }
      if (isTerminal(state.stage)) throw new Error('The run is already terminal');
      const saved = await savedRecipe(repo, runId), { config, config_hash } = await configured();
      cancelledPlan = saved.recipe.planKey;
      if (config_hash !== saved.configHash) throw new Error('Run configuration changed before cancellation');
      const { actions } = await deliveryRecipe(repo, config, saved.recipe, false, { forCancel: true });
      const next = transition(state, 'Cancelled', { action: 'cancel' });
      await actions.cancelRemote?.(state).catch(() => undefined);
      if (state.worktreePreserved) await recoverOwnedWorktree(repo, runId, state.candidateSha);
      delete next.worktreePreserved;
      await lease.fenced(() => stop(next, 'Cancelled', lease.fencing_token));
      await clearOrcaDraft(repo, store, runId);
      await clearTaskOverrides(repo, cancelledPlan);
    });
    await finalizeOrcaRun(repo, store, runId, cancelledPlan, 'todo');
    console.log('Cancelled'); return 0;
  }

  if (command === 'reverify') return reverify(opts, runId, values['probe-qa'] === true, values['force-reverify'] === true);

  const saved = await savedRecipe(repo, runId);
  const { config, config_hash } = await configured();
  if (values.execute && config.gitlab?.auto_merge === false) {
    throw new Error('Automated GitLab merge is disabled by project configuration');
  }
  if (saved.configHash !== config_hash) {
    throw new Error('Run configuration changed. Restore the original project, --global and --override settings on the owning dispatcher. ' +
      'For a different configuration start a new run with fresh QA evidence.');
  }
  if (command === 'approve' && values.merge) {
    const backend = taskBackend(repo, config);
    const approve = () => withLease(repo, runId, async lease => {
      await assertNoPremerge(store, runId);
      const state = await read();
      if (state.stage !== 'Done' && state.stage !== 'AwaitingMerge') throw new Error('An independent QA pass is required');
      const { planKey, mrIid, baseSha } = saved.recipe;
      const gitlab = backend instanceof GitLabTaskBackend ? backend : undefined;
      if (values.execute && !gitlab) throw new Error('--execute requires a GitLab merge request');
      const entry = await gitlab?.getEntry(planKey);
      const approved = gitlab ? entry : await backend.get(planKey);
      const manifest = await store.readArtifact(runId, 'delivery-input.json');
      if (!approved || !manifest || state.qa !== 'passed' || !state.passedQaSha ||
          state.candidateSha !== state.passedQaSha || state.history.at(-1) !== state.stage ||
          state.specRevision !== approved.approval.specRevision || !isDeepStrictEqual(JSON.parse(manifest).task, approved.task)) {
        throw new Error('Merge no longer matches the approved task');
      }
      if (gitlab && !mrIid) throw new Error('A GitLab MR IID is required to confirm a merge');
      let mr = gitlab && mrIid ? await gitlab.getMergeRequestStatus(mrIid) : undefined;
      const route = entry?.routing;
      if (approved.task.hotfix) throw new Error('Use hotfix status. Production merge and deployment require external approval.');
      const finalTarget = config.gitlab?.target_branch ?? saved.recipe.finalTargetBranch ?? route?.final_target_branch ??
        saved.recipe.targetBranch ?? route?.target_branch;
      if (mr && (!finalTarget || !mr.targetBranch)) throw new Error('Missing GitLab MR target branch');
      const owner = gitlab && entry ? await gitlab.deliveryOwner(entry.id) : undefined;
      // Testing a different destination never grants permission to merge there.
      const originalTarget = saved.recipe.targetBranch ?? route?.target_branch;
      if (gitlab && entry) {
        if ((saved.recipe.gitlabIssue && saved.recipe.gitlabIssue !== entry.id) ||
            (owner && owner.runId !== runId) || (route?.request_id &&
            ![runId, state.requestId, state.retryFromRequestId].includes(route.request_id))) throw new Error('Superseded GitLab QA owner or request');
        if (originalTarget !== finalTarget && (!originalTarget || !entry.task.depends_on.length ||
            !(await gitlab.assertDependenciesMerged(planKey)).includes(originalTarget))) {
          throw new Error('The GitLab MR does not target the intended branch. For a linked repair use --repair-of PARENT.');
        }
        // Only a verified stack above may advance from the parent to the final
        // branch. A test of the final target cannot authorize moving back.
        const tested = owner?.externalTarget;
        if (tested !== undefined && ((tested !== originalTarget && tested !== finalTarget) ||
            (mr?.targetBranch !== tested && mr?.targetBranch !== finalTarget))) {
          throw new Error('The GitLab MR target does not match the authorized and tested destination.');
        }
      }
      if ((route?.work_branch && saved.recipe.workBranch && route.work_branch !== saved.recipe.workBranch) ||
          (route?.mr_iid && route.mr_iid !== mrIid) || (route?.passed_qa_sha && route.passed_qa_sha !== state.passedQaSha) ||
          (route?.candidate_sha && route.candidate_sha !== state.candidateSha)) {
        throw new Error('GitLab handoff no longer matches the approved candidate');
      }
      const confirm = () => gitlab && mr && mrIid ? gitlab.markDone(planKey, {
        close: values.close === true && !config.gitlab?.post_merge_stage,
        merge: { ...mr, mrIid, baseSha },
      }) : backend.markDone(planKey);
      const requireSealedPass = async () => {
        const passCheck = await verifySealedPass(store, state);
        if (!passCheck.ok) throw new Error('Cannot merge or confirm PASS: ' + passCheck.reason);
        // Reconciliation records a merge that already happened. Only a new
        // merge can be stopped when the supporting command receipts are lost.
        if (state.stage === 'Done' || mr?.state === 'merged') return;
        const input = JSON.parse(manifest);
        const profile = config.profiles[saved.recipe.testProfile];
        const target = profile && config.execution_targets[profile.execution_target];
        // Legacy task-only snapshots have no receipt index. Do not downgrade a
        // modern snapshot with a damaged seal to that older format.
        if (!gitlab && Object.keys(input).every(key => key === 'task') && !passCheck.seal?.proofs &&
            !passCheck.seal?.files && !saved.recipe.fixedCheckCommands?.length && !saved.recipe.supplementCommands.length) return;
        try {
          if (!profile || !target || !isSha(input.base) || input.base !== saved.recipe.baseSha || !input.expectedBuildId ||
              !isDeepStrictEqual(input.buildChecks, target.build_checks) ||
              input.expectedBuildId !== config.environment_targets[profile.environment_target]?.expected_build_id ||
              (input.configHash && input.configHash !== config_hash) ||
              !isDeepStrictEqual(input.approval, approved.approval) ||
              !isDeepStrictEqual(input.fixedCheckCommands ?? [], saved.recipe.fixedCheckCommands ?? []) ||
              !isDeepStrictEqual(input.supplementCommands, saved.recipe.supplementCommands)) throw new Error();
          await checkRepairEvidence(repo, store, state, input, target.kind === 'gitlab-ci' ? target.expected_ref_sha : undefined);
        } catch {
          throw new Error('Cannot merge or confirm PASS: QA receipts missing or inconsistent. Restore original evidence or reverify the candidate.');
        }
      };
      if (state.stage === 'Done') {
        // A durable merge confirmation can outlive a failed task-store update.
        if (mr && (mr.state !== 'merged' || mr.headSha !== state.passedQaSha || mr.targetBranch !== finalTarget)) {
          throw new Error('The GitLab MR no longer confirms the recorded merge');
        }
        await requireSealedPass();
        if (gitlab) await gitlab.assertDependenciesMerged(planKey);
        await lease.fenced(confirm);
        await clearTaskOverrides(repo, planKey);
        await finalizeOrcaRun(repo, store, runId, planKey, 'completed');
        console.log(JSON.stringify(state));
        return state.exitCode;
      }
      let live = mr?.headSha ?? await (await deliveryRecipe(repo, config, saved.recipe)).actions.mergeHead(state.candidateSha, runId);
      let stage: 'Done' | 'StaticGating' = mergeHeadGate(live, state.passedQaSha).status === 'passed' ? 'Done' : 'StaticGating';
      if (stage === 'Done') await requireSealedPass();
      if (stage === 'Done' && gitlab && entry && mr && mrIid) {
        if (mr.state !== 'merged') await requirePublished(store, state);
        const parents = await gitlab.assertDependenciesMerged(planKey);
        await gitlab.assertReady(planKey);
        const wrongTarget = mr.targetBranch !== finalTarget;
        if (wrongTarget && !(mr.state === 'opened' && config.gitlab?.stack_on_ready_merge !== false &&
            mr.targetBranch && mr.targetBranch === originalTarget && parents.includes(mr.targetBranch))) {
          throw new Error('The GitLab MR does not target the intended branch');
        }
        if (mr.state !== 'merged') {
          if (mr.state !== 'opened') throw new Error('The GitLab MR is neither open nor merged');
          await gitlab.assertMergeReady(entry, runId, mrIid, state.passedQaSha, mr.targetBranch!);
          await requireMergeTargetProof(repo, store, state, saved, owner);
          if (wrongTarget) {
            await lease.fenced(() => gitlab.retargetMergeRequest(mrIid, finalTarget!));
            await gitlab.assertMergeReady(entry, runId, mrIid, state.passedQaSha, finalTarget!);
          }
          if (!values.execute) {
            console.log(JSON.stringify({ ...state, merge_check: 'ready_to_merge', mr_state: mr.state,
              ...(wrongTarget ? { retargeted_to: finalTarget } : {}),
              message: 'Confirm the run again after the MR is merged in GitLab.' }));
            return 0;
          }
          const expectedHeadSha = state.passedQaSha;
          try {
            mr = await lease.fenced(() => gitlab.mergeMergeRequest(mrIid, {
              expectedHeadSha, expectedTarget: finalTarget, expectedSource: saved.recipe.workBranch ?? route?.work_branch,
            }));
          } catch (error) {
            if (!(error instanceof GitLabHttpError)) throw error;
            if (error.status === 409) {
              const latest = await gitlab.getMergeRequestStatus(mrIid);
              if (mergeHeadGate(latest.headSha, expectedHeadSha).status === 'stale') {
                live = latest.headSha;
                stage = 'StaticGating';
              }
            }
            if (stage !== 'StaticGating') throw new Error(`GitLab refused to merge MR !${mrIid} (HTTP ${error.status})`);
          }
          if (stage === 'Done') {
            if (mr.state !== 'merged') throw new Error(`GitLab MR !${mrIid} is not merged yet (state: ${mr.state})`);
            if (mr.headSha !== expectedHeadSha || mr.targetBranch !== finalTarget) {
              throw new Error('The GitLab MR no longer confirms the recorded merge');
            }
          }
        }
      }
      const next = transition(state, stage, { action: stage === 'Done' ? 'merge' : 'stale', mrHeadSha: live });
      next.exitCode = stage === 'Done' ? 0 : 1;
      await lease.fenced(async () => {
        if (stage === 'StaticGating') await pinCandidate(repo, runId, next.candidateSha, backend instanceof GitLabTaskBackend);
        await save(next, stage, lease.fencing_token);
        if (stage === 'Done') await confirm();
      });
      if (stage === 'StaticGating') await publishDelivery(repo, config, saved.recipe.planKey, next, lease);
      if (stage === 'Done') {
        await clearTaskOverrides(repo, planKey);
        await finalizeOrcaRun(repo, store, runId, planKey, 'completed');
      }
      const output = stage === 'Done' && next.productFixes + next.testFixes > 0
        ? { ...next, compound_tip: 'Repairs occurred; consider running project-compound to capture reusable lessons in docs/solutions/.' } : next;
      console.log(JSON.stringify(output));
      return next.exitCode;
    });
    return backend instanceof GitLabTaskBackend && saved.recipe.gitlabIssue
      ? withLease(repo, backend.deliveryKey(saved.recipe.gitlabIssue), approve) : approve();
  }
  if (command === 'resume' && !values.to && config.gitlab) {
    const current = await read();
    if ((current.stage === 'AwaitingMerge' || current.reviewPending) && await recoverQaPublication(opts, runId)) {
      const restored = await read();
      console.log(JSON.stringify(restored));
      return restored.exitCode;
    }
  }
  const backend = taskBackend(repo, config);
  const timeouts = resolveEffectiveTimeouts(config);
  const manifest = await store.readArtifact(runId, 'delivery-input.json');
  assertManifestTimeoutsMatch(manifest, timeouts);
  const resume = async () => {
    const state = await read();
    if (state.reviewPending) throw new Error('[AW_QA_REVIEW] 总控先核实问题和修复必要性。review-qa --run ' + runId);
    if (state.reviewedFix) await checkReviewedFix(opts, state);
    const resumeStage = command === 'submit' ? 'StaticGating' : values.to ??
      (state.stage === 'Paused' ? state.paused_from_stage : state.stage === 'PausedDesign' ? 'ReadyForDev' :
        state.stage === 'PausedRedline' ? 'StaticGating' : state.stage);
    if (!isPauseSource(resumeStage) && resumeStage !== 'ReadyForDev') {
      throw new Error('This stage requires operator review before resuming');
    }
    if (config.delivery_policy?.hotfix && saved.recipe.targetBranch === config.delivery_policy.hotfix.production_branch &&
        (command === 'submit' || resumeStage === 'ReadyForDev')) {
      throw new Error('Hotfix must retain its original production binding');
    }
    if (saved.recipe.reworkOrigin && (command === 'submit' || resumeStage === 'ReadyForDev')) {
      throw new Error('Original MR rework requires the approved development branch and baseline');
    }
    if (command === 'submit' && (saved.recipe.reverify || config.gitlab && saved.recipe.verificationOnly)) {
      throw new Error('Verification-only run. Start a new QA request for a different candidate.');
    }
    const developer = state.developer ?? saved.recipe.developer ?? (command === 'submit'
      ? { actual_runtime: 'manual', actual_model: 'external', actual_host: hostname() } : undefined);
    const recipe = { ...saved.recipe, candidateSha: values.commit, developer };
    if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev') {
      const verificationOnly = 'Verification-only design changed. Start a new QA run with a candidate bound to the revised approval.';
      if (recipe.verificationOnly) throw new Error(verificationOnly);
      let priorMode: unknown;
      try { priorMode = JSON.parse(manifest ?? 'null')?.task?.task_mode; } catch { /* Legacy manifest may be unreadable. */ }
      if (priorMode === 'test_only') throw new Error(verificationOnly);
      const approved = await backend.assertReady(recipe.planKey);
      if (approved.task.task_mode === 'test_only') throw new Error(verificationOnly);
      const newBase = approved.approval.specRevision;
      if (state.specRevision === newBase) throw new Error('A revised approved design is required');

      const { finalTargetBranch, targetBranch, baseSha, mrIid } = saved.recipe;
      const stacked = finalTargetBranch && targetBranch && targetBranch !== finalTargetBranch;
      if (stacked && (!baseSha || !await isAncestor(repo, baseSha, newBase))) {
        throw new Error('The stack upstream must be merged before resuming a revised design. Merge the upstream branch first or start a new stacked delivery.');
      }
      const checks = deriveDeliveryRecipe(config, recipe.planKey, { task: approved.task });
      recipe.fixedCheckCommands = [...new Set([...(recipe.fixedCheckCommands ?? []), ...(checks.fixedCheckCommands ?? [])])];
      recipe.supplementCommands = [...new Set([...recipe.supplementCommands, ...checks.supplementCommands])];
      recipe.baseSha = newBase;
      if (stacked) {
        if (backend instanceof GitLabTaskBackend && mrIid) await backend.retargetMergeRequest(mrIid, finalTargetBranch);
        recipe.targetBranch = finalTargetBranch;
        recipe.baseBranch = config.gitlab?.base_branch ?? finalTargetBranch;
      }
    }
    const pendingCreate = resumeStage === 'SelfChecking' && !!saved.recipe.mrIid &&
      !!JSON.parse(await store.readArtifact(runId, createIntent) ?? 'null');
    const { input, actions, settleOrca, stopProgress } = await deliveryRecipe(repo, config, recipe, false, { timeouts, pendingCreate });
    if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev' && input.approval.specRevision !== recipe.baseSha) {
      throw new Error('Approved design changed during resume. Resume again with the current approval.');
    }
    const locked = JSON.parse(manifest ?? '{}') as Partial<DeliveryInput>;
    try {
      const next = await runDelivery({ ...input, runId, resumeStage: resumeStage as DeliveryInput['resumeStage'],
        configHash: config_hash, recipe, redlineReviewed: values['redline-reviewed'] === true,
        reviewQaFindings: locked.reviewQaFindings,
        canReviewReverifyDefect: locked.canReviewReverifyDefect,
        lineageFixes: locked.lineageFixes,
        fastFixOnCheckFailure: locked.fastFixOnCheckFailure ?? false,
        reverifyFromRunId: state.reverifyFromRunId, reverifyDepth: state.reverifyDepth,
        reverifyAttempts: state.reverifyAttempts }, actions);
      if (next.stage === 'Cancelled') await clearTaskOverrides(repo, recipe.planKey);
      await publishDelivery(repo, config, recipe.planKey, next);
      await settleOrca(runId, next);
      console.log(JSON.stringify(next));
      return next.exitCode;
    } finally {
      stopProgress();
    }
  };
  return backend instanceof GitLabTaskBackend ? backend.withDeliveryLease(saved.recipe, runId, true, resume, undefined, { guardPublication: true }) : resume();
}
