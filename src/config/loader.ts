import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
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

export async function loadConfig(options: ConfigOptions): Promise<{ config: AgentConfig; config_hash: string }> {
  const effective = await readEffectiveConfig(options);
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
