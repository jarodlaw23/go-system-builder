#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAgentAdapter, probeRuntime } from '../adapters/index.js';
import { environmentSecrets, redactText, runProcess } from '../adapters/process-tree.js';
import { assertAgentHost, defaultGlobalConfig, exampleAgentsPath, loadConfig, readData, type AgentConfig } from '../config/loader.js';
import { type ContractName, validateContract } from '../contracts/validator.js';
import { buildPrompt } from '../engine/prompt-builder.js';
import { FileStateStore, transcriptSink } from '../engine/store.js';
import type { ExecutionAdapter, ExecutionTarget } from '../executors/interface.js';
import { LocalExecutor } from '../executors/local.js';
import { MockExecutionAdapter } from '../executors/mock.js';
import { GitLabCIExecutor } from '../executors/gitlab-ci.js';
import { SSHExecutor } from '../executors/ssh.js';
import { GitLabClient, type GitLabConfig } from '../integrations/gitlab.js';
import type { FileOutResult, RuntimeSpec, WorkflowTask } from '../types/index.js';
import { initProject, setupGlobal, syncOrcaBotSoul } from './init.js';
import { formatLegacyDoctorWarning, inspectLegacy, migrateCli } from './migrate.js';
import { remoteCheck, runWorkflowCommand } from './workflows.js';
import { gitlabCli } from './gitlab.js';
import { lifecycle } from './lifecycle.js';
import { ops } from './ops.js';

const usage = `agent-workflow doctor [--project DIR] [--global FILE] [--override FILE] [--check-remote]
agent-workflow validate CONTRACT FILE
agent-workflow setup [--force] [--path FILE] [--dev RUNTIME:MODEL] [--qa RUNTIME:MODEL] [--auto-fix] [--orca-bot NAME [--project DIR]]
agent-workflow init DIR [--dry-run] [--minimal]
agent-workflow sync DIR [--dry-run]
agent-workflow migrate --cleanup-legacy [--project DIR] [--dry-run | --apply] [--purge-evidence] [--keep-skill NAME]
agent-workflow gitlab bootstrap|next|branches|close [--project DIR] [--run [--drain]]
agent-workflow approve [--request FILE] | --merge --run ID [--close]
agent-workflow submit --run ID --commit SHA
agent-workflow dispatch --once [--plan-key KEY | --recipe FILE] [--notes FILE] [--project DIR]
agent-workflow run test --request FILE [--plan-key KEY | --recipe FILE]
agent-workflow status|resume|pause|cancel --run ID
agent-workflow runs [--project DIR] [--limit N] [--json]
agent-workflow logs --run ID [-f|--follow] [--raw]
agent-workflow steer --run ID (--message TEXT | --file PATH)
agent-workflow run design|delivery [--request FILE | --plan-key KEY] [--project DIR]
agent-workflow run --task FILE [--project DIR] [--global FILE] [--override FILE] [--profile NAME]
                   [--commit SHA] [--request-id ID] [--timeout-ms N] [--fixture FILE | --check ID]`;

const configOptions = {
  project: { type: 'string' },
  global: { type: 'string' },
  override: { type: 'string' },
} as const;

function selectExecutor(target: ExecutionTarget): ExecutionAdapter {
  switch (target.kind) {
    case 'local': return new LocalExecutor(target);
    case 'mock': return new MockExecutionAdapter();
    case 'ssh': return new SSHExecutor(target);
    case 'gitlab-ci': return new GitLabCIExecutor(target);
  }
}

async function probeGitLabTarget(label: string, cfg: GitLabConfig, endpoint: 'issues' | 'pipelines'): Promise<{ ok: boolean; line: string }> {
  const isLoopback = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/.test(cfg.api_base_url);
  const hasToken = Boolean(process.env[cfg.token_env]);
  if (!hasToken && !isLoopback) return { ok: false, line: `  - ${label}: FAIL (env ${cfg.token_env} is not set)` };
  try {
    await new GitLabClient(cfg).request<unknown[]>(`${endpoint}?per_page=1`, { signal: AbortSignal.timeout(10_000) });
    return { ok: true, line: `  - ${label}: OK (${hasToken ? `env ${cfg.token_env} set` : 'loopback'}; ${endpoint} API reachable)` };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const msg = redactText(raw, [...environmentSecrets(), process.env[cfg.token_env] ?? '']);
    return { ok: false, line: `  - ${label}: FAIL (${msg})` };
  }
}

async function probeRemoteTargets(config: AgentConfig, cwd: string): Promise<{ ok: boolean; lines: string[] }> {
  const tasks: Promise<{ ok: boolean; line: string }>[] = [];
  if (config.gitlab) {
    tasks.push(probeGitLabTarget(`gitlab (${config.gitlab.api_base_url} · project ${config.gitlab.project_id})`, config.gitlab, 'issues'));
  }
  for (const [name, target] of Object.entries(config.execution_targets)) {
    if (target.kind === 'ssh') {
      const label = `ssh[${name}] (${target.destination}${target.port ? `:${target.port}` : ''})`;
      tasks.push(new SSHExecutor(target).probe(cwd, 10_000).then(res => ({ ok: res.ok, line: `  - ${label}: ${res.ok ? 'OK' : 'FAIL'} (${res.detail})` })));
    } else if (target.kind === 'gitlab-ci') {
      tasks.push(probeGitLabTarget(`gitlab-ci[${name}] (${target.api_base_url} · project ${target.project_id})`, target, 'pipelines'));
    }
  }
  if (!tasks.length) return { ok: true, lines: ['Remote check: no GitLab or SSH targets configured.'] };
  const results = await Promise.all(tasks);
  return { ok: results.every(r => r.ok), lines: ['Remote check:', ...results.map(r => r.line)] };
}

async function doctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { ...configOptions, 'check-remote': { type: 'boolean' } } });
  const cwd = resolve(values.project ?? '.');
  let runtimes: Record<string, RuntimeSpec>, keepSkills: string[] | undefined, loadedConfig: AgentConfig | undefined;
  if (values.project || values.global || values.override || values['check-remote']) {
    try {
      ({ config: loadedConfig } = await loadConfig({ projectRoot: cwd, globalPath: values.global, overridePath: values.override }));
      runtimes = loadedConfig.runtimes;
      keepSkills = loadedConfig.keep_skills;
    } catch (error) {
      const hasGlobal = await lstat(defaultGlobalConfig().path).then(() => true, () => false);
      const hasAgents = await lstat(join(cwd, '.workflow/agents.yaml')).then(() => true, () => false);
      if (values['check-remote'] || values.global || values.override || hasGlobal || hasAgents ||
          !(error instanceof Error) || !error.message.startsWith('Invalid agent-config:')) {
        throw error;
      }
      ({ runtimes } = await readData(exampleAgentsPath) as { runtimes: Record<string, RuntimeSpec> });
    }
  } else {
    // The shipped sample provides a probe list without consulting project credentials.
    ({ runtimes } = await readData(exampleAgentsPath) as { runtimes: Record<string, RuntimeSpec> });
  }
  console.log(`Node ${process.version} (${process.platform}/${process.arch})`);
  const checks = await Promise.all(Object.entries(runtimes).map(async ([name, runtime]) => ({
    name, runtime, result: await probeRuntime(runtime, cwd),
  })));
  for (const { name, runtime, result } of checks) {
    const label = runtime.kind === 'mock' ? 'fixture' : result.available ? 'help/version OK' : 'unavailable';
    console.log(`${name}: ${label} (${result.detail})`);
  }
  console.log('Help/version checks do not verify sign-in, model access, or File-Out.');
  if (values.project) {
    const legacy = await inspectLegacy(cwd, { keepSkills });
    for (const line of formatLegacyDoctorWarning(legacy, values.project)) console.log(line);
  }
  if (values['check-remote'] && loadedConfig) {
    const remote = await probeRemoteTargets(loadedConfig, cwd);
    for (const line of remote.lines) console.log(line);
    if (!remote.ok) return 1;
  }
  return 0;
}

async function run(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: {
    ...configOptions,
    task: { type: 'string' },
    profile: { type: 'string' },
    commit: { type: 'string' },
    'request-id': { type: 'string' },
    'timeout-ms': { type: 'string' },
    fixture: { type: 'string' },
    check: { type: 'string' },
  } });
  if (!values.task) throw new Error('run requires --task FILE');
  if (values.fixture && values.check) throw new Error('--fixture and --check are mutually exclusive');
  const cwd = await realpath(resolve(values.project ?? '.'));
  const task = await readData(values.task);
  validateContract('task', task);
  const { config, config_hash } = await loadConfig({
    projectRoot: cwd, globalPath: values.global, overridePath: values.override,
  });
  const profileName = values.profile ?? config.default_profile;
  const profile = Object.hasOwn(config.profiles, profileName) ? config.profiles[profileName] : undefined;
  if (!profile) throw new Error(`Unknown profile: ${profileName}`);
  const runtime = config.runtimes[profile.runtime]!;
  const host = config.agent_hosts[profile.agent_host]!;
  const tools = config.tool_profiles[profile.tool_profile]!;
  const target = config.execution_targets[profile.execution_target]!;
  const environment = config.environment_targets[profile.environment_target]!;
  if (values.check && environment.kind !== 'isolated_test') {
    throw new Error('V0.1 execution requires an isolated_test environment target');
  }
  const timeoutMs = Number(values['timeout-ms'] ?? 60_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 900_000) {
    throw new Error('--timeout-ms must be between 1 and 900000');
  }
  const requestId = values['request-id'] ?? randomUUID();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(requestId)) throw new Error('Invalid request ID');

  const git = await runProcess({
    binary: 'git', args: ['rev-parse', '--verify', 'HEAD'], cwd, timeoutMs: Math.min(timeoutMs, 5_000),
  });
  const checkedOut = git.stdout.trim();
  if (git.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(checkedOut)) {
    throw new Error('run requires a checkout with a 40-character HEAD SHA');
  }
  const candidateSha = values.commit ?? checkedOut;
  if (candidateSha !== checkedOut) throw new Error('Candidate SHA does not match checkout HEAD');

  const runId = randomUUID();
  const store = new FileStateStore(cwd);
  const runDir = join(cwd, '.agent-runtime', 'runs', runId);
  const outputPath = join(runDir, 'file-out.json');
  const identity = {
    request_id: requestId, candidate_sha: candidateSha, profile: profileName, config_hash,
    actual_runtime: runtime.kind, actual_model: profile.model, actual_host: hostname(),
  };
  let sessionId: string | undefined;
  const mark = async (status: string) => {
    await store.writeState(runId, { ...identity, status, sessionId });
    await store.appendEvent(runId, { ...identity, status, time: new Date().toISOString() });
  };
  if (values.fixture && runtime.kind !== 'mock') throw new Error('--fixture is reserved for the mock runtime');
  if (runtime.kind === 'mock' && !values.fixture && !values.check) {
    throw new Error('The mock runtime needs an explicit --fixture FILE');
  }
  const prompt = values.check ? undefined : buildPrompt({
    task: task as WorkflowTask, outputPath, requestId, candidateSha, configHash: config_hash,
    runtime: runtime.kind, model: profile.model, host: identity.actual_host,
    allowedTools: tools.allowed_tools, expectedBuildId: environment.expected_build_id,
  });
  await mark('running');
  try {
    if (values.check) {
      const executor = selectExecutor(target);
      const request = { projectRoot: cwd, commandId: values.check, candidateSha, clientRequestId: requestId, timeoutMs };
      const result = executor instanceof SSHExecutor || executor instanceof GitLabCIExecutor
        ? await remoteCheck(cwd, runId, executor, request, { ...request, stage: 'SelfChecking' })
        : await executor.execute(request);
      await mark(result.exitCode === 0 ? 'completed' : 'failed');
      console.log(JSON.stringify({ run_id: runId, ...result }));
      return result.exitCode === 0 ? 0 : 1;
    }

    assertAgentHost(host);
    const adapter = createAgentAdapter(runtime.kind);
    const transcript = transcriptSink(store, runId);
    const result = await adapter.run({
      runtime, model: profile.model, toolProfile: tools, prompt: prompt!, cwd, outputPath, timeoutMs,
      mockFileOut: values.fixture ? await readFile(values.fixture, 'utf8') : undefined,
      onTranscript: entry => transcript.emit({ ...entry, runtime: runtime.kind, model: profile.model }),
    }).finally(transcript.flush);
    sessionId = result.sessionId;
    if (result.exitCode !== 0 || !result.fileOut) {
      const detail = result.timedOut ? 'timed out' : result.stderr.trim() || result.stdout.trim() || 'no File-Out result';
      throw new Error(`${runtime.kind} exit ${result.exitCode ?? 'unavailable'}: ${detail}`);
    }
    if (redactText(result.fileOut, environmentSecrets()) !== result.fileOut) {
      throw new Error('File-Out contains potentially sensitive data');
    }
    let output: unknown;
    try {
      output = JSON.parse(result.fileOut);
    } catch {
      throw new Error('File-Out is not valid JSON');
    }
    validateContract('result', output);
    const parsed = output as FileOutResult;
    if (parsed.request_id !== requestId || parsed.tested_commit !== candidateSha ||
        parsed.actual_runtime !== runtime.kind || parsed.actual_model !== profile.model ||
        parsed.actual_host !== identity.actual_host) {
      throw new Error('File-Out does not match the request identity');
    }
    if (parsed.status === 'passed') {
      throw new Error('V0.1 single inference cannot authorize an acceptance pass');
    }
    await writeFile(outputPath, JSON.stringify(output, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await mark('completed');
    console.log(JSON.stringify({ run_id: runId, file_out: outputPath, status: parsed.status }));
    return 0;
  } catch (error) {
    await mark('failed');
    throw error;
  }
}

async function main([command, ...argv]: string[]): Promise<number> {
  if (!command || command === '--help') {
    console.log(usage);
    return 0;
  }
  if (['runs', 'logs', 'steer'].includes(command)) return ops(command, argv);
  if (command === 'gitlab') return gitlabCli(argv);
  if (['approve', 'submit', 'dispatch', 'status', 'resume', 'pause', 'cancel'].includes(command)) {
    return lifecycle(command, argv);
  }
  if (command === 'run' && argv[0] === 'test') return lifecycle('test', argv.slice(1));
  if (command === 'doctor') return doctor(argv);
  if (command === 'migrate') return migrateCli(argv);
  if (command === 'run' && (argv[0] === 'design' || argv[0] === 'delivery')) {
    return runWorkflowCommand(argv[0], argv.slice(1));
  }
  if (command === 'run') return run(argv);
  if (command === 'validate') {
    if (argv.length !== 2) throw new Error('validate requires CONTRACT FILE');
    validateContract(argv[0] as ContractName, await readData(argv[1]!));
    console.log(`Valid ${argv[0]}`);
    return 0;
  }
  if (command === 'setup') {
    const { values } = parseArgs({ args: argv, options: {
      force: { type: 'boolean' }, path: { type: 'string' }, 'orca-bot': { type: 'string' }, project: { type: 'string' },
      dev: { type: 'string' }, qa: { type: 'string' }, 'auto-fix': { type: 'boolean' },
    } });
    const bot = values['orca-bot'];
    if (values.project !== undefined && bot === undefined) throw new Error('--project requires --orca-bot');
    if (bot === undefined || values.force !== undefined || values.path !== undefined ||
        values.dev !== undefined || values.qa !== undefined || values['auto-fix'] !== undefined) {
      const created = await setupGlobal(values.path, values.force, {
        dev: values.dev, qa: values.qa, autoFix: values['auto-fix'] === true,
      });
      console.log(`Created ${created}\nNext: agent-workflow init <dir> --minimal`);
    }
    if (bot !== undefined) {
      const res = await syncOrcaBotSoul(bot, { project: values.project });
      console.log(`${res.action} ${res.path}`);
    }
    return 0;
  }
  if (command === 'init' || command === 'sync') {
    const { positionals, values } = parseArgs({
      args: argv, allowPositionals: true, options: {
        'dry-run': { type: 'boolean' }, ...(command === 'init' ? { minimal: { type: 'boolean' } as const } : {}),
      },
    });
    if (positionals.length !== 1) throw new Error(`${command} requires one directory`);
    const actions = await initProject(positionals[0]!, {
      mode: command, dryRun: values['dry-run'] === true, minimal: values.minimal === true,
    });
    for (const action of actions) console.log(`${action.action} ${action.path}`);
    if (command === 'init' && await lstat(resolve(positionals[0]!)).then(s => s.isDirectory(), () => false)) {
      const legacy = await inspectLegacy(positionals[0]!);
      if (legacy.hasLegacy) {
        console.log(`Warning: detected legacy loop-harness remnants. Run: agent-workflow migrate --cleanup-legacy --project ${positionals[0]} --dry-run (review before --apply).`);
      }
    }
    return 0;
  }
  throw new Error(`Unknown command ${command}. Use --help.`);
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(redactText(error instanceof Error ? error.message : String(error), environmentSecrets()));
  process.exitCode = 1;
});
