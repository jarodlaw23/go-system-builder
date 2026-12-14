import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadConfig, readData } from '../config/loader.js';
import { consumeTestRequest, dispatchOnce, type Consume, type TestNote, type TestRequest } from '../engine/dispatcher.js';
import { mergeHeadGate } from '../engine/gates.js';
import { assertDispatcherHost, requestLeaseCancellation, requestLeasePause, withLease } from '../engine/lease.js';
import { type DeliveryInput, type DeliveryState, runDelivery, runSnapshot, sessionSummary } from '../engine/runner-delivery.js';
import { isPauseSource, isTerminal, transition } from '../engine/state-machine.js';
import { FileStateStore } from '../engine/store.js';
import { pinCandidate } from '../integrations/git.js';
import { GitLabTaskBackend } from '../integrations/gitlab.js';
import { recoverOwnedWorktree } from '../integrations/worktree.js';
import { finalizeOrcaRun } from '../integrations/orca.js';
import { beginDelivery, deliveryRecipe, deriveDeliveryRecipe, publishDelivery, readWorkflowInput, resolveApprovedTask, runWorkflowCommand, savedRecipe, taskBackend, type DeliveryRecipe } from './workflows.js';

export async function lifecycle(command: string, argv: string[]): Promise<number> {
  if (command === 'approve' && !argv.includes('--merge')) return runWorkflowCommand('design', [...argv, '--approve']);
  const { values } = parseArgs({ args: argv, options: {
    project: { type: 'string' }, run: { type: 'string' }, once: { type: 'boolean' }, 'plan-key': { type: 'string' },
    request: { type: 'string' }, notes: { type: 'string' }, recipe: { type: 'string' },
    commit: { type: 'string' }, to: { type: 'string' }, merge: { type: 'boolean' }, close: { type: 'boolean' },
    global: { type: 'string' }, override: { type: 'string' },
  } });
  const repo = await realpath(resolve(values.project ?? '.')), store = new FileStateStore(repo);
  const configured = () => loadConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override });
  if (command === 'dispatch' || command === 'test') {
    const planKey = values['plan-key'];
    if (values.recipe === '' || planKey === '' || (command === 'dispatch' && !values.once) || (command === 'test' && !values.request)) {
      throw new Error('Expected --recipe or --plan-key and --once (or --request for run test)');
    }
    const { config, config_hash } = await configured(), backend = taskBackend(repo, config);
    let recipe: DeliveryRecipe;
    if (planKey) {
      const entry = await resolveApprovedTask(repo, config, planKey);
      if (!entry) throw new Error(`Approved task not found for --plan-key ${planKey}`);
      const derived = deriveDeliveryRecipe(config, planKey, entry);
      recipe = derived.developer ? derived : {
        ...derived, developer: { actual_runtime: 'manual', actual_model: 'external', actual_host: entry.routing?.last_dev_host || 'external' },
      };
    } else {
      recipe = await readWorkflowInput(repo, values.recipe, '--recipe', 'delivery') as DeliveryRecipe;
      if (!recipe.developer) throw new Error('TestRequest consumption requires the developer identity in its handoff recipe');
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
    const consume: Consume = async (request, context) => {
      await beginDelivery(repo, config, config_hash, { ...recipe, candidateSha: request.candidate_sha },
        { requestId: request.request_id, runId: request.request_id, signal: context.signal, recoverUnstarted: context.recovering }, request);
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
  const read = async () => {
    const state = await store.readState<DeliveryState>(runId);
    if (!state?.stage) throw new Error('Delivery run not found');
    return state;
  };
  const save = async (state: DeliveryState, stage: DeliveryState['stage'], token: string) => {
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
  if (command === 'status') { console.log(JSON.stringify(await read(), null, 2)); return 0; }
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
      if (isTerminal(state.stage)) throw new Error('The run is already terminal');
      const saved = await savedRecipe(repo, runId), { config, config_hash } = await configured();
      cancelledPlan = saved.recipe.planKey;
      if (config_hash !== saved.configHash) throw new Error('Run configuration changed before cancellation');
      const { actions } = await deliveryRecipe(repo, config, saved.recipe), next = transition(state, 'Cancelled', { action: 'cancel' });
      await actions.cancelRemote?.(state).catch(() => undefined);
      if (state.worktreePreserved) await recoverOwnedWorktree(repo, runId, state.candidateSha);
      delete next.worktreePreserved;
      await lease.fenced(() => stop(next, 'Cancelled', lease.fencing_token));
    });
    await finalizeOrcaRun(repo, store, runId, cancelledPlan, 'todo');
    console.log('Cancelled'); return 0;
  }

  const saved = await savedRecipe(repo, runId);
  const { config, config_hash } = await configured();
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
      const entry = await gitlab?.getEntry(planKey);
      const approved = gitlab ? entry : await backend.get(planKey);
      const manifest = await store.readArtifact(runId, 'delivery-input.json');
      if (!approved || !manifest || state.qa !== 'passed' || !state.passedQaSha ||
          state.candidateSha !== state.passedQaSha || state.history.at(-1) !== state.stage ||
          state.specRevision !== approved.approval.specRevision || !isDeepStrictEqual(JSON.parse(manifest).task, approved.task)) {
        throw new Error('Merge no longer matches the approved task');
      }
      if (gitlab && !mrIid) throw new Error('A GitLab MR IID is required to confirm a merge');
      const mr = gitlab && mrIid ? await gitlab.getMergeRequestStatus(mrIid) : undefined;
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
      if (state.stage === 'Done') {
        // A durable merge confirmation can outlive a failed task-store update.
        if (mr && (mr.state !== 'merged' || mr.headSha !== state.passedQaSha || mr.targetBranch !== finalTarget)) {
          throw new Error('The GitLab MR no longer confirms the recorded merge');
        }
        if (gitlab) await gitlab.assertDependenciesMerged(planKey);
        await lease.fenced(confirm);
        await finalizeOrcaRun(repo, store, runId, planKey, 'completed');
        console.log(JSON.stringify(state));
        return state.exitCode;
      }
      const live = mr?.headSha ?? await (await deliveryRecipe(repo, config, saved.recipe)).actions.mergeHead(state.candidateSha, runId);
      const stage = mergeHeadGate(live, state.passedQaSha).status === 'passed' ? 'Done' : 'StaticGating';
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
          console.log(JSON.stringify({ ...state, merge_check: 'ready_to_merge', mr_state: mr.state,
            ...(wrongTarget ? { retargeted_to: finalTarget } : {}),
            message: 'Confirm the run again after the MR is merged in GitLab.' }));
          return 0;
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
      if (stage === 'Done') await finalizeOrcaRun(repo, store, runId, saved.recipe.planKey, 'completed');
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
        state.stage === 'PausedRedline' ? 'StaticGating' : state.stage === 'ReadyForTest' ? 'Testing' : state.stage);
    if (!isPauseSource(resumeStage) && resumeStage !== 'ReadyForDev') {
      throw new Error('This stage requires operator review before resuming');
    }
    if (command === 'submit' && config.gitlab && saved.recipe.verificationOnly) {
      throw new Error('Verification-only run. Start a new QA request for a different candidate.');
    }
    if (command === 'submit' && !values.commit) throw new Error('Submit requires a new --commit SHA');
    if (command !== 'submit' && values.commit) throw new Error('Use submit to supply a new commit');
    if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev') {
      const manifest = await store.readArtifact(runId, 'delivery-input.json');
      if (saved.recipe.verificationOnly || (manifest && JSON.parse(manifest).task?.task_mode === 'test_only')) {
        throw new Error('Verification-only design changed. Start a new QA run with a candidate bound to the revised approval.');
      }
    }
    const recipe = { ...saved.recipe, candidateSha: values.commit, developer: state.developer ?? saved.recipe.developer };
    const { input, actions, settleOrca } = await deliveryRecipe(repo, config, recipe);
    if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev') {
      if (state.specRevision === input.approval.specRevision) throw new Error('A revised approved design is required');
      input.baseSha = input.approval.specRevision;
      recipe.baseSha = input.baseSha;
    }
    const next = await runDelivery({ ...input, runId, resumeStage: resumeStage as DeliveryInput['resumeStage'],
      configHash: config_hash, recipe }, actions);
    await publishDelivery(repo, config, recipe.planKey, next);
    await settleOrca(runId, next);
    console.log(JSON.stringify(next));
    return next.exitCode;
  };
  return backend instanceof GitLabTaskBackend ? backend.withDeliveryLease(saved.recipe, runId, true, resume) : resume();
}
