import { constants, type Stats } from 'node:fs';
import { lstat, link, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const frameworkRoot = fileURLToPath(new URL('../../', import.meta.url));
const runtimeRule = '/.agent-runtime/';
const businessTemplates = {
  'AGENTS.md': 'AGENTS.md',
  'CLAUDE.md': 'CLAUDE.md',
  '.workflow/agents.yaml': 'config/agents.example.yaml',
  '.workflow/project.yaml': 'config/project.example.yaml',
};

export interface InitOptions {
  mode: 'init' | 'sync';
  dryRun?: boolean;
}

export interface InitAction {
  path: string;
  action: 'create' | 'update' | 'append' | 'unchanged' | 'preserve';
}

interface Operation extends InitAction {
  content?: Buffer;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function inspect(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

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

async function targetParent(root: string, relative: string, create: boolean): Promise<string> {
  let path = root;
  for (const component of relative.split('/').slice(0, -1)) {
    path = join(path, component);
    let info = await inspect(path);
    if (!info && create) {
      try {
        await mkdir(path);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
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
  } finally {
    await file.close();
  }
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
    if (entry.isFile() && /^[a-z0-9-]+\.md$/.test(entry.name)) {
      paths.push(`.agents/references/${entry.name}`);
    }
  }
  return paths.sort();
}

function ignoreAddition(content: Buffer): Buffer | undefined {
  const text = content.toString('utf8');
  const rules = text.split(/\r?\n/).map(line => line.trimEnd());
  const lastRule = rules.filter(rule => /^!?\/?\.agent-runtime\/?$/.test(rule)).at(-1);
  if (lastRule && !lastRule.startsWith('!')) return undefined;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return Buffer.from(`${content.length && !text.endsWith('\n') ? eol : ''}${runtimeRule}${eol}`);
}

async function operations(root: string, mode: InitOptions['mode']): Promise<Operation[]> {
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
    } else {
      result.push({ path, action: 'create', content: await sourceFile(template) });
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
  } finally {
    await file.close();
  }
}

async function install(root: string, operation: Operation): Promise<void> {
  if (!operation.content || operation.action === 'unchanged' || operation.action === 'preserve') return;
  const path = join(root, operation.path);
  if (operation.action === 'append') {
    await appendIgnore(path);
    return;
  }
  const parent = await targetParent(root, operation.path, true);
  const scratch = await mkdtemp(join(parent, '.agent-workflow-init-'));
  try {
    const staging = join(scratch, 'payload');
    await writeFile(staging, operation.content, { flag: 'wx' });
    if (operation.action === 'update') {
      await rename(staging, path);
    } else {
      try {
        await link(staging, path);
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        // Another initializer or the project owner already created this file.
        return;
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function initProject(projectDir: string, options: InitOptions): Promise<InitAction[]> {
  const root = await resolveRoot(resolve(projectDir));
  const changes = await operations(root, options.mode);
  if (!options.dryRun) {
    await mkdir(root, { recursive: true });
    if (!(await inspect(root))?.isDirectory()) throw new Error(`Unsafe project directory: ${root}`);
    for (const operation of changes) await install(root, operation);
  }
  return changes.map(({ path, action }) => ({ path, action }));
}
