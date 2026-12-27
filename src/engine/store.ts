import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { TranscriptEntry } from '../adapters/interface.js';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';
import { errorCode, isSafeId, withLease } from './lease.js';

const noFollow = constants.O_NOFOLLOW || 0, fileMode = 0o600, transcriptLimit = 2 * 1024 * 1024;
const truncation = { type: 'truncated', text: 'Transcript size limit reached' } as const;
const capMarker = Buffer.from(JSON.stringify(truncation) + '\n');
const transcriptWrites = new Map<string, Promise<void>>();
export type StoredTranscript = TranscriptEntry & { time?: string };
export interface Intervention { id: string; created_at: string; stage_hint: string; message: string; fencing_token: string }

function jsonLine(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError('State and events must be JSON values');
  return `${json}\n`;
}

async function readText(path: string): Promise<string | undefined> {
  let file;
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`Unsafe state file: ${path}`);
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
    if (!(await file.stat()).isFile()) throw new Error(`Unsafe state file: ${path}`);
    return await file.readFile('utf8');
  } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  finally { await file?.close(); }
}

export const premergeName = 'premerge-rework.json';
export async function assertNoPremerge(store: FileStateStore, runId: string) {
  if (await store.readArtifact(runId, premergeName) !== undefined) {
    throw new Error('[AW_PREMERGE_RESERVED] 已预留合并前返修。请用相同申请重新预检 rework，按新运行继续。');
  }
}

export class FileStateStore {
  private readonly root: string;
  constructor(projectRoot: string) { this.root = resolve(projectRoot); }

  private async runDirectory(runId: string | undefined, create: boolean): Promise<string | undefined> {
    if (runId !== undefined && !isSafeId(runId)) throw new Error(`Invalid run ID: ${runId}`);
    return this.stateDirectory('runs', runId, create);
  }

  private async stateDirectory(section: 'runs' | 'remote-checks', id: string | undefined, create: boolean): Promise<string | undefined> {
    let path = this.root;
    if (!(await lstat(path)).isDirectory()) throw new Error(`Unsafe project directory: ${path}`);
    for (const directory of ['.agent-runtime', section, ...(id === undefined ? [] : [id])]) {
      path = join(path, directory);
      if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (errorCode(error) !== 'EEXIST') throw error; });
      try { if (!(await lstat(path)).isDirectory()) throw new Error(`Unsafe ${section === 'runs' ? 'run' : 'remote check'} directory: ${path}`); }
      catch (error) { if (!create && errorCode(error) === 'ENOENT') return undefined; throw error; }
    }
    return path;
  }

  async readState<T = unknown>(runId: string): Promise<T | undefined> {
    const dir = await this.runDirectory(runId, false);
    const contents = dir ? await readText(join(dir, 'state.json')) : undefined;
    return contents === undefined ? undefined : JSON.parse(contents) as T;
  }
  writeState(runId: string, state: unknown): Promise<void> { return this.writeArtifact(runId, 'state.json', jsonLine(state)); }

  async readRemoteIntentState<T = unknown>(key: string): Promise<T | undefined> {
    if (!isSafeId(key)) throw new Error('Invalid remote intent key');
    const dir = await this.stateDirectory('remote-checks', key, false);
    const contents = dir ? await readText(join(dir, 'state.json')) : undefined;
    if (contents !== undefined) return JSON.parse(contents) as T;
    const legacyId = 'remote-' + key;
    return isSafeId(legacyId) ? this.readState<T>(legacyId) : undefined;
  }

  async writeRemoteIntentState(key: string, state: unknown): Promise<void> {
    if (!isSafeId(key)) throw new Error('Invalid remote intent key');
    const contents = jsonLine(state);
    const dir = await this.stateDirectory('remote-checks', key, true);
    if (!dir) throw new Error('Unable to create remote check directory');
    await this.replaceArtifact(dir, 'state.json', contents);
  }

  async artifactDirectory(runId: string): Promise<string> {
    const dir = await this.runDirectory(runId, true);
    if (!dir) throw new Error('Unable to create run directory');
    return dir;
  }
  async readArtifact(runId: string, name: string): Promise<string | undefined> {
    this.assertArtifactName(name);
    const dir = await this.runDirectory(runId, false);
    return dir ? readText(join(dir, name)) : undefined;
  }
  private assertArtifactName(name: string): void {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name) || name.endsWith('.') || name.includes('\n')) throw new Error('Invalid artifact name');
  }
  async writeArtifact(runId: string, name: string, contents: string): Promise<void> {
    this.assertArtifactName(name);
    await this.replaceArtifact(await this.artifactDirectory(runId), name, contents);
  }
  private async replaceArtifact(dir: string, name: string, contents: string): Promise<void> {
    const scratch = await mkdtemp(join(dir, '.state-'));
    try {
      const temporary = join(scratch, 'state.json');
      const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, fileMode);
      try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
      await rename(temporary, join(dir, name));
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
  appendEvent(runId: string, event: unknown): Promise<void> { return this.appendLine(runId, 'events.jsonl', Buffer.from(jsonLine(event))); }
  appendIntervention(runId: string, entry: Intervention): Promise<void> {
    return this.appendLine(runId, 'interventions.jsonl', Buffer.from(jsonLine({ ...entry, message: redactText(entry.message, environmentSecrets()) })));
  }
  async readInterventions(runId: string): Promise<Intervention[]> {
    const content = await this.readArtifact(runId, 'interventions.jsonl');
    if (!content) return [];
    if (!content.endsWith('\n')) throw new Error('Incomplete interventions log');
    return content.slice(0, -1).split('\n').map(line => JSON.parse(line));
  }

  async appendTranscript(runId: string, entry: TranscriptEntry): Promise<void> {
    const key = join(this.root, runId);
    const secrets = environmentSecrets();
    const safe = (text?: string) => text === undefined ? undefined : redactText(text, secrets);
    const data = entry.type === truncation.type && entry.text === truncation.text ? capMarker :
      Buffer.from(jsonLine({ type: entry.type, text: safe(entry.text), sessionId: safe(entry.sessionId),
      runtime: safe(entry.runtime), model: safe(entry.model), time: new Date().toISOString() }));
    const lock = 'transcript-' + createHash('sha256').update(runId).digest('hex');
    const append = (transcriptWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(() =>
      withLease(this.root, lock, () => this.appendLine(runId, 'transcript.jsonl', data, true)));
    transcriptWrites.set(key, append);
    try { await append; } finally { if (transcriptWrites.get(key) === append) transcriptWrites.delete(key); }
  }

  private async appendLine(runId: string, name: string, contents: Buffer, capped = false): Promise<void> {
    const path = join(await this.artifactDirectory(runId), name);
    const file = await open(path, (capped ? constants.O_RDWR : constants.O_WRONLY) |
      constants.O_APPEND | constants.O_CREAT | constants.O_NONBLOCK | noFollow, fileMode);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error(`Unsafe append file: ${path}`);
      if (capped && info.size >= capMarker.length) {
        const tail = Buffer.alloc(capMarker.length);
        await file.read(tail, 0, tail.length, info.size - tail.length);
        if (tail.equals(capMarker)) return;
      }
      if (capped && info.size + capMarker.length > transcriptLimit) return;
      const line = capped && info.size + contents.length + capMarker.length > transcriptLimit ? capMarker : contents;
      if ((await file.write(line)).bytesWritten !== line.length) throw new Error(`Incomplete append: ${path}`);
      await file.sync();
    } finally { await file.close(); }
  }

  async readTranscript(runId: string): Promise<StoredTranscript[]> {
    return (await this.readTranscriptChunk(runId, 0)).entries;
  }

  async readTranscriptChunk(runId: string, offset: number, tailBytes = 0): Promise<{ entries: StoredTranscript[]; offset: number }> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid transcript offset');
    if (!Number.isSafeInteger(tailBytes) || tailBytes < 0 || tailBytes > transcriptLimit) throw new Error('Invalid transcript tail size');
    const dir = await this.runDirectory(runId, false);
    let file;
    try {
      if (!dir) return { entries: [], offset };
      file = await open(join(dir, 'transcript.jsonl'), constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > transcriptLimit || info.size < offset) throw new Error('Unsafe transcript file');
      // Include the preceding byte so a tail beginning at a record boundary keeps that record.
      if (tailBytes) offset = Math.max(0, info.size - tailBytes - 1);
      const data = Buffer.alloc(info.size - offset);
      const { bytesRead } = await file.read(data, 0, data.length, offset);
      const read = data.subarray(0, bytesRead);
      const end = read.lastIndexOf(10);
      const begin = tailBytes && info.size > tailBytes ? read.indexOf(10) + 1 : 0;
      return { entries: end < begin ? [] : data.subarray(begin, end).toString('utf8').split('\n').map(line => JSON.parse(line)),
        offset: offset + end + 1 };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { entries: [], offset };
      throw error;
    } finally { await file?.close(); }
  }

  async readTranscriptTail(runId: string, maxBytes = 64 * 1024): Promise<StoredTranscript[]> {
    if (maxBytes <= 0) throw new Error('Invalid transcript tail size');
    return (await this.readTranscriptChunk(runId, 0, maxBytes)).entries;
  }

  async listRunIds(): Promise<string[]> {
    const directory = await this.runDirectory(undefined, false);
    if (!directory) return [];
    return (await readdir(directory, { withFileTypes: true }))
      .filter(item => item.isDirectory() && isSafeId(item.name)).map(item => item.name).sort();
  }

  async listRuns(limit = 20) {
    const directory = await this.runDirectory(undefined, false);
    if (!directory) return [];
    const rows = [];
    for (const runId of await this.listRunIds()) {
      if (/^(?:test-claims|remote|gitlab)-/.test(runId)) continue;
      const modified = (file: string) => lstat(join(directory, runId, file)).then(info => info.isFile() ? info.mtimeMs : 0)
        .catch(error => { if (errorCode(error) === 'ENOENT') return 0; throw error; });
      const state = await this.readState<{ stage?: string; status?: string; qa?: string; actual_model?: string;
        developer?: { actual_model?: string }; sessionId?: string }>(runId);
      if (!state || (!state.stage && !state.status)) continue;
      const updated = Math.max(await modified('state.json'), await modified('transcript.jsonl'));
      rows.push({ runId, stage: state.stage, status: state.status, qa: state.qa, model: state.actual_model ?? state.developer?.actual_model,
        sessionId: state.sessionId, updatedAt: new Date(updated).toISOString() });
    }
    const recent = rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.runId.localeCompare(b.runId)).slice(0, limit);
    for (const run of recent) {
      if (run.model && run.sessionId) continue;
      const entries = await this.readTranscriptTail(run.runId, 256 * 1024);
      run.model ??= entries.findLast(entry => entry.model)?.model;
      run.sessionId ??= entries.findLast(entry => entry.sessionId)?.sessionId;
    }
    return recent;
  }

  async readEvents<T = unknown>(runId: string): Promise<T[]> {
    const directory = await this.runDirectory(runId, false);
    const contents = directory ? await readText(join(directory, 'events.jsonl')) : undefined;
    if (!contents) return [];
    if (!contents.endsWith('\n')) throw new Error(`Truncated event log for ${runId}`);
    return contents.slice(0, -1).split('\n').map(line => JSON.parse(line) as T);
  }
}

export function transcriptSink(store: FileStateStore, runId: string) {
  let last = Promise.resolve();
  let error: unknown;
  let size = 0;
  let capped = false;
  return {
    emit(entry: TranscriptEntry) {
      if (capped || error) return;
      size += Buffer.byteLength(jsonLine(entry));
      capped = size > transcriptLimit;
      last = store.appendTranscript(runId, capped ? truncation : entry).catch(failure => { error ??= failure; });
    },
    async flush() { await last; if (error) throw error; },
  };
}
