import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAgentAdapter } from '../adapters/index.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { assertAgentHost, loadConfig, readData, type AgentConfig } from '../config/loader.js';
import { runDesign } from '../engine/runner-design.js';
import { routeTest, loadEvidence } from '../engine/router.js';
import { runDelivery, type DeliveryActions, type DeliveryContext, type DeliveryInput } from '../engine/runner-delivery.js';
import { LocalExecutor } from '../executors/local.js';
import { git, headSha, resolveCommit } from '../integrations/git.js';
import { LocalTaskBackend, type DesignApproval, type TaskSpec } from '../integrations/task-backend.js';

export interface DeliveryRecipe {
  planKey: string; developProfile: string; testProfile: string; fixProfile?: string;
  baseSha: string; candidateSha?: string; developer?: DeliveryInput['developer'];
  mergeRef: string; selfCheckCommand: string; supplementCommands: string[];
}

export async function deliveryRecipe(repo: string, config: AgentConfig, recipe: DeliveryRecipe) {
  const approved = await new LocalTaskBackend(repo).assertReady(recipe.planKey);
  const qaProfile = config.profiles[recipe.testProfile];
  if (!qaProfile || !Object.hasOwn(config.profiles, recipe.testProfile)) throw new Error('Unknown QA profile');
  const target = config.execution_targets[qaProfile.execution_target]!;
  const environment = config.environment_targets[qaProfile.environment_target]!;
  if (target.kind !== 'local' || environment.kind !== 'isolated_test') {
    throw new Error('Sequential delivery requires a configured local executor and isolated_test environment');
  }
  if (!recipe.mergeRef.startsWith('refs/heads/')) throw new Error('A local merge-head reference is required');
  const executor = new LocalExecutor(target);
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
    const output = await createAgentAdapter(runtime.kind).run({
      runtime, model: profile.model, toolProfile, prompt, cwd: ctx.cwd, stage,
      worktreeRoot: ctx.cwd, outputPath: resolve(ctx.cwd, 'file-out.json'), timeoutMs: 90_000, signal: ctx.signal,
    });
    if (output.exitCode !== 0 || output.timedOut || output.aborted || !output.fileOut) throw new Error(`${stage} runtime failed`);
    return { body: JSON.parse(output.fileOut), identity };
  };
  const edit = async (ctx: DeliveryContext, stage: 'develop' | 'fix', profile: string, paths: readonly string[]) => {
    const { body, identity } = await invoke(ctx, profile, stage, {
      instructions: 'Modify only the allowed paths. Return a JSON object with completed:true. Do not commit or publish.',
      allowed_paths: paths,
    });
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
    fix: recipe.fixProfile ? (ctx, _kind, paths) => edit(ctx, 'fix', recipe.fixProfile!, paths) : undefined,
    check: (ctx, command, clientId) => executor.execute(connection(ctx, command, clientId)),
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
      const report = (evidence: object[]) => invoke(ctx, recipe.testProfile, 'test', {
        instructions: evidence.length ? 'Return result.schema.json outcome and reference provided receipts for verified AC.'
          : 'Return result.schema.json outcome or JSON {supplement_commands:[...]} selecting only configured IDs.',
        route, build_id: ctx.buildId, session_id: ctx.sessionId, evidence,
        producer: 'qa_supplement',
      });
      let reply = await report([]);
      if (Array.isArray(reply.body?.supplement_commands)) {
        const ids = reply.body.supplement_commands as unknown[];
        if (!ids.length || ids.some(id => typeof id !== 'string') || ids.length > 16) throw new Error('Invalid supplement request');
        const proofs = [];
        for (const id of [...new Set(ids as string[])]) proofs.push(await ctx.supplement(id, ctx.candidateSha));
        const evidence = await loadEvidence(ctx.evidenceRoot, proofs.map(proof => ({ level: 1, path: proof.evidence_ref })), route.evidenceLevel);
        reply = await report([...proofs, ...evidence]);
      }
      return { ...reply.body, ...reply.identity };
    },
    mergeHead: () => resolveCommit(repo, recipe.mergeRef),
  };
  const input: DeliveryInput = { ...recipe, repo, task: approved.task, approval: approved.approval,
    expectedBuildId: environment.expected_build_id };
  return { input, actions };
}

export async function runWorkflowCommand(mode: string, args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    project: { type: 'string' }, request: { type: 'string' }, approve: { type: 'boolean' },
    global: { type: 'string' }, override: { type: 'string' },
  } });
  if (!values.request) throw new Error('A local workflow --request file is required');
  const repo = resolve(values.project ?? '.');
  const request = await readData(values.request);
  if (mode === 'design') {
    const plan = request as { tasks: TaskSpec[]; approval?: DesignApproval };
    if (values.approve && !plan.approval) throw new Error('Approval requires a design path and SHA');
    const result = await runDesign(repo, { tasks: plan.tasks, approval: values.approve ? plan.approval : undefined });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  const { config } = await loadConfig({ projectRoot: repo, globalPath: values.global, overridePath: values.override });
  const { input, actions } = await deliveryRecipe(repo, config, request as DeliveryRecipe);
  const state = await runDelivery(input, actions);
  console.log(JSON.stringify(state, null, 2));
  return state.exitCode;
}
