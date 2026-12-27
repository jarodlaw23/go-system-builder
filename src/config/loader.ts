import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { readRunOverrides, readTaskOverrides, snapshotOverrides } from './overrides.js';
import { verifyExternalBinding, type ProjectSource } from './registry.js';
import { configDirectoryError, optionError, resolveConfigDirectory } from '../adapters/options.js';
import { environmentSecrets, protectProcessEnvironment, redactText } from '../adapters/process-tree.js';
import { validateContract, validateGitLabConfig, validateGitLabTarget } from '../contracts/validator.js';
import type { ExecutionTarget } from '../executors/interface.js';
import { assertSafeBranchName } from '../integrations/git.js';
import type { QuickFixPolicy } from '../engine/quick-fix.js';
import type { GitLabConfig } from '../integrations/gitlab.js';
import type { AgentHost, EnvironmentTarget, Profile, RuntimeSpec, ToolProfile } from '../types/index.js';

const frameworkRoot = new URL('../../', import.meta.url);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
type RecordValue = Record<string, unknown>;

const taskEffort = new WeakSet<Profile>();
export const hasTaskEffort = (profile: Profile) => taskEffort.has(profile);

export interface DeliveryPolicy {
  quick_fix?: QuickFixPolicy & { standard_checks?: string[] };
  hotfix?: { production_branch: string; staging_branch: string; environment: string };
  priority_queue?: boolean;
}
export interface AgentConfig {
  delivery_policy?: DeliveryPolicy;
  default_profile: string; dispatcher_host: string; gitlab?: GitLabConfig; auto_fix?: boolean; keep_skills?: string[];
  stage_timeout_ms?: number; check_timeout_ms?: number; min_free_disk_mb?: number;
  stage_stall_timeout_ms?: number; fast_fix_on_check_failure?: boolean; max_reverify?: number;
  allowed_trigger_users: string[]; profiles: Record<string, Profile>; runtimes: Record<string, RuntimeSpec>;
  agent_hosts: Record<string, AgentHost>; tool_profiles: Record<string, ToolProfile>;
  execution_targets: Record<string, ExecutionTarget>; environment_targets: Record<string, EnvironmentTarget>;
}
export interface ConfigOptions {
  projectRoot: string; globalPath?: string; overridePath?: string; planKey?: string; runId?: string;
  override?: RecordValue; projectConfig?: RecordValue;
  projectLayerName?: 'project.yaml' | 'external-project'; ignoreExternalBinding?: boolean;
}

const isRecord = (value: unknown): value is RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

function checkKeys(value: unknown): void {
  if (Array.isArray(value)) { for (const entry of value) checkKeys(entry); }
  else if (isRecord(value)) for (const [key, entry] of Object.entries(value)) {
    if (reserved.has(key)) throw new Error(`Reserved configuration key: ${key}`);
    checkKeys(entry);
  }
}

export async function readData(path: string, optional = false): Promise<unknown> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw error; }
  let data: unknown;
  if (path.endsWith('.json')) data = JSON.parse(text);
  else data = parseYaml(text, path);
  checkKeys(data);
  return data;
}

function parseYaml(text: string, path: string): unknown {
  const document = YAML.parseDocument(text, { merge: false, maxAliasCount: 0 });
  if (document.errors.length > 0) throw new Error(`Invalid YAML in ${path}: ${document.errors[0]?.message}`);
  return document.toJSON();
}

export function parseConfigMapping(text: string, path: string): RecordValue {
  const data = parseYaml(text, path);
  if (!isRecord(data)) throw new Error(`Expected a configuration object: ${path}`);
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

type ProfileSources = Map<string, Partial<Record<'runtime' | 'model' | 'effort' | 'execution_target' | 'environment_target', string>> &
  { inheritsDev?: boolean }>;

async function selectOverride(options: ConfigOptions) {
  if (options.overridePath !== undefined) return { data: await readMapping(options.overridePath), kind: 'explicit' };
  if (options.override !== undefined) return { data: structuredClone(options.override), kind: 'task' };
  if (options.runId !== undefined) {
    const data = await readRunOverrides(options.projectRoot, options.runId);
    if (data !== undefined) return { data, kind: 'run' };
  }
  const data = options.planKey === undefined ? undefined : await readTaskOverrides(options.projectRoot, options.planKey);
  return data === undefined ? { data: {}, kind: 'default' } : { data, kind: 'task' };
}

async function selectProject(options: ConfigOptions) {
  const external = options.ignoreExternalBinding ? undefined : await verifyExternalBinding(options.projectRoot, options.globalPath);
  if (external) return { ...external, name: 'external-project' as const };
  const name = options.projectLayerName ?? 'project.yaml';
  return { projectConfig: options.projectConfig, projectSource: undefined, name };
}

export async function inRepoProjectSource(projectRoot: string): Promise<ProjectSource> {
  for (const file of ['project.yaml', 'agents.yaml']) {
    const path = resolve(projectRoot, '.workflow', file);
    const exists = await lstat(path).then(() => true, error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    if (exists) return { kind: 'in-repo', path };
  }
  return { kind: 'none' };
}

async function readEffectiveConfig(options: ConfigOptions, sources?: ProfileSources,
  selected?: Awaited<ReturnType<typeof selectOverride>>, selectedProject?: Awaited<ReturnType<typeof selectProject>>) {
  const global = options.globalPath ?? defaultGlobalConfig().path;
  const layer = selectedProject ?? await selectProject(options);
  const external = layer.name === 'external-project';
  const projectPath = resolve(options.projectRoot, '.workflow/project.yaml');
  const [globalConfig, agents, project, task] = await Promise.all([
    readMapping(global, options.globalPath === undefined),
    external ? {} : readMapping(resolve(options.projectRoot, '.workflow/agents.yaml'), true),
    layer.projectConfig !== undefined ? structuredClone(layer.projectConfig) : external ? {} : readMapping(projectPath, true),
    selected ?? selectOverride(options),
  ]);
  const layers: Record<string, RecordValue> = {
    global: globalConfig, ...(external ? {} : { 'agents.yaml': agents }), [layer.name]: project, override: task.data,
  };
  let raw: RecordValue = {};
  let authorityHost: unknown;
  for (const [name, layer] of Object.entries(layers)) {
    if ((name === 'override' || name === 'global') && Object.hasOwn(layer, 'delivery_policy')) {
      throw new Error('delivery_policy must be registered in the project configuration');
    }
    if (name === 'override') {
      authorityHost = raw.dispatcher_host;
      if (raw.delivery_policy && ['gitlab', 'allowed_trigger_users', 'dispatcher_host'].some(k => Object.hasOwn(layer, k))) {
        throw new Error('Delivery policy forbids overriding GitLab or dispatcher authority');
      }
    }
    if (sources) {
      const record = (role: string, spec: unknown) => {
        if (!isRecord(spec)) return;
        const fields = sources.get(role) ?? {};
        // Remember the baseline before the override can obscure an implicit fix role.
        if (name === 'override' && role === 'fix' && !(isRecord(raw.profiles) && Object.hasOwn(raw.profiles, 'fix')) &&
            (!isRecord(raw.fix) || !raw.fix.runtime || !raw.fix.model)) fields.inheritsDev = true;
        for (const key of ['runtime', 'model', 'effort'] as const) if (Object.hasOwn(spec, key)) fields[key] = name;
        // A target switch may replace an older environment, never a conflicting explicit pair.
        if (fields.environment_target !== name && (Object.hasOwn(spec, 'execution_target') || Object.hasOwn(spec, 'where'))) {
          delete fields.environment_target;
        }
        if (Object.hasOwn(spec, 'execution_target') || Object.hasOwn(spec, 'where')) fields.execution_target = name;
        if (Object.hasOwn(spec, 'environment_target') || Object.hasOwn(spec, 'build_id')) fields.environment_target = name;
        sources.set(role, fields);
      };
      if (isRecord(layer.profiles)) for (const [role, profile] of Object.entries(layer.profiles)) record(role, profile);
      for (const role of shorthandRoles) record(role, layer[role]);
    }
    // A later full profile supersedes matching shorthand fields from earlier layers only.
    for (const role of shorthandRoles) {
      const prior = raw[role], profile = isRecord(layer.profiles) && layer.profiles[role];
      if (!isRecord(prior) || !isRecord(profile)) continue;
      const aliases: Record<string, string> = { execution_target: 'where', agent_host: 'host', environment_target: 'build_id' };
      for (const key of Object.keys(profile)) delete prior[aliases[key] ?? key];
    }
    raw = merge(raw, layer);
  }
  return { raw, authorityHost };
}

// Match offline without fetching credentials or requiring developer model configuration.
function gitLabProject(api: string, project: unknown): string {
  const url = new URL(api);
  const prefix = url.pathname.replace(/(?:\/api\/v4)?\/?$/, '');
  return `${url.origin}${prefix}/api/v4/projects/${decodeURIComponent(String(project)).toLowerCase()}`;
}

export async function loadTaskBackendConfig(options: ConfigOptions, auditBranches = false):
    Promise<{ gitlab?: GitLabConfig; protectedRefs?: string[]; priorityQueue?: boolean }> {
  const { raw } = await readEffectiveConfig(options);
  const gitlab = taskBackendGitLab(raw);
  if (!gitlab) return {};
  const priority = priorityOptions(raw);
  if (!auditBranches) return { gitlab, ...priority };
  const refs = [gitlab.base_branch, gitlab.target_branch, gitlab.deployment_job?.ref];
  const project = gitLabProject(gitlab.api_base_url, gitlab.project_id);
  for (const target of Object.values(isRecord(raw.execution_targets) ? raw.execution_targets : {})) {
    if (!isRecord(target) || target.kind !== 'gitlab-ci') continue;
    validateGitLabTarget(target);
    if (gitLabProject(target.api_base_url as string, target.project_id) === project) refs.push(target.ref as string);
  }
  const hotfix = isRecord(raw.delivery_policy) && raw.delivery_policy.hotfix;
  if (isRecord(hotfix)) {
    for (const key of ['production_branch', 'staging_branch']) refs.push(nonEmpty(hotfix[key], 'Invalid hotfix branch'));
  }
  return { gitlab, ...priority, protectedRefs: refs.filter((ref): ref is string => !!ref) };
}

export async function loadTriggerActors(options: ConfigOptions): Promise<string[] | undefined> {
  const { raw } = await readEffectiveConfig(options);
  return triggerActors(raw);
}

function triggerActors({ allowed_trigger_users }: RecordValue): string[] | undefined {
  return Array.isArray(allowed_trigger_users)
    ? allowed_trigger_users.filter((entry): entry is string => typeof entry === 'string') : undefined;
}

function taskBackendGitLab({ gitlab }: RecordValue): GitLabConfig | undefined {
  if (gitlab === undefined) return undefined;
  validateGitLabConfig(gitlab);
  protectProcessEnvironment([gitlab.token_env]);
  return gitlab;
}

function dispatcherHost(value: unknown): string {
  return value === undefined ? hostname() : nonEmpty(value, 'Invalid agent-config: dispatcher_host');
}

export async function loadGitLabDispatchAuthority(options: ConfigOptions): Promise<string> {
  const { overridePath, override, planKey, runId, ...authorityOptions } = options;
  const { authorityHost } = await readEffectiveConfig(authorityOptions);
  return dispatcherHost(authorityHost);
}

function priorityOptions(raw: RecordValue): { priorityQueue?: boolean } {
  return isRecord(raw.delivery_policy) && raw.delivery_policy.priority_queue === true ? { priorityQueue: true } : {};
}

export async function loadGitLabDispatchConfig(options: ConfigOptions) {
  const { raw, authorityHost } = await readEffectiveConfig(options);
  const gitlab = taskBackendGitLab(raw);
  if (!gitlab) throw new Error('GitLab configuration is required in .workflow/project.yaml (or external project binding)');
  return { gitlab, ...priorityOptions(raw), actors: triggerActors(raw), authorityHost: dispatcherHost(authorityHost) };
}

const designConfigKeys = ['gitlab', 'allowed_trigger_users', 'dispatcher_host', 'keep_skills', 'min_free_disk_mb'];

function validateMinFreeDiskMb(threshold: unknown): number | undefined {
  if (threshold === undefined) return undefined;
  if (typeof threshold !== 'number' || !Number.isSafeInteger(threshold) || threshold < 1 || threshold > 1048576) {
    throw new Error('Invalid agent-config: min_free_disk_mb must be an integer between 1 and 1048576');
  }
  return threshold;
}

export async function loadMinFreeDiskMb(options: ConfigOptions, { diagnosticsOnly = false } = {}): Promise<number | undefined> {
  const { raw } = await readEffectiveConfig(options);
  if (diagnosticsOnly && Object.keys(raw).some(key => !designConfigKeys.includes(key))) return undefined;
  return validateMinFreeDiskMb(raw.min_free_disk_mb);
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
const shorthandKeys = new Set(['runtime', 'model', 'effort', 'where', 'host', 'persist_session', 'build_id']);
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
  executionTargets['project-local'] = { ...existing, kind: 'local', commands: { ...(prev ?? {}), ...commands } };
}

function expandShorthand(raw: RecordValue, sources: ProfileSources, inheritedFixEnvironment?: string): RecordValue {
  // Local execution can bind the built-in environment before shorthand expansion.
  if (isRecord(raw.execution_targets) && Object.values(raw.execution_targets).some(target =>
    isRecord(target) && target.kind === 'local' && target.environment_target === 'isolated-project')) {
    fillDefault(raw, 'environment_targets', 'isolated-project', () => localEnvironment('local-project'));
  }
  // Resolve against the declared environments before shorthand generates local defaults.
  const bindings = new Map<string, string>();
  if (isRecord(raw.execution_targets)) for (const [id, target] of Object.entries(raw.execution_targets)) {
    if (!isRecord(target) || target.environment_target === undefined) continue;
    const env = nonEmpty(target.environment_target, 'execution target environment_target');
    if (!isRecord(raw.environment_targets) || !Object.hasOwn(raw.environment_targets, env)) {
      throw new Error(`Invalid agent-config: execution target "${id}" has an unknown environment_target`);
    }
    bindings.set(id, env);
  }
  if (isRecord(raw.profiles)) for (const [role, profile] of Object.entries(raw.profiles)) {
    if (!isRecord(profile) || typeof profile.execution_target !== 'string') continue;
    const env = bindings.get(profile.execution_target);
    if (env && !sources.get(role)?.environment_target) profile.environment_target = env;
  }
  const inheritFix = (profiles: RecordValue) => {
    if (sources.get('fix')?.inheritsDev && isRecord(profiles.dev) && (profiles.fix === undefined || isRecord(profiles.fix))) {
      profiles.fix = { ...profiles.dev, ...profiles.fix };
    }
  };
  if (!['dev', 'qa', 'fix', 'checks'].some(k => Object.hasOwn(raw, k))) {
    if (isRecord(raw.profiles)) inheritFix(raw.profiles);
    return raw;
  }
  const effective: RecordValue = { ...raw };
  const cloned = Object.fromEntries(sections.map(key => {
    const val = effective[key];
    if (val !== undefined && !isRecord(val)) throw new Error(`Expected object for ${key}`);
    return [key, { ...(val ?? {}) }];
  })) as Record<(typeof sections)[number], RecordValue>;
  Object.assign(effective, cloned);
  const { profiles, runtimes, agent_hosts: agentHosts, tool_profiles: toolProfiles,
    execution_targets: executionTargets, environment_targets: environmentTargets } = cloned;

  if (effective.checks !== undefined) {
    expandChecks(effective.checks, executionTargets);
    // A bare setup has only the demo profile. Keep its project identity check available before role setup.
    if (effective.default_profile === 'demo' && !shorthandRoles.some(role => effective[role] || profiles[role]) &&
        !Object.hasOwn(environmentTargets, 'isolated-project')) {
      environmentTargets['isolated-project'] = localEnvironment('local-project');
    }
  }
  for (const role of shorthandRoles) {
    if (role === 'fix') inheritFix(profiles); // dev is now fully expanded.
    const spec = effective[role];
    if (spec === undefined) continue;
    if (!isRecord(spec)) throw new Error(`Expected object for shorthand ${role}`);
    for (const k of Object.keys(spec)) if (!shorthandKeys.has(k)) throw new Error(`Unknown shorthand key in ${role}: ${k}`);
    const prev = isRecord(profiles[role]) ? profiles[role]
      : role === 'fix' && (!spec.runtime || !spec.model) && isRecord(profiles.dev) ? profiles.dev : undefined;
    const runtime = nonEmpty(spec.runtime ?? prev?.runtime, `Shorthand ${role}.runtime`);
    const model = nonEmpty(spec.model ?? prev?.model, `Shorthand ${role}.model`);
    ensureBuiltinRuntime(runtimes, runtime);
    const where = nonEmpty(spec.where ?? 'local', `Shorthand ${role}.where`);
    const targetName = spec.where === undefined && typeof prev?.execution_target === 'string'
      ? prev.execution_target : Object.hasOwn(targetAliases, where) &&
        (Object.hasOwn(executionTargets, targetAliases[where]!) || !Object.hasOwn(executionTargets, where))
        ? targetAliases[where]! : where;
    if (targetName === 'project-local' && !Object.hasOwn(executionTargets, 'project-local')) {
      throw new Error(`Shorthand ${role}.where="local" requires checks or execution_targets.project-local`);
    }
    const hostName = nonEmpty(spec.host ?? prev?.agent_host ?? 'developer', `Shorthand ${role}.host`);
    if (hostName === 'developer' && !Object.hasOwn(agentHosts, 'developer')) agentHosts.developer = { kind: 'local' };
    const toolProfile = nonEmpty(prev?.tool_profile ?? (role === 'qa' ? 'qa-readonly' : 'dev-write'), `Shorthand ${role}.tool_profile`);
    if (!prev?.tool_profile && !Object.hasOwn(toolProfiles, toolProfile)) {
      toolProfiles[toolProfile] = { allowed_tools: role === 'qa' ? ['Read', 'Glob', 'Grep'] : ['workspace-write'] };
    }
    const bound = bindings.get(targetName);
    const explicit = sources.get(role)?.environment_target;
    if (bound && explicit && (spec.build_id !== undefined || prev?.environment_target !== bound)) {
      throw new Error(`Invalid agent-config: profile "${role}" conflicts with target environment_target`);
    }
    const envName = bound ?? (spec.build_id !== undefined ? `isolated-${role}`
      : (role === 'fix' ? inheritedFixEnvironment : undefined) ??
        (typeof prev?.environment_target === 'string' ? prev.environment_target : 'isolated-project'));
    if (!bound && spec.build_id !== undefined) {
      if ([...bindings.values()].includes(envName)) throw new Error(`Cannot replace bound environment "${envName}" with build_id`);
      environmentTargets[envName] = localEnvironment(nonEmpty(spec.build_id, `Shorthand ${role}.build_id`));
    } else if (!Object.hasOwn(environmentTargets, envName) && prev?.environment_target === undefined) {
      environmentTargets[envName] = localEnvironment('local-project');
    }
    const persist = spec.persist_session ?? prev?.persist_session;
    if (role === 'qa' && persist === true) throw new Error('Independent QA cannot enable persist_session');
    profiles[role] = {
      ...prev, model, runtime, agent_host: hostName, tool_profile: toolProfile, execution_target: targetName,
      environment_target: envName, ...(persist !== undefined && (role !== 'qa' || prev?.persist_session !== undefined) ? { persist_session: persist } : {}),
      ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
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

function fillDefault(config: RecordValue, section: string, key: string, create: () => unknown): void {
  const map = config[section];
  if (map === undefined) config[section] = { [key]: create() };
  else if (isRecord(map) && !Object.hasOwn(map, key)) map[key] = create();
}

function fillProfileDefaults(config: RecordValue): void {
  if (!isRecord(config.profiles)) return;
  const toolDefaults = new Map([
    ['dev-write', ['workspace-write']], ['qa-readonly', ['Read', 'Glob', 'Grep']], ['no-tools', []],
  ]);
  for (const profile of Object.values(config.profiles)) {
    if (!isRecord(profile)) continue;
    if (profile.agent_host === 'developer') fillDefault(config, 'agent_hosts', 'developer', () => ({ kind: 'local' }));
    const tool = profile.tool_profile;
    if (typeof tool === 'string') {
      const allowed = toolDefaults.get(tool);
      if (allowed) fillDefault(config, 'tool_profiles', tool, () => ({ allowed_tools: allowed }));
    }
    const target = isRecord(config.execution_targets) && typeof profile.execution_target === 'string'
      ? config.execution_targets[profile.execution_target] : undefined;
    if (profile.environment_target === 'isolated-project' && isRecord(target) && target.kind === 'local') {
      fillDefault(config, 'environment_targets', 'isolated-project', () => localEnvironment('local-project'));
    }
  }
}

async function readDeliveryConfig(options: ConfigOptions) {
  const sources: ProfileSources = new Map();
  if (options.projectConfig !== undefined) checkKeys(options.projectConfig);
  const selectedProject = await selectProject(options);
  const selected = await selectOverride(options);
  const { raw } = await readEffectiveConfig(options, sources, selected, selectedProject);
  return { raw, sources, selected, selectedProject };
}

export async function loadOptionalApproveConfig(options: ConfigOptions) {
  const snapshot = await readDeliveryConfig(options);
  if (Object.keys(snapshot.raw).some(key => !designConfigKeys.includes(key))) return resolveDeliveryConfig(options, snapshot);
  validateMinFreeDiskMb(snapshot.raw.min_free_disk_mb);
  return undefined;
}

export async function loadConfig(options: ConfigOptions) {
  return resolveDeliveryConfig(options, await readDeliveryConfig(options));
}

async function resolveDeliveryConfig(options: ConfigOptions,
  { raw, sources, selected, selectedProject }: Awaited<ReturnType<typeof readDeliveryConfig>>) {
  const explicitTriggerUsers = triggerActors(raw);
  let inheritedFixEnvironment: string | undefined;
  const fix = sources.get('fix'), dev = sources.get('dev');
  if (fix?.inheritsDev && fix.execution_target === 'override' && dev?.execution_target === 'override') {
    // Pinning the original fix target must preserve its unbound environment when dev moves.
    const baselineSources: ProfileSources = new Map();
    const { raw: baselineRaw } = await readEffectiveConfig(options, baselineSources, { data: {}, kind: 'default' }, selectedProject);
    const baseline = expandShorthand(baselineRaw, baselineSources);
    fillProfileDefaults(baseline);
    const profiles = baseline.profiles as AgentConfig['profiles'] | undefined;
    const environment = (profiles?.fix ?? profiles?.dev)?.environment_target;
    if (environment && isRecord(baseline.environment_targets) && Object.hasOwn(baseline.environment_targets, environment)) {
      const environments = isRecord(raw.environment_targets) ? raw.environment_targets : {};
      if (!Object.hasOwn(environments, environment)) environments[environment] = baseline.environment_targets[environment];
      raw.environment_targets = environments;
    }
    inheritedFixEnvironment = environment;
  }
  const effective = expandShorthand(raw, sources, inheritedFixEnvironment);
  // Resolve implicit fix inheritance before clearing an explicitly unset effort.
  if (isRecord(effective.profiles)) {
    for (const [role, profile] of Object.entries(effective.profiles)) {
      const source = sources.get(role)?.effort ?? (role === 'fix' ? sources.get('dev')?.effort : undefined);
      if (isRecord(profile) && ((profile.effort === null && source === 'override') ||
          (profile.effort === 'default' && (source === 'project.yaml' || source === 'external-project')))) delete profile.effort;
    }
  }
  fillProfileDefaults(effective);
  validateContract('agent-config', effective);
  const config = effective as unknown as AgentConfig;
  const hotfix = config.delivery_policy?.hotfix;
  if (hotfix) {
    const integration = config.gitlab?.target_branch;
    const branches = [hotfix.production_branch, hotfix.staging_branch, integration];
    if (!integration || new Set(branches.map(b => b?.toLowerCase())).size !== 3 ||
        config.gitlab?.base_branch?.toLowerCase() === hotfix.production_branch.toLowerCase() ||
        !explicitTriggerUsers?.length || !hotfix.environment.trim()) {
      throw new Error('Hotfix requires distinct production, staging and integration branches and explicit GitLab actors');
    }
    for (const branch of branches) assertSafeBranchName(branch!);
  }
  const tokenNames = Object.values(config.execution_targets).flatMap(target => target.kind === 'gitlab-ci' ? [target.token_env] : []);
  if (config.gitlab) tokenNames.push(config.gitlab.token_env);
  protectProcessEnvironment(tokenNames);
  for (const runtime of Object.values(config.runtimes)) {
    const issue = configDirectoryError(runtime);
    if (issue) throw new Error('Invalid agent-config: ' + issue);
    if (runtime.config_dir !== undefined) {
      runtime.config_dir = resolveConfigDirectory(runtime.config_dir, options.projectRoot);
      const expandedIssue = configDirectoryError(runtime);
      if (expandedIssue) throw new Error('Invalid agent-config: ' + expandedIssue);
    }
  }
  const { min_free_disk_mb: _ignored, ...hashed } = config;
  const pinned = config.delivery_policy?.quick_fix?.enabled
    ? Object.keys(config.profiles).filter(role => sources.get(role)?.effort === 'override').sort() : [];
  for (const role of pinned) taskEffort.add(config.profiles[role]!);
  const hashInput = pinned.length ? { ...hashed, pinned_task_efforts: pinned } : hashed;
  const hash = createHash('sha256').update(JSON.stringify(canonical(hashInput))).digest('hex');
  const fixOrigin = sources.get('fix');
  const fixInheritsDev = !config.profiles.fix || Boolean(fixOrigin?.inheritsDev) ||
    !fixOrigin?.runtime || !fixOrigin?.model;
  const projectSource: ProjectSource = selectedProject.projectSource ??
    (selectedProject.name === 'external-project' ? { kind: 'external' } : await inRepoProjectSource(options.projectRoot));
  return { config, config_hash: hash, sources, fixInheritsDev, projectSource, explicitTriggerUsers, overrideKind: selected.kind,
    overrideSnapshot: () => selected.kind === 'default' ? undefined : snapshotOverrides(selected.data) };
}

export function quotaAdvice(config: AgentConfig, profileName: string, qa = profileName === 'qa', runId?: string): string {
  const current = config.profiles[profileName];
  const opposite = qa ? [config.profiles.dev, config.profiles.fix] : [config.profiles.qa];
  const candidate = current && Object.values(config.profiles).find(other => {
    const runtime = config.runtimes[other.runtime]!;
    return other.runtime !== current.runtime && runtime.kind !== 'mock' &&
      other.tool_profile === current.tool_profile && other.agent_host === current.agent_host &&
      other.execution_target === current.execution_target && other.environment_target === current.environment_target &&
      !opposite.some(p => p?.model === other.model) && !(qa && other.persist_session) &&
      !optionError(runtime, current.effort, config.tool_profiles[current.tool_profile]!.allowed_tools, other.model);
  });
  const alternative = candidate ? `可考虑 ${candidate.runtime}:${candidate.model}（访问权限和额度未验证）` : '选择有额度的通道';
  const existing = qa && runId ? `如需切换已有运行，先用 role check --run ${runId} --role qa 预检。获授权且交接就绪后再设置任务级 QA 并复验。` : '';
  return redactText(`模型额度不足，请等待恢复后按原配置重试。${existing}新任务${alternative}，用 --override 修改 profiles.${profileName} 的 runtime 和 model，或用 role set 后核对分工。`, environmentSecrets());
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
