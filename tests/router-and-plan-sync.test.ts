import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertCommandAllowed } from '../dist/engine/policy.js';
import { loadEvidence, routeDesign, routeTest } from '../dist/engine/router.js';
import { runDesign } from '../dist/engine/runner-design.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

const task = {
  plan_key: 'receipt.register',
  depth: 'quick_change',
  title: '并发收款与权限',
  risks: ['money', 'concurrency', 'tenant'],
  description: '两个会话同时提交收款表单时，实际记账金额不可超过应收。',
  depends_on: [],
  write_paths: ['src/receipt-ledger.ts', 'tests/'],
  acceptance: [{ id: 'AC-1', required: true, description: 'Concurrent receipts cannot exceed the invoice balance' }],
} as const;

test('Design Router keeps simple copy short and elevates synthetic high-risk receipts', () => {
  const copy = routeDesign({ depth: 'quick_change', title: '修改按钮文案', risks: [] });
  assert.equal(copy.destination, 'develop');
  assert.equal(copy.architecture, 'simple');
  assert.deepEqual(copy.references, []);
  assert.equal(routeDesign({ depth: 'bug_fix', title: 'Correct a missing label', risks: [] }).destination, 'fix');
  const receipt = routeDesign(task);
  assert.equal(receipt.depth, 'feature');
  assert.equal(receipt.destination, 'design');
  assert.equal(receipt.architecture, 'advanced');
  assert.deepEqual(receipt.tracks, ['A', 'B', 'C']);
  for (const ref of ['domain-modeling', 'database-change', 'security-review']) {
    assert.ok(receipt.references.includes(`.agents/references/${ref}.md`));
  }
});

test('Test Router loads only requested levels, redacts sensitive text and caps summaries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'v02-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = join(root, 'evidence');
  await mkdir(evidence);
  await writeFile(join(evidence, 'summary.log'), 'candidate 123 and exit code 0');
  await writeFile(join(evidence, 'failure.log'), 'Authorization: Bearer fictional-test-credential');
  await writeFile(join(evidence, 'attachment.png'), Buffer.from([0x89, 0x50, 0, 0x4e, 0x47]));
  const refs = [
    { level: 1, path: 'summary.log' }, { level: 2, path: 'failure.log', acceptanceId: 'AC-1' },
    { level: 3, path: 'attachment.png' }, { level: 4, path: 'replay.log' },
  ];
  const route = routeTest({ risks: task.risks, requiredAcceptanceIds: ['AC-1'], supplementCommandIds: ['refund-check'] });
  assert.equal(route.evidenceLevel, 4);
  assert.deepEqual(route.supplementCommandIds, ['refund-check']);
  const shallow = await loadEvidence(evidence, refs, 2);
  assert.deepEqual(shallow.map(item => item.level), [1, 2]);
  assert.match(shallow[0].text, /exit code 0/);
  assert.match(shallow[1].text, /\[REDACTED\]/);
  assert.doesNotMatch(shallow[1].text, /fictional-test-credential/);
  await writeFile(join(evidence, 'replay.log'), '回'.repeat(1800));
  const deep = await loadEvidence(evidence, refs, 4);
  assert.deepEqual(deep.map(item => item.level), [1, 2, 4]);
  assert.ok(Buffer.byteLength(deep.map(item => item.text).join('')) <= 4096);
  assert.doesNotMatch(deep[2].text, /\ufffd/);
  await assert.rejects(loadEvidence(evidence, [{ level: 1, path: '../outside' }], 1), /Invalid evidence/);
  await writeFile(join(root, 'outside.txt'), 'not approved');
  await symlink(join(root, 'outside.txt'), join(evidence, 'linked.txt'), 'file');
  await assert.rejects(loadEvidence(evidence, [{ level: 1, path: 'linked.txt' }], 1), /outside/);
});

test('approval locks a real receipt spec and publishes stable plan_key tasks atomically', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'v02-design-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await cp(resolve('examples/demo-receipt-app'), repo, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Receipt Demo');
  git('config', 'user.email', 'receipt-demo@example.invalid');
  const designRef = 'docs/receipt.md';
  await mkdir(join(repo, 'docs'));
  await writeFile(join(repo, designRef), '# Receipt workflow\n\nCommit preserves the balance and rejects overdraft.\n');
  git('add', '.');
  git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Approved receipt spec');
  const specRevision = git('rev-parse', 'HEAD');
  const approval = { specRevision, designRef };
  const backend = new LocalTaskBackend(repo);
  const prerequisite = { ...task, plan_key: 'receipt.prepare' };
  const dependent = { ...task, depends_on: [prerequisite.plan_key] };

  const draft = await runDesign(repo, { tasks: [prerequisite, dependent] }, backend);
  assert.deepEqual(draft.published, []);
  assert.match(draft.referenceContent[".agents/references/domain-modeling.md"], /# /);
  assert.match(draft.referenceContent[".agents/references/database-change.md"], /# /);
  assert.match(draft.referenceContent[".agents/references/security-review.md"], /# /);
  assert.deepEqual(await backend.list(), []);
  await assert.rejects(runDesign(repo, { tasks: [dependent], approval }, backend), /Unknown dependency/);
  await assert.rejects(runDesign(repo, {
    tasks: [{ ...prerequisite, depends_on: [dependent.plan_key] }, dependent], approval,
  }, backend), /Cyclic depends_on/);
  assert.deepEqual(await backend.list(), []);
  const published = await runDesign(repo, { tasks: [prerequisite, dependent], approval }, backend);
  assert.equal(published.published.length, 2);
  assert.equal(published.published[1].task.spec_revision, specRevision);
  await assert.rejects(backend.assertReady(dependent.plan_key), /waiting on/);
  await backend.markDone(prerequisite.plan_key);
  const expectedId = (await backend.assertReady(dependent.plan_key)).id;
  const reopened = new LocalTaskBackend(repo);
  const repeated = await runDesign(repo, { tasks: [prerequisite, dependent], approval }, reopened);
  assert.equal(repeated.published[0].stage, 'stage:done');
  assert.equal(repeated.published[1].id, expectedId);
  assert.equal((await reopened.list()).length, 2);
  const updated = await runDesign(repo, { tasks: [{ ...dependent, title: '修订描述' }], approval }, reopened);
  assert.equal(updated.published[0].id, expectedId);
  assert.equal((await reopened.get(dependent.plan_key)).task.title, '修订描述');

  await writeFile(join(repo, designRef), '# Receipt changed\n');
  git('add', designRef);
  git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Change unapproved design');
  await assert.rejects(runDesign(repo, { tasks: [dependent], approval }, reopened), /design|stale/i);
  assert.equal((await reopened.get(dependent.plan_key)).approval.specRevision, specRevision);
});

test('design approval reclaims a task-store lease left by a dead writer', async t => {
  const repo = await mkdtemp(join(tmpdir(), 'task-store-recovery-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const env = { ...process.env, HOME: repo, USERPROFILE: repo };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const designRef = 'design.md';
  await writeFile(join(repo, designRef), '# Receipt design\n');
  git('add', designRef);
  git('-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Approve the design');
  const approval = { designRef, specRevision: git('rev-parse', 'HEAD') };
  const request = join(repo, 'request.json');
  await writeFile(request, JSON.stringify({ approval, tasks: [task] }));

  const leaseModule = new URL('../dist/engine/lease.js', import.meta.url).href;
  const dead = spawnSync(process.execPath, ['--input-type=module', '-e',
    'const { acquireLease } = await import(process.argv[1]); await acquireLease(process.cwd(), "local-tasks"); process.exit(73);',
    leaseModule], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(dead.status, 73, dead.stderr);
  const lease = join(repo, '.agent-runtime', 'leases', 'local-tasks');
  assert((await stat(lease)).isDirectory());
  await mkdir(join(repo, '.agent-runtime', 'tasks', 'writing'), { recursive: true });

  const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
  const approved = spawnSync(process.execPath, [cli, 'approve', '--request', request, '--project', repo],
    { cwd: repo, env, encoding: 'utf8' });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal((await new LocalTaskBackend(repo).assertReady(task.plan_key)).approval.specRevision, approval.specRevision);
  await assert.rejects(stat(lease), { code: 'ENOENT' });
  assert.equal((await stat(join(repo, '.agent-runtime', 'tasks', 'tasks.json'))).mode & 0o777, 0o600);
});

test('protected policy rejects protected targets, release commands and opaque shells', () => {
  assert.doesNotThrow(() => assertCommandAllowed('git', ['diff', '--stat']));
  assert.doesNotThrow(() => assertCommandAllowed('/bin/bash', ['scripts/ci/remote-verify.sh']));
  for (const [tool, args, reason] of [
    ['git', ['push', 'origin', 'feature:refs/heads/main'], /protected branch/],
    ['git', ['push', '--force-with-lease', 'origin', 'feature'], /forced/],
    ['git', ['push', 'origin', 'feature:refs/heads/release/2026'], /protected branch/],
    ['git', ['push', 'origin'], /Implicit/],
    ['git', ['push', 'origin', 'HEAD'], /Implicit/],
    ['git', ['push', 'origin', 'refs/heads/*:refs/heads/*'], /bulk/],
    ['git', ['push', '--receive-pack=custom', 'origin', 'feature'], /requires a human/],
    ['git', ['merge', '--squash', 'feature'], /formal release|human-approved/],
    ['git', ['tag', 'release'], /immutable release marker/],
    ['gh', ['release', 'create', 'release'], /formal release/],
    ['gh', ['-R', 'fixture/example', 'pr', 'merge', '12'], /formal release/],
    ['terraform', ['apply'], /infrastructure state/],
    ['bash', ['-lc', 'echo blocked'], /Opaque shell/],
    ['npx', ['--', 'opaque'], /wrappers/],
  ]) {
    assert.throws(() => assertCommandAllowed(tool, args), reason);
  }
});
