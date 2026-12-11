import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { protectProcessEnvironment } from '../adapters/process-tree.js';
import { validateContract, validateGitLabConfig } from '../contracts/validator.js';
import type { ExecutionTarget } from '../executors/interface.js';
import type { GitLabConfig } from '../integrations/gitlab.js';
import type { AgentHost, EnvironmentTarget, Profile, RuntimeSpec, ToolProfile } from '../types/index.js';

const frameworkRoot = new URL('../../', import.meta.url);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
type RecordValue = Record<string, unknown>;

export interface AgentConfig {
  default_profile: string;
  dispatcher_host: string;
  gitlab?: GitLabConfig;
  auto_fix?: boolean;
  keep_skills?: string[];
  allowed_trigger_users: string[];
  profiles: Record<string, Profile>;
  runtimes: Record<string, RuntimeSpec>;
  agent_hosts: Record<string, AgentHost>;
  tool_profiles: Record<string, ToolProfile>;
  execution_targets: Record<string, ExecutionTarget>;
  environment_targets: Record<string, EnvironmentTarget>;
}

export interface ConfigOptions {
  projectRoot: string;
  globalPath?: string;
  overridePath?: string;
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function checkKeys(value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) checkKeys(entry);
  } else if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (reserved.has(key)) throw new Error(`Reserved configuration key: ${key}`);
      checkKeys(entry);
    }
  }
}

export async function readData(path: string, optional = false): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  if (path.endsWith('.json')) {
    const data: unknown = JSON.parse(text);
    checkKeys(data);
    return data;
  }
  const document = YAML.parseDocument(text, { merge: false, maxAliasCount: 0 });
  if (document.errors.length > 0) {
    throw new Error(`Invalid YAML in ${path}: ${document.errors[0]?.message}`);
  }
  const data: unknown = document.toJSON();
  checkKeys(data);
  return data;
}

async function readMapping(path: string, optional = false): Promise<RecordValue> {
  const value = await readData(path, optional);
  if (!isRecord(value)) throw new Error(`Expected a configuration object: ${path}`);
  return value;
}

function merge(base: RecordValue, overlay: RecordValue): RecordValue {
  const result = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    const prior = result[key];
    result[key] = isRecord(prior) && isRecord(value) ? merge(prior, value) : value;
  }
  return result;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function defaultGlobalConfig(): { home: string; path: string } {
  const home = resolve(process.env.HOME || homedir());
  return { home, path: resolve(home, '.config/agent-workflow/config.yaml') };
}

async function readEffectiveConfig(options: ConfigOptions): Promise<RecordValue> {
  const global = options.globalPath ?? defaultGlobalConfig().path;
  const [globalConfig, agents, project, task] = await Promise.all([
    readMapping(global, options.globalPath === undefined),
    readMapping(resolve(options.projectRoot, '.workflow/agents.yaml'), true),
    readMapping(resolve(options.projectRoot, '.workflow/project.yaml'), true),
    options.overridePath === undefined ? {} : readMapping(options.overridePath),
  ]);
  return merge(merge(globalConfig, merge(agents, project)), task);
}

export async function loadTaskBackendConfig(options: ConfigOptions): Promise<Pick<AgentConfig, 'gitlab'>> {
  const { gitlab } = await readEffectiveConfig(options);
  if (gitlab === undefined) return {};
  validateGitLabConfig(gitlab);
  protectProcessEnvironment([gitlab.token_env]);
  return { gitlab };
}

export async function loadTriggerActors(options: ConfigOptions): Promise<string[] | undefined> {
  const { allowed_trigger_users } = await readEffectiveConfig(options);
  return Array.isArray(allowed_trigger_users)
    ? allowed_trigger_users.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

export function localEnvironment(buildId: string): EnvironmentTarget {
  const version = () => ({ command: 'node', args: ['--version'] });
  const script = [
    'const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));',
    'Object.assign(env, { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",',
    '  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" });',
    'const candidate_sha = require("node:child_process").execFileSync("git",',
    '  ["rev-parse", "--verify", "HEAD^{commit}"], { encoding: "utf8", env }).trim();',
    'console.log(JSON.stringify({ candidate_sha, build_id: process.argv[1] }));',
  ].join('\n');
  return { kind: 'isolated_test', expected_build_id: buildId,
    prepare: version(), reset_data: version(), teardown: version(),
    verify_identity: { command: 'node', args: ['--input-type=commonjs', '-e', script, buildId] },
  };
}

const shorthandRoles = ['dev', 'qa', 'fix'] as const;
const shorthandKeys = new Set(['runtime', 'model', 'where', 'host', 'persist_session', 'build_id']);
const shorthandRuntimes = new Set(['codex', 'claude', 'agy', 'zcode']);
const targetAliases: Record<string, string> = { local: 'project-local', ssh: 'ssh-isolated', 'gitlab-ci': 'gitlab-ci-isolated' };
const sections = ['profiles', 'runtimes', 'agent_hosts', 'tool_profiles', 'execution_targets', 'environment_targets'] as const;

function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  return value;
}

export function ensureBuiltinRuntime(runtimes: RecordValue, runtime: string): void {
  if (Object.hasOwn(runtimes, runtime)) return;
  if (runtime === 'mock') runtimes.mock = { kind: 'mock' };
  else if (shorthandRuntimes.has(runtime)) {
    runtimes[runtime] = { kind: runtime, binary_path: process.platform === 'win32' ? `${runtime}.exe` : runtime };
  }
}

function expandChecks(checks: unknown, executionTargets: RecordValue): void {
  if (!isRecord(checks)) throw new Error('Invalid checks: expected a mapping of command IDs');
  const commands: RecordValue = {};
  for (const [cmdId, spec] of Object.entries(checks)) {
    if (Array.isArray(spec) && spec.length >= 1 && spec.every(item => typeof item === 'string')) {
      commands[cmdId] = { binary_path: spec[0], args: spec.slice(1) };
    } else if (isRecord(spec)) {
      commands[cmdId] = { ...spec };
    } else {
      throw new Error(`Invalid checks.${cmdId}: expected a non-empty [binary, ...args] array`);
    }
  }
  const existing = executionTargets['project-local'];
  if (existing !== undefined && (!isRecord(existing) || existing.kind !== 'local')) {
    throw new Error('checks requires execution_targets.project-local to have kind "local"');
  }
  const prev = existing?.commands;
  if (prev !== undefined && !isRecord(prev)) throw new Error('Expected object for execution_targets.project-local.commands');
  executionTargets['project-local'] = { kind: 'local', commands: { ...(prev ?? {}), ...commands } };
}

function expandShorthand(raw: RecordValue): RecordValue {
  if (!['dev', 'qa', 'fix', 'checks'].some(k => Object.hasOwn(raw, k))) return raw;
  const effective: RecordValue = { ...raw };
  const cloned = Object.fromEntries(sections.map(key => {
    const val = effective[key];
    if (val !== undefined && !isRecord(val)) throw new Error(`Expected object for ${key}`);
    return [key, { ...(val ?? {}) }];
  })) as Record<(typeof sections)[number], RecordValue>;
  Object.assign(effective, cloned);
  const { profiles, runtimes, agent_hosts: agentHosts, tool_profiles: toolProfiles,
    execution_targets: executionTargets, environment_targets: environmentTargets } = cloned;

  if (effective.checks !== undefined) expandChecks(effective.checks, executionTargets);
  for (const role of shorthandRoles) {
    const spec = effective[role];
    if (spec === undefined) continue;
    if (!isRecord(spec)) throw new Error(`Expected object for shorthand ${role}`);
    for (const k of Object.keys(spec)) if (!shorthandKeys.has(k)) throw new Error(`Unknown shorthand key in ${role}: ${k}`);
    if (role === 'qa' && spec.persist_session === true) throw new Error('Independent QA cannot enable persist_session');
    const prev = isRecord(profiles[role]) ? profiles[role] : undefined;
    const runtime = nonEmpty(spec.runtime ?? prev?.runtime, `Shorthand ${role}.runtime`);
    const model = nonEmpty(spec.model ?? prev?.model, `Shorthand ${role}.model`);
    ensureBuiltinRuntime(runtimes, runtime);
    const where = nonEmpty(spec.where ?? prev?.execution_target ?? 'local', `Shorthand ${role}.where`);
    const targetName = Object.hasOwn(targetAliases, where) ? targetAliases[where]! : where;
    if (targetName === 'project-local' && !Object.hasOwn(executionTargets, 'project-local')) {
      throw new Error(`Shorthand ${role}.where="local" requires checks or execution_targets.project-local`);
    }
    const hostName = nonEmpty(spec.host ?? prev?.agent_host ?? 'developer', `Shorthand ${role}.host`);
    if (hostName === 'developer' && !Object.hasOwn(agentHosts, 'developer')) agentHosts.developer = { kind: 'local' };
    const toolProfile = role === 'qa' ? 'qa-readonly' : 'dev-write';
    if (!Object.hasOwn(toolProfiles, toolProfile)) toolProfiles[toolProfile] = { allowed_tools: role === 'qa' ? ['Read', 'Glob', 'Grep'] : ['workspace-write'] };
    const envName = spec.build_id !== undefined ? `isolated-${role}`
      : (typeof prev?.environment_target === 'string' ? prev.environment_target : 'isolated-project');
    if (spec.build_id !== undefined) environmentTargets[envName] = localEnvironment(nonEmpty(spec.build_id, `Shorthand ${role}.build_id`));
    else if (!Object.hasOwn(environmentTargets, envName)) environmentTargets[envName] = localEnvironment('local-project');
    const persist = spec.persist_session ?? prev?.persist_session;
    profiles[role] = {
      model, runtime, agent_host: hostName, tool_profile: toolProfile, execution_target: targetName,
      environment_target: envName, ...(role !== 'qa' && persist !== undefined ? { persist_session: persist } : {}),
    };
  }
  if (effective.dev !== undefined && effective.fix === undefined && !Object.hasOwn(profiles, 'fix')) {
    profiles.fix = { ...(profiles.dev as RecordValue) };
  }
  effective.dispatcher_host ??= hostname();
  effective.allowed_trigger_users ??= [userInfo().username];
  if (effective.default_profile === undefined || effective.default_profile === 'demo') {
    if (Object.hasOwn(profiles, 'dev')) effective.default_profile = 'dev';
    else if (Object.hasOwn(profiles, 'qa')) effective.default_profile = 'qa';
  }
  for (const key of [...shorthandRoles, 'checks']) delete effective[key];
  return effective;
}

export async function loadConfig(options: ConfigOptions): Promise<{ config: AgentConfig; config_hash: string }> {
  const effective = expandShorthand(await readEffectiveConfig(options));
  validateContract('agent-config', effective);
  const config = effective as unknown as AgentConfig;
  const tokenNames = Object.values(config.execution_targets).flatMap(target => target.kind === 'gitlab-ci' ? [target.token_env] : []);
  if (config.gitlab) tokenNames.push(config.gitlab.token_env);
  protectProcessEnvironment(tokenNames);
  const hash = createHash('sha256').update(JSON.stringify(canonical(config))).digest('hex');
  return { config, config_hash: hash };
}

export function assertAgentHost(host: AgentHost): void {
  if (host.host !== undefined && host.host !== hostname()) {
    throw new Error(`Run the agent on the configured host: ${host.host}`);
  }
  if (host.kind === 'remote-approved' && host.host === undefined) {
    throw new Error('A remote-approved agent host requires an explicit host identity');
  }
}

export function isAllowedTrigger(config: AgentConfig, actor: string): boolean {
  return config.allowed_trigger_users.includes(actor);
}

export const exampleAgentsPath = fileURLToPath(new URL('config/agents.example.yaml', frameworkRoot));
