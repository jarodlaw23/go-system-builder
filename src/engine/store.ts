import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const noFollow = constants.O_NOFOLLOW || 0;
const fileMode = 0o600;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function jsonLine(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('State and events must be JSON values');
  return `${json}\n`;
}

async function readText(path: string): Promise<string | undefined> {
  let file;
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`Unsafe state file: ${path}`);
    file = await open(path, constants.O_RDONLY | noFollow);
    if (!(await file.stat()).isFile()) throw new Error(`Unsafe state file: ${path}`);
    return await file.readFile('utf8');
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  } finally {
    await file?.close();
  }
}

export class FileStateStore {
  private readonly root: string;

  constructor(projectRoot: string) {
    this.root = resolve(projectRoot);
  }

  private async runDirectory(runId: string, create: boolean): Promise<string | undefined> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runId) ||
        /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(runId)) {
      throw new Error(`Invalid run ID: ${runId}`);
    }
    let path = this.root;
    if (!(await lstat(path)).isDirectory()) throw new Error(`Unsafe project directory: ${path}`);
    for (const directory of ['.agent-runtime', 'runs', runId]) {
      path = join(path, directory);
      if (create) {
        try {
          await mkdir(path, { mode: 0o700 });
        } catch (error) {
          if (errorCode(error) !== 'EEXIST') throw error;
        }
      }
      try {
        if (!(await lstat(path)).isDirectory()) throw new Error(`Unsafe run directory: ${path}`);
      } catch (error) {
        if (!create && errorCode(error) === 'ENOENT') return undefined;
        throw error;
      }
    }
    return path;
  }

  async readState<T = unknown>(runId: string): Promise<T | undefined> {
    const directory = await this.runDirectory(runId, false);
    const contents = directory ? await readText(join(directory, 'state.json')) : undefined;
    return contents === undefined ? undefined : JSON.parse(contents) as T;
  }

  async writeState(runId: string, state: unknown): Promise<void> {
    await this.writeArtifact(runId, 'state.json', jsonLine(state));
  }

  async artifactDirectory(runId: string): Promise<string> {
    const directory = await this.runDirectory(runId, true);
    if (!directory) throw new Error('Unable to create run directory');
    return directory;
  }

  async readArtifact(runId: string, name: string): Promise<string | undefined> {
    this.assertArtifactName(name);
    const directory = await this.runDirectory(runId, false);
    return directory ? readText(join(directory, name)) : undefined;
  }

  private assertArtifactName(name: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name) || name.endsWith('.') || name.includes('\n')) {
      throw new Error('Invalid artifact name');
    }
  }

  async writeArtifact(runId: string, name: string, contents: string): Promise<void> {
    this.assertArtifactName(name);
    const directory = await this.runDirectory(runId, true);
    if (!directory) throw new Error('Unable to create run directory');
    const scratch = await mkdtemp(join(directory, '.state-'));
    try {
      const temporary = join(scratch, 'state.json');
      const file = await open(temporary, 'wx', fileMode);
      try {
        await file.writeFile(contents);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(directory, name));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async appendEvent(runId: string, event: unknown): Promise<void> {
    const contents = Buffer.from(jsonLine(event));
    const directory = await this.runDirectory(runId, true);
    if (!directory) throw new Error('Unable to create run directory');
    const path = join(directory, 'events.jsonl');
    try {
      if (!(await lstat(path)).isFile()) throw new Error(`Unsafe events file: ${path}`);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw error;
    }
    const file = await open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow, fileMode);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error(`Unsafe events file: ${path}`);
      const result = await file.write(contents);
      if (result.bytesWritten !== contents.length) throw new Error(`Incomplete event append: ${path}`);
      await file.sync();
    } finally {
      await file.close();
    }
  }

  async readEvents<T = unknown>(runId: string): Promise<T[]> {
    const directory = await this.runDirectory(runId, false);
    const contents = directory ? await readText(join(directory, 'events.jsonl')) : undefined;
    if (!contents) return [];
    if (!contents.endsWith('\n')) throw new Error(`Truncated event log for ${runId}`);
    return contents.slice(0, -1).split('\n').map(line => JSON.parse(line) as T);
  }
}
