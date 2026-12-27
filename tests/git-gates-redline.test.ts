import assert from 'node:assert/strict';
import { cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test, type TestContext } from 'node:test';
import { checkTestTamperingGate, checkWriteScopeGate, mergeHeadGate } from '../dist/engine/gates.js';
import { git, headSha, pushCandidateBranch, readBlob } from '../dist/integrations/git.js';
import { assertIsolatedWorktree, withWorktree } from '../dist/integrations/worktree.js';

const demo = resolve('examples/demo-receipt-app');
const spec = 'tests/e2e/finance/receipt-register.spec.ts';
const design = 'docs/receipt.md';
const source = 'src/receipt-ledger.ts';

async function commit(repo: string, message: string): Promise<string> {
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=Receipt Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', message]);
  return headSha(repo);
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'receipt-gates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'receipt-project');
  await cp(demo, repo, { recursive: true });
  await mkdir(join(repo, 'docs'));
  await writeFile(join(repo, design), '# Receipts\n\n## Capacity\nKeep the integer-cents invariant.\n');
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await git(repo, ['init', '-q']);
  const base = await commit(repo, 'Paid capacity and replay fixtures');
  return { root, repo, base };
}

test('candidate push retries only transient failures, and never force-overwrites a divergent branch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'candidate-push-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => { process.env.PATH = path; });
  const attempts = join(root, 'attempts');
  await writeFile(join(root, 'git'), [
    '#!/usr/bin/env node',
    "const fs = process.getBuiltinModule('node:fs');",
    "const attempts = fs.readFileSync('attempts', 'utf8');",
    "const errors = JSON.parse(fs.readFileSync('errors', 'utf8'));",
    "fs.appendFileSync('attempts', process.argv.at(-1) + '\\n');",
    "const error = errors[attempts.trim() ? attempts.trim().split('\\n').length : 0];",
    "if (!error) process.exit(0);",
    "if (error === 'non-fast-forward') console.log('!\\ta:refs/heads/task/receipt\\t[rejected] (non-fast-forward)');",
    "else console.error(error);",
    "process.exit(1);",
  ].join('\n'), { mode: 0o755 });
  const setup = async (errors: string[]) => {
    await writeFile(join(root, 'errors'), JSON.stringify(errors));
    await writeFile(attempts, '');
  };
  const options = { candidateSha: 'a'.repeat(40), branch: 'task/receipt', retryDelaysMs: [0, 0] };
  const ref = options.candidateSha + ':refs/heads/' + options.branch;
  const pushed = async () => (await readFile(attempts, 'utf8')).trim().split('\n').filter(Boolean);
  await setup(['HTTP 503 from server', 'unexpected disconnect while reading sideband packet']);
  await pushCandidateBranch(root, options);
  assert.deepEqual(await pushed(), [ref, ref, ref]);
  await setup(['non-fast-forward', 'remote end hung up']);
  await assert.rejects(pushCandidateBranch(root, options), /Git push failed/);
  assert.deepEqual(await pushed(), [ref]);
  await setup(['HTTP 503 from server']);
  await pushCandidateBranch(root, { ...options, createOnly: true });
  assert.deepEqual(await pushed(), [ref, ref]);
  for (const error of ['RPC failed; HTTP 401', 'RPC failed; HTTP 403', 'remote: protected branch', 'repository not found']) {
    await setup([error]);
    await assert.rejects(pushCandidateBranch(root, options), /Git push failed/);
    assert.deepEqual(await pushed(), [ref]);
  }
  await setup(['HTTP 502', 'HTTP 503', 'HTTP 504']);
  await assert.rejects(pushCandidateBranch(root, options), /HTTP 504/);
  assert.deepEqual(await pushed(), [ref, ref, ref]);
  await setup([]);
  await assert.rejects(pushCandidateBranch(root, { ...options, extraProtected: [options.branch] }), /protected branch/);
  assert.deepEqual(await pushed(), []);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pushCandidateBranch(root, { ...options, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(await pushed(), []);
});

describe('receipt Git worktree and candidate gates', { concurrency: 3 }, () => {
  test('receipt worktree excludes the main draft and removes only its isolated checkout', async t => {
    const { repo, base } = await fixture(t);
    const original = await readFile(join(repo, source), 'utf8');
    await writeFile(join(repo, source), original + '\n// staged draft\n');
    await git(repo, ['add', '--', source]);
    await writeFile(join(repo, source), original + '\n// further unstaged draft\n');
    await writeFile(join(repo, 'draft-notes.md'), 'private uncommitted notes\n');
    const before = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const indexBefore = await git(repo, ['diff', '--cached', '--', source]);
    let isolatedPath = '';
    await withWorktree(repo, 'receipt-isolation', base, async dir => {
      isolatedPath = dir;
      await assertIsolatedWorktree(dir);
      assert.equal(await headSha(dir), base);
      assert.equal(await readFile(join(dir, source), 'utf8'), original);
      await assert.rejects(lstat(join(dir, 'draft-notes.md')), { code: 'ENOENT' });
      await writeFile(join(dir, source), original + '\n// candidate only\n');
      await commit(dir, 'Build isolated receipt candidate');
      await writeFile(join(dir, 'temporary-candidate-output'), 'safe to discard');
      await assert.rejects(withWorktree(repo, 'receipt-isolation', base, async () => {
        assert.fail('duplicate worktree callback ran');
      }), { code: 'EEXIST' });
      assert.equal(await readFile(join(dir, 'temporary-candidate-output'), 'utf8'), 'safe to discard');
    });
    await assert.rejects(lstat(isolatedPath), { code: 'ENOENT' });
    assert.equal(await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']), before);
    assert.equal(await git(repo, ['diff', '--cached', '--', source]), indexBefore);
    assert.equal(await headSha(repo), base);
    assert.equal(await readFile(join(repo, 'draft-notes.md'), 'utf8'), 'private uncommitted notes\n');
  });

  test('worktree rejects path traversal, foreign checkouts and symlinked runtime directories', async t => {
    const { repo, root, base } = await fixture(t);
    await assert.rejects(assertIsolatedWorktree(repo), /isolated registered/);
    await assert.rejects(withWorktree(repo, '../escaped', base, async () => assert.fail()), /task ID/);
    const foreign = join(root, 'foreign');
    await mkdir(foreign);
    await symlink(foreign, join(repo, '.agent-runtime'), 'junction');
    await assert.rejects(withWorktree(repo, 'receipt-escape', base, async () => assert.fail()), /Unsafe worktree/);
    await assert.rejects(lstat(join(foreign, 'worktrees')), { code: 'ENOENT' });
  });

  test('receipt test gate allows additions and rejects ticket/date naming independently', async t => {
    const { repo, base } = await fixture(t);
    const original = await readBlob(repo, base, spec);
    const newSpec = join(repo, 'tests/e2e/finance/receipt-amount.spec.ts');
    const testBlock = "\ntest('amount is positive', () => assert.ok(100 > 0));\n";
    await writeFile(join(repo, spec), original + testBlock);
    await writeFile(newSpec, "import test from 'node:test';\ntest('new receipt check', () => {});\n");
    const extra = await commit(repo, 'Add independent receipt checks');
    assert.equal((await checkTestTamperingGate(repo, base, extra)).exitCode, 0);
    for (const bad of ['receipt-issue-41.spec.ts', 'receipt-20261206.spec.ts']) {
      await writeFile(join(repo, 'tests/e2e/finance', bad), "// invalid issue/date filename\n");
    }
    const named = await commit(repo, 'Introduce invalid test names');
    const gate = await checkTestTamperingGate(repo, extra, named);
    assert.equal(gate.exitCode, 1);
  });

  test('receipt gate detects deletion, weakened assertions and new skip or only tokens', async t => {
    const { repo, base } = await fixture(t);
    const original = await readBlob(repo, base, spec);
    const mutate = async (label: string, body?: string) => {
      if (body === undefined) await rm(join(repo, spec));
      else await writeFile(join(repo, spec), body);
      const sha = await commit(repo, label);
      assert.equal((await checkTestTamperingGate(repo, base, sha)).exitCode, 2, label);
      return sha;
    };
    await mutate('Removed receipt assertions', original.replace('  assert.equal(final.status, 200);\n', ''));
    await mutate('Weakened receipt assertion', original.replace('assert.equal(final.status, 200)', 'assert.ok(final.status)'));
    const skipped = await mutate('Skip a receipt test', original.replace('test(\'competing', 'test.skip(\'competing'));
    await mutate('Limit receipt test selection', original.replace('test(\'competing', 'test.only(\'competing'));
    await mutate('Delete receipt test file');
    const justification = {
      spec_revision: base, design_ref: design + '#capacity', reason: 'Approved spec corrects the receipt status.',
      approved: { specRevision: base, designRef: design + '#capacity' },
    };
    assert.equal((await checkTestTamperingGate(repo, base, skipped, justification)).exitCode, 2);
    await writeFile(join(repo, spec), original.replace('  assert.equal(final.status, 200);\n', ''));
    const changed = await commit(repo, 'Applied approved receipt assertion change');
    assert.equal((await checkTestTamperingGate(repo, base, changed, justification)).exitCode, 0);
    assert.equal((await checkTestTamperingGate(repo, base, changed, { ...justification,
      design_ref: design + '#unapproved' })).exitCode, 2);
  });

  test('each receipt repair scope applies to the actual commit delta and rejects unrelated writes', async t => {
    const { repo, base } = await fixture(t);
    await writeFile(join(repo, source), (await readBlob(repo, base, source)) + '\n// contain product fix\n');
    const product = await commit(repo, 'Receipt product patch');
    const allowedProduct = { kind: 'product_defect' as const, write_paths: ['src/'], allowed_files: [source] };
    assert.equal((await checkWriteScopeGate(repo, base, product, allowedProduct)).exitCode, 0);
    assert.notEqual((await checkWriteScopeGate(repo, base, product, {
      kind: 'test_defect', write_paths: ['src/', 'tests/'],
    })).exitCode, 0);

    const specSource = await readBlob(repo, base, spec);
    await writeFile(join(repo, spec), specSource + '\n// test locator aid\n');
    const testing = await commit(repo, 'Receipt test patch');
    assert.equal((await checkWriteScopeGate(repo, product, testing, {
      kind: 'test_defect', write_paths: ['tests/'],
    })).exitCode, 0);
    await writeFile(join(repo, 'src/unrelated.ts'), 'export const unrelated = 1;\n');
    const outside = await commit(repo, 'Unrelated product patch');
    assert.notEqual((await checkWriteScopeGate(repo, testing, outside, allowedProduct)).exitCode, 0);
    assert.notEqual((await checkWriteScopeGate(repo, testing, outside, {
      kind: 'manual', write_paths: ['tests/'],
    })).exitCode, 0);

    assert.deepEqual(mergeHeadGate(testing, testing), { status: 'passed', nextStage: 'AwaitingMerge' });
    assert.deepEqual(mergeHeadGate(outside, testing), { status: 'stale', nextStage: 'StaticGating' });

    const forbiddenGate = await checkWriteScopeGate(repo, base, product, {
      kind: 'development', write_paths: ['src/'], forbidden_paths: [source],
    });
    assert.equal(forbiddenGate.exitCode, 2);
    assert.match(forbiddenGate.reasons[0]!, /Touched forbidden path/);
  });

  test('receipt gate parses JS regex literals containing quotes without false positives while still catching edits', async t => {
    const { repo, base } = await fixture(t);
    const unitSpecRel = 'tests/unit/regex-stub.spec.ts';
    const unitSpec = join(repo, unitSpecRel);
    await mkdir(join(repo, 'tests/unit'), { recursive: true });
    const header = [
      "import assert from 'node:assert/strict';",
      "const block = \"from './child.ts'\";",
      "assert.ok(!/from\\s+'[^']*\\.vue'/.test(block) && !/from\\s+\"[^\"]*\\.vue\"/.test(block));",
      "const STUBS = {",
      "  'api': 'export const a = 1',",
    ].join('\n');
    const footer = [
      "};",
      "assert.equal(typeof STUBS.api, 'string');",
      "",
    ].join('\n');
    await writeFile(unitSpec, `${header}\n${footer}`);
    const baseWithRegex = await commit(repo, 'Add unit spec with regex literal and stubs');

    await writeFile(unitSpec, `${header}\n  'user-store': \`export const useUserStore = () => ({})\`,\n${footer}`);
    const addedStub = await commit(repo, 'Add stub entry below quoted regex literal');
    assert.deepEqual(await checkTestTamperingGate(repo, baseWithRegex, addedStub), { exitCode: 0, reasons: [] });

    await writeFile(unitSpec, `${header.replace('\\.vue', '\\.js')}\n${footer}`);
    const alteredRegex = await commit(repo, 'Alter regex assertion inside assert.ok');
    const alteredGate = await checkTestTamperingGate(repo, baseWithRegex, alteredRegex);
    assert.equal(alteredGate.exitCode, 2);
    assert.match(alteredGate.reasons[0]!, /Removed or changed an existing assertion/);
    assert.equal((await checkWriteScopeGate(repo, base, addedStub, {
      kind: 'development', write_paths: ['tests/'],
    })).exitCode, 0);
  });
});
