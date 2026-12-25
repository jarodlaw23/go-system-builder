import { createHash, randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { clearTaskOverrides } from '../config/overrides.js';
import { loadConfig, readData } from '../config/loader.js';
import { consumeTestRequest, dispatchOnce, type Consume, type TestNote, type TestRequest } from '../engine/dispatcher.js';
import { handoffGate, mergeHeadGate } from '../engine/gates.js';
import { assertDispatcherHost, errorCode, isSafeId, requestLeaseCancellation, requestLeasePause, withLease } from '../engine/lease.js';
import { assertManifestTimeoutsMatch, type DeliveryInput, type DeliveryState, runDelivery, runSnapshot, sessionSummary, verifySealedPass } from '../engine/runner-delivery.js';
import { assertObservabilityOptions, countReverifyAttempts, formatRunSummary, readRunObservability, resolveReverifyDepth } from '../engine/run-observability.js';
import { isPauseSource, isTerminal, transition } from '../engine/state-machine.js';
import { FileStateStore } from '../engine/store.js';
import { assertCleanCandidate, isAncestor, isSha, pinCandidate, resolveCommit } from '../integrations/git.js';
import { GitLabHttpError, GitLabTaskBackend } from '../integrations/gitlab.js';
import { assertIsolatedWorktree, assertWorktreeCapability, recoverOwnedWorktree } from '../integrations/worktree.js';
import { clearOrcaDraft, finalizeOrcaRun } from '../integrations/orca.js';
import { beginDelivery, deliveryRecipe, deriveDeliveryRecipe, publishDelivery, readWorkflowInput, requireQaProbe, resolveApprovedTask, resolveEffectiveTimeouts, runWorkflowCommand, savedRecipe, taskBackend, type DeliveryRecipe } from './workflows.js';

export function assertMergeExecuteOption(command: string | undefined, argv: string[]): void {
  if ((command !== 'approve' || !argv.includes('--merge')) &&
      argv.some(arg => arg === '--execute' || arg.startsWith('--execute='))) {
    throw new Error('--execute is only supported by approve --merge');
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
  } });
  const repo = await realpath(resolve(values.project ?? '.')), store = new FileStateStore(repo);
  const opts = { projectRoot: repo, globalPath: values.global, overridePath: values.override };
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
    console.log(values.summary ? formatRunSummary(await readRunObservability(repo, store, runId)) : JSON.stringify(await read(), null, 2));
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

  if (command === 'reverify') {
    return withLease(repo, runId, async () => {
      const state = await read();
      const { recipe: original } = await savedRecipe(repo, runId);
      const draft = resolve(repo, '.agent-runtime/worktrees', runId);
      const hasDraft = await lstat(draft).then(() => true, error => {
        if (errorCode(error) === 'ENOENT') return false;
        throw error;
      });
      if (hasDraft || state.worktreePreserved) {
        try {
          await assertIsolatedWorktree(draft);
          await assertCleanCandidate(draft, state.candidateSha);
        } catch {
          throw new Error('Retained worktree has unsubmitted work or could not be verified. Save and submit your work or resume with the original configuration.');
        }
      }
      const phase = state.stage === 'Paused' ? state.paused_from_stage : state.stage;
      if (['Done', 'Cancelled', 'PausedDesign', 'PausedRedline'].includes(state.stage) ||
          !state.developer || !state.requestId || !state.specRevision || !isSha(state.candidateSha)) {
        throw new Error('Reverify requires a complete, approved candidate handoff');
      }
      const raw = await store.readArtifact(runId, 'handoff.json');
      const manifest = await store.readArtifact(runId, 'delivery-input.json');
      if (!raw || !manifest) throw new Error('Reverify requires a complete, approved candidate handoff');
      const handoff = JSON.parse(raw), prior = JSON.parse(manifest);
      // A crash may leave a Testing or ReadyForTest candidate without a live lease.
      const handoffRequest = phase === 'Testing' && state.retryFromRequestId && handoff.request_id === state.retryFromRequestId
        ? state.retryFromRequestId : state.requestId;
      handoffGate(handoff, { requestId: handoffRequest, candidateSha: state.candidateSha, specRevision: state.specRevision,
        planKey: original.planKey, expectedBuildId: prior.expectedBuildId });
      for (const key of ['actual_runtime', 'actual_model', 'actual_host'] as const) {
        if (handoff[key] !== state.developer[key]) throw new Error('Developer identity no longer matches the candidate handoff');
      }
      if (!original.baseSha || prior.base !== original.baseSha || await resolveCommit(repo, state.candidateSha) !== state.candidateSha) {
        throw new Error('Reverify requires the original candidate and baseline');
      }

      const { config, config_hash, overrideSnapshot } = await loadConfig({ ...opts, planKey: original.planKey });
      const authority = (await loadConfig({ projectRoot: repo, globalPath: values.global })).config;
      assertDispatcherHost(authority.dispatcher_host);
      if (!authority.allowed_trigger_users.includes(userInfo().username)) throw new Error('Reverify requires an authorized trigger user');
      const backend = taskBackend(repo, config);
      const approved = await backend.assertReady(original.planKey);
      if (!isDeepStrictEqual(approved.task, prior.task) || !isDeepStrictEqual(approved.approval, prior.approval) ||
          approved.approval.specRevision !== state.specRevision) throw new Error('Approved design or task changed since the candidate handoff');
      if (Boolean(original.gitlabIssue) !== (backend instanceof GitLabTaskBackend) ||
          (original.gitlabIssue && original.gitlabIssue !== approved.id)) throw new Error('Reverify requires the original task backend');
      const selected = deriveDeliveryRecipe(config, original.planKey, { task: approved.task }, state.candidateSha, { skipSelfCheck: true });
      const recipe: DeliveryRecipe = {
        ...original, testProfile: selected.testProfile,
        fixedCheckCommands: selected.fixedCheckCommands, supplementCommands: selected.supplementCommands,
        candidateSha: state.candidateSha, developer: state.developer, fixProfile: undefined, verificationOnly: true, reverify: true,
      };
      const timeouts = resolveEffectiveTimeouts(config);
      const next = await beginDelivery(repo, config, config_hash, recipe, {
        requestId: randomUUID(), overrideSnapshot: overrideSnapshot(), probe: values['probe-qa'], timeouts,
        reverifyFrom: { runId, requestId: state.requestId, specRevision: state.specRevision },
        reserveReverify: nextRunId => reserveReverify(repo, store, original.planKey, state.candidateSha,
          runId, nextRunId, authority.max_reverify ?? 2, values['force-reverify'] === true),
      });
      console.log(JSON.stringify(next, null, 2));
      return next.exitCode;
    });
  }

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
    return withLease(repo, runId, async lease => {
      const state = await read();
      const backend = taskBackend(repo, config);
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
      const finalTarget = config.gitlab?.target_branch ?? saved.recipe.finalTargetBranch ?? route?.final_target_branch ??
        saved.recipe.targetBranch ?? route?.target_branch;
      if (mr && (!finalTarget || !mr.targetBranch)) throw new Error('Missing GitLab MR target branch');
      if ((route?.mr_iid && route.mr_iid !== mrIid) || (route?.passed_qa_sha && route.passed_qa_sha !== state.passedQaSha) ||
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
      if (stage === 'Done' && gitlab && mr && mrIid) {
        const parents = await gitlab.assertDependenciesMerged(planKey);
        await gitlab.assertReady(planKey);
        const wrongTarget = mr.targetBranch !== finalTarget;
        if (wrongTarget && !(mr.state === 'opened' && config.gitlab?.stack_on_ready_merge !== false &&
            mr.targetBranch && mr.targetBranch === saved.recipe.targetBranch && parents.includes(mr.targetBranch))) {
          throw new Error('The GitLab MR does not target the intended branch');
        }
        if (mr.state !== 'merged') {
          if (mr.state !== 'opened') throw new Error('The GitLab MR is neither open nor merged');
          if (wrongTarget) await gitlab.retargetMergeRequest(mrIid, finalTarget!);
          if (!values.execute) {
            console.log(JSON.stringify({ ...state, merge_check: 'ready_to_merge', mr_state: mr.state,
              ...(wrongTarget ? { retargeted_to: finalTarget } : {}),
              message: 'Confirm the run again after the MR is merged in GitLab.' }));
            return 0;
          }
          if (wrongTarget) mr = await gitlab.getMergeRequestStatus(mrIid);
          if (mr.targetBranch !== finalTarget) throw new Error('The GitLab MR does not target the intended branch');
          const expectedHeadSha = state.passedQaSha;
          try {
            mr = await lease.fenced(() => gitlab.mergeMergeRequest(mrIid, { expectedHeadSha }));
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
  }
  const backend = taskBackend(repo, config);
  const resume = async () => {
    const state = await read();
    const resumeStage = command === 'submit' ? 'StaticGating' : values.to ??
      (state.stage === 'Paused' ? state.paused_from_stage : state.stage === 'PausedDesign' ? 'ReadyForDev' :
        state.stage === 'PausedRedline' ? 'StaticGating' : state.stage);
    if (!isPauseSource(resumeStage) && resumeStage !== 'ReadyForDev') {
      throw new Error('This stage requires operator review before resuming');
    }
    if (command === 'submit' && (saved.recipe.reverify || config.gitlab && saved.recipe.verificationOnly)) {
      throw new Error('Verification-only run. Start a new QA request for a different candidate.');
    }
    const developer = state.developer ?? saved.recipe.developer ?? (command === 'submit'
      ? { actual_runtime: 'manual', actual_model: 'external', actual_host: hostname() } : undefined);
    const recipe = { ...saved.recipe, candidateSha: values.commit, developer };
    const timeouts = resolveEffectiveTimeouts(config);
    const manifest = await store.readArtifact(runId, 'delivery-input.json');
    assertManifestTimeoutsMatch(manifest, timeouts);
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
    const { input, actions, settleOrca, stopProgress } = await deliveryRecipe(repo, config, recipe, false, { timeouts });
    if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev' && input.approval.specRevision !== recipe.baseSha) {
      throw new Error('Approved design changed during resume. Resume again with the current approval.');
    }
    const locked = JSON.parse(manifest ?? '{}') as Partial<DeliveryInput>;
    try {
      const next = await runDelivery({ ...input, runId, resumeStage: resumeStage as DeliveryInput['resumeStage'],
        configHash: config_hash, recipe, redlineReviewed: values['redline-reviewed'] === true,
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
  return backend instanceof GitLabTaskBackend ? backend.withDeliveryLease(saved.recipe, runId, true, resume) : resume();
}

async function reserveReverify(
  repo: string, store: FileStateStore, planKey: string, candidateSha: string,
  parentRunId: string, nextRunId: string, limit: number, force: boolean,
) {
  const id = 'reverify-' + createHash('sha256').update(JSON.stringify([planKey, candidateSha])).digest('hex').slice(0, 32);
  const deadline = Date.now() + 5_000;
  // The lease rejects concurrent callers immediately. Wait only for this brief local scan and reservation.
  for (;;) {
    try {
      return await withLease(repo, id, async lease => {
        const { usedAttempts, damagedRunIds } = await countReverifyAttempts(store, planKey, candidateSha);
        const warning = damagedRunIds.length ? ` · 存疑运行记录 ${damagedRunIds.length} 份` : '';
        if (usedAttempts >= limit && !force) {
          throw new Error(`[AW_REVERIFY_LIMIT] 同一候选已使用 ${usedAttempts} 次复验，上限 ${limit}${warning}。需要人工授权后使用 --force-reverify。`);
        }
        if (warning) console.error(`复验次数核对${warning}`);
        const attempt = {
          reverifyFromRunId: parentRunId,
          reverifyDepth: await resolveReverifyDepth(store, parentRunId) + 1,
          reverifyAttempts: usedAttempts + 1,
        };
        await lease.fenced(() => store.writeArtifact(nextRunId, 'reverify-reservation.json',
          JSON.stringify({ planKey, candidateSha, ...attempt })));
        return attempt;
      });
    } catch (error) {
      if (!(error instanceof Error) || error.message !== `Lease ${id} is already held` || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}
