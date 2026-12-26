import { readFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Ajv, type AnySchema, type ValidateFunction } from 'ajv';
import type { GitLabConfig } from '../integrations/gitlab.js';
import type { ExecutionTarget } from '../executors/interface.js';

const addFormats: typeof import('ajv-formats').default = createRequire(import.meta.url)('ajv-formats');
const names = ['task', 'agent-config', 'workflow', 'handoff', 'environment', 'result'] as const;
export type ContractName = typeof names[number];

const contractId = (name: ContractName) => `https://agent-workflow.local/contracts/${name}.schema.json`;
const validators = new Map<ContractName, ValidateFunction>();
const ajv = new Ajv({ allErrors: true, strict: true, strictRequired: false, ownProperties: true });
addFormats(ajv);

for (const name of names) {
  const path = new URL(`../../contracts/${name}.schema.json`, import.meta.url);
  ajv.addSchema(JSON.parse(readFileSync(path, 'utf8')) as AnySchema);
}

export function validateContract(name: ContractName, value: unknown): void {
  let validate = validators.get(name);
  if (!validate) {
    validate = ajv.getSchema(contractId(name));
    if (!validate) throw new Error(`Unknown contract: ${name}`);
    validators.set(name, validate);
  }
  if (!validate(value)) {
    const details = validate.errors?.slice(0, 12).map(({ instancePath, message, params }) => {
      const field = params.additionalProperty ?? params.missingProperty;
      const label = typeof field !== 'string' ? '' :
        /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/.test(field) && !/token|secret|password|credential|private_key/i.test(field)
          ? '/' + field : '/[hidden]';
      return `${(instancePath + label).slice(0, 120) || '/'} ${message}`;
    });
    throw new Error(`Invalid ${name}: ${details?.join('; ')}`);
  }
  if (name === 'agent-config') validateProfileReferences(value as AgentConfigReferences);
}

const profileMaps = { runtime: 'runtimes', agent_host: 'agent_hosts', tool_profile: 'tool_profiles',
  execution_target: 'execution_targets', environment_target: 'environment_targets' } as const;
type AgentConfigReferences = Record<typeof profileMaps[keyof typeof profileMaps], Record<string, unknown>> & {
  default_profile: string; profiles: Record<string, Record<keyof typeof profileMaps, string>>;
  execution_targets: Record<string, ExecutionTarget>;
  environment_targets: Record<string, { kind: string }>;
};

function validateProfileReferences(config: AgentConfigReferences): void {
  if (!Object.hasOwn(config.profiles, config.default_profile)) throw new Error('Invalid agent-config: default_profile must name a configured profile');
  for (const [name, target] of Object.entries(config.execution_targets)) {
    if (target.kind === 'local') {
      for (const command of Object.keys(target.build_checks ?? {})) {
        if (!Object.hasOwn(target.commands, command)) {
          throw new Error('Invalid agent-config: unknown build_checks command ' + command + ' for ' + name);
        }
      }
    }
    if ((target.kind === 'gitlab-ci' || target.kind === 'ssh') && target.known_commands) {
      const known = new Set(target.known_commands);
      const groups = {
        build_checks: Object.keys(target.build_checks ?? {}),
        ...(target.kind === 'gitlab-ci' ? {
          parallel_checks: target.parallel_checks ?? [], screenshot_checks: target.screenshot_checks ?? [],
        } : {}),
      };
      for (const [field, commands] of Object.entries(groups)) for (const command of commands) {
        if (!known.has(command)) {
          throw new Error(`Invalid agent-config: unknown ${field} command ${command} for ${name} (not in known_commands)`);
        }
      }
    }
    const env = target.environment_target;
    if (env !== undefined && (!Object.hasOwn(config.environment_targets, env) || config.environment_targets[env]?.kind !== 'isolated_test')) {
      throw new Error(`Invalid agent-config: execution target "${name}" requires a registered isolated_test environment_target`);
    }
  }
  const dimensions = Object.keys(profileMaps) as (keyof typeof profileMaps)[];
  for (const [id, profile] of Object.entries(config.profiles)) {
    for (const dim of dimensions) {
      if (!Object.hasOwn(config[profileMaps[dim]], profile[dim])) throw new Error(`Invalid agent-config: profile "${id}" has an unknown ${dim}`);
    }
    const env = config.execution_targets[profile.execution_target]?.environment_target;
    if (env !== undefined && profile.environment_target !== env) throw new Error(`Invalid agent-config: profile "${id}" conflicts with target environment_target`);
  }
}

export function validateGitLabTarget(value: unknown): void {
  if (!ajv.getSchema(contractId('agent-config') + '#/definitions/gitlabCiTarget')?.(value)) throw new Error('Invalid GitLab CI target configuration');
}
export function validateBuildChecks(value: unknown): void {
  if (!ajv.getSchema(contractId('agent-config') + '#/definitions/buildChecks')?.(value)) throw new Error('Invalid build_checks');
}
export function validateGitLabConfig(value: unknown): asserts value is GitLabConfig {
  if (!ajv.getSchema(contractId('agent-config') + '#/definitions/gitlab')?.(value)) throw new Error('Invalid GitLab task backend configuration');
}

interface AcceptanceResult {
  status: 'passed' | 'failed' | 'blocked' | 'inconclusive'; tested_commit: string; build_id?: string;
  acceptance: { acceptance_id: string; executed: boolean; status: 'passed' | 'failed' | 'skipped' | 'not_run';
    producer: 'dev_self_check' | 'ci_fixed' | 'qa_supplement'; evidence_ref: string | null; }[];
}
interface AcceptanceOptions { candidateSha: string; requiredAcceptanceIds: readonly string[]; evidenceRoot: string; expectedBuildId?: string; }

function isWithin(root: string, path: string): boolean {
  const remainder = relative(root, path);
  return remainder !== '' && !isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`);
}

/** Authorize a passed result only when every required criterion has same-SHA independent evidence. */
export async function validateAcceptance(value: unknown, options: AcceptanceOptions): Promise<void> {
  validateContract('result', value);
  const result = value as AcceptanceResult;
  if (result.status !== 'passed') throw new Error('Acceptance result did not pass');
  if (result.tested_commit !== options.candidateSha) throw new Error('Acceptance candidate SHA mismatch');
  if (options.expectedBuildId !== undefined && result.build_id !== options.expectedBuildId) {
    throw new Error('Acceptance build ID mismatch');
  }
  if (options.requiredAcceptanceIds.length === 0) throw new Error('No required acceptance criteria supplied');

  const entries = new Map(result.acceptance.map((entry) => [entry.acceptance_id, entry]));
  if (entries.size !== result.acceptance.length) throw new Error('Duplicate acceptance evidence IDs');

  const root = await realpath(options.evidenceRoot);
  for (const id of options.requiredAcceptanceIds) {
    const entry = entries.get(id);
    if (!entry?.executed || entry.status !== 'passed' || entry.evidence_ref === null) {
      throw new Error(`Required acceptance criterion ${id} lacks passing evidence`);
    }
    if (entry.producer === 'dev_self_check') {
      throw new Error(`Required acceptance criterion ${id} lacks independent evidence`);
    }
    try {
      const path = await realpath(resolve(root, entry.evidence_ref));
      if (!isWithin(root, path) || !(await stat(path)).isFile()) throw new Error('Evidence is not an in-scope file');
    } catch {
      throw new Error(`Invalid or missing evidence for acceptance criterion ${id}`);
    }
  }
}
