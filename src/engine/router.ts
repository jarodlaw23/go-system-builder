import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { environmentSecrets, redactText } from '../adapters/process-tree.js';

export type DesignDepth = 'system' | 'module' | 'feature' | 'arch' | 'bug_fix' | 'quick_change';
export type EvidenceLevel = 1 | 2 | 3 | 4;
type Track = 'A' | 'B' | 'C';
const finance = /金额|收款|库存|幂等|并发|迁移|\b(?:money|payment|receipt|ledger|inventory|idempotency|concurren\w*|migration)\b/iu;
const access = /权限|租户|鉴权|越权|\b(?:permission|tenant|access[- ]control|auth\w*)\b/iu;
const interaction = /界面|页面|交互|表单|\b(?:ui|form|browser|workflow)\b/iu;
const referenceRoot = '.agents/references/';

export function routeDesign(task: { depth: DesignDepth; risks: readonly string[]; title?: string; description?: string }) {
  const text = [task.title, task.description, ...task.risks].join(' ');
  const transactional = finance.test(text);
  const restricted = access.test(text);
  const critical = transactional || restricted;
  const shallow = task.depth === 'quick_change' || task.depth === 'bug_fix';
  const depth = critical && shallow ? 'feature' : task.depth;
  const destination = !critical && depth === 'quick_change' ? 'develop'
    : !critical && depth === 'bug_fix' ? 'fix' : 'design';
  const system = depth === 'system' || depth === 'arch';
  const architecture = system || (transactional && restricted) ? 'advanced' : critical || depth === 'module'
    ? 'lightweight-ddd' : 'simple';
  const tracks: Track[] = [];
  const references = new Set<string>();
  if (destination === 'design') {
    references.add('design-router-and-tracks.md');
    if (critical || system) {
      tracks.push('A', 'B');
      references.add('domain-modeling.md').add('database-change.md').add('security-review.md')
        .add('state-machine-and-events.md');
    } else {
      tracks.push('A');
      if (architecture === 'lightweight-ddd') references.add('domain-modeling.md');
    }
    if (interaction.test(text)) {
      tracks.push('C');
      references.add('ui-prototype-seam.md');
    }
  }
  return { depth, destination, architecture, tracks, references: [...references].map(name => referenceRoot + name) };
}

export function routeTest(input: {
  requiredAcceptanceIds: readonly string[];
  risks?: readonly string[];
  supplementCommandIds?: readonly string[];
}) {
  const text = (input.risks ?? []).join(' ');
  const riskLevel = finance.test(text) || access.test(text) ? 'high' : interaction.test(text) ? 'medium' : 'low';
  const evidenceLevel: EvidenceLevel = riskLevel === 'high' ? 4 : riskLevel === 'medium' ? 3 : 2;
  return {
    riskLevel, evidenceLevel, requiredAcceptanceIds: [...new Set(input.requiredAcceptanceIds)],
    supplementCommandIds: [...new Set(input.supplementCommandIds ?? [])],
  };
}

export interface EvidenceRef { level: EvidenceLevel; path: string; acceptanceId?: string }
export type LoadedEvidence = EvidenceRef & { text: string };

function clipUtf8(value: string, limit: number): string {
  let size = 0;
  let result = '';
  for (const char of value) {
    size += Buffer.byteLength(char);
    if (size > limit) break;
    result += char;
  }
  return result;
}

export async function loadEvidence(
  root: string, refs: readonly EvidenceRef[], maxLevel: EvidenceLevel, maxBytes = 4096,
): Promise<LoadedEvidence[]> {
  if (![1, 2, 3, 4].includes(maxLevel)) throw new Error('Evidence level must be L1–L4');
  const selected = refs.filter(ref => ref.level <= maxLevel).sort((a, b) => a.level - b.level);
  if (!selected.length) return [];
  if (selected.length > 64) throw new Error('Too many evidence references');
  const base = await realpath(root);
  const secrets = environmentSecrets();
  const evidence: LoadedEvidence[] = [];
  let remainder = maxBytes;
  for (const ref of selected) {
    if (![1, 2, 3, 4].includes(ref.level) || ref.path.length > 512 ||
        /[:\\\u0000-\u001f]/u.test(ref.path) || ref.path.split('/').some(p => !p || p === '.' || p === '..')) {
      throw new Error('Invalid evidence reference');
    }
    if (redactText(ref.path, secrets) !== ref.path || (ref.acceptanceId !== undefined &&
        !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(ref.acceptanceId))) {
      throw new Error('Unsafe evidence metadata');
    }
    const path = await realpath(resolve(base, ref.path));
    const offset = relative(base, path);
    if (!offset || offset === '..' || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
      throw new Error('Evidence is outside the authorized directory');
    }
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1) throw new Error('Evidence must be an ordinary isolated file');
      // Keep raw binary and oversized artifacts out of the prompt, even at L3.
      const buffer = Buffer.alloc(65_537);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (info.size >= buffer.length || bytesRead >= buffer.length || bytesRead !== info.size) continue;
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      text = clipUtf8(redactText(text, secrets), remainder);
      evidence.push({ ...ref, text });
      remainder -= Buffer.byteLength(text);
      if (!remainder) break;
    } finally {
      await file.close();
    }
  }
  return evidence;
}
