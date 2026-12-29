import assert from 'node:assert/strict';
import test from 'node:test';
import { quickDecision, sensitiveFields, withoutDocRefs } from '../dist/engine/quick-fix.js';
import type { TaskSpec } from '../dist/integrations/task-backend.js';

const task: TaskSpec = {
  plan_key: 'PAGE-1', depth: 'bug_fix', risks: [], depends_on: [],
  title: '修正导航标题', description: '复现：切换页面后标题没有更新。见 docs/design/payment.md。',
  write_paths: ['src/nav.ts', 'tests/nav.test.ts'],
  acceptance: [{ id: 'A1', required: true, description: '切换后立即显示新标题' }],
};
const policy = {
  enabled: true, checks_by_path: {
    'src/': ['nav-unit'], 'src/nav.ts': ['nav-unit', 'nav-browser'], 'src/nav': ['wrong'],
    'tests/': ['test-quality'], 'test/': ['wrong'], 'lib/': ['extra'],
  },
};
const checks = ['nav-unit', 'nav-browser', 'test-quality'];
const diff = {
  paths: ['src/nav.ts'], fixes: 0,
  patch: 'diff --git a/src/nav.ts b/src/nav.ts\n--- a/src/nav.ts\n+++ b/src/nav.ts\n@@ -1 +1 @@\n-oldTitle\n+newTitle\n',
};

test('Quick fix is opt in. P0 and production metadata do not grant or suppress it', () => {
  assert.equal(quickDecision(task, undefined).mode, 'standard');
  assert.deepEqual(quickDecision(task, { ...policy, enabled: false }).checks, []);
  const hot = { ...task, priority: 'p0' as const, hotfix: { production_branch: 'release' } };
  assert.equal(quickDecision(hot, policy).mode, 'quick');
  assert.equal(quickDecision({ ...hot, risks: ['new dependency'] }, policy).mode, 'standard');
});

test('Approved path checks are additive, exact or directory-prefixed and stable on reclassification', () => {
  const original = structuredClone(task);
  assert.deepEqual(quickDecision(task, policy), { mode: 'quick', checks, reasons: [] });
  assert.deepEqual(quickDecision(task, policy, diff), { mode: 'quick', checks, reasons: [] });
  const changed = quickDecision(task, policy, { ...diff, paths: ['lib/new.ts'] });
  assert.equal(changed.mode, 'standard');
  assert.deepEqual(changed.checks, [...checks, 'extra']);
  assert.deepEqual(task, original);
});

test('Only small approved file scopes with required acceptance and a reproducible bug qualify', () => {
  for (const changed of [
    { depth: 'feature' }, { task_mode: 'test_only' }, { acceptance: [] },
    { description: '未能复现' }, { description: 'details pending' }, { write_paths: [] },
    { write_paths: ['src/'] }, { write_paths: ['app'] }, { write_paths: ['src/*.ts'] },
    { write_paths: Array.from({ length: 7 }, (_, i) => 'src/nav' + i + '.ts') },
  ] satisfies Partial<TaskSpec>[]) {
    assert.equal(quickDecision({ ...task, ...changed }, policy).mode, 'standard', JSON.stringify(changed));
  }
  const noRepro = { ...task, description: '修正标题' };
  assert.equal(quickDecision({ ...noRepro, depth: 'quick_change' }, policy).mode, 'quick');
  const acceptance = [{ ...task.acceptance![0]!, command: 'nav-unit' }];
  assert.equal(quickDecision({ ...noRepro, acceptance }, policy).mode, 'quick');
  for (const description of ['无法复现', '未提供复现步骤', '复现失败', 'cannot reproduce']) {
    assert.equal(quickDecision({ ...task, description, acceptance }, policy).mode, 'standard', description);
  }
  const optional = { id: 'A2', required: false, description: '复现：切换页面', command: 'nav-unit' };
  assert.equal(quickDecision({ ...noRepro, acceptance: [...task.acceptance!, optional] }, policy).mode, 'standard');
});

test('A document path alone has no business semantics. Surrounding words, ACs and code paths still count', () => {
  assert.equal(withoutDocRefs('[payment](./docs/plan/payment.md#x)'), '[payment]( )');
  assert.equal(quickDecision({ ...task, write_paths: ['docs/design/payment.md'] }, policy).mode, 'quick');
  for (const title of [
    '调整金额 docs/quote.md', '修复 payment，参见 docs/readme.md', '权限', '并发', '迁移', '库存',
    '[payment](docs/notes.md)', 'docs/design/payment.md#x修复收款', 'docs/payment.md.js', 'src/docs/payment.md', '租户', '幂等',
  ]) {
    const decision = quickDecision({ ...task, title }, policy);
    assert.equal(decision.mode, 'standard', title);
    assert.deepEqual(decision.checks, checks);
  }
  const acceptance = [{ ...task.acceptance![0]!, description: '不能绕过访问控制' }];
  assert.equal(quickDecision({ ...task, acceptance }, policy).mode, 'standard');
  for (const path of ['src/paymentCalc.ts', 'db/migrations/one.sql', 'views/role_permission.vue']) {
    assert.equal(quickDecision({ ...task, write_paths: [path] }, policy).mode, 'standard', path);
  }
});

test('Read both removed and added lines of a zero-context patch, including code starting with ++', () => {
  for (const edit of [
    '-checkPermission(user)', '+validateTenantID(id)', '+newPayment = 1', '-require_auth(user)',
    '+beginTransaction()', '+concurrentQueue()', '+ALTER TABLE T ADD count INT', '+++ payment',
  ]) {
    const result = quickDecision(task, policy, { ...diff, patch: diff.patch + edit });
    assert.ok(result.reasons.includes('sensitive-diff'), edit);
    assert.deepEqual(result.checks, checks);
  }
  const refs = diff.patch + '+See docs/design/payment.md\n';
  assert.equal(quickDecision(task, policy, { ...diff, patch: refs }).mode, 'quick');
});

test('An uninspectable, oversized or repaired candidate upgrades without losing checks', () => {
  for (const changed of [
    { patch: '' }, { patch: 'Binary files a/a and b/a differ' }, { truncated: true }, { fixes: 1 },
    { patch: '+x\n'.repeat(121) }, { patch: '+' + 'x'.repeat(65536) }, { paths: [] },
  ]) {
    const result = quickDecision(task, policy, { ...diff, ...changed });
    assert.equal(result.mode, 'standard');
    assert.deepEqual(result.checks, checks);
  }
  assert.equal(quickDecision(task, policy, { ...diff, patch: '+x\n'.repeat(120) }).mode, 'quick');
});

test('A small edit in a permission function escalates on hunk context alone', () => {
  const patch = '@@ -8 +8 @@ function checkPermission() {\n-return false;\n+return true;\n';
  assert.deepEqual(quickDecision(task, policy, { ...diff, patch }).reasons, ['sensitive-diff']);
});

test('An additive regression rationale requires proof of zero deleted test lines', () => {
  const proposed = { ...task, test_diff_justification: { design_ref: 'plan.md', spec_revision: 'b'.repeat(40),
    reason: '只追加导航标题的桌面回归，在原用例之后新增断言。' } };
  assert.equal(quickDecision(proposed, policy).mode,'quick');
  assert.equal(quickDecision(proposed, policy, diff).mode,'standard');
  const candidate = { ...diff, paths: task.write_paths, testDelta: 'additive' as const };
  assert.equal(quickDecision(proposed, policy, candidate).mode,'quick');
  assert.equal(quickDecision(proposed, policy, { ...candidate, testDelta:'changed' }).mode,'standard');
  for (const reason of ['更改旧断言', '新增支付回归']) {
    const changed = { ...proposed, test_diff_justification: { ...proposed.test_diff_justification, reason } };
    assert.equal(quickDecision(changed, policy, candidate).mode,'standard');
  }
});

test('Draft diagnosis locates sensitive clauses without echoing private business details', () => {
  const described = { ...task, description: '保留权限', acceptance: [{ ...task.acceptance![0]!, description: '原金额保持不变' }] };
  assert.deepEqual(sensitiveFields(described), ['description','acceptance']);
  assert.equal(quickDecision(described, policy).mode, 'standard');
});

test('Project configuration accepts high effort for quick-fix development and QA', async t => {
  const { mkdtemp, rm, writeFile, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadConfig } = await import('../dist/config/loader.js');
  const projectRoot = await mkdtemp(join(tmpdir(), 'workflow-quick-effort-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const globalPath = join(projectRoot, 'global.yaml');
  await writeFile(globalPath, 'dev: { runtime: codex, model: fixture }\nqa: { runtime: codex, model: fixture }\nchecks: {}\n');
  await mkdir(join(projectRoot, '.workflow'));
  const quickFix = { enabled: true, dev_effort: 'high', qa_effort: 'high' };
  await writeFile(join(projectRoot, '.workflow/project.yaml'), JSON.stringify({ delivery_policy: { quick_fix: quickFix } }));
  const { config } = await loadConfig({ projectRoot, globalPath });
  assert.deepEqual(config.delivery_policy?.quick_fix, quickFix);
});

test('Quick-fix line budget excludes additive tests and still scans their edits', () => {
  const proposed = { ...task, test_diff_justification: { design_ref: 'plan.md', spec_revision: 'b'.repeat(40),
    reason: '追加导航标题回归。' } };
  const testPatch = 'diff --git a/tests/nav.test.ts b/tests/nav.test.ts\n'
    + '@@ -0,0 +1,200 @@\n' + '+assert.equal(title, expected);\n'.repeat(200);
  const codePatch = (lines: number) => 'diff --git a/src/nav.ts b/src/nav.ts\n'
    + `@@ -0,0 +1,${lines} @@\n` + '+refreshTitle();\n'.repeat(lines);
  const candidate = { ...diff, paths: task.write_paths, testDelta: 'additive' as const };
  for (const patch of [testPatch, testPatch.replace(/^diff --git .*\n/u, '--- /dev/null\n+++ b/tests/nav.test.ts\n')]) {
    for (const lines of [10, 120]) {
      assert.deepEqual(quickDecision(proposed, policy, { ...candidate, patch: patch + codePatch(lines) }),
        { mode: 'quick', checks, reasons: [] });
    }
  }
  assert.deepEqual(quickDecision(proposed, policy, { ...candidate, patch: testPatch + codePatch(121) }).reasons,
    ['large-diff']);
  const sensitivePatch = testPatch.replace('+assert.equal(title, expected);', '+++ b/checkPermission.ts');
  assert.deepEqual(quickDecision(proposed, policy, { ...candidate, patch: codePatch(10) + sensitivePatch }).reasons,
    ['sensitive-diff']);
});
