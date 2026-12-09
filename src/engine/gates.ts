import { posix } from 'node:path';
import { validateAcceptance, validateContract } from '../contracts/validator.js';
import { git, gitDiffEntries, isSha, readBlob, resolveCommit, type GitDiffEntry } from '../integrations/git.js';

export interface GateResult {
  exitCode: 0 | 1 | 2;
  reasons: string[];
}

export interface DesignApproval {
  specRevision: string;
  designRef: string;
}

export interface TestDiffJustification {
  spec_revision: string;
  design_ref: string;
  reason: string;
  approved?: DesignApproval;
}

export interface WriteScope {
  kind: 'development' | 'product_defect' | 'test_defect' | 'manual';
  write_paths: readonly string[];
  forbidden_paths?: readonly string[];
  allowed_files?: readonly string[];
}

const shaPattern = /^[0-9a-f]{40}$/;
const badTestName = /(issue|bug|fix|bugfix|pr|ticket)-?\d+|\d{8}/i;

function requireSha(value: string, label: string): void {
  if (typeof value !== 'string' || value.length !== 40 || !shaPattern.test(value)) {
    throw new Error(`Invalid ${label} SHA`);
  }
}

function relativePath(path: string, allowTrailingSlash = false): string {
  if (typeof path !== 'string' || /[\\:\u0000-\u001f\u007f]/u.test(path)) {
    throw new Error('Expected a safe repository-relative path');
  }
  const trimmed = allowTrailingSlash ? path.replace(/\/$/, '') : path;
  if (trimmed.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Expected a safe repository-relative path');
  }
  return trimmed;
}

function designPath(ref: string): { path: string; anchor?: string } {
  const [pathname, anchor, extra] = ref.split('#');
  const path = relativePath(pathname ?? '');
  if (!path.toLowerCase().endsWith('.md') || extra !== undefined || anchor === '') {
    throw new Error('Design reference must identify a Markdown document and optional heading');
  }
  return { path, anchor };
}

function verifyHeading(document: string, anchor?: string): void {
  if (!anchor) return;
  const slug = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/gu, '-');
  const decoded = decodeURIComponent(anchor);
  if (!document.split('\n').some(line => {
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/u.exec(line)?.[1];
    return heading !== undefined && slug(heading) === slug(decoded);
  })) throw new Error('Approved design heading is missing');
}

export async function designGate(repo: string, baseRef: string, approval: DesignApproval): Promise<string> {
  requireSha(approval.specRevision, 'design');
  const { path, anchor } = designPath(approval.designRef);
  const baseSha = isSha(baseRef) ? baseRef : await resolveCommit(repo, baseRef);
  if (baseSha === approval.specRevision) {
    verifyHeading(await readBlob(repo, baseSha, path), anchor);
    return baseSha;
  }
  const [approved, active] = await Promise.all([
    readBlob(repo, approval.specRevision, path), readBlob(repo, baseSha, path),
    git(repo, ['merge-base', '--is-ancestor', approval.specRevision, baseSha]),
  ]);
  verifyHeading(approved, anchor);
  if (active !== approved) throw new Error('Design baseline is stale; approve the changed document');
  return approval.specRevision;
}

export async function assertDesignUnchanged(repo: string, approvedBase: string, candidateSha: string, designRef: string): Promise<void> {
  const { path } = designPath(designRef);
  requireSha(approvedBase, 'approved base');
  requireSha(candidateSha, 'candidate');
  const delta = await git(repo, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv',
    approvedBase + '^{commit}', candidateSha + '^{commit}', '--', `:(literal)${path}`]);
  if (delta) throw new Error('Design baseline is stale; approve the changed document');
}

function isTest(path: string): boolean {
  const testDirectory = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(path);
  const name = posix.basename(path);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^test_.*|_test)\.py$/i.test(name) ||
    (testDirectory && /\.(?:[cm]?[jt]sx?|go|py|rb|sh|java|rs|cs|php|vue)$/i.test(name));
}

function lex(source: string): string[] {
  // Keep literal contents in fingerprints; comment text and formatting do not authorize a matcher change.
  const tokens = source.match(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|^[ \t]*#[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[\p{L}\p{N}_$]+|[^\s]/gmu) ?? [];
  return tokens.filter(token => !/^(?:\/\/|\/\*|\s*#)/u.test(token));
}

function callEnd(tokens: string[], start: number): number {
  let cursor = start + 1;
  while (cursor < tokens.length) {
    if (tokens[cursor] === '.' && /^[$\w]+$/.test(tokens[cursor + 1] ?? '')) {
      cursor += 2;
      continue;
    }
    if (tokens[cursor] === '?' && tokens[cursor + 1] === '.' && /^[$\w]+$/.test(tokens[cursor + 2] ?? '')) {
      cursor += 3;
      continue;
    }
    if (tokens[cursor] !== '(') break;
    let depth = 0;
    do {
      if (tokens[cursor] === '(') depth++;
      if (tokens[cursor] === ')') depth--;
      cursor++;
    } while (depth > 0 && cursor < tokens.length);
  }
  return cursor;
}

function assertionStart(tokens: string[], index: number): boolean {
  const name = tokens[index] ?? '';
  if (/^(?:expect|assert|assertEquals?|assertTrue|assertFalse|assertThrows|should|require)$/.test(name)) {
    return tokens[index + 1] === '.' || tokens[index + 1] === '(';
  }
  return tokens[index + 1] === '.' &&
    /^(?:Fatalf?|Errorf?|Fail(?:Now)?|assert\w*|equal|same|ok|notOk|throws|rejects)$/.test(tokens[index + 2] ?? '') &&
    /^(?:t|tt|self|suite|test)$/.test(name);
}

function contextBeforeBrace(tokens: string[], at: number): string {
  // Bind failure/assertion signatures to enclosing control conditions and named test cases.
  let end = at - 1;
  if (tokens[end] === '>') end -= 2; // JS arrow callback
  if (tokens[end] === ')') {
    let depth = 1;
    for (let start = end - 1; start >= 0; start--) {
      if (tokens[start] === ')') depth++;
      if (tokens[start] === '(' && --depth === 0) {
        if (/^(?:if|for|while|switch)$/.test(tokens[start - 1] ?? '')) {
          return tokens.slice(start - 1, end + 1).join(' ');
        }
        break;
      }
    }
  }
  if (at > 0 && tokens[at - 1] === 'else') return 'else';
  // Go condition syntax has no enclosing parentheses.
  for (let start = at - 1; start >= 0; start--) {
    const token = tokens[start];
    if (token === '{' || token === '}' || token === ';') break;
    if (token === 'if' || token === 'for' || token === 'switch') {
      return tokens.slice(start, at).join(' ');
    }
    if (/^(?:test|it|describe|suite|Run)$/.test(token ?? '') &&
        tokens[start + 1] === '(' && /^["'`]/.test(tokens[start + 2] ?? '')) {
      return tokens.slice(start, start + 3).join(' ');
    }
  }
  return '';
}

function inlineGuard(tokens: string[], start: number): string {
  const end = tokens[start - 1] === 'await' ? start - 2 : start - 1;
  if (tokens[end] !== ')') return '';
  let depth = 1;
  for (let index = end - 1; index >= 0; index--) {
    if (tokens[index] === ')') depth++;
    if (tokens[index] === '(' && --depth === 0) {
      return /^(?:if|for|while)$/.test(tokens[index - 1] ?? '') ? tokens.slice(index - 1, end + 1).join(' ') : '';
    }
  }
  return '';
}

function protectedCalls(source: string): { assertions: string[]; suppressions: string[] } {
  const tokens = lex(source);
  const assertions: string[] = [];
  const suppressions: string[] = [];
  const scopes: string[] = [];
  const callScopes: string[] = [];
  const testOptions: boolean[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '{') {
      scopes.push(contextBeforeBrace(tokens, index));
      testOptions.push(tokens[index - 1] === ',' && tokens[index - 3] === '(' &&
        /^["'`]/.test(tokens[index - 2] ?? '') && Boolean(callScopes.at(-1)));
    } else if (token === '}') {
      scopes.pop();
      testOptions.pop();
    }
    if (token === '(') {
      const name = tokens[index - 1] ?? '';
      const title = tokens[index + 1] ?? '';
      callScopes.push(/^(?:test|it|describe|suite|Run)$/.test(name) && /^["'`]/.test(title) ? `${name} ${title}` : '');
    } else if (token === ')') callScopes.pop();
    const option = /^(?:skip|only|todo|'(?:skip|only|todo)'|"(?:skip|only|todo)")$/.test(token);
    const suppression =
      (option && testOptions.at(-1) && tokens[index + 1] === ':' && tokens[index + 2] !== 'false') ||
      (option && tokens[index - 1] === '[' && tokens[index + 1] === ']' && tokens[index + 2] === '(' &&
        /^(?:test|it|describe|suite)$/.test(tokens[index - 2] ?? '')) ||
      (tokens[index - 1] === '.' && /^(?:only|skip|Skip|Skipf|SkipNow)$/.test(token)) ||
      (/^(?:fit|fdescribe|xit|xdescribe|xspecify)$/.test(token) && tokens[index + 1] === '(');
    const assertion = assertionStart(tokens, index);
    if (suppression || assertion) {
      const start = suppression && tokens[index - 1] === '.' && index > 1 ? index - 2 : index;
      const signature = JSON.stringify([
        ...scopes.filter(Boolean), ...callScopes.filter(Boolean), inlineGuard(tokens, start),
        tokens.slice(start, callEnd(tokens, start)).join(' '),
      ]);
      if (suppression) suppressions.push(signature);
      if (assertion) assertions.push(signature);
    }
  }
  return { assertions, suppressions };
}

function hasNew(signatures: string[], previous: string[]): boolean {
  const counts = new Map<string, number>();
  for (const signature of previous) counts.set(signature, (counts.get(signature) ?? 0) + 1);
  return signatures.some(signature => {
    const copies = counts.get(signature) ?? 0;
    counts.set(signature, copies - 1);
    return copies <= 0;
  });
}

async function isApprovedJustification(repo: string, head: string, rationale?: TestDiffJustification): Promise<boolean> {
  if (!rationale?.approved || typeof rationale.reason !== 'string' || !rationale.reason.trim() ||
      rationale.spec_revision !== rationale.approved.specRevision) return false;
  try {
    const proposed = designPath(rationale.design_ref);
    const approved = designPath(rationale.approved.designRef);
    if (proposed.path !== approved.path || (approved.anchor && proposed.anchor !== approved.anchor)) return false;
    await designGate(repo, head, { specRevision: rationale.spec_revision, designRef: rationale.design_ref });
    return true;
  } catch {
    return false;
  }
}

/** Compare committed test content. Conservatively review changes to protected matcher calls and their conditions. */
export async function checkTestTamperingGate(
  repo: string, base: string, head: string, rationale?: TestDiffJustification,
): Promise<GateResult> {
  const [baseSha, headSha] = await Promise.all([
    isSha(base) ? base : resolveCommit(repo, base), isSha(head) ? head : resolveCommit(repo, head),
  ]);
  return testChanges(repo, baseSha, headSha, await gitDiffEntries(repo, baseSha, headSha), rationale);
}

async function testChanges(repo: string, baseSha: string, headSha: string, entries: readonly GitDiffEntry[],
  rationale?: TestDiffJustification): Promise<GateResult> {
  const redlines: string[] = [];
  const naming: string[] = [];
  let justified: boolean | undefined;
  for (const { path, status } of entries) {
    if (!isTest(path)) continue;
    if (status === 'D' || status === 'T') {
      redlines.push(`Removed or replaced existing test file: ${path}`);
      continue;
    }
    if (badTestName.test(posix.basename(path))) naming.push(`Invalid test filename: ${path}`);
    if (status !== 'A' && status !== 'M') {
      redlines.push(`Cannot inspect committed test change: ${path}`);
      continue;
    }
    try {
      const [before, after] = await Promise.all([
        status === 'A' ? '' : readBlob(repo, baseSha, path), readBlob(repo, headSha, path),
      ]);
      const previous = protectedCalls(before);
      const current = protectedCalls(after);
      if (hasNew(current.suppressions, previous.suppressions)) redlines.push(`Added skip/only: ${path}`);
      if (hasNew(previous.assertions, current.assertions)) {
        justified ??= await isApprovedJustification(repo, headSha, rationale);
        if (!justified) redlines.push(`Removed or changed an existing assertion: ${path}`);
      }
    } catch {
      redlines.push(`Cannot inspect committed test file: ${path}`);
    }
  }
  return redlines.length ? { exitCode: 2, reasons: [...redlines, ...naming] }
    : naming.length ? { exitCode: 1, reasons: naming } : { exitCode: 0, reasons: [] };
}

/** A directory prefix must match a complete path segment. An allowed_files entry is always an exact file. */
export async function checkWriteScopeGate(repo: string, base: string, head: string, scope: WriteScope): Promise<GateResult> {
  return writeScope(await gitDiffEntries(repo, base, head), scope);
}

function writeScope(entries: readonly GitDiffEntry[], scope: WriteScope): GateResult {
  if (!['development', 'product_defect', 'test_defect', 'manual'].includes(scope.kind)) {
    throw new Error('Unknown write scope');
  }
  const writePaths = scope.write_paths.map(path => relativePath(path, true));
  const forbiddenPaths = (scope.forbidden_paths ?? []).map(path => relativePath(path, true));
  const allowedFiles = scope.allowed_files && new Set(scope.allowed_files.map(path => relativePath(path)));
  const forbiddenReasons: string[] = [];
  const reasons: string[] = [];
  for (const entry of entries) {
    const path = relativePath(entry.path);
    if (forbiddenPaths.some(forbidden => path === forbidden || path.startsWith(`${forbidden}/`) || forbidden.startsWith(`${path}/`))) {
      forbiddenReasons.push(`Touched forbidden path: ${path}`);
      continue;
    }
    const inScope = writePaths.some(allowed => path === allowed || path.startsWith(`${allowed}/`));
    if (!inScope || (allowedFiles && !allowedFiles.has(path)) ||
        (scope.kind === 'test_defect' && !path.startsWith('tests/'))) {
      reasons.push(`Write outside ${scope.kind} scope: ${path}`);
    }
  }
  if (forbiddenReasons.length > 0) return { exitCode: 2, reasons: [...forbiddenReasons, ...reasons] };
  return { exitCode: reasons.length ? 1 : 0, reasons };
}

export async function checkStaticDelta(repo: string, base: string, head: string, scope: WriteScope,
  rationale?: TestDiffJustification): Promise<GateResult> {
  const changes = await gitDiffEntries(repo, base, head);
  const test = await testChanges(repo, base, head, changes, rationale);
  if (test.exitCode === 2) return test;
  const writes = writeScope(changes, scope);
  return { exitCode: test.exitCode || writes.exitCode, reasons: [...test.reasons, ...writes.reasons] };
}

type ReceiptIdentity = { candidateSha: string; clientRequestId: string };

function receiptExitCode(value: unknown, expected: ReceiptIdentity): number | undefined {
  const result = value as {
    exitCode?: unknown; candidateSha?: unknown; clientRequestId?: unknown; timedOut?: unknown;
    aborted?: unknown; transportUncertain?: unknown;
  } | null;
  if (typeof result?.exitCode === 'number' && Number.isInteger(result.exitCode) &&
      result.timedOut === false && result.aborted === false && !result.transportUncertain &&
      result.candidateSha === expected.candidateSha && result.clientRequestId === expected.clientRequestId) {
    return result.exitCode;
  }
}

export function evidenceReceiptGate(value: unknown, expected: ReceiptIdentity): number {
  const exitCode = receiptExitCode(value, expected);
  if (exitCode === undefined) throw new Error('QA evidence needs a complete receipt from the current candidate');
  return exitCode;
}

export function selfCheckGate(value: unknown, expected: ReceiptIdentity): void {
  if (receiptExitCode(value, expected) !== 0) {
    throw new Error('Self-check needs a successful, complete receipt from the current candidate');
  }
}

export function handoffGate(value: unknown, expected: {
  requestId: string; candidateSha: string; specRevision: string; planKey?: string; expectedBuildId?: string;
}): void {
  validateContract('handoff', value);
  const handoff = value as Record<string, unknown>;
  if (handoff.request_id !== expected.requestId || handoff.commit_sha !== expected.candidateSha ||
      handoff.spec_revision !== expected.specRevision ||
      (expected.planKey !== undefined && handoff.plan_key !== expected.planKey) ||
      (expected.expectedBuildId !== undefined && handoff.build_id !== expected.expectedBuildId)) {
    throw new Error('Handoff identity does not match the authorized candidate, design or build');
  }
}

export async function acceptanceGate(value: unknown, expected: {
  candidateSha: string; requiredAcceptanceIds: readonly string[]; evidenceRoot: string;
  expectedBuildId?: string; requestId?: string;
}): Promise<void> {
  if (expected.requestId !== undefined && (value as { request_id?: unknown } | null)?.request_id !== expected.requestId) {
    throw new Error('Acceptance request ID mismatch');
  }
  await validateAcceptance(value, expected);
}

export function mergeHeadGate(headSha: string, passedQaSha: string): {
  status: 'passed' | 'stale'; nextStage: 'AwaitingMerge' | 'StaticGating';
} {
  requireSha(headSha, 'MR head');
  requireSha(passedQaSha, 'QA');
  return headSha === passedQaSha
    ? { status: 'passed', nextStage: 'AwaitingMerge' }
    : { status: 'stale', nextStage: 'StaticGating' };
}
