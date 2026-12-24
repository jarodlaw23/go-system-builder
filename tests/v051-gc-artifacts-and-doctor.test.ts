import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from '../dist/adapters/mock.js';
import { deliveryRecipe } from '../dist/cli/workflows.js';
import { loadOptionalApproveConfig, type AgentConfig } from '../dist/config/loader.js';
import { inspectRuntimeGc } from '../dist/engine/gc.js';
import { withLease } from '../dist/engine/lease.js';
import type { QaContext } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import type { GitLabCiTarget } from '../dist/executors/interface.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const json = (path: string, value: unknown) => writeFile(path, JSON.stringify(value));
const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function temporary(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-regression-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function initRepo(repo: string) {
  await git(repo, ['init', '-q', '--initial-branch=main']);
}

function runCli(args: string[], preload?: string, fixtureEnv = {}) {
  const result = spawnSync(process.execPath, [...(preload ? ['--import', preload] : []), cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_WORKFLOW_ORCA: '0', ...fixtureEnv },
  });
  if (result.error) throw result.error;
  return result;
}

test('GC classifies historical remote intents and complete ledgers', async t => {
  const repo = await temporary(t);
  await initRepo(repo);
  const runtime = join(repo, '.agent-runtime');
  const cases = new Map<string, string>();
  async function state(id: string, expected: string, value?: unknown) {
    const dir = join(runtime, 'runs', id);
    await mkdir(dir, { recursive: true });
    if (value !== undefined) await json(join(dir, 'state.json'), value);
    cases.set(id, expected);
  }
  for (const [status, expected] of Object.entries({
    completed: 'terminal_clean', paused: 'paused_retained', running: 'non_terminal_unleased',
    dispatching: 'non_terminal_unleased', unexpected: 'unknown_state',
  })) {
    await state('remote-' + hash([status]), expected, { stage: 'Testing', status, clientRequestId: 'request', commandId: 'verify' });
  }
  await state('remote-' + hash(['ordinary']), 'non_terminal_unleased', { stage: 'Testing', status: 'completed', commandId: 42 });
  await state('remote', 'non_terminal_unleased', { stage: 'Testing', status: 'completed', clientRequestId: 'request', commandId: 'verify' });
  for (const kind of ['adoption', 'approval', 'delivery', 'binding']) {
    await state('gitlab-' + kind + '-' + hash([kind]), 'metadata_ledger', {});
  }
  await state('gitlab-binding-short', 'terminal_clean', { stage: 'Done' });
  await state('gitlab-binding-' + hash(['missing']), 'unknown_state');
  await state('gitlab-binding-' + hash(['array']), 'unknown_state', []);
  const malformed = 'gitlab-delivery-' + hash(['malformed']);
  await state(malformed, 'unknown_state');
  await writeFile(join(runtime, 'runs', malformed, 'state.json'), '{');

  const project = 'fixture/project', request = 'request-1';
  const ledger = 'test-claims-' + hash([project]), tree = 'qa-' + hash([project, request]);
  await state(ledger, 'metadata_ledger', { requests: { [request]: { project, request_id: request } } });
  const damaged = 'test-claims-' + hash(['damaged']);
  await state(damaged, 'unknown_state', { stage: 'Done', requests: { [request]: { project, request_id: request } } });
  await state('test-claims-' + hash(['missing']), 'unknown_state');
  const report = await inspectRuntimeGc(repo);
  assert.equal(report.draftRefsStatus, 'ok');
  assert.deepEqual(new Map(report.runs.map(run => [run.runId, run.classification])), cases);
  assert.equal(report.runs.find(run => run.runId === 'remote-' + hash(['completed']))?.state, 'completed');

  const claim = async () => {
    const result = (await inspectRuntimeGc(repo)).runs.find(run => run.runId === ledger);
    assert.ok(result);
    return result;
  };
  await withLease(repo, 'test-dispatch', async () => {
    const live = await claim();
    assert.equal(live.classification, 'active_lease');
    assert.equal(live.leaseStatus, 'live');
    assert.deepEqual(live.resources, []);
    assert.equal((await inspectRuntimeGc(repo)).runs.find(run => run.runId === damaged)?.classification, 'unknown_state');
  });
  const leaseDir = join(runtime, 'leases', 'test-dispatch'), token = randomUUID();
  await mkdir(leaseDir);
  const owner = join(leaseDir, `owner-${token}.json`);
  await json(owner, { pid: process.pid, host: hostname() + '-other', fencing_token: token });
  assert.equal((await claim()).classification, 'unknown_owner_host');
  await writeFile(owner, '{');
  assert.equal((await claim()).classification, 'unknown_state');
  await rm(leaseDir, { recursive: true });

  const worktrees = join(runtime, 'worktrees');
  await mkdir(join(worktrees, tree), { recursive: true });
  const unleased = await claim();
  assert.equal(unleased.classification, 'non_terminal_unleased');
  assert.deepEqual(unleased.resources.map(resource => [resource.type, resource.name]), [['worktree', tree]]);
  await rm(worktrees, { recursive: true });
  await writeFile(worktrees, 'not a directory');
  assert.equal((await claim()).classification, 'unknown_state');

  const nested = join(repo, 'nested'), nestedLedger = join(nested, '.agent-runtime', 'runs', ledger);
  await mkdir(nestedLedger, { recursive: true });
  await json(join(nestedLedger, 'state.json'), { requests: {} });
  const incomplete = await inspectRuntimeGc(nested);
  assert.equal(incomplete.draftRefsStatus, 'not_git');
  assert.equal(incomplete.runs[0]?.classification, 'unknown_state');
});

test('GC CLI prints its report and signals a skipped project root', async t => {
  const repo = await temporary(t);
  const missing = runCli(['gc', '--project', join(repo, 'missing'), '--json']);
  assert.equal(missing.status, 1, missing.stderr);
  const report = JSON.parse(missing.stdout);
  assert.equal(report.draftRefsStatus, 'error');
  assert.deepEqual(report.skippedEntries, [{ path: '.', reason: 'ENOENT' }]);
  await writeFile(join(repo, '.agent-runtime'), 'not a directory');
  const partial = runCli(['gc', '--project', repo, '--json']);
  assert.equal(partial.status, 0, partial.stderr);
  assert.deepEqual(JSON.parse(partial.stdout).skippedEntries, [{ path: '.agent-runtime', reason: 'not a directory' }]);
});

test('approval config accepts a valid disk threshold in a design-only repo', async t => {
  const repo = await temporary(t);
  const globalPath = join(repo, 'global.json');
  await json(globalPath, {});
  const options = { projectRoot: repo, globalPath };
  await mkdir(join(repo, '.workflow'));
  const config = join(repo, '.workflow/project.yaml');
  await json(config, { min_free_disk_mb: 24 });
  assert.equal(await loadOptionalApproveConfig(options), undefined);
  await json(config, { min_free_disk_mb: 0 });
  await assert.rejects(loadOptionalApproveConfig(options), /min_free_disk_mb must be an integer between 1 and 1048576/);
});

test('the Bot documents read-only inventory and blocked-fix diagnostics without private locations', async () => {
  const guide = await readFile(new URL('../templates/orca/bot-soul.md', import.meta.url), 'utf8');
  assert.match(guide, /agent-workflow gc \[--project DIR\] \[--json\].*只读盘点/);
  assert.match(guide, /Fix blocked:.*运行目录.*fix-blocked\.json/);
  assert.doesNotMatch(guide, /sample-business|(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+|\/(?:Users|home|private)\//);
});

async function withDeliveryFixture(t: TestContext, use: (fixture: {
  ctx: QaContext; store: FileStateStore; getActions: () => Promise<Awaited<ReturnType<typeof deliveryRecipe>>['actions']>;
}) => Promise<void>, target?: GitLabCiTarget) {
  const repo = await temporary(t);
  await initRepo(repo);
  await writeFile(join(repo, 'design.md'), '# Fixture design\n');
  await git(repo, ['add', 'design.md']);
  const tree = (await git(repo, ['write-tree'])).trim();
  const candidateSha = (await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-m', 'Fixture snapshot'])).trim();
  await git(repo, ['update-ref', 'refs/heads/main', candidateSha]);
  const approval = { designRef: 'design.md', specRevision: candidateSha };
  const task = { plan_key: 'receipt', depth: 'feature' as const, risks: [], depends_on: [],
    write_paths: ['receipt.txt'], acceptance: [{ id: 'AC-1', description: 'Inspect the receipt', required: true }] };
  await new LocalTaskBackend(repo).syncPlanByKey(approval, [task]);

  const noop = { command: process.execPath, args: ['--version'] }, buildId = 'fixture-build';
  const profile = { model: 'fixture', runtime: 'mock', agent_host: 'local', tool_profile: 'read',
    execution_target: 'local', environment_target: 'isolated' };
  const config: AgentConfig = {
    default_profile: 'dev', dispatcher_host: hostname(), allowed_trigger_users: [userInfo().username],
    profiles: { dev: profile, qa: { ...profile, execution_target: target ? 'ci' : 'local' } },
    runtimes: { mock: { kind: 'mock' } }, agent_hosts: { local: { kind: 'local' } },
    tool_profiles: { read: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: {
      self: { binary_path: noop.command, args: noop.args },
    } }, ...(target && { ci: target }) },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: buildId,
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: noop } },
  };
  const getActions = async () => (await deliveryRecipe(repo, config, {
    planKey: task.plan_key, baseSha: candidateSha, developProfile: 'dev', testProfile: 'qa', fixProfile: 'dev',
    selfCheckCommand: 'self', fixedCheckCommands: [], supplementCommands: [],
  })).actions;
  const store = new FileStateStore(repo), runId = 'receipt-inspection';
  await withLease(repo, runId, async lease => {
    await use({ store, getActions, ctx: {
      cwd: repo, runId, lease, task, approval, candidateSha, buildId, stage: 'Testing',
      requestId: 'fixture-request', sessionId: 'fixture-session', evidenceRoot: await store.artifactDirectory(runId),
      handoff: { actual_runtime: 'codex', actual_model: 'developer', actual_host: hostname() },
      fixedEvidence: [], supplementCommands: [],
      supplement: async () => { throw new Error('Unexpected supplement'); },
    } });
  });
}

test('required artifacts cover each path first, prefer later receipts, and report only actual omissions', async t => {
  const required = (path: string) => ({ path, level: 3 as const, always_load: true });
  const target: GitLabCiTarget = {
    kind: 'gitlab-ci', api_base_url: 'http://127.0.0.1:1/api/v4', project_id: 12,
    token_env: 'WORKFLOW_ARTIFACT_FIXTURE_TOKEN', ref: 'main', job_name: 'qa',
    artifact_paths: [
      ...['primary.txt', 'late.txt', 'duplicate.txt', 'extra.txt'].map(required), { path: 'normal.txt', level: 1 },
    ],
  };
  const primary = (job: string) => job.repeat(5500);
  const late = 'l'.repeat(2000);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const match = /jobs\/(\d+)\/artifacts\/(.+)$/.exec(url.pathname);
    assert.ok(match);
    const [, job, path] = match;
    calls.push(`${job}/${path}`);
    let body: string | undefined;
    if (path === 'primary.txt') body = primary(job);
    if (path === 'late.txt' && job === '3') body = late;
    if (path === 'duplicate.txt') body = 'identical';
    if (path === 'extra.txt') body = job === '9' ? 'earlier extra' : 'later extra';
    if (path === 'normal.txt') body = 'optional';
    if (path === 'required-27.txt' && job === '9') body = 'b'.repeat(13_000);
    if (path === 'required-28.txt' && job === '9') body = 'only earlier job';
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body);
  });
  let directives: { evidence: { text?: string }[]; required_artifact_warnings: string[] };
  t.mock.method(MockAdapter.prototype, 'run', async ({ prompt }: { prompt: string }) => {
    ({ directives } = JSON.parse(prompt));
    return { exitCode: 0, fileOut: JSON.stringify({ status: 'inconclusive' }) };
  });

  await withDeliveryFixture(t, async ({ ctx, store, getActions }) => {
    // Receipt order differs from numeric job order.
    const fixedEvidence = await Promise.all(['9', '5', '3'].map(async jobId => {
      const evidence_ref = `job-${jobId}.json`;
      await store.writeArtifact(ctx.runId, evidence_ref, JSON.stringify({ jobId, exit_code: 0 }));
      return { evidence_ref, producer: 'ci_fixed' as const, exit_code: 0 };
    }));
    await (await getActions()).test({ ...ctx, fixedEvidence });
    const text = directives.evidence.flatMap(item => item.text === undefined ? [] : [item.text]);
    assert.deepEqual(text.slice(0, 5), [primary('3'), late, 'identical', 'later extra', 'earlier extra']);
    assert.ok(!text.includes(primary('5')) && !text.includes(primary('9')));
    assert.equal(text.filter(body => body === 'identical').length, 1);
    assert.ok(text.includes('optional'));
    assert.ok(text.reduce((bytes, body) => bytes + Buffer.byteLength(body), 0) <= 12_288);
    assert.ok(calls.indexOf('3/extra.txt') < calls.indexOf('9/normal.txt'));
    assert.deepEqual(directives.required_artifact_warnings, [
      'primary.txt: text byte budget exceeded (additional job copy omitted)',
    ]);

    target.artifact_paths = Array.from({ length: 32 }, (_, index) => required(`required-${index}.txt`));
    calls.length = 0;
    const actions = await getActions();
    await actions.test({ ...ctx, fixedEvidence });
    assert.equal(calls.length + fixedEvidence.length, 64);
    assert.deepEqual(directives.required_artifact_warnings.filter(note => note.startsWith('required-27.txt:')), [
      'required-27.txt: text byte budget exceeded',
      'required-27.txt: missing, unreadable, oversized or non-text',
      'required-27.txt: download reference limit',
    ]);
    assert.deepEqual(directives.required_artifact_warnings.filter(note => note.startsWith('required-31.txt:')), [
      'required-31.txt: missing, unreadable, oversized or non-text',
      'required-31.txt: download reference limit',
    ]);
    assert.ok(directives.evidence.some(item => item.text === 'only earlier job'));
    assert.ok(!directives.required_artifact_warnings.some(note => note.startsWith('required-28.txt:')));

    calls.length = 0;
    await actions.test(ctx);
    assert.deepEqual(calls, []);
    assert.deepEqual(directives.required_artifact_warnings, target.artifact_paths.map(ref => `${ref.path}: no verification job`));
  }, target);
});

test('blocked fixes only record safe artifact names and verify existing evidence', async t => {
  let evidenceRef: string;
  t.mock.method(MockAdapter.prototype, 'run', async () => ({
    exitCode: 0, fileOut: JSON.stringify({ completed: false, blocked_reason: 'Needs review', evidence_ref: evidenceRef }),
  }));
  await withDeliveryFixture(t, async ({ ctx, store, getActions }) => {
    const actions = await getActions();
    assert.ok(actions.fix);
    await store.writeArtifact(ctx.runId, 'repair-proof_1.json', 'verified fixture');
    for (const name of ['reports/proof.json', 'proof.', 'proof..json', 'proof.json\n', 'repair-proof_1.json']) {
      evidenceRef = name;
      await assert.rejects(actions.fix({ ...ctx, stage: 'FixingProduct', failureKind: 'product_defect' },
        'product_defect', ctx.task.write_paths), /Fix blocked: Needs review/);
      const report = JSON.parse((await store.readArtifact(ctx.runId, 'fix-blocked.json'))!);
      assert.equal(report.reason, 'Needs review');
      if (name === 'repair-proof_1.json') {
        assert.equal(report.evidence_ref, name);
        assert.equal(report.evidence_verified, true);
      } else {
        assert.ok(!Object.hasOwn(report, 'evidence_ref'));
        assert.ok(!Object.hasOwn(report, 'evidence_verified'));
      }
    }
  });
});

test('doctor gates QA probes on disk diagnostics and keeps threshold-only fallback', async t => {
  const repo = await temporary(t);
  const globalPath = join(repo, 'global.json'), preload = join(repo, 'disk.mjs');
  const diskCalls = join(repo, 'disk-calls'), clientCalls = join(repo, 'client-calls'), client = join(repo, 'qa-client.mjs');
  await writeFile(preload, `
    import { appendFileSync, promises as fs } from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { tmpdir } from 'node:os';
    fs.statfs = async path => {
      appendFileSync(${JSON.stringify(diskCalls)}, 'disk\\n');
      if (process.env.WORKFLOW_DISK_FIXTURE === 'unreadable' && path === tmpdir()) {
        throw Object.assign(new Error('unavailable'), { code: 'EIO' });
      }
      return { bavail: process.env.WORKFLOW_DISK_FIXTURE === 'healthy' ? 32n : 8n, bsize: 1048576n };
    };
    syncBuiltinESMExports();
  `);
  await writeFile(client, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(clientCalls)}, 'probe\\n');
    const out = process.argv[process.argv.indexOf('--output-last-message') + 1];
    writeFileSync(out, JSON.stringify({ value: readFileSync('probe.txt', 'utf8') }));
  `);
  const config = {
    qa: { runtime: 'fixture-codex', model: 'fixture' },
    runtimes: { 'fixture-codex': { kind: 'codex', node_script_path: client } },
    checks: {}, min_free_disk_mb: 16,
  };
  await json(globalPath, config);
  const doctor = (mode: string, ...flags: string[]) =>
    runCli(['doctor', '--project', repo, '--global', globalPath, ...flags], preload, {
      HOME: repo, PATH: repo, WORKFLOW_DISK_FIXTURE: mode,
    });
  for (const [mode, diagnostic, message] of [
    ['low', 'AW_LOW_DISK_SPACE', '磁盘可用空间低于阈值，未发起请求。'],
    ['unreadable', 'AW_DISK_CHECK_UNAVAILABLE', '磁盘空间不可读取，未发起请求。'],
  ]) {
    const result = doctor(mode, '--probe-qa');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, new RegExp(diagnostic));
    assert.ok(result.stdout.includes(`QA probe: FAIL (${message})`), result.stdout);
    assert.doesNotMatch(result.stdout, /角色配置无效/);
  }
  await assert.rejects(readFile(clientCalls), { code: 'ENOENT' });
  const healthy = doctor('healthy', '--probe-qa');
  assert.equal(healthy.status, 0, healthy.stderr || healthy.stdout);
  assert.match(healthy.stdout, /QA probe: OK/);
  assert.equal(await readFile(clientCalls, 'utf8'), 'probe\n');

  await json(globalPath, { ...config, qa: { ...config.qa, effort: 'max' } });
  const invalidRole = doctor('low', '--probe-qa');
  assert.equal(invalidRole.status, 1, invalidRole.stderr);
  assert.match(invalidRole.stdout, /AW_LOW_DISK_SPACE/);
  assert.match(invalidRole.stdout, /QA probe: FAIL \(角色配置无效，未发起请求。\)/);

  await json(globalPath, { min_free_disk_mb: 16 });
  const fallback = doctor('low');
  assert.equal(fallback.status, 1, fallback.stderr);
  assert.match(fallback.stdout, /未配置项目角色/);
  assert.match(fallback.stdout, /AW_LOW_DISK_SPACE.*min_free_disk_mb=16 MiB/);
  const enough = doctor('healthy');
  assert.equal(enough.status, 0, enough.stderr);
  assert.doesNotMatch(enough.stdout, /AW_LOW_DISK_SPACE/);

  await json(globalPath, { ...config, min_free_disk_mb: 0 });
  const before = await readFile(diskCalls, 'utf8');
  for (const flag of ['--probe-qa', '--check-remote']) {
    const invalid = doctor('low', flag);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid agent-config:.*min_free_disk_mb/);
    assert.doesNotMatch(invalid.stdout, /磁盘可用空间|QA probe:/);
  }
  assert.equal(await readFile(diskCalls, 'utf8'), before);
  assert.equal(await readFile(clientCalls, 'utf8'), 'probe\n');
});
