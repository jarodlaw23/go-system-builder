#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, statfs, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { probeQa } from './probe-qa.js';
import { createAgentAdapter, probeRuntime } from '../adapters/index.js';
import { optionError, runtimeAdvice } from '../adapters/options.js';
import { environmentSecrets, redactText, runProcess } from '../adapters/process-tree.js';
import { assertAgentHost, defaultGlobalConfig, exampleAgentsPath, inRepoProjectSource, loadConfig, loadMinFreeDiskMb, quotaAdvice, readData, type AgentConfig } from '../config/loader.js';
import { verifyExternalBinding, type ProjectSource } from '../config/registry.js';
import { type ContractName, validateContract } from '../contracts/validator.js';
import { buildPrompt } from '../engine/prompt-builder.js';
import { errorCode } from '../engine/lease.js';
import { formatDiagnostic } from '../engine/recipe-checks.js';
import { assertObservabilityOptions } from '../engine/run-observability.js';
import { FileStateStore, transcriptSink } from '../engine/store.js';
import type { ExecutionAdapter, ExecutionTarget } from '../executors/interface.js';
import { LocalExecutor } from '../executors/local.js';
import { MockExecutionAdapter } from '../executors/mock.js';
import { GitLabCIExecutor } from '../executors/gitlab-ci.js';
import { SSHExecutor } from '../executors/ssh.js';
import { GitLabClient, type GitLabConfig } from '../integrations/gitlab.js';
import { assertWorktreeCapability, hasGitMarker } from '../integrations/worktree.js';
import type { FileOutResult, RuntimeSpec, WorkflowTask } from '../types/index.js';
import { detectStackSuggestions, frameworkVersion, initProject, inspectProjectSources, setupGlobal, syncOrcaBotSoul } from './init.js';
import { formatLegacyDoctorWarning, inspectLegacy, migrateCli } from './migrate.js';
import { remoteCheck, runWorkflowCommand } from './workflows.js';
import { gitlabCli } from './gitlab.js';
import { roleCli } from './role.js';
import { formatProjectSources, projectCli } from './project.js';
import { assertMergeExecuteOption, lifecycle } from './lifecycle.js';
import { ops } from './ops.js';

const usage = `agent-workflow --version
agent-workflow project show|list|bind|unbind [--project DIR] [--global FILE]
agent-workflow role show|set|clear|default [--project DIR]
agent-workflow role check --run ID --role qa [--project DIR] [--global FILE] [--runtime R --model M --effort E --where TARGET] [--json]
agent-workflow reverify --run ID [--project DIR] [--global FILE] [--override FILE] [--probe-qa] [--force-reverify]
agent-workflow doctor [--project DIR] [--plan-key KEY | --run ID] [--global FILE] [--override FILE] [--check-remote] [--probe-qa]
agent-workflow hotfix finalize --run ID --deployed-sha SHA [--project DIR] [--global FILE] [--override FILE]
agent-workflow metrics [--run ID] [--project DIR]
agent-workflow hotfix status --run ID [--project DIR] [--global FILE] [--override FILE]
agent-workflow triage [--request FILE] [--project DIR] [--global FILE]
agent-workflow validate CONTRACT FILE
agent-workflow setup [--force] [--path FILE] [--dev RUNTIME:MODEL] [--qa RUNTIME:MODEL] [--auto-fix] [--orca-bot NAME [--project DIR]]
agent-workflow init DIR [--dry-run] [--minimal]
agent-workflow sync DIR [--dry-run]
agent-workflow migrate --cleanup-legacy [--project DIR] [--global FILE] [--dry-run | --apply] [--purge-evidence] [--keep-skill NAME]
agent-workflow gitlab close-repair --run CHILD --root-run ROOT [--evidence FILE] [--execute] [--project DIR] [--global FILE]
agent-workflow gitlab bootstrap|next|branches|close [--project DIR] [--run [--drain]]
agent-workflow approve [--request FILE] [--brief] [--issue IID (--preview | --issue-digest HEX)]
agent-workflow approve --merge [--execute] --run ID [--close]
agent-workflow approve --merge --run CHILD --repair-of PARENT [--execute --confirm-exclusive VALUE]
agent-workflow reverify --run PARENT --after-repair CHILD
agent-workflow rework --run CURRENT --request FILE [--confirm-rework VALUE] (before merge, reason only)
agent-workflow rework --run PARENT --after-repair CHILD --request FILE [--confirm-rework VALUE]
agent-workflow submit --run ID --commit SHA
agent-workflow dispatch --once [--probe-qa] [--plan-key KEY | --recipe FILE] [--notes FILE] [--project DIR]
agent-workflow run test --request FILE [--plan-key KEY | --recipe FILE]
agent-workflow status --run ID [--summary]
agent-workflow review-qa --run ID [--request FILE] [--project DIR] [--global FILE] [--override FILE]
agent-workflow resume|pause|cancel --run ID
agent-workflow runs [--project DIR] [--limit N] [--json]
agent-workflow gc [--project DIR] [--json]
agent-workflow logs --run ID [-f|--follow] [--raw]
agent-workflow steer --run ID (--message TEXT | --file PATH)
agent-workflow run design|delivery [--probe-qa] [--request FILE | --plan-key KEY] [--project DIR]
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

function showRoles({ config, sources }: Awaited<ReturnType<typeof loadConfig>>) {
  const secrets = environmentSecrets();
  const show = (value: string) => console.log(redactText(value, secrets));
  const gl = config.gitlab;
  if (gl) show(`业务项目 ${gl.project_id} · 默认基线 ${gl.base_branch ?? '按任务确定'} · 默认目标分支 ${gl.target_branch ?? '按任务确定'}`);
  else console.log('本地项目，未配置 GitLab 工单');
  show(`调度机 ${config.dispatcher_host} · 本机 ${hostname()}`);
  if (gl) console.log('GitLab 调度 · --drain 顺序处理，--max-tasks 限制任务总数。');
  console.log('角色请求（模型别名对应的后端及实际推理强度未知）');
  let valid = true;
  const selectedRuntimes = new Set<string>();
  for (const role of ['dev', 'qa', 'fix']) {
    const name = config.profiles[role] ? role : role === 'fix' ? 'dev' : config.default_profile;
    const profile = config.profiles[name];
    if (!profile) { console.log(`${role}: 未配置`); continue; }
    const { runtime, model, effort } = profile;
    const spec = config.runtimes[runtime]!, tools = config.tool_profiles[profile.tool_profile]!.allowed_tools;
    const source = { ...(role === 'fix' ? sources.get('dev') : {}), ...sources.get(name) };
    const via = !sources.has(name) || role !== name ? ` 继承 ${sources.has(name) ? name : 'dev'}` : '';
    const disabled = role === 'fix' && config.auto_fix === false;
    if (!disabled) selectedRuntimes.add(runtime);
    const issue = optionError(spec, effort, tools, model) ?? (role === 'qa' && (profile.persist_session ||
      tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) ? 'QA requires a read-only tool profile and a fresh session' : '');
    if (issue && !disabled) valid = false;
    const label = `${role}: ${runtime}:${model} (${spec.kind}) effort=${effort ?? '客户端默认'}${via}${disabled ? ' 自动返修已关闭' : ''}`;
    const origin = `runtime=${source.runtime}, model=${source.model}${effort || source.effort === 'override' ? `, effort=${source.effort}` : ''}`;
    const agent = config.agent_hosts[profile.agent_host]!;
    const target = config.execution_targets[profile.execution_target]!;
    show(`${label} 来源 [${origin}]${issue ? ` 不支持：${issue}` : ''}`);
    show(`  模型主机 ${profile.agent_host} (${agent.host ?? '本机'}) · 检查 ${profile.execution_target} (${target.kind}) · 环境 ${profile.environment_target}`);
    if (role === 'qa') {
      const checks = target.kind === 'gitlab-ci' ? target.parallel_checks : undefined;
      show(`  QA 固定检查 · ${checks?.length ? '相邻命令最多 2 路并行 · parallel_checks ' + checks.join(', ') : '串行'}`);
    }
  }
  console.log('已登记执行目标（仅配置，未运行测试）');
  for (const [id, target] of Object.entries(config.execution_targets)) {
    const ci = target.kind === 'gitlab-ci' ? ` · 验证项目 ${target.project_id} · 验证分支 ${target.ref} · 作业 ${target.job_name}` : '';
    show(`  ${id} (${target.kind}) · ${target.environment_target ? '绑定环境 ' + target.environment_target : '环境按角色配置'}${ci}`);
  }
  console.log('单次选择用 role set --plan-key KEY --role qa --where TARGET。已有 --override FILE 仍支持 where。未绑定环境时请核对角色的 environment_target。');
  if (['local', 'ssh', 'gitlab-ci'].some(alias => Object.hasOwn(config.execution_targets, alias))) {
    console.log('目标名与 local、ssh 或 gitlab-ci 简写重名时，用 profiles: { qa: { execution_target: 目标名 } } 指定原名。');
  }
  console.log('--check-remote 仅探测已登记的远端连接与入口，实际验收以候选版本的测试回执为准。');
  return { valid, selectedRuntimes };
}

type DiskSpace = { mib: number; reason?: never } | { mib?: never; reason: string };

async function diskSpace(path: string, label: string): Promise<DiskSpace> {
  try {
    const { bavail, bsize } = await statfs(path, { bigint: true });
    return { mib: Number((bavail * bsize) / 1048576n) };
  } catch (error) {
    return { reason: `${label}卷不可读取${errorCode(error) ? ` (${errorCode(error)})` : ''}` };
  }
}

async function inspectDiskSpace(projectDir: string) {
  const runtimeDir = join(projectDir, '.agent-runtime');
  const workspace = async (): Promise<DiskSpace> => {
    try {
      if (!(await lstat(runtimeDir)).isDirectory()) return { reason: '工作区 .agent-runtime 不可用或非目录' };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return diskSpace(projectDir, '工作区');
      return { reason: `工作区 .agent-runtime 不可用或非目录${errorCode(error) ? ` (${errorCode(error)})` : ''}` };
    }
    return diskSpace(runtimeDir, '工作区');
  };
  return Promise.all([workspace(), diskSpace(tmpdir(), '临时目录')]);
}

async function doctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { ...configOptions, 'plan-key': { type: 'string' }, run: { type: 'string' }, 'check-remote': { type: 'boolean' }, 'probe-qa': { type: 'boolean' } } });
  console.log(`agent-workflow ${await frameworkVersion()}`);
  const cwd = resolve(values.project ?? '.');
  const projectDiagnosis = values.project || values.global || values.override || values['plan-key'] || values.run ||
    values['check-remote'] || values['probe-qa'];
  const gitProject = Boolean(projectDiagnosis && await hasGitMarker(cwd));
  if (gitProject) {
    try { await assertWorktreeCapability(cwd); }
    catch (error) {
      // Diagnose a stale binding before falling back to the generic worktree failure.
      await verifyExternalBinding(cwd, values.global);
      throw error;
    }
    console.log('Git 工作树只读检查通过，创建权限未验证。');
  } else {
    console.log('Git 项目交付条件未验证。');
  }
  let rolesValid = true;
  let diskIssue: string | undefined;
  let selectedRuntimes = new Set<string>();
  let runtimes: Record<string, RuntimeSpec>, keepSkills: string[] | undefined, loadedConfig: AgentConfig | undefined;
  let projectSource: ProjectSource | undefined;
  let diagnosticThreshold: number | undefined;
  const opts = { projectRoot: cwd, globalPath: values.global, overridePath: values.override, planKey: values['plan-key'], runId: values.run };
  if (projectDiagnosis) {
    try {
      const loaded = await loadConfig(opts);
      loadedConfig = loaded.config;
      projectSource = loaded.projectSource;
      ({ valid: rolesValid, selectedRuntimes } = showRoles(loaded));
      runtimes = loadedConfig.runtimes;
      keepSkills = loadedConfig.keep_skills;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('Invalid agent-config:') ||
          values['probe-qa'] || values['check-remote']) throw error;
      diagnosticThreshold = await loadMinFreeDiskMb(opts, { diagnosticsOnly: true });
      const binding = await verifyExternalBinding(cwd, values.global);
      const hasGlobal = await lstat(defaultGlobalConfig().path).then(() => true, () => false);
      const hasAgents = await lstat(join(cwd, '.workflow/agents.yaml')).then(() => true, () => false);
      const project = await readData(join(cwd, '.workflow/project.yaml'), true);
      const hasRoles = project && ['profiles', 'dev', 'qa', 'fix'].some(key => Object.hasOwn(Object(project), key));
      if (diagnosticThreshold === undefined &&
          (binding || values['plan-key'] || values.run || values.global || values.override || hasGlobal || hasAgents || hasRoles)) {
        throw error;
      }
      projectSource = binding?.projectSource;
      console.log('未配置项目角色，以下是样例的工具清单，真实交付能力未验证。');
      ({ runtimes } = await readData(exampleAgentsPath) as { runtimes: Record<string, RuntimeSpec> });
    }
  } else {
    // The shipped sample provides a probe list without consulting project credentials.
    ({ runtimes } = await readData(exampleAgentsPath) as { runtimes: Record<string, RuntimeSpec> });
  }
  if (values.project) {
    for (const line of formatProjectSources(projectSource ?? await inRepoProjectSource(cwd), await inspectProjectSources(cwd))) {
      console.log(redactText(line, environmentSecrets()));
    }
  }
  const [workspace, temporary] = await inspectDiskSpace(cwd);
  const display = ({ mib }: DiskSpace) => mib === undefined ? '不可读取' : `${mib} MiB`;
  const diskSummary = `磁盘可用空间 · 工作区 ${display(workspace)} · 临时目录 ${display(temporary)}`;
  console.log(diskSummary);
  const threshold = loadedConfig?.min_free_disk_mb ?? diagnosticThreshold ??
    (projectDiagnosis && !loadedConfig ? await loadMinFreeDiskMb(opts) : undefined);
  if (threshold !== undefined) {
    if (workspace.mib === undefined || temporary.mib === undefined) {
      console.log(formatDiagnostic('AW_DISK_CHECK_UNAVAILABLE',
        [workspace.reason, temporary.reason].filter(Boolean).join(' · '), '检查目录类型与读取权限'));
      diskIssue = '磁盘空间不可读取，未发起请求。';
    } else if (workspace.mib < threshold || temporary.mib < threshold) {
      console.log(formatDiagnostic('AW_LOW_DISK_SPACE', `${diskSummary} · min_free_disk_mb=${threshold} MiB`, '释放相应卷的磁盘空间'));
      diskIssue = '磁盘可用空间低于阈值，未发起请求。';
    }
  }
  if ([...selectedRuntimes].some(name => runtimes[name]?.kind === 'mock')) {
    console.log('当前角色使用模拟通道，真实交付能力未验证。');
  }
  console.log(`Node ${process.version} (${process.platform}/${process.arch})`);
  if (values['probe-qa'] && loadedConfig) {
    console.log('QA 只读客户端探测可能消耗模型额度，仅使用临时合成文件，不代表项目验收。');
    const issue = !rolesValid ? '角色配置无效，未发起请求。' : diskIssue;
    const result = issue ? { ok: false, detail: issue } : await probeQa(loadedConfig, cwd);
    console.log(`QA probe: ${result.ok ? 'OK' : 'FAIL'} (${result.detail})`);
    if (!result.ok) return 1;
  } else {
    const checks = await Promise.all(Object.entries(runtimes).map(async ([name, runtime]) => ({
      name, runtime, result: await probeRuntime(runtime, cwd),
    })));
    for (const { name, runtime, result } of checks) {
      const label = runtime.kind === 'mock' ? 'fixture' : result.available ? 'help/version OK' : 'unavailable';
      const requiredFailed = gitProject && selectedRuntimes.has(name) && runtime.kind !== 'mock' && !result.available;
      if (requiredFailed) rolesValid = false;
      console.log(redactText(`${name}: ${label} (${result.detail})${requiredFailed ? ' · 当前启用角色需要此客户端' : ''}`, environmentSecrets()));
    }
    console.log('Help/version checks do not verify sign-in, model access, or File-Out.');
  }
  if (values.project) {
    const legacy = await inspectLegacy(cwd, { keepSkills, globalPath: values.global });
    for (const line of formatLegacyDoctorWarning(legacy, values.project)) console.log(line);
  }
  if (!rolesValid || diskIssue) return 1;
  if (values['check-remote'] && loadedConfig) {
    const remote = await probeRemoteTargets(loadedConfig, cwd);
    for (const line of remote.lines) console.log(redactText(line, environmentSecrets()));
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
      const request = { projectRoot: cwd, commandId: values.check, candidateSha, clientRequestId: requestId, timeoutMs,
        expectedBuildId: environment.expected_build_id };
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
      runtime, model: profile.model, effort: profile.effort, toolProfile: tools,
      ...(profileName === 'qa' ? { stage: 'test', persistSession: profile.persist_session } : {}),
      prompt: prompt!, cwd, outputPath, timeoutMs, stallTimeoutMs: config.stage_stall_timeout_ms,
      mockFileOut: values.fixture ? await readFile(values.fixture, 'utf8') : undefined,
      onTranscript: entry => transcript.emit({ ...entry, runtime: runtime.kind, model: profile.model }),
    }).finally(transcript.flush);
    sessionId = result.sessionId;
    if (result.exitCode !== 0 || !result.fileOut) {
      if (result.quotaExceeded) throw new Error(quotaAdvice(config, profileName));
      if (result.runtimeFailure) throw new Error(runtimeAdvice[result.runtimeFailure]);
      const detail = result.timedOut ? 'timed out' : 'no File-Out result';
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
  assertMergeExecuteOption(command, argv);
  if (command === '--version') { console.log(await frameworkVersion()); return 0; }
  if (!command || command === '--help') {
    console.log(usage);
    return 0;
  }
  assertObservabilityOptions(command, argv);
  if (['runs', 'logs', 'steer', 'gc'].includes(command)) return ops(command, argv);
  if (command === 'metrics') return (await import('./metrics.js')).metricsCli(argv);
  if (command === 'hotfix') return (await import('./hotfix.js')).hotfixCli(argv);
  if (command === 'triage') return (await import('./triage.js')).triageCli(argv);
  if (command === 'role') return roleCli(argv);
  if (command === 'gitlab') return gitlabCli(argv);
  if (['approve', 'submit', 'dispatch', 'status', 'resume', 'pause', 'cancel', 'reverify', 'rework', 'review-qa'].includes(command)) {
    return lifecycle(command, argv);
  }
  if (command === 'run' && argv[0] === 'test') return lifecycle('test', argv.slice(1));
  if (command === 'project') return projectCli(argv);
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
    if (command === 'init' && values.minimal) {
      for (const suggestion of await detectStackSuggestions(positionals[0]!)) console.log(suggestion);
    }
    return 0;
  }
  throw new Error(`Unknown command ${command}. Use --help.`);
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch((error: unknown) => {
  console.error(redactText(error instanceof Error ? error.message : String(error), environmentSecrets()));
  process.exitCode = 1;
});
