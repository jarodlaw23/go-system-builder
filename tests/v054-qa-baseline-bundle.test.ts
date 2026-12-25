import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, parse, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AntigravityAdapter } from '../dist/adapters/antigravity.js';
import { ClaudeAdapter } from '../dist/adapters/claude.js';
import { CodexAdapter } from '../dist/adapters/codex.js';
import type { AgentRequest } from '../dist/adapters/interface.js';
import { validateRequest } from '../dist/adapters/native.js';
import { isSensitiveKey } from '../dist/adapters/process-tree.js';
import { beginDelivery, deliveryRecipe, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig } from '../dist/config/loader.js';
import { withLease } from '../dist/engine/lease.js';
import { prepareQaBaselineBundle, type QaBaselineMetadata } from '../dist/engine/qa-baseline.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { OrcaBridge } from '../dist/integrations/orca.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

type Files = Record<string, string | Buffer | null>;
const missing = (path: string) => assert.rejects(lstat(path), { code: 'ENOENT' });
const sampleValue = 'fixture-value-for-redaction';
const lastLine = 'export const finalItem = "candidate-tail";\n';
const temporaryEnvKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';

function fixtureEnvironment(t: TestContext, values: Record<string, string>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, old] of previous) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  });
}

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aw-qa-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function repository(t: TestContext, before: Files, after: Files) {
  const root = await temporary(t);
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const commit = async (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      const target = join(repo, path);
      if (content === null) await rm(target);
      else {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    }
    await git(repo, ['add', '-A']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'QA fixture']);
    return headSha(repo);
  };
  const baseSha = await commit({ 'design.md': '# QA evidence\n', ...before });
  const candidateSha = await commit(after);
  const approval = { designRef: 'design.md', specRevision: baseSha };
  const task: TaskSpec = { plan_key: 'qa.baseline', depth: 'bug_fix', risks: [], depends_on: [],
    write_paths: [...Object.keys(after)], acceptance: [{ id: 'AC-1', command: 'verify', required: true, description: 'Verify candidate' }] };
  return { root, repo, commit, baseSha, candidateSha, approval, task };
}

test('baseline files retain multiline text, mask values, and exclude binary data and instruction paths', async t => {
  const code = '{ token:\n}\n' + `password = "${sampleValue}";\n` + 'const original = true;\n';
  const multilineValue = 'fixture-first-line\nfixture-second-line';
  const f = await repository(t, {
    '.gitattributes': 'invalid.txt -diff\n',
    'tests/sample.test.ts': code + multilineValue + '\n',
    'asset.png': Buffer.from([0, 1, 2]), 'invalid.txt': Buffer.from([0xff, 0xfe]),
    'CLAUDE.md': 'root instruction\n', 'CLAUDE.local.md': 'local instruction\n',
    '.claude/rules.md': 'nested instruction\n', 'sub/ClAuDe.LoCaL.Md': 'other local instruction\n',
    'sub/AgEnTs.Md': 'agent instruction\n', 'sub/.codex/note': 'runtime instruction\n',
    'sub/.agents/note': 'skill instruction\n', 'sub/.gemini/note': 'provider instruction\n',
    'sub/GEMINI.md': 'provider instruction file\n', 'sub/.cursor/rules/old.mdc': 'editor instruction\n',
    ...(process.platform === 'win32' ? {} : { 'unsafe:name': 'invalid snapshot path\n' }),
  }, {
    'tests/sample.test.ts': 'export const updated = true;\n',
    'asset.png': Buffer.from([0, 2, 4]), 'invalid.txt': 'now text\n',
    'CLAUDE.md': 'new instructions\n', 'CLAUDE.local.md': 'revised local instruction\n',
    '.claude/rules.md': null, 'sub/ClAuDe.LoCaL.Md': null,
    'sub/AgEnTs.Md': null, 'sub/.codex/note': null, 'sub/.agents/note': null, 'sub/.gemini/note': null,
    'sub/GEMINI.md': null, 'sub/.cursor/rules/old.mdc': null,
    ...(process.platform === 'win32' ? {} : { 'unsafe:name': null }),
  });
  assert.equal(await prepareQaBaselineBundle({ ...f, candidateSha: '1'.repeat(40) }), undefined);
  const diagnostics: string[] = [];
  for (const candidateSha of ['invalid', f.baseSha]) {
    assert.equal(await prepareQaBaselineBundle({ ...f, candidateSha, onDiagnostic: text => diagnostics.push(text) }), undefined);
  }
  assert.deepEqual(diagnostics, []);
  const bundle = await prepareQaBaselineBundle({ ...f, secrets: [multilineValue] });
  assert.ok(bundle);
  t.after(() => bundle.cleanup());
  const { baseline_bundle: metadata, static_test_gate: gate } = bundle.metadata;
  assert.equal(bundle.dir, await realpath(bundle.dir));
  assert.equal(metadata.changed_files_total, f.task.write_paths.length);
  assert.equal(metadata.snapshots_complete, false);
  assert.equal(metadata.skipped_snapshots, metadata.changed_files_total - 1);
  assert.equal(metadata.redacted_snapshots, 1);
  assert.equal(metadata.full_diff_truncated, false);
  assert.equal(metadata.diff_redacted, true);
  assert.deepEqual(gate, { passed: true, exit_code: 0, justification_provided: false });
  assert(Buffer.byteLength(JSON.stringify(bundle.metadata)) < 900);
  for (const record of [bundle.metadata, metadata, gate]) {
    assert.equal(Object.keys(record).some(isSensitiveKey), false);
  }
  assert.ok(metadata.full_diff_path);
  const snapshot = join(metadata.baseline_root, 'tests/sample.test.ts');
  const [diff, changed, content] = await Promise.all([metadata.full_diff_path, metadata.changed_files_path, snapshot]
    .map(path => readFile(path, 'utf8')));
  assert.match(diff!, /-\{ token:\n-\}\n-password = "\[REDACTED\]";\n-const original = true;/);
  assert.match(diff!, /Binary files .* differ/);
  assert.match(diff!, /-root instruction/);
  assert.match(diff!, /-nested instruction/);
  assert.match(diff!, /-password = "\[REDACTED\]"/);
  assert.doesNotMatch(diff!, /fixture-(?:first|second)-line|fixture-value-for-redaction/);
  assert.match(changed!, /D\t\.claude\/rules\.md/);
  assert.match(content!, /^\{ token:\n\}\npassword = "\[REDACTED\]";\nconst original = true;/);
  assert.doesNotMatch(content!, /fixture-(?:first|second)-line|fixture-value-for-redaction/);
  for (const path of f.task.write_paths.filter(path => path !== 'tests/sample.test.ts')) {
    await missing(join(metadata.baseline_root, path));
  }
  if (process.platform !== 'win32') {
    for (const path of [bundle.dir, metadata.baseline_root, dirname(snapshot)]) assert.equal((await lstat(path)).mode & 0o777, 0o500);
    for (const path of [metadata.full_diff_path, metadata.changed_files_path, snapshot]) assert.equal((await lstat(path)).mode & 0o777, 0o400);
  }
  await Promise.all([bundle.cleanup(), bundle.cleanup()]);
  await bundle.cleanup();
  await missing(bundle.dir);
});

test('an unreadable unified patch leaves the change list, filtered snapshots and static gate available', async t => {
  const f = await repository(t, {
    '.gitattributes': 'invalid.txt diff\n', 'invalid.txt': Buffer.from([0xff, 10]),
    'tests/obsolete.test.ts': 'assert.equal(value, 1);\n', 'last.txt': 'original\n',
  }, { 'invalid.txt': 'valid now\n', 'tests/obsolete.test.ts': null, 'last.txt': 'updated\n' });
  const bundle = await prepareQaBaselineBundle(f);
  assert.ok(bundle);
  t.after(() => bundle.cleanup());
  const { baseline_bundle: metadata, static_test_gate: gate } = bundle.metadata;
  assert.equal(metadata.full_diff_path, null);
  assert.equal(metadata.full_diff_truncated, true);
  assert.equal(metadata.skipped_snapshots, 1);
  assert.match(await readFile(metadata.changed_files_path, 'utf8'), /D\ttests\/obsolete\.test\.ts/);
  assert.equal(await readFile(join(metadata.baseline_root, 'tests/obsolete.test.ts'), 'utf8'), 'assert.equal(value, 1);\n');
  assert.equal(await readFile(join(metadata.baseline_root, 'last.txt'), 'utf8'), 'original\n');
  assert.deepEqual([gate.passed, gate.exit_code, gate.justification_provided], [false, 2, false]);
  assert.match(gate.reasons?.[0] ?? '', /AW_TEST_REDLINE.*tests\/obsolete\.test\.ts/);
});

test('snapshot byte budget favors deleted tests, changed tests, then deleted non-tests', async t => {
  const blob = ('x'.repeat(255) + '\n').repeat(1024);
  const ordinary = Array.from({ length: 16 }, (_, i) => `a-${i}.txt`);
  const before = Object.fromEntries([...ordinary, 'removed.txt', 'tests/changed.test.ts', 'tests/removed.test.ts']
    .map(path => [path, blob]));
  const f = await repository(t, before, { ...Object.fromEntries(ordinary.map(path => [path, 'changed\n'])),
    'removed.txt': null, 'tests/changed.test.ts': 'changed\n', 'tests/removed.test.ts': null });
  const bundle = await prepareQaBaselineBundle(f);
  assert.ok(bundle);
  t.after(() => bundle.cleanup());
  const { baseline_bundle: metadata } = bundle.metadata;
  assert.equal(metadata.skipped_snapshots, 3);
  assert.equal(metadata.full_diff_truncated, true);
  assert.equal(metadata.diff_redacted, false);
  assert.ok(metadata.full_diff_path);
  assert.equal((await lstat(metadata.full_diff_path)).size, 2 * 1024 * 1024);
  for (const path of ['removed.txt', 'tests/changed.test.ts', 'tests/removed.test.ts']) {
    assert.equal((await lstat(join(metadata.baseline_root, path))).size, 256 * 1024);
  }
  await missing(join(metadata.baseline_root, 'a-9.txt'));
});

test('snapshot count cap retains the deleted test and rejects an oversized old blob before export', async t => {
  const names = Array.from({ length: 128 }, (_, i) => `run-${String(i).padStart(3, '0')}.txt`);
  const f = await repository(t, {
    ...Object.fromEntries(names.map(name => [name, 'old\n'])),
    'huge.txt': 'x'.repeat(256 * 1024 + 1), 'z/removed.test.ts': '// deleted test\n',
  }, {
    ...Object.fromEntries(names.map(name => [name, 'modified\n'])),
    'huge.txt': null, 'z/removed.test.ts': null,
  });
  const bundle = await prepareQaBaselineBundle(f);
  assert.ok(bundle);
  t.after(() => bundle.cleanup());
  const { baseline_root: root, skipped_snapshots: skipped } = bundle.metadata.baseline_bundle;
  assert.equal(skipped, 2);
  assert.equal((await readdir(root)).length, 128);
  await missing(join(root, 'huge.txt'));
  await missing(join(root, names.at(-1)!));
  assert.equal(await readFile(join(root, 'z/removed.test.ts'), 'utf8'), '// deleted test\n');
});

test('the change list has its own byte budget and old links stay out of snapshots', async t => {
  const f = await repository(t, { 'target.txt': 'original\n' }, { 'target.txt': 'updated\n' });
  const linkTarget = (await git(f.repo, ['rev-parse', 'HEAD:target.txt'])).trim();
  await git(f.repo, ['update-index', '--add', '--cacheinfo', `120000,${linkTarget},old-link`]);
  await git(f.repo, ['update-index', '--add', '--cacheinfo', `160000,${f.baseSha},old-submodule`]);
  await git(f.repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Index link fixtures']);
  const baseSha = await headSha(f.repo);
  await git(f.repo, ['update-index', '--force-remove', '--', 'old-link', 'old-submodule']);
  const folder = 'path-'.repeat(20);
  const files = Array.from({ length: 2_300 }, (_, i) => `z-batch/${folder}/added-${i}.txt`);
  const candidateSha = await f.commit(Object.fromEntries(files.map(path => [path, 'new\n'])));

  const bundle = await prepareQaBaselineBundle({ ...f, baseSha, candidateSha });
  assert.ok(bundle);
  t.after(() => bundle.cleanup());
  const { baseline_bundle: metadata } = bundle.metadata;
  assert.equal(metadata.changed_files_total, files.length + 2);
  assert.equal(metadata.changed_files_list_truncated, true);
  assert.equal(metadata.full_diff_truncated, false);
  assert.equal(metadata.snapshots_complete, false);
  assert.equal(metadata.skipped_snapshots, 2);
  const changed = await readFile(metadata.changed_files_path, 'utf8');
  assert.equal(Buffer.byteLength(changed), 256 * 1024);
  assert.match(changed, /^D\told-link\nD\told-submodule\n/);
  assert.deepEqual(await readdir(metadata.baseline_root), []);
});

test('bundle construction reports a forbidden temporary root and removes its scratch directory', async t => {
  const f = await repository(t, { 'data.txt': 'before\n' }, { 'data.txt': 'after\n' });
  const forbidden = join(f.root, '.agent-runtime');
  await mkdir(forbidden);
  fixtureEnvironment(t, { [temporaryEnvKey]: forbidden });
  const diagnostics: string[] = [];
  assert.equal(await prepareQaBaselineBundle({ ...f, onDiagnostic: text => diagnostics.push(text) }), undefined);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /^QA baseline bundle unavailable: .*invalid QA baseline directory/i);
  assert.deepEqual((await readdir(forbidden)).filter(name => name.startsWith('aw-qa-base-')), []);
});

test('bundle construction reports metadata budget exhaustion and removes scratch', async t => {
  const f = await repository(t, { 'data.txt': 'before\n' }, { 'data.txt': 'after\n' });
  const segment = 'long-path-'.repeat(8);
  const longRoot = join(f.root, segment, segment);
  await mkdir(longRoot, { recursive: true });
  fixtureEnvironment(t, { [temporaryEnvKey]: longRoot });
  const diagnostics: string[] = [];
  assert.equal(await prepareQaBaselineBundle({ ...f, onDiagnostic: text => diagnostics.push(text) }), undefined);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /^QA baseline bundle unavailable: .*metadata budget/i);
  assert.deepEqual(await readdir(longRoot), []);
});

test('bundle construction redacts sensitive paths in a filesystem failure diagnostic', async t => {
  const f = await repository(t, { 'data.txt': 'before\n' }, { 'data.txt': 'after\n' });
  fixtureEnvironment(t, { [temporaryEnvKey]: join(f.root, sampleValue, 'missing-temp') });
  const diagnostics: string[] = [];
  assert.equal(await prepareQaBaselineBundle({ ...f, secrets: [sampleValue],
    onDiagnostic: text => diagnostics.push(text) }), undefined);
  assert.equal(diagnostics.length, 1);
  const diagnostic = diagnostics[0]!;
  assert.match(diagnostic, /^QA baseline bundle unavailable: .*ENOENT.*\[REDACTED\]/);
  assert(!diagnostic.includes(sampleValue));
  assert.doesNotMatch(diagnostic, /[\r\n]/);
});

test('native adapters validate read-only QA paths and grant only the expected fixed CLI arguments', async t => {
  const root = await temporary(t);
  const dirs = [join(root, 'baseline one'), join(root, 'baseline two')];
  for (const dir of dirs) await mkdir(dir);
  const file = join(root, 'plain-file');
  const link = join(root, 'link');
  const runtime = join(root, 'runtime.mjs');
  await writeFile(file, 'plain file');
  await symlink(dirs[0]!, link, 'junction');
  await mkdir(join(dirs[0]!, 'child'));
  await writeFile(runtime, `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const outfile = args.indexOf('--output-last-message');
    if (outfile !== -1) writeFileSync(args[outfile + 1], JSON.stringify(args));
    else console.log(JSON.stringify(args));
  `);
  const request: AgentRequest = {
    stage: 'test', runtime: { kind: 'claude', node_script_path: runtime }, model: 'fixture',
    toolProfile: { allowed_tools: ['Read', 'Glob', 'Grep'] }, prompt: '{}',
    cwd: root, outputPath: join(root, 'file-out.json'), timeoutMs: 5_000, readOnlyDirs: dirs,
  };
  validateRequest(request);
  for (const dir of ['', '-flag', 'relative', parse(root).root, dirs[0] + sep, root + sep + '.' + sep + 'sub',
    root + sep + 'sub' + sep + '..' + sep + 'other', root + sep + 'invalid\nname',
    join(root, '.GIT', 'read'), join(root, '.claude', 'read'), join(root, '.agent-runtime', 'read'),
    join(root, 'password=fixture-raw-value')]) {
    assert.throws(() => validateRequest({ ...request, readOnlyDirs: [dir] }), /Invalid read-only QA directory/);
  }
  for (const patch of [{ stage: 'develop' as const }, { stage: undefined }, { persistSession: true },
    { toolProfile: { allowed_tools: ['workspace-write'] } }, { toolProfile: { allowed_tools: ['Read', 'Bash'] } }]) {
    assert.throws(() => validateRequest({ ...request, ...patch }), /read-only|persist_session/);
  }
  for (const dir of [file, link, join(link, 'child'), join(root, 'unavailable')]) {
    await assert.rejects(new ClaudeAdapter().run({ ...request, readOnlyDirs: [dir] }), /canonical path/);
  }
  const claude: string[] = JSON.parse((await new ClaudeAdapter().run(request)).fileOut!);
  const agy: string[] = JSON.parse((await new AntigravityAdapter().run({ ...request,
    runtime: { ...request.runtime, kind: 'agy' } })).fileOut!);
  const codex: string[] = JSON.parse((await new CodexAdapter().run({ ...request,
    runtime: { ...request.runtime, kind: 'codex' } })).fileOut!);
  const flags = dirs.flatMap(dir => ['--add-dir', dir]);
  assert(claude.includes('--restricted') && claude.includes('--no-session-persistence'));
  assert.deepEqual(claude.slice(claude.indexOf('--tools') - flags.length, claude.indexOf('--tools') + 2),
    [...flags, '--tools', 'Read,Glob,Grep']);
  assert.deepEqual(agy.slice(0, 3), ['--sandbox', '--mode', 'plan']);
  assert.deepEqual(agy.slice(agy.indexOf('--model') - flags.length, agy.indexOf('--model')), flags);
  assert.equal(codex[codex.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(codex.includes('--add-dir'), false);
});

async function deliveryFixture(t: TestContext, wide = false, description?: string) {
  const paths = Array.from({ length: wide ? 54 : 0 }, (_, i) => `batch/${i}-${'long-name-'.repeat(12)}.txt`);
  const f = await repository(t, {
    'tests/evidence.test.ts': `// prior fixture\nconst password = "${sampleValue}";\n`,
    'tests/another.test.ts': '// prior additional test\n', 'obsolete.txt': 'deleted baseline evidence\n',
  }, {
    'tests/evidence.test.ts': 'const value = "updated";\n' + '// candidate change\n'.repeat(1_000) + lastLine,
    'tests/another.test.ts': '// revised additional test\n', 'obsolete.txt': null,
    ...Object.fromEntries(paths.map(path => [path, 'new file\n'])),
  });
  f.task.write_paths = ['tests/', 'obsolete.txt', ...(wide ? ['batch/'] : [])];
  if (description) f.task.description = description;
  await new LocalTaskBackend(f.repo).syncPlanByKey(f.approval, [f.task]);
  const capture = join(f.root, 'capture.json');
  const agent = join(f.root, 'agent.mjs');
  await writeFile(agent, `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { readFileSync, writeFileSync, existsSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    const text = readFileSync(0, 'utf8');
    const prompt = JSON.parse(text);
    const args = process.argv.slice(2);
    const addDir = args.indexOf('--add-dir');
    const bundleDir = addDir === -1 ? undefined : args[addDir + 1];
    const audit = prompt.context_pack.candidate_audit;
    writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
      bytes: Buffer.byteLength(text), bundleDir, cwd: process.cwd(), audit, instructions: prompt.directives.instructions,
    }));
    assert(args.includes('--restricted'));
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    if (prompt.task.title === 'Simulate runtime failure') process.exit(1);
    const bundle = audit.baseline_bundle;
    const result = { request_id: prompt.request_id, tested_commit: prompt.candidate_sha, build_id: prompt.directives.build_id,
      summary: '已读取隔离基线证据。', status: 'inconclusive', failure_kind: 'insufficient_evidence', acceptance: [] };
    if (bundle) {
      assert.equal(bundleDir, dirname(bundle.full_diff_path));
      assert.equal(audit.static_test_gate.exit_code, 0);
      assert.equal(audit.diff_truncated, true);
      const diff = readFileSync(bundle.full_diff_path, 'utf8');
      assert(Buffer.byteLength(diff) > 14_000);
      assert(diff.includes(${JSON.stringify(lastLine.trim())}));
      assert(!diff.includes(${JSON.stringify(sampleValue)}));
      assert(diff.includes('[REDACTED]'));
      assert.match(readFileSync(bundle.changed_files_path, 'utf8'), /D\\tobsolete\\.txt/);
      assert.equal(readFileSync(join(bundle.baseline_root, 'obsolete.txt'), 'utf8'), 'deleted baseline evidence\\n');
      assert.match(readFileSync(join(bundle.baseline_root, 'tests/evidence.test.ts'), 'utf8'), /prior fixture/);
      assert(!existsSync('obsolete.txt'));
      assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }), '');
      const proof = prompt.directives.evidence.find(item => item.exit_code === 0);
      if (!proof && prompt.task.title === 'Supplement baseline evidence') {
        console.log(JSON.stringify({ type: 'result', is_error: false, result: '{"supplement_commands":["verify"]}' }));
        process.exit(0);
      }
      if (proof) {
        delete result.failure_kind;
        result.status = 'passed';
        result.acceptance = [{ acceptance_id: 'AC-1', executed: true, status: 'passed',
          producer: proof.producer, evidence_ref: proof.evidence_ref, runner_host: prompt.identity.actual_host,
          actual_runtime: prompt.identity.actual_runtime, actual_model: prompt.identity.actual_model }];
      }
    }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(result) }));
  `);
  const configPath = join(f.root, 'config.json');
  const noop = { command: process.execPath, args: ['--version'] };
  const profile = { runtime: 'claude', model: 'fixture', agent_host: 'local', tool_profile: 'read',
    execution_target: 'local', environment_target: 'qa' };
  await writeFile(configPath, JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: profile, qa: profile }, runtimes: { claude: { kind: 'claude', node_script_path: agent } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { read: { allowed_tools: ['Read', 'Glob', 'Grep'] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: 'git', args: ['diff', '--check', 'HEAD^', 'HEAD'] },
      verify: { binary_path: 'git', args: ['grep', '-q', 'candidate-tail', '--', 'tests/evidence.test.ts'] },
    } } },
    environment_targets: { qa: {
      kind: 'isolated_test', expected_build_id: 'qa-fixture-build', prepare: noop, reset_data: noop, teardown: noop,
      verify_identity: { command: process.execPath, args: ['-e',
        "const sha = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], {encoding:'utf8'}).trim();" +
        "console.log(JSON.stringify({candidate_sha: sha, build_id: 'qa-fixture-build'}));",
      ] },
    } },
  }));
  const { config, config_hash: configHash } = await loadConfig({ projectRoot: f.repo, globalPath: configPath });
  const recipe: DeliveryRecipe = {
    planKey: f.task.plan_key, baseSha: f.baseSha, developProfile: 'dev', testProfile: 'qa',
    candidateSha: f.candidateSha, developer: { actual_runtime: 'fixture', actual_model: 'dev', actual_host: 'dev-host' },
    selfCheckCommand: 'self', fixedCheckCommands: ['verify'], supplementCommands: [],
  };
  const captured = async () => JSON.parse(await readFile(capture, 'utf8')) as {
    bytes: number; bundleDir: string; cwd: string; instructions: string; audit: Partial<QaBaselineMetadata> & {
      diff: string; diff_truncated: boolean; changed_files: unknown[]; changed_files_truncated: boolean;
    };
  };
  return { ...f, config, configHash, recipe, captured };
}

function optIntoOrcaQa(t: TestContext) {
  fixtureEnvironment(t, {
    AGENT_WORKFLOW_ORCA: '1', AGENT_WORKFLOW_ORCA_BIN: 'fixture-orca',
    AGENT_WORKFLOW_ORCA_QA_STRICT: '0', AGENT_WORKFLOW_ORCA_CHAT_TEST: '1', AGENT_WORKFLOW_ORCA_MODE: 'chat',
    AGENT_WORKFLOW_PROGRESS: '0',
  });
  // Observe the chat dispatch boundary without contacting Orca.
  t.mock.method(OrcaBridge.prototype as unknown as { ensureAvailable(): Promise<boolean> }, 'ensureAvailable', async () => false);
  return t.mock.method(OrcaBridge.prototype, 'tryRunStageInOrcaChat', async () => undefined);
}

test('truncated QA routes to headless Claude and reaches AwaitingMerge after reading the full baseline', async t => {
  for (const evictInlineDiff of [false, true]) {
    await t.test(evictInlineDiff ? '64 KiB envelope drops the inline diff' : '14 KB inline diff remains truncated', async sub => {
      const f = await deliveryFixture(sub, false, evictInlineDiff ? 'x'.repeat(55_000) : undefined);
      const chat = optIntoOrcaQa(sub);
      const state = await beginDelivery(f.repo, f.config, f.configHash, f.recipe, { runId: 'baseline-delivery' });
      assert.equal(state.stage, 'AwaitingMerge', state.reason);
      assert.equal(chat.mock.callCount(), 0);
      const { audit, bundleDir, cwd, bytes } = await f.captured();
      assert.notEqual(cwd, f.repo);
      assert(bytes <= 65_536);
      assert.equal(audit.diff_truncated, true);
      if (evictInlineDiff) assert.equal(audit.diff, '');
      else assert(audit.diff.length > 0 && Buffer.byteLength(audit.diff) <= 14_000);
      assert.equal(audit.baseline_bundle?.full_diff_truncated, false);
      assert.equal(audit.baseline_bundle?.diff_redacted, true);
      assert.equal(audit.baseline_bundle?.snapshots_complete, true);
      await missing(bundleDir);
      await missing(cwd);
    });
  }
});

test('delivery persists the baseline failure diagnostic and reports it through progress', async t => {
  const f = await deliveryFixture(t);
  const forbidden = join(f.root, sampleValue, '.claude');
  await mkdir(forbidden, { recursive: true });
  fixtureEnvironment(t, {
    [temporaryEnvKey]: forbidden,
    AW_FIXTURE_TOKEN: sampleValue,
    AGENT_WORKFLOW_ORCA: '0',
    AGENT_WORKFLOW_PROGRESS: '1',
  });

  const writes: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string | Buffer) => { writes.push(String(chunk)); return true; });
  const state = await beginDelivery(f.repo, f.config, f.configHash, f.recipe, { runId: 'baseline-diagnostic' });
  assert.equal(state.qa, 'inconclusive', state.reason);
  assert.equal((await f.captured()).bundleDir, undefined);

  const transcript = await new FileStateStore(f.repo).readTranscript(state.runId);
  const notices = transcript.filter(entry => entry.text?.startsWith('QA baseline bundle unavailable:'));
  assert.deepEqual(notices.map(entry => entry.type), ['workflow']);
  assert.match(notices[0]!.text!, /^QA baseline bundle unavailable: .*invalid QA baseline directory/i);
  const progress = writes.filter(line => line.includes('QA baseline bundle unavailable:'));
  assert.equal(progress.length, 1);
  assert(progress[0]!.includes(notices[0]!.text!));
  assert(!JSON.stringify(transcript).includes(sampleValue));
  assert(!writes.join('').includes(sampleValue));
});

test('64 KiB QA trims inline paths before baseline metadata and cleans up after a rejected runtime', async t => {
  const f = await deliveryFixture(t, true);
  const chat = optIntoOrcaQa(t);
  const { actions } = await deliveryRecipe(f.repo, f.config, f.recipe);
  await withLease(f.repo, 'baseline-budget', async lease => {
    const evidenceRoot = await new FileStateStore(f.repo).artifactDirectory('baseline-budget');
    const qaCwd = join(f.root, 'qa');
    await git(f.repo, ['worktree', 'add', '--detach', qaCwd, f.candidateSha]);
    const context: Parameters<typeof actions.test>[0] = {
      cwd: qaCwd, runId: 'baseline-budget', requestId: 'qa-budget-request', candidateSha: f.candidateSha,
      buildId: 'qa-fixture-build', handoff: f.recipe.developer!, task: f.task, approval: f.approval,
      stage: 'Testing', lease, sessionId: 'qa-budget-session', evidenceRoot, fixedEvidence: [], supplementCommands: [],
      supplement: async () => { throw new Error('Unexpected supplement'); },
    };
    const description = 'x'.repeat(55_000);
    await actions.test({ ...context, task: { ...f.task, description } });
    const first = await f.captured();
    assert(first.bytes <= 65_536);
    assert.equal(first.audit.diff, '');
    assert.equal(first.audit.diff_truncated, true);
    assert.deepEqual(first.audit.changed_files, []);
    assert.equal(first.audit.changed_files_truncated, true);
    assert.ok(first.audit.baseline_bundle);
    assert.equal(first.audit.static_test_gate?.passed, true);
    await missing(first.bundleDir);

    const metadataBytes = Buffer.byteLength(JSON.stringify({
      baseline_bundle: first.audit.baseline_bundle, static_test_gate: first.audit.static_test_gate,
    }));
    const larger = description + 'x'.repeat(65_536 - first.bytes + metadataBytes + 64);
    await actions.test({ ...context, task: { ...f.task, description: larger } });
    const second = await f.captured();
    assert(second.bytes <= 65_536);
    assert.equal(second.audit.diff, '');
    assert.deepEqual(second.audit.changed_files, []);
    assert.equal(second.audit.changed_files_truncated, true);
    assert.equal(second.audit.baseline_bundle, undefined);
    assert.equal(second.audit.static_test_gate, undefined);
    assert.match(first.instructions, /baseline_bundle.*static_test_gate/);
    assert.doesNotMatch(second.instructions, /baseline_bundle|static_test_gate/);
    assert.match(second.instructions, /Keep status="inconclusive" if required baseline diff evidence is unavailable/);
    const guidanceBytes = Buffer.byteLength(first.instructions) - Buffer.byteLength(second.instructions);
    assert(second.bytes + guidanceBytes > 65_536);
    await missing(second.bundleDir);

    await assert.rejects(actions.test({ ...context, task: { ...f.task, title: 'Simulate runtime failure' } }), /test runtime failed/);
    await missing((await f.captured()).bundleDir);

    let firstDir: string | undefined;
    await actions.test({ ...context, task: { ...f.task, title: 'Supplement baseline evidence' }, supplementCommands: ['verify'],
      async supplement(commandId, sha) {
        assert.equal(commandId, 'verify');
        assert.equal(sha, f.candidateSha);
        firstDir = (await f.captured()).bundleDir;
        assert.equal((await lstat(firstDir)).isDirectory(), true);
        const proof = { evidence_ref: 'supplement-fixture.json', exit_code: 0, producer: 'qa_supplement' as const };
        await writeFile(join(evidenceRoot, proof.evidence_ref), JSON.stringify(proof));
        return proof;
      },
    });
    assert.ok(firstDir);
    assert.equal((await f.captured()).bundleDir, firstDir);
    await missing(firstDir);
    assert.equal(await git(qaCwd, ['status', '--porcelain', '--untracked-files=all']), '');
  });
  assert.equal(chat.mock.callCount(), 0);
});

test('a tight QA envelope keeps the task and audit instructions when no baseline is available', async t => {
  const f = await deliveryFixture(t);
  const { actions } = await deliveryRecipe(f.repo, f.config, f.recipe);
  const runId = 'baseline-unavailable';
  const qaCwd = join(f.root, 'qa');
  await git(f.repo, ['worktree', 'add', '--detach', qaCwd, f.baseSha]);
  const evidenceRoot = await new FileStateStore(f.repo).artifactDirectory(runId);
  await withLease(f.repo, runId, async lease => {
    const context: Parameters<typeof actions.test>[0] = {
      cwd: qaCwd, runId, requestId: 'qa-budget-request', candidateSha: f.baseSha,
      buildId: 'qa-fixture-build', handoff: f.recipe.developer!, task: f.task, approval: f.approval,
      stage: 'Testing', lease, sessionId: 'qa-budget-session', evidenceRoot, fixedEvidence: [], supplementCommands: [],
      supplement: async () => { throw new Error('Unexpected supplement'); },
    };
    const description = 'x'.repeat(59_500);
    await actions.test({ ...context, task: { ...f.task, description } });
    const first = await f.captured();
    assert.equal(first.bundleDir, undefined);
    assert.match(first.instructions, /baseline_bundle.*static_test_gate/);

    const larger = description + 'x'.repeat(65_536 - first.bytes + 96);
    await actions.test({ ...context, task: { ...f.task, description: larger } });
    const second = await f.captured();
    assert(second.bytes <= 65_536);
    assert.equal(second.bundleDir, undefined);
    assert.doesNotMatch(second.instructions, /baseline_bundle|static_test_gate/);
    assert.match(second.instructions, /exit_code === 0.*Check each receipt.*Report failed/);
    assert.match(second.instructions, /Keep status="inconclusive" if required baseline diff evidence is unavailable/);
    const guidanceBytes = Buffer.byteLength(first.instructions) - Buffer.byteLength(second.instructions);
    assert(second.bytes + guidanceBytes > 65_536);
  });
});
