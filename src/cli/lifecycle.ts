import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { loadConfig, readData } from '../config/loader.js';
import { consumeTestRequest, dispatchOnce, type Consume, type TestNote, type TestRequest } from '../engine/dispatcher.js';
import { requestLeaseCancellation, withLease } from '../engine/lease.js';
import { type DeliveryInput, type DeliveryState, runDelivery } from '../engine/runner-delivery.js';
import { isPauseSource, isTerminal, transition } from '../engine/state-machine.js';
import { FileStateStore } from '../engine/store.js';
import { git } from '../integrations/git.js';
import { LocalTaskBackend } from '../integrations/task-backend.js';
import { beginDelivery, deliveryRecipe, runWorkflowCommand, savedRecipe, type DeliveryRecipe } from './workflows.js';

export async function lifecycle(command: string, argv: string[]): Promise<number> {
  if (command === 'approve' && !argv.includes('--merge')) return runWorkflowCommand('design', [...argv, '--approve']);
  const { values } = parseArgs({ args: argv, options: {
    project: { type: 'string' }, run: { type: 'string' }, once: { type: 'boolean' },
    request: { type: 'string' }, notes: { type: 'string' }, recipe: { type: 'string' },
    commit: { type: 'string' }, to: { type: 'string' }, merge: { type: 'boolean' },
    global: { type: 'string' }, override: { type: 'string' },
  } });
  const repo = await realpath(resolve(values.project ?? '.'));
  const store = new FileStateStore(repo);
  const configured = () => loadConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override });
  if (command === 'dispatch' || command === 'test') {
    if (!values.recipe || (command === 'dispatch' && (!values.once || !values.notes)) ||
        (command === 'test' && !values.request)) throw new Error('Expected --recipe and --once --notes (or --request for run test)');
    const recipe = await readData(values.recipe) as DeliveryRecipe;
    if (!recipe.developer) throw new Error('TestRequest consumption requires the developer identity in its handoff recipe');
    const { config, config_hash } = await configured();
    const approved = await new LocalTaskBackend(repo).assertReady(recipe.planKey);
    const belongs = (record: TestRequest) => record?.spec_revision === approved.approval.specRevision &&
      (record.issue === approved.id || record.issue === recipe.planKey);
    const options = { repo, project: repo, dispatcherHost: config.dispatcher_host,
      allowedActors: config.allowed_trigger_users, allowedProfiles: [recipe.testProfile] };
    const consume: Consume = async (request, context) => {
      await beginDelivery(repo, config, config_hash, { ...recipe, candidateSha: request.candidate_sha },
        { requestId: request.request_id, runId: request.request_id, signal: context.signal });
    };
    if (command === 'test') {
      const request = await readData(values.request!) as TestRequest;
      if (!belongs(request)) throw new Error('TestRequest does not match the approved task and design revision');
      const result = await consumeTestRequest(options, request, userInfo().username, consume);
      console.log(JSON.stringify(result));
      return result.state === 'rejected' ? 1 : 0;
    }
    const notes = await readData(values.notes!) as TestNote[];
    if (!Array.isArray(notes)) throw new Error('Expected a local note list');
    // Invalid task bindings are refused before claiming their request IDs.
    const admitted = notes.filter(note => belongs(note.request));
    const outcomes = await dispatchOnce(options, admitted, consume);
    console.log(JSON.stringify([...outcomes, ...notes.filter(note => !belongs(note.request)).map(note => ({
      state: 'rejected', noteId: note.note_id,
    }))], null, 2));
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
  if (command === 'status') {
    console.log(JSON.stringify(await read(), null, 2));
    return 0;
  }
  if (command === 'cancel') {
    if (await requestLeaseCancellation(repo, runId)) {
      console.log('Cancellation requested');
      return 0;
    }
    await withLease(repo, runId, async lease => {
      const state = await read();
      if (isTerminal(state.stage)) throw new Error('The run is already terminal');
      const saved = await savedRecipe(repo, runId);
      const { config, config_hash } = await configured();
      if (config_hash !== saved.configHash) throw new Error('Run configuration changed before cancellation');
      const { actions } = await deliveryRecipe(repo, config, saved.recipe);
      const next = transition(state, 'Cancelled', { action: 'cancel' });
      next.exitCode = 1;
      await actions.cancelRemote?.(state);
      await lease.fenced(() => save(next, 'Cancelled', lease.fencing_token));
    });
    console.log('Cancelled');
    return 0;
  }

  const saved = await savedRecipe(repo, runId);
  const { config, config_hash } = await configured();
  if (saved.configHash !== config_hash) throw new Error('Run configuration changed');
  if (command === 'approve' && values.merge) {
    return withLease(repo, runId, async lease => {
      const state = await read();
      const backend = new LocalTaskBackend(repo);
      if (state.stage === 'Done') {
        // A durable merge confirmation can outlive a failed task-store update.
        const approved = await backend.get(saved.recipe.planKey);
        const manifest = await store.readArtifact(runId, 'delivery-input.json');
        if (!approved || !manifest || state.qa !== 'passed' || !state.passedQaSha ||
            state.candidateSha !== state.passedQaSha || state.history.at(-1) !== 'Done' ||
            state.specRevision !== approved.approval.specRevision ||
            !isDeepStrictEqual(JSON.parse(manifest).task, approved.task)) {
          throw new Error('Completed merge no longer matches the approved task');
        }
        await lease.fenced(() => backend.markDone(saved.recipe.planKey));
        console.log(JSON.stringify(state));
        return state.exitCode;
      }
      if (state.stage !== 'AwaitingMerge') throw new Error('An independent QA pass is required');
      const { actions } = await deliveryRecipe(repo, config, saved.recipe);
      const live = await actions.mergeHead(state.candidateSha);
      const stage = live === state.passedQaSha ? 'Done' : 'StaticGating';
      const next = transition(state, stage, { action: stage === 'Done' ? 'merge' : 'stale', mrHeadSha: live });
      next.exitCode = stage === 'Done' ? 0 : 1;
      await lease.fenced(async () => {
        if (stage === 'StaticGating') await git(repo, ['update-ref', `refs/agent-workflow/runs/${runId}`, next.candidateSha]);
        await save(next, stage, lease.fencing_token);
        if (stage === 'Done') await backend.markDone(saved.recipe.planKey);
      });
      console.log(JSON.stringify(next));
      return next.exitCode;
    });
  }
  const state = await read();
  const resumeStage = command === 'submit' ? 'StaticGating' : values.to ??
    (state.stage === 'Paused' ? state.paused_from_stage : state.stage === 'PausedDesign' ? 'ReadyForDev' :
      state.stage === 'PausedRedline' ? 'StaticGating' : state.stage === 'ReadyForTest' ? 'Testing' : state.stage);
  if (!isPauseSource(resumeStage) && resumeStage !== 'ReadyForDev') {
    throw new Error('This stage requires operator review before resuming');
  }
  if (command === 'submit' && !values.commit) throw new Error('Submit requires a new --commit SHA');
  if (command !== 'submit' && values.commit) throw new Error('Use submit to supply a new commit');
  const recipe = { ...saved.recipe, candidateSha: values.commit, developer: state.developer ?? saved.recipe.developer };
  const { input, actions } = await deliveryRecipe(repo, config, recipe);
  if (state.stage === 'PausedDesign' && resumeStage === 'ReadyForDev') {
    if (state.specRevision === input.approval.specRevision) throw new Error('A revised approved design is required');
    input.baseSha = input.approval.specRevision;
    recipe.baseSha = input.baseSha;
  }
  const next = await runDelivery({ ...input, runId, resumeStage: resumeStage as DeliveryInput['resumeStage'],
    configHash: config_hash, recipe }, actions);
  console.log(JSON.stringify(next));
  return next.exitCode;
}
