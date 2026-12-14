import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import YAML from 'yaml';
import { optionError } from '../adapters/options.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { loadConfig, type ConfigOptions } from '../config/loader.js';
import { clearTaskOverrides, roles, updateTaskOverrides, writeAtomic, type Role, type RolePatch } from '../config/overrides.js';
import { withLease } from '../engine/lease.js';
import type { Profile } from '../types/index.js';

type Loaded = Awaited<ReturnType<typeof loadConfig>>;
const aliases: Record<string, string> = { local: 'project-local', ssh: 'ssh-isolated', 'gitlab-ci': 'gitlab-ci-isolated' };
const qaTools = (tools: readonly string[]) => tools.every(tool => ['Read', 'Glob', 'Grep'].includes(tool));

function effectiveRole(loaded: Loaded, role: Role): Profile | undefined {
  const { config } = loaded;
  return config.profiles[role] ?? (role === 'fix' && config.auto_fix !== false ? config.profiles.dev : undefined);
}

function describe(loaded: Loaded) {
  const { config, sources } = loaded;
  return Object.fromEntries(roles.map(role => {
    const profile = effectiveRole(loaded, role);
    if (!profile) return [role, null];
    const fields = sources.get(role);
    const dev = role === 'fix' && loaded.fixInheritsDev ? sources.get('dev') : undefined;
    const tools = config.tool_profiles[profile.tool_profile]!.allowed_tools;
    const opposite = role === 'qa' ? [config.profiles.dev, effectiveRole(loaded, 'fix')] : [config.profiles.qa];
    const candidates = Object.entries(config.profiles).flatMap(([name, other]) => {
      const runtime = config.runtimes[other.runtime]!;
      if (other.runtime === profile.runtime || runtime.kind === 'mock' ||
          other.tool_profile !== profile.tool_profile || other.agent_host !== profile.agent_host ||
          other.execution_target !== profile.execution_target || other.environment_target !== profile.environment_target ||
          opposite.some(peer => peer?.model === other.model) ||
          (role === 'qa' && (other.persist_session || !qaTools(tools))) ||
          optionError(runtime, profile.effort, tools, other.model)) return [];
      return [{ profile: name, runtime: other.runtime, model: other.model,
        basis: '同一主机、工具权限和执行环境，请求强度受适配器支持', verified: false,
        detail: '模型访问权限与额度未验证' }];
    });
    return [role, {
      runtime: profile.runtime, model: profile.model, requestedEffort: profile.effort ?? null,
      where: profile.execution_target, environment: profile.environment_target, host: profile.agent_host,
      allowedTools: tools, persistSession: profile.persist_session ?? false,
      source: Object.fromEntries(['runtime', 'model', 'effort', 'execution_target', 'environment_target'].map(key =>
        [key, fields?.[key as keyof typeof fields] ?? dev?.[key as keyof typeof dev] ?? 'default'])),
      candidates,
    }];
  }));
}

function validateRoles(loaded: Loaded) {
  for (const role of roles) {
    const profile = effectiveRole(loaded, role);
    if (!profile) continue;
    const tools = loaded.config.tool_profiles[profile.tool_profile]!.allowed_tools;
    if (role === 'qa' && (profile.persist_session || !qaTools(tools))) {
      throw new Error('Independent QA requires read-only tools and persist_session disabled');
    }
    const reason = optionError(loaded.config.runtimes[profile.runtime]!, profile.effort, tools, profile.model);
    if (reason) throw new Error(role + ': ' + reason);
  }
  return loaded;
}

async function projectDefault(root: string, opts: ConfigOptions, role: Role, patch: RolePatch, apply: boolean) {
  const dir = join(root, '.workflow'), path = join(dir, 'project.yaml');
  return withLease(root, 'role-project-default', async lease => {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a project configuration directory');
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected a regular project configuration file');
    const original = await readFile(path, 'utf8');
    const source = original.replace(/\r\n/g, '\n');
    const parse = (text: string) => YAML.parseDocument(text, { merge: false, maxAliasCount: 0, keepCstNodes: true });
    const doc = parse(source);
    if (doc.errors.length) throw new Error('Invalid project YAML');
    const useProfiles = !doc.has(role) && doc.has('profiles');
    const base = useProfiles ? ['profiles', role] : [role];
    type Range = { start: number; end: number };
    const rangeAt = (document: typeof doc, keys: string[]): Range | undefined =>
      document.getIn(keys, true)?.cstNode?.valueRange;
    const mapRange = doc.getIn(base, true)?.type === 'FLOW_MAP' ? rangeAt(doc, base) : undefined;
    const changes: { path: string[]; range?: Range }[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const profileKey = key === 'where' ? 'execution_target' : key;
      const inProfile = useProfiles || (!doc.hasIn([role, key]) && doc.hasIn(['profiles', role, profileKey]));
      const target = inProfile ? profileKey : key;
      const path = [...(inProfile ? ['profiles', role] : [role]), target];
      const normalized = inProfile && key === 'where' && typeof value === 'string' && Object.hasOwn(aliases, value)
        ? aliases[value] : value;
      const next = key === 'effort' && value === null ? 'default' : normalized;
      changes.push({ path, range: rangeAt(doc, path) });
      const scalar = doc.getIn(path, true);
      if (scalar && typeof scalar.value === 'string') scalar.value = next;
      else doc.setIn(path, next);
    }
    const rendered = doc.toString();
    const desired = parse(rendered);
    const edits = changes.some(change => !change.range) && mapRange && changes.every(change =>
      change.path.slice(0, -1).join('.') === base.join('.')) ? [{ path: base, range: mapRange }] : changes;
    const replacements = edits.map(edit => ({ from: edit.range, to: rangeAt(desired, edit.path) }));
    let candidate = rendered;
    if (replacements.every(({ from, to }) => from && to)) {
      candidate = source;
      for (const { from, to } of replacements.sort((a, b) => b.from!.start - a.from!.start)) {
        candidate = candidate.slice(0, from!.start) + rendered.slice(to!.start, to!.end) + candidate.slice(from!.end);
      }
    }
    const updated = parse(candidate);
    if (updated.errors.length) throw new Error('Invalid updated project YAML');
    const loaded = validateRoles(await loadConfig({ ...opts, projectConfig: updated.toJSON() }));
    if (apply) await lease.fenced(async () => {
      if (await readFile(path, 'utf8') !== original) throw new Error('Project configuration changed during preview');
      await writeAtomic(path, original.includes('\r\n') ? candidate.replace(/\n/g, '\r\n') : candidate, stat.mode & 0o777);
    });
    return { applied: apply, roles: describe(loaded) };
  });
}

export async function roleCli([command, ...args]: string[]): Promise<number> {
  if (!command || command === '--help') {
    console.log('agent-workflow role show|set|clear|default [--project DIR] [--plan-key KEY | --run ID] [--role dev|qa|fix] [--json]');
    return 0;
  }
  const { values } = parseArgs({ args, options: {
    project: { type: 'string' }, global: { type: 'string' }, override: { type: 'string' },
    'plan-key': { type: 'string' }, run: { type: 'string' }, role: { type: 'string' },
    runtime: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, where: { type: 'string' },
    'also-fix': { type: 'boolean' }, apply: { type: 'boolean' }, json: { type: 'boolean' },
  } });
  const root = await realpath(resolve(values.project ?? '.'));
  const planKey = values['plan-key'], selected = roles.find(role => role === values.role);
  const opts = { projectRoot: root, globalPath: values.global };
  const print = (data: unknown) => {
    if (!values.json && command === 'default' && !values.apply) console.log('项目默认角色预览（加 --apply 写入）');
    console.log(redactText(JSON.stringify(data, null, 2), environmentSecrets()));
    return 0;
  };
  if (values.role !== undefined && !selected) throw new Error('Expected --role dev, qa or fix');
  if (values.run !== undefined && planKey !== undefined) throw new Error('Use either --run or --plan-key');
  const patch = Object.fromEntries(
    (['runtime', 'model', 'effort', 'where'] as const).flatMap(key => {
      const value = values[key];
      if (value === undefined) return [];
      if (!value.trim()) throw new Error('Empty role override field');
      return [[key, key === 'effort' && value === 'default' ? null : value]];
    }),
  ) as RolePatch;
  const hasPatch = Object.keys(patch).length > 0;
  if (values.apply && command !== 'default' || values['also-fix'] && (command !== 'set' || selected !== 'dev') ||
      command !== 'show' && (values.run !== undefined || values.override !== undefined) ||
      (command === 'show' || command === 'clear') && hasPatch) throw new Error('Role options do not match the subcommand');
  if (command === 'show') {
    const loaded = await loadConfig({ ...opts, overridePath: values.override, planKey, runId: values.run });
    return print({ temporaryOverride: loaded.overrideKind !== 'default', overrideSource: loaded.overrideKind, roles: describe(loaded) });
  }
  if (command === 'clear' && planKey) {
    const remaining = await clearTaskOverrides(root, planKey, selected);
    return print({ cleared: selected ?? 'all', temporaryOverride: Object.keys(remaining).length > 0 });
  }
  if (!selected || !hasPatch) throw new Error('A role and at least one changed field are required');
  if (command === 'default' && planKey === undefined) return print(await projectDefault(root, opts, selected, patch, Boolean(values.apply)));
  if (command !== 'set' || !planKey) throw new Error('Use role set or clear with --plan-key, or role default without it');
  let loaded: Loaded | undefined;
  await updateTaskOverrides(root, planKey, async previous => {
    const prior = await loadConfig({ ...opts, override: previous });
    const next = { ...previous, [selected]: { ...previous[selected], ...patch } };
    const fix = effectiveRole(prior, 'fix');
    if (values['also-fix'] && fix) {
      next.fix = { ...previous.fix, ...patch };
    } else if (selected === 'dev' && prior.fixInheritsDev && fix) {
      next.fix = { runtime: fix.runtime, model: fix.model, effort: fix.effort ?? null,
        ...(patch.where !== undefined ? { where: fix.execution_target } : previous.fix?.where ? { where: previous.fix.where } : {}) };
    }
    loaded = validateRoles(await loadConfig({ ...opts, override: next }));
    if (!effectiveRole(loaded, selected)) throw new Error('Selected role is not configured');
    return next;
  });
  return print({ temporaryOverride: true, overrideSource: 'task', roles: describe(loaded!) });
}
