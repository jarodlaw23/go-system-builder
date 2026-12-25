import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix } from 'node:path';
import { environmentSecrets, REDACTED, redactText } from '../adapters/process-tree.js';
import { git, gitDiffEntries, isSha, resolveCommit, type GitDiffEntry } from '../integrations/git.js';
import type { TaskSpec } from '../integrations/task-backend.js';
import { checkTestTamperingGate, type DesignApproval } from './gates.js';
import { clipUtf8, safePromptText } from './prompt-builder.js';

const MAX_BASELINE_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_CHANGED_FILES_BYTES = 256 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOT_FILES = 128;
const MAX_SNAPSHOT_TOTAL_BYTES = 4 * 1024 * 1024;
const MAX_INLINE_METADATA_BYTES = 899;
const controlCharacters = /[\u0000-\u001f\u007f]/;

export interface StaticTestGateSummary {
  passed: boolean;
  exit_code: number;
  justification_provided: boolean;
  reasons?: string[];
}

export interface QaBaselineMetadata {
  baseline_bundle: {
    full_diff_path: string | null;
    full_diff_truncated: boolean;
    diff_redacted: boolean;
    changed_files_path: string;
    changed_files_total: number;
    changed_files_list_truncated: boolean;
    baseline_root: string;
    snapshots_complete: boolean;
    skipped_snapshots: number;
    redacted_snapshots: number;
  };
  static_test_gate: StaticTestGateSummary;
}

export interface QaBaselineBundle {
  dir: string;
  metadata: QaBaselineMetadata;
  cleanup(): Promise<void>;
}

async function setTreePermissions(path: string, readonly: boolean): Promise<void> {
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    if (!readonly) await chmod(path, 0o700);
    for (const name of await readdir(path)) await setTreePermissions(join(path, name), readonly);
    if (readonly) await chmod(path, 0o500);
  } else if (stat.isFile()) {
    await chmod(path, readonly ? 0o400 : 0o600);
  }
}

async function removeBundle(dir: string): Promise<void> {
  try {
    await setTreePermissions(dir, false);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Match the static gate's test classification when ordering snapshots.
function isTest(path: string): boolean {
  const testDirectory = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(path);
  const name = posix.basename(path);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^test_.*|_test)\.py$/i.test(name) ||
    (testDirectory && /\.(?:[cm]?[jt]sx?|go|py|rb|sh|java|rs|cs|php|vue)$/i.test(name));
}

function snapshotPriority({ path, status }: GitDiffEntry): number {
  return (isTest(path) ? 0 : 2) + (status === 'D' ? 0 : 1);
}

function safeSnapshotPath(path: string, secrets: readonly string[]): boolean {
  return !/[\\:]/.test(path) && !controlCharacters.test(path) && !path.split('/').some(segment =>
    !segment || /^(?:\.|\.\.|\.git|\.claude|claude\.md|claude\.local\.md|agents\.md|\.agents|\.codex|\.gemini|gemini\.md|\.cursor)$/i.test(segment) ||
    (process.platform === 'win32' && /[. ]$/.test(segment))) && redactText(path, secrets) === path;
}

async function writeEvidence(path: string, text: string): Promise<void> {
  const file = await open(path, 'wx', 0o400);
  try {
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
  } catch (error) {
    await chmod(path, 0o600);
    await rm(path, { force: true });
    throw error;
  }
}

function redactDiff(raw: string, secrets: readonly string[]): string {
  const redacted = redactText(raw, secrets);
  const mask = `"${REDACTED}"`;
  if (!redacted.includes(`\n${mask}`)) return redacted;
  const originalLines = raw.split('\n');
  const lines = redacted.split('\n');
  if (lines.length !== originalLines.length) return redacted;
  return lines.map((line, index) => {
    const original = originalLines[index]!;
    // A key ending at a newline can cause the redactor to consume just the next line's diff marker.
    // Restore the marker when what follows is a delimiter and the entire payload survived redaction.
    if (/^[+-][ \t]*[{}\[\],;]/.test(original) && line === mask + original.slice(1)) {
      return original[0] + line.slice(mask.length);
    }
    return line;
  }).join('\n');
}

async function writeDiff(repo: string, baseSha: string, candidateSha: string, dir: string, secrets: readonly string[]) {
  try {
    const raw = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
      '--no-relative', '--no-color', `${baseSha}^{commit}`, `${candidateSha}^{commit}`, '--']);
    const redacted = redactDiff(raw, secrets);
    const path = join(dir, 'candidate.diff');
    await writeEvidence(path, clipUtf8(redacted, MAX_BASELINE_DIFF_BYTES));
    return { full_diff_path: path, full_diff_truncated: Buffer.byteLength(redacted) > MAX_BASELINE_DIFF_BYTES,
      diff_redacted: redacted !== raw };
  } catch {
    return { full_diff_path: null, full_diff_truncated: true, diff_redacted: false };
  }
}

async function writeSnapshots(repo: string, baseSha: string, entries: GitDiffEntry[], root: string, secrets: readonly string[]) {
  const listing = await git(repo, ['ls-tree', '-r', '--long', '-z', '--full-tree', `${baseSha}^{commit}`]);
  const blobs = new Map<string, { oid: string; size: number }>();
  for (const row of listing.split('\0')) {
    const match = /^(?:100644|100755) blob ([0-9a-f]{40})\s+(\d+)\t([\s\S]+)$/.exec(row);
    if (match) blobs.set(match[3]!, { oid: match[1]!, size: Number(match[2]) });
  }

  let written = 0, bytes = 0, skipped = 0, masked = 0;
  const oldFiles = entries.filter(entry => entry.status !== 'A').sort((a, b) => snapshotPriority(a) - snapshotPriority(b));
  for (const { path } of oldFiles) {
    const blob = blobs.get(path);
    if (!blob || blob.size > MAX_SNAPSHOT_FILE_BYTES || written >= MAX_SNAPSHOT_FILES ||
        bytes + blob.size > MAX_SNAPSHOT_TOTAL_BYTES || !safeSnapshotPath(path, secrets)) {
      skipped++;
      continue;
    }
    try {
      const raw = await git(repo, ['cat-file', 'blob', blob.oid]);
      if (raw.includes('\0')) {
        skipped++;
        continue;
      }
      const redacted = redactText(raw, secrets);
      const text = clipUtf8(redacted, MAX_SNAPSHOT_FILE_BYTES);
      const size = Buffer.byteLength(text);
      if (bytes + size > MAX_SNAPSHOT_TOTAL_BYTES) {
        skipped++;
        continue;
      }
      const target = join(root, ...path.split('/'));
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeEvidence(target, text);
      written++;
      bytes += size;
      if (redacted !== raw) masked++;
      if (text !== redacted) skipped++;
    } catch {
      skipped++;
    }
  }
  return { snapshots_complete: skipped === 0, skipped_snapshots: skipped, redacted_snapshots: masked };
}

export async function prepareQaBaselineBundle(options: {
  repo: string; baseSha: string; candidateSha: string; task: TaskSpec; approval: DesignApproval; secrets?: readonly string[];
  onDiagnostic?: (reason: string) => void;
}): Promise<QaBaselineBundle | undefined> {
  const { repo, baseSha, candidateSha, task, approval, onDiagnostic } = options;
  if (!isSha(baseSha) || !isSha(candidateSha) || baseSha === candidateSha) return undefined;
  const baseSecrets = options.secrets ?? environmentSecrets();
  const lines = baseSecrets.flatMap(value => value.split(/\r?\n/)).map(line => line.trim()).filter(line => line.length >= 8);
  const secrets = [...new Set([...baseSecrets, ...lines])];
  let scratch: string | undefined;
  try {
    await Promise.all([resolveCommit(repo, baseSha), resolveCommit(repo, candidateSha)]);
    scratch = await mkdtemp(join(tmpdir(), 'aw-qa-base-'));
    const dir = scratch = await realpath(scratch);
    if (!isAbsolute(dir) || dir.startsWith('-') || controlCharacters.test(dir) || redactText(dir, secrets) !== dir ||
        dir.split(/[\\/]/).some(part => ['.agent-runtime', '.git', '.claude'].includes(part.toLowerCase()))) {
      throw new Error('Invalid QA baseline directory');
    }

    const diff = await writeDiff(repo, baseSha, candidateSha, dir, secrets);
    const entries = await gitDiffEntries(repo, baseSha, candidateSha);
    const changedFilesPath = join(dir, 'changed-files.txt');
    const list = redactText(entries.map(({ status, path }) => `${status}\t${path}`).join('\n'), secrets);
    await writeEvidence(changedFilesPath, clipUtf8(list, MAX_CHANGED_FILES_BYTES));

    const baselineRoot = join(dir, 'baseline');
    await mkdir(baselineRoot, { mode: 0o700 });
    const snapshots = await writeSnapshots(repo, baseSha, entries, baselineRoot, secrets);
    const justification = task.test_diff_justification ? { ...task.test_diff_justification, approved: approval } : undefined;
    const gate = await checkTestTamperingGate(repo, baseSha, candidateSha, justification);
    const summary: StaticTestGateSummary = {
      passed: gate.exitCode === 0, exit_code: gate.exitCode, justification_provided: Boolean(justification),
    };
    const metadata: QaBaselineMetadata = {
      baseline_bundle: {
        ...diff, changed_files_path: changedFilesPath, changed_files_total: entries.length,
        changed_files_list_truncated: Buffer.byteLength(list) > MAX_CHANGED_FILES_BYTES,
        baseline_root: baselineRoot, ...snapshots,
      },
      static_test_gate: summary,
    };
    const metadataBytes = () => Buffer.byteLength(JSON.stringify(metadata));
    if (metadataBytes() > MAX_INLINE_METADATA_BYTES) throw new Error('QA baseline paths exceed metadata budget');
    if (gate.exitCode !== 0 && gate.reasons.length) {
      const reasons: string[] = [];
      summary.reasons = reasons;
      for (const reason of gate.reasons.slice(0, 8)) {
        reasons.push(safePromptText(reason, secrets, 200));
        if (metadataBytes() > MAX_INLINE_METADATA_BYTES) {
          reasons.pop();
          break;
        }
      }
      if (!reasons.length) delete summary.reasons;
    }

    await setTreePermissions(dir, true);
    let removal: Promise<void> | undefined;
    return { dir, metadata, cleanup: () => removal ??= removeBundle(dir).catch(error => { removal = undefined; throw error; }) };
  } catch (error) {
    if (scratch) await removeBundle(scratch);
    if (onDiagnostic) {
      const reason = error instanceof Error ? error.message : 'Unexpected build failure';
      const message = redactText(`QA baseline bundle unavailable: ${reason}`, secrets)
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
      onDiagnostic(clipUtf8(message, 240));
    }
    return undefined;
  }
}
