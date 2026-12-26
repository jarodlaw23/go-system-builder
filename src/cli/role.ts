import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import YAML from 'yaml';
import { optionError } from '../adapters/options.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { loadConfig, type ConfigOptions } from '../config/loader.js';
import { requireCredentialFree, updateExternalProject, verifyExternalBinding } from '../config/registry.js';
import { clearTaskOverrides, readTaskOverrides, roles, updateTaskOverrides, writeAtomic, type Role, type RolePatch } from '../config/overrides.js';
import { errorCode, withLease, type Lease } from '../engine/lease.js';
import type { Profile } from '../types/index.js';
import { checkReverify, readReverifyRun, reverifyAuthority } from './reverify.js';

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
    const profileCandidates = Object.entries(config.profiles).flatMap(([name, other]) => {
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
    const represented = new Set(profileCandidates.map(candidate => candidate.runtime));
    const runtimeCandidates = Object.entries(config.runtimes).flatMap(([name, runtime]) => {
      if (name === profile.runtime || runtime.kind === 'mock' || represented.has(name) ||
          (role === 'qa' && (profile.persist_session || !qaTools(tools))) ||
          optionError(runtime, profile.effort, tools, profile.model)) return [];
      return [{ runtime: name, basis: '已登记的运行时，可沿用当前工具配置', verified: false,
        detail: '请选择模型，客户端可用性、模型访问权限与额度未验证' }];
    });
    return [role, {
      runtime: profile.runtime, model: profile.model, requestedEffort: profile.effort ?? null,
      where: profile.execution_target, environment: profile.environment_target, host: profile.agent_host,
      allowedTools: tools, persistSession: profile.persist_session ?? false,
      source: Object.fromEntries(['runtime', 'model', 'effort', 'execution_target', 'environment_target'].map(key =>
        [key, fields?.[key as keyof typeof fields] ?? dev?.[key as keyof typeof dev] ?? 'default'])),
      candidates: [...profileCandidates, ...runtimeCandidates],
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

type YamlDocument = ReturnType<typeof YAML.parseDocument>;
const yamlNode = (doc: YamlDocument, path: string[]) => path.length ? doc.getIn(path, true) : doc.contents;

function applyRoleYamlEdits(source: string, original: YamlDocument, rendered: string, desired: YamlDocument, paths: string[][]) {
  const edits = new Map<string, { start: number; end: number; text: string; added?: Record<string, unknown> }>();
  const rangeAt = (doc: YamlDocument, path: string[]) => yamlNode(doc, path)?.cstNode?.valueRange;
  for (const path of paths) {
    const target = [...path];
    while (target.length && !rangeAt(original, target)) target.pop();
    const node = yamlNode(original, target);
    const key = JSON.stringify(target);
    if (target.length < path.length && node?.type === 'MAP') {
      const first = node.items[0], last = node.items.at(-1);
      const start = first?.key?.range?.[0];
      const end = last?.value?.range?.[1] ?? last?.key?.range?.[1];
      if (start === undefined || end === undefined) return rendered;
      const nextLine = source[end - 1] === '\n' ? end : source.indexOf('\n', end) + 1;
      const offset = nextLine || source.length;
      const added = edits.get(key)?.added ?? {};
      const child = path[target.length]!;
      added[child] = yamlNode(desired, [...target, child]).toJSON();
      const indent = source.slice(source.lastIndexOf('\n', start - 1) + 1, start);
      const fields = YAML.stringify(added).trimEnd().split('\n').map(line => indent + line).join('\n');
      edits.set(key, { start: offset, end: offset, text: nextLine ? fields + '\n' : '\n' + fields, added });
    } else {
      const from = rangeAt(original, target), to = rangeAt(desired, target);
      if (!from || !to) return rendered;
      edits.set(key, { start: from.start, end: from.end, text: rendered.slice(to.start, to.end) });
    }
  }
  let candidate = source;
  let lastStart = source.length;
  for (const edit of [...edits.values()].sort((a, b) =>
    b.end - a.end || Number(Boolean(b.added)) - Number(Boolean(a.added)) || a.start - b.start)) {
    // A replaced flow mapping already contains changes to its descendants.
    if (edit.end > lastStart) continue;
    candidate = candidate.slice(0, edit.start) + edit.text + candidate.slice(edit.end);
    lastStart = edit.start;
  }
  return candidate;
}

function editProjectRole(original: string, role: Role, patch: RolePatch) {
  const source = original.replace(/\r\n/g, '\n');
  const parse = (text: string) => YAML.parseDocument(text, { merge: false, maxAliasCount: 0, keepCstNodes: true });
  const doc = parse(source);
  if (doc.errors.length) throw new Error('Invalid project YAML');
  const useProfiles = !doc.has(role) && doc.has('profiles');
  const changes: string[][] = [];
  for (const [key, value] of Object.entries(patch)) {
    const profileKey = key === 'where' ? 'execution_target' : key;
    const inProfile = useProfiles || (!doc.hasIn([role, key]) && doc.hasIn(['profiles', role, profileKey]));
    const target = inProfile ? profileKey : key;
    const path = [...(inProfile ? ['profiles', role] : [role]), target];
    const normalized = inProfile && key === 'where' && typeof value === 'string' && Object.hasOwn(aliases, value)
      ? aliases[value] : value;
    const next = key === 'effort' && value === null ? 'default' : normalized;
    changes.push(path);
    const scalar = doc.getIn(path, true);
    if (scalar && typeof scalar.value === 'string') scalar.value = next;
    else doc.setIn(path, next);
  }
  const rendered = doc.toString();
  const desired = parse(rendered);
  let candidate = applyRoleYamlEdits(source, parse(source), rendered, desired, changes);
  let updated = parse(candidate);
  if (updated.errors.length || !isDeepStrictEqual(updated.toJSON(), desired.toJSON())) {
    candidate = rendered;
    updated = desired;
  }
  if (updated.errors.length) throw new Error('Invalid updated project YAML');
  return { body: original.includes('\r\n') ? candidate.replace(/\n/g, '\r\n') : candidate, projectConfig: updated.toJSON() };
}

async function projectDefault(root: string, opts: ConfigOptions, role: Role, patch: RolePatch, apply: boolean) {
  const external = await verifyExternalBinding(root, opts.globalPath);
  if (external) {
    const { body, projectConfig } = editProjectRole(external.entry.yaml, role, patch);
    const loaded = validateRoles(await loadConfig({
      ...opts, projectConfig, projectLayerName: 'external-project', ignoreExternalBinding: true,
    }));
    requireCredentialFree(body);
    if (apply) await updateExternalProject(external.entry, body);
    return { applied: apply, roles: describe(loaded) };
  }
  const dir = join(root, '.workflow'), path = join(dir, 'project.yaml');
  const inspect = async () => {
    try {
      const directory = await lstat(dir);
      if (!directory.isDirectory()) throw new Error('Expected a project configuration directory');
      const file = await lstat(path);
      if (!file.isFile() || file.nlink !== 1) throw new Error('Expected a regular project configuration file');
      return { directory, file };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') throw new Error('Missing project configuration .workflow/project.yaml');
      throw error;
    }
  };
  const prepare = async (lease?: Lease) => {
    const { directory, file } = await inspect();
    const contents = await readFile(path);
    const { body, projectConfig } = editProjectRole(contents.toString('utf8'), role, patch);
    const loaded = validateRoles(await loadConfig({ ...opts, projectConfig, ignoreExternalBinding: true }));
    if (lease) await lease.fenced(async () => {
      const current = await inspect();
      if (current.directory.dev !== directory.dev || current.directory.ino !== directory.ino ||
          current.file.dev !== file.dev || current.file.ino !== file.ino || current.file.mode !== file.mode ||
          !(await readFile(path)).equals(contents)) {
        throw new Error('Project configuration changed during apply');
      }
      await writeAtomic(path, body, file.mode & 0o777);
    });
    return { applied: apply, roles: describe(loaded) };
  };
  return apply ? withLease(root, 'role-project-default', prepare) : prepare();
}

export async function roleCli([command, ...args]: string[]): Promise<number> {
  if (!command || command === '--help') {
    console.log('agent-workflow role show|set|clear|default [--project DIR] [--plan-key KEY | --run ID] [--role dev|qa|fix] [--json]');
    console.log('agent-workflow role check --run ID --role qa [--project DIR] [--global FILE] [--runtime R --model M --effort E --where TARGET] [--json]');
    console.log('只读检查原 QA、拟选 QA、授权和交接。可选字段仅用于本次检查。');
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
  if (command === 'check') {
    if (!values.run || selected !== 'qa' || planKey !== undefined || values.override !== undefined || values.apply || values['also-fix']) {
      throw new Error('Use role check with --run ID --role qa and optional role fields');
    }
    const original = await readReverifyRun(root, values.run);
    const authority = await reverifyAuthority(opts);
    const plan = original.saved.recipe.planKey;
    const previous = hasPatch ? await readTaskOverrides(root, plan) : undefined;
    const loaded = await loadConfig(hasPatch
      ? { ...opts, override: { ...previous, qa: { ...previous?.qa, ...patch } } }
      : { ...opts, planKey: plan });
    if (hasPatch) {
      validateRoles(loaded);
      loaded.overrideSnapshot();
    }
    const result = await checkReverify(opts, original, authority, loaded);
    if (values.json) print(result);
    else {
      const roleLine = (label: string, qa: typeof result.originalQa) => qa
        ? `${label} ${qa.runtime}:${qa.model} · ${qa.where} · ${qa.environment} · ${qa.host} · 强度 ${qa.requestedEffort ?? '默认'}`
        : `${label} ${result.originalQaDetail}`;
      const { authorization, handoff, budget } = result;
      const source = authorization.source === 'gitlab' ? 'GitLab 凭据属主' : '本机系统用户';
      console.log(redactText([
        `运行 ${result.runId} · ${result.planKey} · ${result.stage}`,
        roleLine('原 QA', result.originalQa), roleLine('拟选 QA', result.proposedQa),
        `${source} ${authorization.actor ?? '未知'} · ${authorization.allowed ? '已授权' : '未授权'}`,
        authorization.diagnostic, handoff.detail,
        budget && `复验次数 ${budget.usedAttempts}/${budget.limit}`,
        result.detail,
      ].filter(Boolean).join('\n'), environmentSecrets()));
    }
    return result.authorization.allowed && ['ready', 'waiting'].includes(result.handoff.status) ? 0 : 1;
  }
  if (values.apply && command !== 'default' || values['also-fix'] && (command !== 'set' || selected !== 'dev') ||
      command !== 'show' && (values.run !== undefined || values.override !== undefined) ||
      (command === 'show' || command === 'clear') && hasPatch) throw new Error('Role options do not match the subcommand');
  if (command === 'show') {
    const loaded = await loadConfig({ ...opts, overridePath: values.override, planKey, runId: values.run });
    return print({ temporaryOverride: loaded.overrideKind !== 'default', overrideSource: loaded.overrideKind, projectConfigSource: loaded.projectSource, roles: describe(loaded) });
  }
  if (command === 'clear' && planKey) {
    await verifyExternalBinding(root, opts.globalPath);
    const remaining = await clearTaskOverrides(root, planKey, selected);
    return print({ cleared: selected ?? 'all', temporaryOverride: Object.keys(remaining).length > 0 });
  }
  if (!selected || !hasPatch) throw new Error('A role and at least one changed field are required');
  if (command === 'default' && planKey === undefined) return print(await projectDefault(root, opts, selected, patch, Boolean(values.apply)));
  if (command !== 'set' || !planKey) throw new Error('Use role set or clear with --plan-key, or role default without it');
  await verifyExternalBinding(root, opts.globalPath);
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
