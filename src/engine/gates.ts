import { posix } from 'node:path';
import { validateAcceptance, validateContract } from '../contracts/validator.js';
import { git, gitDiffEntries, isSha, readBlob, resolveCommit, type GitDiffEntry } from '../integrations/git.js';
import { formatDiagnostic } from './recipe-checks.js';

export interface GateResult { exitCode: 0 | 1 | 2; reasons: string[]; }
export interface DesignApproval { specRevision: string; designRef: string; }
export interface TestDiffJustification { spec_revision: string; design_ref: string; reason: string; approved?: DesignApproval; }
export interface WriteScope {
  kind: 'development' | 'product_defect' | 'test_defect' | 'manual';
  write_paths: readonly string[]; forbidden_paths?: readonly string[]; allowed_files?: readonly string[];
}

const shaPattern = /^[0-9a-f]{40}$/;
const badTestName = /(issue|bug|fix|bugfix|pr|ticket)-?\d+|\d{8}/i;
const requireSha = (value: string, label: string) => { if (typeof value !== 'string' || value.length !== 40 || !shaPattern.test(value)) throw new Error(`Invalid ${label} SHA`); };

export function relativePath(path: string, allowTrailingSlash = false): string {
  if (typeof path !== 'string' || /[\\:\u0000-\u001f\u007f]/u.test(path)) throw new Error('Expected a safe repository-relative path');
  const trimmed = allowTrailingSlash ? path.replace(/\/$/, '') : path;
  if (trimmed.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Error('Expected a safe repository-relative path');
  }
  return trimmed;
}

function designPath(ref: string): { path: string; anchor?: string } {
  const [pathname, anchor, extra] = ref.split('#'), path = relativePath(pathname ?? '');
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

export function isTest(path: string): boolean {
  const testDirectory = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(path);
  const name = posix.basename(path);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^test_.*|_test)\.py$/i.test(name) ||
    (testDirectory && /\.(?:[cm]?[jt]sx?|go|py|rb|sh|java|rs|cs|php|vue)$/i.test(name));
}

// Keep historical root fixtures (including text data). Elsewhere use the
// same test classification as the assertion gate, including colocated tests.
function isTestRepair(path: string): boolean {
  if (path.startsWith('tests/')) return true;
  if (path.endsWith('.go')) return path.endsWith('_test.go');
  return isTest(path);
}

export const under = (path: string, root: string) => path === root || path.startsWith(root + '/');
const forbidden = (path: string, roots: readonly string[]) =>
  roots.some(root => under(path, root) || under(root, path));

/** Describe test repair scope for the fixer. The static gate checks each changed file independently. */
export async function testRepairPaths(repo: string, head: string, scope: WriteScope,
  { baseSha, maxConcreteFiles = 32 }: { baseSha?: string; maxConcreteFiles?: number } = {},
): Promise<string[]> {
  const roots = scope.write_paths.map(path => relativePath(path, true));
  const denied = (scope.forbidden_paths ?? []).map(path => relativePath(path, true));
  const eligible = (path: string) => roots.some(root => under(path, root)) &&
    !forbidden(path, denied) && isTestRepair(path);
  if (scope.allowed_files) return scope.allowed_files.map(path => relativePath(path)).filter(eligible);
  const paths = new Set<string>(), mixed: string[] = [];
  for (const root of roots) {
    if (denied.some(path => under(root, path))) continue;
    if (/(?:^|\/)(?:tests?|__tests__|specs?)$/i.test(root)) paths.add(root + '/');
    else if (eligible(root)) paths.add(root);
    else mixed.push(root);
  }
  if (!mixed.length) return [...paths];

  const tracked = (await git(repo, ['ls-tree', '-r', '--name-only', '-z', head, '--',
    ...mixed.map(root => ':(literal)' + root)])).split('\0');
  const dirs = [...paths].filter(path => path.endsWith('/'));
  const concrete: string[] = [];
  for (const path of tracked) {
    if (!eligible(path) || paths.has(path) || dirs.some(dir => path.startsWith(dir))) continue;
    concrete.push(path);
    if (concrete.length > maxConcreteFiles) break;
  }
  const compact = concrete.length > maxConcreteFiles;
  if (!compact && (paths.size > 0 || concrete.length > 0)) return [...paths, ...concrete];

  const explicitDirs = new Set(roots.filter((_, i) => scope.write_paths[i]!.endsWith('/')));
  const globs = mixed.filter(root => explicitDirs.has(root) || tracked.some(path => path.startsWith(root + '/')))
    .map(root => `${root}/**/*{_test.go,.test.*,.spec.*,test_*.py}`);
  const changed = compact && baseSha && isSha(baseSha) && baseSha !== head
    ? await gitDiffEntries(repo, baseSha, head).catch(() => []) : [];
  const priority = changed.filter(({ status, path }) => (status === 'A' || status === 'M') && eligible(path))
    .slice(0, maxConcreteFiles).map(({ path }) => path);
  return [...new Set([...priority, ...paths, ...globs])];
}

const REGEX_PREFIX_PUNCT = new Set(['(', '[', '{', ',', ';', ':', '?', '!', '~', '=', '+', '-', '*', '%', '&', '|', '^']);
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'await', 'yield', 'do', 'else',
]);
const IDENT_RE = /[\p{L}\p{N}_$]+/yu;

function scanQuoted(source: string, start: number, quote: string): number {
  let cursor = start + 1;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (ch === '\\') { cursor += 2; continue; }
    if (ch === quote) return cursor + 1;
    cursor++;
  }
  return source.length;
}

function scanRegexLiteral(source: string, start: number): number | undefined {
  let cursor = start + 1, inClass = false;
  while (cursor < source.length) {
    const ch = source[cursor]!;
    if (ch === '\r' || ch === '\n') return undefined;
    if (ch === '\\') {
      if (cursor + 1 >= source.length || source[cursor + 1] === '\r' || source[cursor + 1] === '\n') return undefined;
      cursor += 2;
      continue;
    }
    if (ch === '[') inClass = true;
    else if (ch === ']' && inClass) inClass = false;
    else if (ch === '/' && !inClass) {
      cursor++;
      while (cursor < source.length && /[A-Za-z]/.test(source[cursor]!)) cursor++;
      return cursor;
    }
    cursor++;
  }
  return undefined;
}

function lex(source: string): string[] {
  // Keep literal contents in fingerprints; comment text and formatting do not authorize a matcher change.
  const tokens: string[] = [];
  let i = 0, atLineStart = true;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\v' || ch === '\f') { i++; continue; }
    if (ch === '\r' || ch === '\n') { atLineStart = true; i++; continue; }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      atLineStart = false;
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\r' && source[i] !== '\n') i++;
      continue;
    }
    if (atLineStart && ch === '#') {
      while (i < source.length && source[i] !== '\r' && source[i] !== '\n') i++;
      continue;
    }
    atLineStart = false;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = scanQuoted(source, i, ch);
      tokens.push(source.slice(i, end));
      i = end;
      continue;
    }
    if (ch === '/') {
      const prev = tokens.at(-1), prev2 = tokens.at(-2);
      const allowsRegex = prev === undefined || REGEX_PREFIX_PUNCT.has(prev) ||
        (prev === '>' && prev2 === '=') || REGEX_PREFIX_KEYWORDS.has(prev);
      const end = allowsRegex ? scanRegexLiteral(source, i) : undefined;
      if (end !== undefined) { tokens.push(source.slice(i, end)); i = end; continue; }
    }
    IDENT_RE.lastIndex = i;
    const ident = IDENT_RE.exec(source)?.[0];
    if (ident) { tokens.push(ident); i += ident.length; continue; }
    tokens.push(ch);
    i++;
  }
  return tokens;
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
  const tokens = lex(source), assertions: string[] = [], suppressions: string[] = [];
  const scopes: string[] = [], callScopes: string[] = [], testOptions: boolean[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '{') {
      scopes.push(contextBeforeBrace(tokens, index));
      testOptions.push(tokens[index - 1] === ',' && tokens[index - 3] === '(' &&
        /^["'`]/.test(tokens[index - 2] ?? '') && Boolean(callScopes.at(-1)));
    } else if (token === '}') { scopes.pop(); testOptions.pop(); }
    if (token === '(') {
      const name = tokens[index - 1] ?? '', title = tokens[index + 1] ?? '';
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
  const redlines: string[] = [], naming: string[] = [];
  let justified: boolean | undefined;
  for (const { path, status } of entries) {
    if (!isTest(path)) continue;
    if (status === 'D' || status === 'T') { redlines.push(formatDiagnostic('AW_TEST_REDLINE', `Removed or replaced existing test file: ${path}`)); continue; }
    if (status === 'A' && badTestName.test(posix.basename(path))) naming.push(formatDiagnostic('AW_INVALID_TEST_FILENAME', `Invalid test filename: ${path}`));
    if (status !== 'A' && status !== 'M') { redlines.push(formatDiagnostic('AW_TEST_REDLINE', `Cannot inspect committed test change: ${path}`)); continue; }
    try {
      const [before, after] = await Promise.all([status === 'A' ? '' : readBlob(repo, baseSha, path), readBlob(repo, headSha, path)]);
      const previous = protectedCalls(before), current = protectedCalls(after);
      if (hasNew(current.suppressions, previous.suppressions)) redlines.push(formatDiagnostic('AW_TEST_REDLINE', `Added skip/only: ${path}`));
      if (hasNew(previous.assertions, current.assertions)) {
        justified ??= await isApprovedJustification(repo, headSha, rationale);
        if (!justified) redlines.push(formatDiagnostic('AW_TEST_REDLINE', `Removed or changed an existing assertion: ${path}`));
      }
    } catch { redlines.push(formatDiagnostic('AW_TEST_REDLINE', `Cannot inspect committed test file: ${path}`)); }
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
    if (forbidden(path, forbiddenPaths)) {
      forbiddenReasons.push(formatDiagnostic('AW_FORBIDDEN_PATH', `Touched forbidden path: ${path}`));
      continue;
    }
    const inScope = writePaths.some(root => under(path, root));
    if (!inScope || (allowedFiles && !allowedFiles.has(path)) ||
        (scope.kind === 'test_defect' && !isTestRepair(path))) {
      reasons.push(formatDiagnostic('AW_WRITE_SCOPE', `Write outside ${scope.kind} scope: ${path}`));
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
  return { exitCode: writes.exitCode || test.exitCode, reasons: [...test.reasons, ...writes.reasons] };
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
