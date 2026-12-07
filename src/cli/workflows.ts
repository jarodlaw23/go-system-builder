import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAgentAdapter } from '../adapters/index.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { assertAgentHost, loadConfig, loadTaskBackendConfig, readData, type AgentConfig } from '../config/loader.js';
import { runDesign } from '../engine/runner-design.js';
import { routeTest, loadEvidence, type EvidenceRef } from '../engine/router.js';
import { deliveryClientId, runDelivery, type DeliveryActions, type DeliveryContext, type DeliveryInput, type DeliveryState } from '../engine/runner-delivery.js';
import { cancelRemoteIntent, runRemoteIntent, type RemoteIntentRequest, type RemoteIntentTransport } from '../engine/dispatcher.js';
import { withLease } from '../engine/lease.js';
import { FileStateStore, transcriptSink } from '../engine/store.js';
import { GitLabCIExecutor } from '../executors/gitlab-ci.js';
import type { ExecutionRequest, RemoteStatus } from '../executors/interface.js';
import { GitLabTaskBackend } from '../integrations/gitlab.js';
import { SSHExecutor } from '../executors/ssh.js';
import { LocalExecutor } from '../executors/local.js';
import { git, headSha, resolveCommit } from '../integrations/git.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec } from '../integrations/task-backend.js';

export interface DeliveryRecipe {
  planKey: string; developProfile: string; testProfile: string; fixProfile?: string;
  baseSha: string; candidateSha?: string; developer?: DeliveryInput['developer'];
  mergeRef?: string; mrIid?: number; selfCheckCommand: string; supplementCommands: string[]; fixedCheckCommands?: string[];
  allowedFiles?: string[];
}

export const taskBackend = (repo: string, config: Pick<AgentConfig, 'gitlab'>) => config.gitlab
  ? new GitLabTaskBackend(repo, config.gitlab) : new LocalTaskBackend(repo);

export async function remoteCheck(repo: string, runId: string, executor: SSHExecutor | GitLabCIExecutor,
  input: ExecutionRequest, intentRequest: RemoteIntentRequest, fence?: DeliveryContext['lease']) {
  const signal = AbortSignal.any([AbortSignal.timeout(input.timeoutMs), ...(input.signal ? [input.signal] : [])]);
  const request = { ...input, signal };
  const observe = (status: RemoteStatus) => executor instanceof GitLabCIExecutor &&
    (status.state === 'running' || status.state === 'completed')
    ? { ...status, jobId: status.pipelineId,
      evidenceRef: status.state === 'completed' && status.jobId ? `job-${status.jobId}` : undefined }
    : status;
  const transport: RemoteIntentTransport = {
    async launch() {
      if (executor instanceof GitLabCIExecutor) return observe(await executor.start(request));
      const result = await executor.execute(request);
      return { candidateSha: result.candidateSha, clientRequestId: result.clientRequestId,
        ...(result.transportUncertain || result.exitCode === null ? { state: 'unknown' as const }
          : { state: 'completed' as const, exitCode: result.exitCode, buildId: result.buildId }) };
    },
    async query(_, id) {
      const status = await executor.query(request, id);
      // A lost GitLab POST can become visible after the list request returns.
      if (executor instanceof GitLabCIExecutor && status.state === 'not_found') return { ...status, state: 'unknown' };
      return observe(status);
    },
  };
  let intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  while (intent.status === 'running' && !signal.aborted) {
    await delay(500, undefined, { signal }).catch(() => undefined);
    if (!signal.aborted) intent = await runRemoteIntent(repo, runId, intentRequest, transport, fence);
  }
  return { candidateSha: intent.candidateSha, clientRequestId: intent.clientRequestId,
    exitCode: intent.exitCode ?? null, jobId: intent.evidenceRef?.slice(4), buildId: intent.buildId,
    signal: null, timedOut: signal.aborted && !input.signal?.aborted,
    aborted: input.signal?.aborted ?? false, stderr: intent.reason ?? '', stdout: JSON.stringify(intent),
    truncated: false, stdoutTruncated: false, transportUncertain: intent.status === 'completed' ? undefined : true as const };
}

export async function publishDelivery(repo: string, config: Pick<AgentConfig, 'gitlab'>, planKey: string, state: DeliveryState,
  lease?: DeliveryContext['lease']): Promise<void> {
  if (!config.gitlab) return;
  if (!lease) return withLease(repo, state.runId, held => publishDelivery(repo, config, planKey, state, held));
  const store = new FileStateStore(repo);
  const current = await store.readState<DeliveryState>(state.runId);
  if (current?.stage !== state.stage || current.candidateSha !== state.candidateSha ||
      current.history.length !== state.history.length) return;
  const backend = new GitLabTaskBackend(repo, config.gitlab);
  const item = await backend.get(planKey);
  if (!item || item.stage === 'stage:done') return;
  const saved = JSON.parse(await store.readArtifact(state.runId, 'result.json') ?? 'null');
  const report = saved?.tested_commit === state.candidateSha && (!state.requestId || saved.request_id === state.requestId) ? saved : undefined;
  const failed = state.paused_from_stage === 'Testing' && report?.status === 'failed';
  const kind = (failed ? report.failure_kind : state.qa) ?? 'blocked';
  const stage = state.stage === 'AwaitingMerge' ? 'stage:ready-merge'
    : ['stale', 'product_defect', 'test_defect'].includes(kind) ? 'stage:rework' : 'stage:blocked';
  const summary = backend.redact(typeof report?.summary === 'string' ? report.summary : state.reason ?? '').slice(0, 1024);
  const line = (value: unknown) => typeof value === 'string' ? backend.redact(value).replace(/[\r\n]+/g, ' ').slice(0, 128) : '';
  const identity = report?.actual_runtime && report?.actual_model
    ? `QA runtime/model: ${line(report.actual_runtime)} / ${line(report.actual_model)}` : '';
  const acceptance = Array.isArray(report?.acceptance) ? report.acceptance.slice(0, 64)
    .map((entry: { acceptance_id?: unknown; status?: unknown; producer?: unknown } | null) =>
      `${line(entry?.acceptance_id)}: ${line(entry?.status)} (${line(entry?.producer)})`).join('\n').slice(0, 2048) : '';
  const body = state.stage === 'PausedDesign' ? await store.readArtifact(state.runId, 'design-conflict.md')
    : [`QA ${kind} · ${state.candidateSha} · ${state.stage}`, identity, acceptance, summary].filter(Boolean).join('\n');
  await lease.fenced(async () => {
    await backend.setStage(item.id, stage);
    if (body) await backend.postReply(item.id, kind, body);
  });
}

export async function deliveryRecipe(repo: string, config: AgentConfig, recipe: DeliveryRecipe) {
  const backend = taskBackend(repo, config);
  const qaProfile = config.profiles[recipe.testProfile];
  if (!qaProfile || !Object.hasOwn(config.profiles, recipe.testProfile)) throw new Error('Unknown QA profile');
  if (qaProfile.persist_session) throw new Error('Independent QA cannot enable persist_session');
  if (backend instanceof GitLabTaskBackend) {
    if (!Number.isSafeInteger(recipe.mrIid) || recipe.mrIid! < 1) throw new Error('A GitLab MR IID is required');
  } else if (recipe.mergeRef !== undefined &&
      (typeof recipe.mergeRef !== 'string' || !recipe.mergeRef.startsWith('refs/heads/'))) {
    throw new Error('A local mergeRef must start with refs/heads/');
  }
  const approved = await backend.assertReady(recipe.planKey);
  const target = config.execution_targets[qaProfile.execution_target]!;
  const environment = config.environment_targets[qaProfile.environment_target]!;
  if (target.kind === 'mock' || environment.kind !== 'isolated_test') {
    throw new Error('Delivery requires a Local/SSH/GitLab CI executor and isolated_test environment');
  }
  const executor = target.kind === 'local' ? new LocalExecutor(target)
    : target.kind === 'ssh' ? new SSHExecutor(target) : new GitLabCIExecutor(target);
  const lifecycle = new LocalExecutor({ kind: 'local', commands: Object.fromEntries(
    (['prepare', 'verify_identity', 'reset_data', 'teardown'] as const).map(stage => [
      stage, { binary_path: environment[stage].command, args: environment[stage].args },
    ])) });
  const connection = (ctx: DeliveryContext, commandId: string, clientRequestId: string) => ({
    projectRoot: ctx.cwd, commandId, candidateSha: ctx.candidateSha, clientRequestId, timeoutMs: 90_000, signal: ctx.signal,
  });
  const invoke = async (ctx: DeliveryContext, profileName: string, stage: 'develop' | 'fix' | 'test', directives: object) => {
    const profile = Object.hasOwn(config.profiles, profileName) && config.profiles[profileName];
    if (!profile) throw new Error('Unknown stage profile');
    if (stage === 'test' && profile.persist_session) throw new Error('Independent QA cannot enable persist_session');
    assertAgentHost(config.agent_hosts[profile.agent_host]!);
    const runtime = config.runtimes[profile.runtime]!;
    const toolProfile = config.tool_profiles[profile.tool_profile]!;
    if (stage === 'test' && toolProfile.allowed_tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
      throw new Error('Independent QA tool profile must be read-only');
    }
    const identity = { actual_runtime: runtime.kind, actual_model: profile.model, actual_host: hostname() };
    const prompt = JSON.stringify({
      stage, task: ctx.task, approval: ctx.approval, request_id: ctx.requestId,
      candidate_sha: ctx.candidateSha, identity, directives,
    });
    if (Buffer.byteLength(prompt) > 65_536 || redactText(prompt, environmentSecrets()) !== prompt) {
      throw new Error('Stage envelope contains sensitive data or exceeds its size limit');
    }
    const transcript = transcriptSink(new FileStateStore(repo), ctx.runId);
    const output = await createAgentAdapter(runtime.kind).run({
      runtime, model: profile.model, toolProfile, prompt, cwd: ctx.cwd, stage,
      persistSession: profile.persist_session,
      onTranscript: entry => transcript.emit({ ...entry, runtime: runtime.kind, model: profile.model }),
      worktreeRoot: ctx.cwd, outputPath: resolve(ctx.cwd, 'file-out.json'), timeoutMs: 90_000, signal: ctx.signal,
    }).finally(transcript.flush);
    if (profile.persist_session && output.sessionId) await ctx.recordSession?.(runtime.kind, output.sessionId);
    if (output.exitCode !== 0 || output.timedOut || output.aborted || !output.fileOut) throw new Error(`${stage} runtime failed`);
    const trimmed = output.fileOut.trim();
    let body;
    try { body = JSON.parse(trimmed); }
    catch {
      const blocks = [...trimmed.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gu)];
      const block = blocks[0]!;
      // Reject other Markdown fence markers outside the JSON block, including other language tags.
      const otherFence = /^ {0,3}(?:`{3,}[^`\r\n]*|~{3,}[^\r\n]*)\r?$/mu;
      if (blocks.length !== 1 || otherFence.test(trimmed.slice(0, block.index)) ||
          otherFence.test(trimmed.slice(block.index + block[0].length))) {
        throw new Error(`${stage} File-Out requires valid JSON or exactly one JSON code fence`);
      }
      body = JSON.parse(block[1]!);
    }
    return { body, identity };
  };
  const edit = async (ctx: DeliveryContext, stage: 'develop' | 'fix', profile: string, paths: readonly string[]) => {
    const { body, identity } = await invoke(ctx, profile, stage, {
      instructions: 'Modify only the allowed paths. Return a JSON object with completed:true. Do not commit or publish.',
      allowed_paths: paths, human_interventions: ctx.humanInterventions, worktree_wip_summary: ctx.worktreeWipSummary,
    });
    ctx.signal?.throwIfAborted();
    if (body?.completed !== true) throw new Error('No completed edit receipt');
    if (await headSha(ctx.cwd) !== ctx.candidateSha) throw new Error('Only the workflow may commit in this worktree');
    if (await git(ctx.cwd, ['status', '--porcelain', '-z'])) {
      await git(ctx.cwd, ['add', '--all']);
      await git(ctx.cwd, ['-c', 'user.name=Agent Workflow', '-c', 'user.email=workflow@local.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-m', `workflow: ${ctx.task.plan_key}`]);
    }
    return identity;
  };
  const actions: DeliveryActions = {
    develop: ctx => edit(ctx, 'develop', recipe.developProfile, ctx.task.write_paths),
    fix: config.auto_fix !== false && recipe.fixProfile ? (ctx, _kind, paths) => edit(ctx, 'fix', recipe.fixProfile!, paths) : undefined,
    async check(ctx, command, clientId) {
      const request = connection(ctx, command, clientId);
      if (executor instanceof LocalExecutor) return executor.execute(request);
      const stage = ctx.stage === 'ReadyForTest' ? 'Testing' : ctx.stage;
      if (stage !== 'SelfChecking' && stage !== 'Testing') throw new Error('Unexpected remote stage');
      return remoteCheck(repo, ctx.runId, executor, request, {
        candidateSha: ctx.candidateSha, commandId: ctx.stage === 'ReadyForTest' ? clientId : command,
        clientRequestId: clientId, stage, resumePaused: true,
      }, ctx.lease);
    },
    async cancelRemote(state) {
      if (executor instanceof LocalExecutor || !state.requestId) return;
      const entries: [RemoteIntentRequest['stage'] | 'ReadyForTest', readonly string[]][] = [
        ['SelfChecking', [recipe.selfCheckCommand]], ['Testing', recipe.supplementCommands],
        ['ReadyForTest', recipe.fixedCheckCommands ?? []],
      ];
      for (const [stage, commands] of entries) {
        await Promise.all(commands.map(command => {
          const clientRequestId = deliveryClientId(state.requestId!, stage, command);
          return cancelRemoteIntent(repo, state.runId, {
            candidateSha: state.candidateSha, commandId: stage === 'ReadyForTest' ? clientRequestId : command,
            stage: stage === 'ReadyForTest' ? 'Testing' : stage, clientRequestId,
          }, { cancel: (identity, jobId) => executor.cancel({ ...identity, commandId: command, projectRoot: repo, timeoutMs: 5000 }, jobId) });
        }));
      }
    },
    async prepareEnvironment(ctx) {
      for (const stage of ['prepare', 'reset_data']) {
        if ((await lifecycle.execute(connection(ctx, stage, ctx.requestId))).exitCode !== 0) {
          throw new Error(`Environment ${stage} failed`);
        }
      }
    },
    async teardownEnvironment(ctx) {
      if ((await lifecycle.execute(connection({ ...ctx, signal: undefined }, 'teardown', ctx.requestId))).exitCode !== 0) {
        throw new Error('Environment teardown failed');
      }
    },
    async inspectEnvironment(ctx) {
      const receipt = await lifecycle.execute(connection(ctx, 'verify_identity', ctx.requestId));
      if (receipt.exitCode !== 0 || receipt.timedOut || receipt.aborted) throw new Error('Environment identity command failed');
      const { candidate_sha, build_id } = JSON.parse(receipt.stdout);
      return { candidateSha: candidate_sha, buildId: build_id };
    },
    async test(ctx) {
      const route = routeTest({ risks: ctx.task.risks, supplementCommandIds: recipe.supplementCommands,
        requiredAcceptanceIds: ctx.task.acceptance?.filter(ac => ac.required).map(ac => ac.id) ?? [] });
      const report = async (proofs: readonly { evidence_ref: string }[], allowSupplement: boolean) => {
        const refs: EvidenceRef[] = proofs.map(proof => ({ level: 1, path: proof.evidence_ref }));
        const scratch: string[] = [];
        const maxLevel = route.evidenceLevel === 2 ? 2 : 3;
        const evidence = await (async () => {
          if (target.kind === 'gitlab-ci' && executor instanceof GitLabCIExecutor && target.artifact_paths.length) {
            const store = new FileStateStore(repo);
            const jobs = new Set((await Promise.all(proofs.map(async proof =>
              JSON.parse(await store.readArtifact(ctx.runId, proof.evidence_ref) ?? 'null')?.jobId)))
              .filter((id): id is string => typeof id === 'string' && /^[1-9][0-9]*$/.test(id)));
            for (const job of jobs) {
              const dir = await mkdtemp(resolve(ctx.evidenceRoot, '.ci-evidence-'));
              scratch.push(dir);
              const selected = target.artifact_paths.filter(ref => ref.level <= maxLevel).slice(0, 64 - refs.length);
              for (const ref of await executor.downloadArtifacts(job, dir, maxLevel, selected, ctx.signal)) {
                refs.push({ ...ref, path: `${basename(dir)}/${ref.path}` });
              }
              if (refs.length >= 64) break;
            }
          }
          return loadEvidence(ctx.evidenceRoot, refs, route.evidenceLevel);
        })().finally(() => Promise.all(scratch.map(path => rm(path, { recursive: true, force: true }))));
        return invoke(ctx, recipe.testProfile, 'test', {
          instructions: 'Review only the supplied evidence receipts. Do not look up files or include a preamble. ' +
            'Reply with a single raw JSON object matching result.schema.json. Replace placeholders with real values. ' +
            'For each passing AC copy producer and evidence_ref verbatim from its receipt. Omit failure_kind on a pass. ' +
            'Use JSON booleans for executed. For an unexecuted AC use skipped or not_run and a null evidence_ref.' +
            (allowSupplement && route.supplementCommandIds.length
              ? ' If more evidence is needed, return only {"supplement_commands":[...]} with configured IDs.' : ''),
          required_result_shape: {
            request_id: ctx.requestId, tested_commit: ctx.candidateSha, build_id: ctx.buildId,
            status: '<passed | failed | blocked | inconclusive>',
            failure_kind: '<failed: product_defect | test_defect | design_defect; ' +
              'blocked: blocked | environment | permissions | quota | version_mismatch; ' +
              'inconclusive: inconclusive | insufficient_evidence; omit when passed>',
            summary: '<brief evidence-based summary>',
            actual_runtime: '<identity.actual_runtime>', actual_model: '<identity.actual_model>', actual_host: '<identity.actual_host>',
            acceptance: [{
              acceptance_id: '<task acceptance ID>', executed: '<boolean>', status: '<passed | failed | skipped | not_run>',
              producer: '<dev_self_check | ci_fixed | qa_supplement; copy from receipt for a pass>',
              runner_host: '<actual host that ran the check>',
              actual_runtime: '<actual runtime>', actual_model: '<actual model>', evidence_ref: '<exact evidence_ref from receipt>',
            }],
          },
          route, build_id: ctx.buildId, session_id: ctx.sessionId, evidence: [...proofs, ...evidence],
        });
      };
      let reply = await report(ctx.fixedEvidence, true);
      if (Array.isArray(reply.body?.supplement_commands)) {
        const ids = reply.body.supplement_commands as unknown[];
        if (!ids.length || ids.some(id => typeof id !== 'string') || ids.length > 16) throw new Error('Invalid supplement request');
        const proofs = [];
        for (const id of [...new Set(ids as string[])]) proofs.push(await ctx.supplement(id, ctx.candidateSha));
        reply = await report([...ctx.fixedEvidence, ...proofs], false);
      }
      return { ...reply.body, ...reply.identity };
    },
    mergeHead: (_candidateSha, runId) => backend instanceof GitLabTaskBackend
      ? backend.getMergeRequestHeadSha(recipe.mrIid!) : resolveCommit(repo, recipe.mergeRef ?? `refs/agent-workflow/runs/${runId}`),
  };
  const input: DeliveryInput = { ...recipe, repo, backend, task: approved.task, approval: approved.approval,
    expectedBuildId: environment.expected_build_id };
  return { input, actions };
}

export async function readWorkflowInput(repo: string, path: string | undefined, flag: '--request' | '--recipe',
  mode: 'design' | 'delivery'): Promise<unknown> {
  if (path !== undefined) return readData(path);
  const paths = (mode === 'design' ? ['design.json'] : ['delivery.json', 'delivery-recipe.yaml'])
    .map(file => resolve(repo, '.workflow', file));
  for (const candidate of paths) {
    try { return await readData(candidate); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  throw new Error(`No workflow file found at ${paths.join(' or ')}. Use ${flag} FILE to specify a path.`);
}

export async function runWorkflowCommand(mode: string, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    project: { type: 'string' }, request: { type: 'string' }, approve: { type: 'boolean' },
    global: { type: 'string' }, override: { type: 'string' },
  } });
  if (values.request === '') throw new Error('A local workflow --request file is required');
  const repo = resolve(values.project ?? '.');
  const request = await readWorkflowInput(repo, values.request, '--request', mode === 'design' ? 'design' : 'delivery');
  if (mode === 'design') {
    const plan = request as { tasks: TaskSpec[]; approval?: DesignApproval };
    if (values.approve && !plan.approval) throw new Error('Approval requires a design path and SHA');
    const backend = values.approve ? taskBackend(repo,
      await loadTaskBackendConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override })) : undefined;
    const result = await runDesign(repo, { tasks: plan.tasks, approval: values.approve ? plan.approval : undefined }, backend);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const { config, config_hash } = await loadConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override });
  const state = await beginDelivery(repo, config, config_hash, request as DeliveryRecipe);
  console.log(JSON.stringify(state, null, 2));
  return state.exitCode;
}

export async function beginDelivery(repo: string, config: AgentConfig, configHash: string, recipe: DeliveryRecipe,
  execution: { runId?: string; requestId?: string; signal?: AbortSignal; recoverUnstarted?: boolean } = {}) {
  const { input, actions } = await deliveryRecipe(repo, config, recipe);
  const runId = execution.runId ?? randomUUID();
  const state = await runDelivery({ ...input, ...execution, runId, configHash, recipe }, actions);
  await publishDelivery(repo, config, recipe.planKey, state);
  return state;
}

export type SavedRecipe = { recipe: DeliveryRecipe; configHash: string };
export async function savedRecipe(repo: string, runId: string): Promise<SavedRecipe> {
  const body = await new FileStateStore(repo).readArtifact(runId, 'local-recipe.json');
  if (!body) throw new Error('This run has no persisted local delivery recipe');
  return JSON.parse(body) as SavedRecipe;
}
