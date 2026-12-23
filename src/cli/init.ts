import { constants, type Stats } from 'node:fs';
import { access, lstat, link, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, userInfo } from 'node:os';
import { basename, delimiter, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { defaultGlobalConfig, ensureBuiltinRuntime, localEnvironment, type AgentConfig } from '../config/loader.js';
import { verifyExternalBinding } from '../config/registry.js';
import { validateContract } from '../contracts/validator.js';
import { errorCode } from '../engine/lease.js';

const frameworkRoot = fileURLToPath(new URL('../../', import.meta.url));
const runtimeRule = '/.agent-runtime/';
const businessTemplates = { 'AGENTS.md': 'AGENTS.md', 'CLAUDE.md': 'CLAUDE.md', 'docs/README.md': 'templates/docs-readme.md',
  '.workflow/agents.yaml': 'config/agents.example.yaml', '.workflow/project.yaml': 'config/project.example.yaml' };

export interface InitOptions { mode: 'init' | 'sync'; dryRun?: boolean; minimal?: boolean; }
export interface InitAction { path: string; action: 'create' | 'update' | 'append' | 'unchanged' | 'preserve'; }
interface Operation extends InitAction { content?: Buffer; }

const inspect = (path: string): Promise<Stats | undefined> =>
  lstat(path).catch(error => { if (errorCode(error) !== 'ENOENT') throw error; return undefined; });

// Canonicalize the requested root so platform aliases such as /tmp still work.
// Inside the root, every managed component is checked without following links.
async function resolveRoot(path: string, isTarget = true): Promise<string> {
  const info = await inspect(path);
  if (info) {
    if (info.isDirectory()) return realpath(path);
    if (!isTarget && info.isSymbolicLink()) {
      const canonical = await realpath(path);
      if ((await inspect(canonical))?.isDirectory()) return canonical;
    }
    throw new Error(`Expected a project directory: ${path}`);
  }
  return join(await resolveRoot(dirname(path), false), basename(path));
}

async function targetParent(root: string, relative: string, create: boolean, mode?: number): Promise<string> {
  let path = root;
  for (const component of relative.split('/').slice(0, -1)) {
    path = join(path, component);
    let info = await inspect(path);
    if (!info && create) {
      await mkdir(path, { mode }).catch(error => { if (errorCode(error) !== 'EEXIST') throw error; });
      info = await inspect(path);
    }
    if (info && !info.isDirectory()) throw new Error(`Unsafe managed directory: ${path}`);
  }
  return path;
}

async function readRegular(path: string): Promise<Buffer | undefined> {
  const info = await inspect(path);
  if (!info) return undefined;
  if (!info.isFile()) throw new Error(`Expected an ordinary file: ${path}`);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    if (!(await file.stat()).isFile()) throw new Error(`Expected an ordinary file: ${path}`);
    return await file.readFile();
  } finally { await file.close(); }
}

async function sourceFile(path: string): Promise<Buffer> {
  const content = await readRegular(join(frameworkRoot, path));
  if (!content) throw new Error(`Framework payload missing: ${path}`);
  return content;
}

async function syncPaths(): Promise<string[]> {
  const paths = ['templates/implementation-plan.md'];
  for (const host of ['.agents', '.claude']) {
    const skills = `${host}/skills`;
    for (const entry of await readdir(join(frameworkRoot, skills), { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^project-[a-z0-9-]+$/.test(entry.name)) continue;
      const skill = `${skills}/${entry.name}`;
      paths.push(`${skill}/SKILL.md`);
      if (host === '.agents') paths.push(`${skill}/agents/openai.yaml`);
    }
  }
  for (const entry of await readdir(join(frameworkRoot, '.agents/references'), { withFileTypes: true })) {
    if (entry.isFile() && /^[a-z0-9-]+\.md$/.test(entry.name)) paths.push(`.agents/references/${entry.name}`);
  }
  return paths.sort();
}

export async function frameworkVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(join(frameworkRoot, 'package.json'), 'utf8'));
  return `fw-v${pkg.version}`;
}

async function projectFile(root: string, path: string) {
  let target = root;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const info = await inspect(target);
    if (!info || index === parts.length - 1 || !info.isDirectory()) {
      return { target, info, obstructed: !!info && index < parts.length - 1 };
    }
  }
  throw new Error('Expected a managed project path');
}

export async function inspectProjectSources(projectDir: string) {
  const root = await realpath(projectDir);
  const counts = { 'framework-only': 0, 'in-repo-synced': 0, 'in-repo-drifted': 0 };
  const items = [];
  for (const path of await syncPaths()) {
    const { target, info, obstructed } = await projectFile(root, path);
    const status = !info ? 'framework-only' : !obstructed && info.isFile() &&
      (await readRegular(target))?.equals(await sourceFile(path)) ? 'in-repo-synced' : 'in-repo-drifted';
    counts[status]++;
    items.push({ path, status });
  }
  const businessEntries = [];
  for (const path of ['AGENTS.md', 'CLAUDE.md', 'docs/README.md']) {
    const { info, obstructed } = await projectFile(root, path);
    const status = !info ? 'missing' : obstructed || !info.isFile() ? 'in-repo-drifted' : 'preserved';
    businessEntries.push({ path, status } as const);
  }
  return { frameworkVersion: await frameworkVersion(), frameworkPath: frameworkRoot,
    managedAssets: { counts, items }, businessEntries };
}

function ignoreAddition(content: Buffer): Buffer | undefined {
  const text = content.toString('utf8');
  const rules = text.split(/\r?\n/).map(line => line.trimEnd());
  const lastRule = rules.filter(rule => /^!?\/?\.agent-runtime\/?$/.test(rule)).at(-1);
  if (lastRule && !lastRule.startsWith('!')) return undefined;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return Buffer.from(`${content.length && !text.endsWith('\n') ? eol : ''}${runtimeRule}${eol}`);
}

async function minimalProject(root: string): Promise<Buffer> {
  const test = (await inspect(join(root, 'go.mod')))?.isFile() ? '[go, test, ./...]'
    : (await inspect(join(root, 'package.json')))?.isFile() ? '[npm, test]'
    : JSON.stringify(['node', '-e', 'console.error("Configure the project test command"); process.exitCode = 1']);
  return Buffer.from(`checks:
  test: ${test}
# gitlab:
#   api_base_url: https://gitlab.example.invalid/api/v4
#   project_id: example/project
#   token_env: WORKFLOW_GITLAB_TOKEN
`);
}

export async function detectStackSuggestions(root: string): Promise<string[]> {
  const usable = async (dir: string) => (await lstat(dir)).isDirectory() &&
    await access(dir, constants.R_OK | constants.X_OK).then(() => true, () => false);
  const known = [
    ['pyproject.toml', '[python, -m, pytest]'],
    ['Cargo.toml', '[cargo, test]'],
    ['Makefile', '[make, test]'],
    ['go.mod', '[go, test, ./...]'],
    ['package.json', '[npm, test]'],
  ] as const;
  const suggestions: string[] = [];
  for (const subdir of ['', 'server', 'web', 'backend', 'frontend']) {
    const directory = join(root, subdir);
    if (!await usable(directory).catch(() => false)) {
      if (!subdir) return [];
      continue;
    }
    const manifests = (await Promise.all(known.map(async ([name, command]) =>
      (await lstat(join(directory, name)).catch(() => undefined))?.isFile() ? { name, command } : undefined)))
      .filter(entry => entry !== undefined);
    for (const { name, command } of manifests) {
      if (!subdir && manifests.length === 1 && (name === 'go.mod' || name === 'package.json')) continue;
      suggestions.push(`Suggested checks: ${subdir ? subdir + '/' : ''}${name} → ${command}`);
    }
  }
  return suggestions;
}

async function operations(root: string, { mode, minimal }: InitOptions): Promise<Operation[]> {
  const result: Operation[] = [];
  for (const path of await syncPaths()) {
    await targetParent(root, path, false);
    const current = await readRegular(join(root, path));
    const content = await sourceFile(path);
    const action = current === undefined ? 'create' : current.equals(content) ? 'unchanged' : 'update';
    result.push({ path, action, content });
  }
  if (mode === 'sync') return result;
  for (const [path, template] of Object.entries(businessTemplates)) {
    await targetParent(root, path, false);
    if (await inspect(join(root, path))) {
      result.push({ path, action: 'preserve' });
    } else if (!minimal || path !== '.workflow/agents.yaml') {
      const content = minimal && path === '.workflow/project.yaml' ? await minimalProject(root) : await sourceFile(template);
      result.push({ path, action: 'create', content });
    }
  }
  const ignore = await readRegular(join(root, '.gitignore'));
  const addition = ignoreAddition(ignore ?? Buffer.alloc(0));
  result.push({
    path: '.gitignore',
    action: !ignore ? 'create' : addition ? 'append' : 'unchanged',
    content: addition,
  });
  return result;
}

async function appendIgnore(path: string): Promise<void> {
  const file = await open(path, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW || 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Unsafe .gitignore: ${path}`);
    const addition = ignoreAddition(await file.readFile());
    if (addition) await file.writeFile(addition);
  } finally { await file.close(); }
}

async function install(root: string, operation: Operation): Promise<void> {
  if (!operation.content || operation.action === 'unchanged' || operation.action === 'preserve') return;
  const path = join(root, operation.path);
  if (operation.action === 'append') { await appendIgnore(path); return; }
  const parent = await targetParent(root, operation.path, true);
  const scratch = await mkdtemp(join(parent, '.agent-workflow-init-'));
  try {
    const staging = join(scratch, 'payload');
    await writeFile(staging, operation.content, { flag: 'wx' });
    if (operation.action === 'update') { await rename(staging, path); }
    else {
      try { await link(staging, path); } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        // Another initializer or the project owner already created this file.
        return;
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function initProject(projectDir: string, options: InitOptions): Promise<InitAction[]> {
  const root = await resolveRoot(resolve(projectDir));
  if (options.mode === 'init' && await verifyExternalBinding(root)) {
    throw new Error('Project already uses an external binding. Use sync for managed assets or unbind before init.');
  }
  const changes = await operations(root, options);
  if (!options.dryRun) {
    await mkdir(root, { recursive: true });
    if (!(await inspect(root))?.isDirectory()) throw new Error(`Unsafe project directory: ${root}`);
    for (const operation of changes) await install(root, operation);
  }
  return changes.map(({ path, action }) => ({ path, action }));
}

export interface SetupOptions { dev?: string; qa?: string; autoFix?: boolean }

const cliKinds = ['codex', 'claude', 'agy', 'zcode'] as const;

function parseRoleSpec(raw: string, flag: string) {
  const index = raw.indexOf(':');
  const runtime = index > 0 ? raw.slice(0, index).trim() : '';
  const model = index > 0 ? raw.slice(index + 1).trim() : '';
  if (!runtime || !model) throw new Error(`${flag} must use RUNTIME:MODEL format`);
  if (runtime !== 'mock' && !cliKinds.includes(runtime as (typeof cliKinds)[number])) {
    throw new Error(`Unsupported runtime in ${flag}: ${runtime}`);
  }
  return { runtime, model };
}

async function setupConfig(options: SetupOptions = {}): Promise<AgentConfig> {
  const runtimes: AgentConfig['runtimes'] = { mock: { kind: 'mock' } };
  const directories = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const kind of cliKinds) {
    const executable = process.platform === 'win32' ? `${kind}.exe` : kind;
    for (const directory of directories) {
      const candidate = join(directory, executable);
      const info = await stat(candidate).catch(() => undefined);
      if (info?.isFile() && await access(candidate, constants.X_OK).then(() => true, () => false)) {
        runtimes[kind] = { kind, binary_path: executable };
        break;
      }
    }
  }
  const config: AgentConfig = {
    default_profile: 'demo', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username], runtimes,
    profiles: { demo: { model: 'receipt-fixture', runtime: 'mock', agent_host: 'developer', tool_profile: 'no-tools',
      execution_target: 'deterministic-mock', environment_target: 'isolated-demo' } },
    agent_hosts: { developer: { kind: 'local' } },
    tool_profiles: { 'dev-write': { allowed_tools: ['workspace-write'] }, 'qa-readonly': { allowed_tools: [] },
      'no-tools': { allowed_tools: [] } },
    execution_targets: { 'deterministic-mock': { kind: 'mock' } },
    environment_targets: { 'isolated-demo': localEnvironment('synthetic-demo') },
  };
  if (options.dev === undefined && options.qa === undefined && !options.autoFix) return config;

  config.execution_targets['project-local'] = { kind: 'local', commands: {} };
  config.environment_targets['isolated-project'] = localEnvironment('local-project');
  for (const role of ['dev', 'qa'] as const) {
    const raw = options[role];
    if (raw === undefined) continue;
    const { runtime, model } = parseRoleSpec(raw, `--${role}`);
    ensureBuiltinRuntime(config.runtimes, runtime);
    const profile = {
      model, runtime, agent_host: 'developer', tool_profile: role === 'qa' ? 'qa-readonly' : 'dev-write',
      execution_target: 'project-local', environment_target: 'isolated-project',
    };
    config.profiles[role] = profile;
    if (role === 'dev') {
      config.profiles.fix = { ...profile };
      config.default_profile = 'dev';
    }
  }
  if (options.autoFix) config.auto_fix = true;
  return config;
}

async function resolveManagedTarget(pathOption: string, homeDir: string) {
  const path = resolve(pathOption);
  // Trust the selected home and platform temp roots; check each managed component beneath them.
  let base = parse(path).root;
  for (const candidate of [homeDir, ...(process.platform === 'darwin' ? ['/tmp', '/var'] : [])]) {
    if (path.startsWith(candidate + sep) && await inspect(candidate)) { base = candidate; break; }
  }
  const root = await realpath(base), managed = relative(base, path).split(sep).join('/');
  const parent = await targetParent(root, managed, false);
  return { path, root, managed, target: join(parent, basename(path)) };
}

async function atomicPublishPrivate(
  target: string, root: string, managed: string, data: string | Buffer, replace: boolean, onExists: () => Error,
) {
  const parent = await targetParent(root, managed, true, 0o700);
  const scratch = await mkdtemp(join(parent, '.agent-workflow-setup-'));
  try {
    const staging = join(scratch, 'payload');
    const file = await open(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
    try { await file.chmod(0o600); await file.writeFile(data); await file.sync(); } finally { await file.close(); }
    if (replace) {
      const current = await inspect(target);
      if (current && !current.isFile()) throw new Error(`Expected an ordinary file: ${target}`);
      await rename(staging, target);
    } else {
      // Publish without a race between checking for an existing file and creating it.
      await link(staging, target);
    }
  } catch (error) {
    if (errorCode(error) === 'EEXIST') throw onExists();
    throw error;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function setupGlobal(pathOption?: string, force = false, options: SetupOptions = {}): Promise<string> {
  const defaults = defaultGlobalConfig();
  const { path, root, managed, target } = await resolveManagedTarget(pathOption === undefined ? defaults.path : pathOption, defaults.home);
  const exists = await inspect(target);
  const alreadyExists = () => new Error(`Config already exists: ${path}. Use --force to replace it.`);
  if (exists && !force) throw alreadyExists();
  if (exists && !exists.isFile()) throw new Error(`Expected an ordinary file: ${path}`);
  const config = await setupConfig(options);
  validateContract('agent-config', config);
  const payload = '# For a native runtime, copy profiles.demo and set runtime and model to your verified choices.\n' + YAML.stringify(config);
  await atomicPublishPrivate(target, root, managed, payload, force, alreadyExists);
  return path;
}

const botMarkerStart = '<!-- agent-workflow:orca-bot:start -->';
const botMarkerEnd = '<!-- agent-workflow:orca-bot:end -->';

async function botSoulTarget(botName: string, homeDir: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(botName)) throw new Error('Invalid Orca bot name');
  return resolveManagedTarget(join(homeDir, '.orca', 'bots', botName, 'SOUL.md'), homeDir);
}

async function botSoulBlock() {
  const block = (await sourceFile('templates/orca/bot-soul.md')).toString('utf8').trim();
  if (!block.startsWith(botMarkerStart) || !block.endsWith(botMarkerEnd)) throw new Error('Invalid framework Orca bot template markers');
  return block;
}

function botBlockRange(current: string) {
  const start = current.indexOf(botMarkerStart), end = current.indexOf(botMarkerEnd);
  const markers = current.match(/<!--\s*agent-workflow:orca-bot:/gu) ?? [];
  if (!markers.length) return undefined;
  if (markers.length !== 2 || start === -1 || end < start ||
      current.indexOf(botMarkerStart, start + 1) !== -1 || current.indexOf(botMarkerEnd, end + 1) !== -1) return null;
  return { start, end: end + botMarkerEnd.length };
}

export async function inspectOrcaBotSoul(botName: string) {
  const { path, target } = await botSoulTarget(botName, defaultGlobalConfig().home);
  const content = await readRegular(target);
  const current = content?.toString('utf8');
  const range = current === undefined ? undefined : botBlockRange(current);
  const status = current === undefined ? 'missing' : range === null ? 'malformed' : range === undefined ? 'unmanaged' :
    current.slice(range.start, range.end) === await botSoulBlock() ? 'current' : 'outdated';
  return { name: botName, path, status };
}

function orcaBotHeader(botName: string, rawProject?: string): string {
  if (rawProject === undefined) {
    return [
      `# ${botName}`, '', '## 受管项目与设计期原型偏好（自定义保留区）', '',
      '- 受管项目：留空则通过 `orca worktree list --json` 动态发现（主力独立业务建议改为仅绑定 1 个目标项目路径）',
      '- 默认 UI 原型执行器：暂留空（确认方案后由主人当次指定 `--agent` / `--model`；确定常用组合后可写在此处）',
    ].join('\n');
  }
  const trimmed = rawProject.trim();
  if (!trimmed || /[\r\n\x00-\x1f\x7f`]/.test(trimmed)) throw new Error(`Invalid Orca bot project path: ${rawProject}`);
  const projectPath = resolve(trimmed), alias = basename(projectPath) || botName;
  return [
    `# ${botName}`, '',
    `你是主人的 \`${alias}\` 专属研发总控管家（单项目专管 Orchestrator），仅负责该项目的设计对齐、原型交接与 \`agent-workflow\` 确定性交付，不主动跨仓操作其他项目。`, '',
    '## 唯一受管项目（自定义保留区）', '',
    `- \`${alias}\` → \`${projectPath}\`（严守单仓边界，保持上下文与 \`MEMORY.md\` 纯净）`, '',
    '## 设计期原型偏好（自定义保留区）', '',
    '- 默认 UI 原型执行器：暂留空（确认方案后由主人当次指定 `--agent` / `--model`；确定常用组合后可写在此处，如 `--agent codex --model <model>`）',
  ].join('\n');
}

/** Safely create or idempotently refresh the framework-managed block inside ~/.orca/bots/<name>/SOUL.md. */
export async function syncOrcaBotSoul(
  botName: string, options: { homeOverride?: string; project?: string } = {},
): Promise<{ path: string; action: 'create' | 'update' | 'append' | 'unchanged' }> {
  const homeDir = options.homeOverride ?? defaultGlobalConfig().home;
  const { path, root, managed, target } = await botSoulTarget(botName, homeDir);
  const header = orcaBotHeader(botName, options.project);
  const exists = await inspect(target);
  if (exists && !exists.isFile()) throw new Error(`Expected an ordinary file: ${path}`);
  const block = await botSoulBlock();
  let action: 'create' | 'update' | 'append' | 'unchanged', next: string;
  if (!exists) {
    action = 'create';
    next = `${header}\n\n${block}\n`;
  } else {
    const current = (await readRegular(target))!.toString('utf8');
    const range = botBlockRange(current);
    if (range === null) {
      throw new Error(`Malformed agent-workflow Orca bot markers in ${path}`);
    }
    if (range) {
      next = current.slice(0, range.start) + block + current.slice(range.end);
      action = next === current ? 'unchanged' : 'update';
    } else {
      const prefix = current.replace(/[\r\n]+$/, '');
      next = `${prefix ? prefix + '\n\n' : ''}${block}\n`;
      action = 'append';
    }
  }
  if (action !== 'unchanged') await atomicPublishPrivate(target, root, managed, next, exists !== undefined, () => new Error(`Orca bot SOUL already exists: ${path}`));
  return { path, action };
}
