import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { initProject, inspectProjectSources } from '../dist/cli/init.js';
import { assembleStageContext } from '../dist/engine/prompt-builder.js';
import { routeDesign, routeTest } from '../dist/engine/router.js';
import { runDesign } from '../dist/engine/runner-design.js';
import { FileStateStore } from '../dist/engine/store.js';

const reference = (name: string) => `.agents/references/${name}.md`;
const seam = reference('ui-prototype-seam');
const quality = reference('ui-design-quality');
const reuse = reference('ui-component-reuse');
const uiPaths = [seam, quality, reuse];
const task = {
  plan_key: 'roster.review', title: '画组织名册原型图', depth: 'feature' as const,
  risks: [], depends_on: [], write_paths: ['src/roster.ts'],
};
const restricted = { ...task, title: '优化组织名册权限页面' };
const design = '# 已批准设计\n按角色展示允许查看的组织名册。\n';
const failure = '切换角色后列表显示旧值';

async function fixture(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), 'ui-design-guidance-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  return repo;
}

async function stageFixture(t: TestContext) {
  const repo = await fixture(t);
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  await writeFile(join(repo, 'design.md'), design);
  git(['add', '--', 'design.md']);
  const revision = git(['-c', 'user.name=Test User', '-c', 'user.email=test@example.invalid',
    'commit-tree', git(['write-tree']), '-m', 'Approved fixture design']);
  return {
    repo, cwd: repo, approval: { designRef: 'design.md', specRevision: revision },
    baseSha: revision, candidateSha: revision, runId: 'ui-review', store: new FileStateStore(repo),
  };
}

test('design routes natural UI requests and reads all three complete references', async t => {
  const repo = await fixture(t);
  const requests = [
    task,
    { ...task, title: '画组织名册原型，支持查看权限' },
    { ...task, title: '重新设计组织名册原型' },
    { ...task, title: '美化组织名册' },
    { ...task, title: '优化列表布局' },
    { ...task, title: '前端样式优化' },
    { ...task, title: 'Design a dashboard prototype' },
    { ...task, title: '优化组织名册的视觉布局' },
    { ...task, title: '优化组织名册的视觉风格' },
    { ...task, title: '调整组织名册', description: '同步评估移动端UI设计' },
    { ...task, title: '调整组织名册', risks: ['窄屏 visual layout'] },
    restricted,
  ];
  const result = await runDesign(repo, { tasks: requests });
  assert.equal(result.routes.length, requests.length);
  for (const [i, route] of result.routes.entries()) {
    const title = requests[i].title;
    assert.equal(route.destination, 'design', title);
    assert(route.tracks.includes('C'), title);
    assert.deepEqual(route.references.filter(path => uiPaths.includes(path)), uiPaths, title);
  }
  for (const path of uiPaths) {
    const body = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert(Buffer.byteLength(body) > 1_000);
    assert.equal(result.referenceContent[path], body);
  }
  assert.deepEqual(routeDesign(restricted).tracks, ['A', 'B', 'C']);
});

test('back-end and CI requests keep their existing routes and risk precedence', () => {
  for (const title of ['重新设计对象的原型链', '优化内存布局', '调整数据库布局', '后端查询优化',
    '日志美化', '优化前端构建工具', 'Refactor JavaScript prototype chain', 'Optimize memory layout']) {
    const route = routeDesign({ ...task, title });
    assert.deepEqual(route.tracks, ['A'], title);
    assert(route.references.every(path => !uiPaths.includes(path)), title);
    assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [title] }).riskLevel, 'low', title);
  }
  const ci = '调整 CI workflow 任务顺序';
  const workflow = routeDesign({ ...task, title: ci });
  assert.deepEqual(workflow.tracks, ['A', 'C']);
  assert(workflow.references.every(path => !uiPaths.includes(path)));
  const shallowUi = { ...task, title: '调整UI按钮文案' };
  assert.equal(routeDesign({ ...shallowUi, depth: 'quick_change' }).destination, 'develop');
  assert.equal(routeDesign({ ...shallowUi, depth: 'bug_fix' }).destination, 'fix');
  const elevated = routeDesign({ ...shallowUi, depth: 'quick_change', risks: ['金额', '租户权限'] });
  assert.equal(elevated.depth, 'feature');
  assert.equal(elevated.architecture, 'advanced');
  assert.deepEqual(elevated.tracks, ['A', 'B', 'C']);
  assert.deepEqual(routeTest({ requiredAcceptanceIds: ['A', 'A'], risks: [ci], supplementCommandIds: ['view', 'view'] }),
    { riskLevel: 'medium', evidenceLevel: 3, requiredAcceptanceIds: ['A'], supplementCommandIds: ['view'] });
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: ['视觉风格'] }).evidenceLevel, 3);
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: ['权限', 'UI设计'] }).evidenceLevel, 4);
});

test('stage packs carry actionable UI excerpts with the original risk context', async t => {
  const options = await stageFixture(t);
  for (const stage of ['develop', 'fix', 'test'] as const) {
    for (const input of [task, restricted, { ...task, depth: 'bug_fix' as const }]) {
      const pack = await assembleStageContext({ ...options, stage, task: input });
      const refs = new Map(pack.matched_references?.map(({ path, content }) => [path, content]));
      assert.match(refs.get(seam) ?? '', /刷新重读及历史数据映射/);
      assert.match(refs.get(quality) ?? '', /实际打开截图.*键盘焦点/);
      assert.match(refs.get(reuse) ?? '', /默认混合模式.*复用成熟控件/);
      if (input === restricted) {
        assert.match(refs.get(reference('domain-modeling')) ?? '', /业务语义由已批准的设计基线决定/);
        assert.match(refs.get(reference('database-change')) ?? '', /保留的数据语义/);
        assert.match(refs.get(reference('security-review')) ?? '', /核对身份、角色、租户和对象归属/);
        assert.match(refs.get(reference('state-machine-and-events')) ?? '', /读模型/);
      }
      assert.equal(pack.design_excerpt, design);
      const sizes = [...refs.values()].map(content => Buffer.byteLength(content));
      assert(sizes.every(size => size <= 2_500));
      assert(sizes.reduce((sum, size) => sum + size, 0) <= 6_000);
      assert(Buffer.byteLength(JSON.stringify(pack)) <= 44 * 1024);
    }

    for (const title of ['调整 CI workflow 任务顺序', '优化后端权限校验']) {
      const pack = await assembleStageContext({ ...options, stage, task: { ...task, title } });
      assert(!pack.matched_references?.some(ref => uiPaths.includes(ref.path)), title);
    }
  }
});

test('stage packs use project rules first, redact before UTF-8 clipping and avoid linked rules', async t => {
  const options = await stageFixture(t);
  const { repo } = options;
  const refsDir = join(repo, '.agents/references');
  await mkdir(refsDir, { recursive: true });
  const fixtureSecret = 'synthetic-ui-secret-example';
  await writeFile(join(repo, quality), `# 项目视觉规范\nAuthorization: Bearer ${fixtureSecret}\n${'视口🧪'.repeat(800)}`);
  await writeFile(join(repo, 'out-of-scope.md'), '# Linked content');
  await symlink(join(repo, 'out-of-scope.md'), join(repo, reuse), 'file');

  const stageOptions = { ...options, task, stage: 'develop' as const };
  const pack = await assembleStageContext(stageOptions);
  const refs = new Map(pack.matched_references?.map(({ path, content }) => [path, content]));
  assert.match(refs.get(quality) ?? '', /^# 项目视觉规范\n\[REDACTED\]/);
  assert.doesNotMatch(refs.get(quality) ?? '', /synthetic-ui-secret-example|\ufffd|[\uD800-\uDFFF]/u);
  assert.match(refs.get(reuse) ?? '', /^# 界面组件复用/);
  assert.match(refs.get(seam) ?? '', /^# 界面原型接缝/);

  const moved = join(repo, 'linked-rules');
  await rename(refsDir, moved);
  await symlink(moved, refsDir, 'dir');
  const fallback = await assembleStageContext(stageOptions);
  assert.match(fallback.matched_references?.find(ref => ref.path === quality)?.content ?? '', /^# 界面设计与视觉复验/);
});

test('a tight repair pack keeps frozen design and same-candidate failure evidence', async t => {
  const options = await stageFixture(t);
  t.mock.method(options.store, 'readState', async () => ({ candidateSha: options.candidateSha, requestId: 'fixture-review' }));
  t.mock.method(options.store, 'readArtifact', async (_runId: string, name: string) => name === 'result.json' ? JSON.stringify({
    tested_commit: options.candidateSha, request_id: 'fixture-review', status: 'failed', summary: failure,
  }) : undefined);
  const failureDossier = { previous_result: { status: 'failed', summary: failure } };
  const maxPackBytes = Buffer.byteLength(JSON.stringify({ design_excerpt: design, failure_dossier: failureDossier }));
  const pack = await assembleStageContext({ ...options, stage: 'fix', task: restricted, maxPackBytes });
  assert.equal(pack.matched_references, undefined);
  assert.equal(pack.skill_guide, undefined);
  assert.equal(pack.design_excerpt, design);
  assert.equal(pack.failure_dossier?.previous_result?.status, 'failed');
  assert.equal(pack.failure_dossier?.previous_result?.summary, failure);
  assert(Buffer.byteLength(JSON.stringify(pack)) <= maxPackBytes);
});

test('init and sync distribute both UI references and preserve business instructions', async t => {
  const repo = await fixture(t);
  const businessInstructions = '# Business instructions\n';
  await writeFile(join(repo, 'AGENTS.md'), businessInstructions);
  for (const mode of ['init', 'sync'] as const) {
    const actions = await initProject(repo, { mode, minimal: true });
    for (const path of [quality, reuse]) {
      assert.equal(actions.find(item => item.path === path)?.action, 'create');
      assert.equal(await readFile(join(repo, path), 'utf8'), await readFile(new URL(`../${path}`, import.meta.url), 'utf8'));
    }
    assert.equal(await readFile(join(repo, 'AGENTS.md'), 'utf8'), businessInstructions);
    assert.deepEqual((await inspectProjectSources(repo)).managedAssets.counts,
      { 'framework-only': 0, 'in-repo-synced': 36, 'in-repo-drifted': 0 });
    if (mode === 'init') {
      await rm(join(repo, quality));
      await rm(join(repo, reuse));
    }
  }
  await writeFile(join(repo, quality), '# Project-specific visual rules\n');
  assert.deepEqual((await inspectProjectSources(repo)).managedAssets.counts,
    { 'framework-only': 0, 'in-repo-synced': 35, 'in-repo-drifted': 1 });
});

test('common UI requests and prototype mode terminology keep their design and test routes', () => {
  for (const title of ['优化GUI', 'redesign the login page', '优化首页布局', '调整导航样式']) {
    const route = routeDesign({ ...task, title });
    assert.deepEqual(route.tracks, ['A', 'C'], title);
    assert.deepEqual(route.references.filter(path => uiPaths.includes(path)), uiPaths, title);
    assert.equal(routeDesign({ ...task, title, depth: 'quick_change' }).destination, 'develop', title);
    assert.equal(routeDesign({ ...task, title, depth: 'bug_fix' }).destination, 'fix', title);
    assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [title] }).evidenceLevel, 3, title);
    assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [title, '租户权限'] }).evidenceLevel, 4, title);
  }
  const title = '设计原型模式';
  const route = routeDesign({ ...task, title });
  assert.deepEqual(route.tracks, ['A']);
  assert(!route.references.some(path => uiPaths.includes(path)));
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [title] }).evidenceLevel, 2);
  assert.deepEqual(routeDesign({ ...task, title, description: '调整导航样式' }).tracks, ['A', 'C']);
});

test('bug-fix development packs preserve both complete skills and their handoff requirements', async t => {
  const options = await stageFixture(t);
  const skills = await Promise.all(['project-dev', 'project-fix'].map(name =>
    readFile(new URL(`../.agents/skills/${name}/SKILL.md`, import.meta.url), 'utf8')));
  const expectedGuide = skills.join('\n\n');
  assert(Buffer.byteLength(expectedGuide) <= 5_000);
  for (const [title, expectedUiPaths] of [
    ['修正后端查询排序', []],
    ['修正导航样式', uiPaths],
  ] as const) {
    const pack = await assembleStageContext({ ...options, stage: 'develop', task: { ...task, title, depth: 'bug_fix' } });
    assert.equal(pack.skill_guide, expectedGuide, title);
    assert.match(pack.skill_guide, /将自测标为 `dev_self_check`.*在新会话按同一 SHA 验收。/);
    assert.match(pack.skill_guide, /在同一 Issue 或计划交回缺陷归属、证据、改动范围、候选 SHA、实际 `runtime\/model\/host`、实跑命令、结果和未验证项。\n$/);
    const paths = pack.matched_references?.map(ref => ref.path) ?? [];
    assert(paths.includes(reference('blackbox-test-governance')), title);
    assert.deepEqual(paths.filter(path => uiPaths.includes(path)), expectedUiPaths, title);
  }
});

test('Chinese drawing requests for a roster or workbench carry all UI references without saying page', async t => {
  const repo = await fixture(t);
  const requests = [
    { ...task, title: '根据架构图画一下 platform 的组织名册' },
    { ...task, title: '帮我画员工名册' },
    { ...task, title: '画一下名册，支持搜索' },
    { ...task, title: '画一个审批工作台', description: '展示待办' },
    { ...task, title: '准备评审', description: '绘制员工名册。', risks: ['状态同步'] },
    { ...task, title: '准备评审', risks: ['帮我画员工名册', '状态同步'] },
  ];
  const { routes } = await runDesign(repo, { tasks: requests });
  assert.equal(routes.length, requests.length);
  for (const [i, route] of routes.entries()) {
    const title = requests[i].title;
    assert.equal(route.destination, 'design', title);
    assert.deepEqual(route.tracks, ['A', 'C'], title);
    assert.deepEqual(route.references.filter(path => uiPaths.includes(path)), uiPaths, title);
  }

  const options = await stageFixture(t);
  const pack = await assembleStageContext({ ...options, stage: 'develop', task: { ...requests[0], depth: 'bug_fix' } });
  const paths = pack.matched_references?.map(ref => ref.path) ?? [];
  assert.deepEqual(paths.filter(path => uiPaths.includes(path)), uiPaths);
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: ['画一个审批工作台'] }).evidenceLevel, 3);
});

test('drawing architecture, data flows or API sequences stays outside UI routing', () => {
  for (const title of [
    '画一下组织名册的数据流图', '绘制组织名册接口时序图', '画一下系统架构图',
    '导出员工名册', '设计原型模式', '优化内存布局', '调整动画工作台',
  ]) {
    const route = routeDesign({ ...task, title, description: '讨论范围', risks: ['无'] });
    assert.deepEqual(route.tracks, ['A'], title);
    assert(!route.references.some(path => uiPaths.includes(path)), title);
    assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [title] }).evidenceLevel, 2, title);
  }
  const roster = { ...task, title: '帮我画员工名册' };
  assert.equal(routeDesign({ ...roster, depth: 'quick_change' }).destination, 'develop');
  assert.equal(routeDesign({ ...roster, depth: 'bug_fix' }).destination, 'fix');
  const risks = ['租户权限', '金额'];
  const elevated = routeDesign({ ...roster, depth: 'quick_change', risks });
  assert.deepEqual(elevated.tracks, ['A', 'B', 'C']);
  assert.equal(elevated.architecture, 'advanced');
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: [roster.title, ...risks] }).evidenceLevel, 4);
});

test('prototype flows load all UI guidance and retain risk precedence', async t => {
  const repo = await fixture(t);
  const titles = [
    '梳理四车间 ERP 的产品全景与用户动线',
    '设计发票工作台的场景目录',
    '优化跨角色演练动线',
    '升级发票模块工作台原型',
    '搭建融合原型基线',
    'Design the product panorama and scenario catalog',
    'Map the user journey for onboarding',
    'Build a workbench prototype for invoicing',
  ];
  const { routes, referenceContent } = await runDesign(repo, { tasks: titles.map(title => ({ ...task, title })) });
  assert.equal(routes.length, titles.length);
  for (const [i, route] of routes.entries()) {
    const title = titles[i];
    assert.equal(route.destination, 'design', title);
    assert.deepEqual(route.tracks, ['A', 'C'], title);
    assert.deepEqual(route.references.filter(path => uiPaths.includes(path)), uiPaths, title);
    const { riskLevel, evidenceLevel } = routeTest({ requiredAcceptanceIds: [], risks: [title] });
    assert.deepEqual({ riskLevel, evidenceLevel }, { riskLevel: 'medium', evidenceLevel: 3 }, title);
  }
  for (const path of uiPaths) {
    assert.equal(referenceContent[path], await readFile(new URL(`../${path}`, import.meta.url), 'utf8'), path);
  }
  for (const risk of ['金额', '权限']) {
    assert.deepEqual(routeDesign({ ...task, title: titles[0], risks: [risk] }).tracks, ['A', 'B', 'C']);
    const { riskLevel, evidenceLevel } = routeTest({ requiredAcceptanceIds: [], risks: [titles[0], risk] });
    assert.deepEqual({ riskLevel, evidenceLevel }, { riskLevel: 'high', evidenceLevel: 4 }, risk);
  }
});

test('prototype flow guards apply within each clause and task field', () => {
  for (const title of [
    '绘制产品全景的数据流图',
    '产品全景接口时序图',
    '画一下系统架构全景图',
    '数据库容灾演练场景',
    '读取测试场景目录中的 YAML 配置',
    'Load fixtures from the test scenario directory',
    'Chaos engineering scenario catalog',
    'Backend user journey telemetry aggregation SQL',
  ]) {
    const route = routeDesign({ ...task, title });
    assert.deepEqual(route.tracks, ['A'], title);
    assert(!route.references.some(path => uiPaths.includes(path)), title);
    const { riskLevel, evidenceLevel } = routeTest({ requiredAcceptanceIds: [], risks: [title] });
    assert.deepEqual({ riskLevel, evidenceLevel }, { riskLevel: 'low', evidenceLevel: 2 }, title);
  }
  const title = 'Design the scenario directory';
  assert.deepEqual(routeDesign({ ...task, title: `Review telemetry; ${title}` }).tracks, ['A', 'C']);
  assert.deepEqual(routeDesign({ ...task, title, description: 'Review telemetry' }).tracks, ['A', 'C']);
  assert.equal(routeTest({ requiredAcceptanceIds: [], risks: ['Review telemetry', title] }).evidenceLevel, 3);
});

test('prototype seam excerpts carry the review shell boundary within the UI byte budget', async t => {
  const options = await stageFixture(t);
  const input = { ...task, title: '优化跨角色演练动线', risks: ['金额', '权限'] };
  for (const stage of ['develop', 'fix', 'test'] as const) {
    const { matched_references: refs = [] } = await assembleStageContext({ ...options, stage, task: input });
    const content = refs.find(ref => ref.path === seam)?.content ?? '';
    assert.match(content, /^# 界面原型接缝/, stage);
    assert.match(content, /刷新重读及历史数据映射/, stage);
    assert.match(content, /仅审阅壳.*不迁入生产代码/, stage);
    assert(Buffer.byteLength(content) <= 1_000, stage);
    const sizes = refs.map(ref => Buffer.byteLength(ref.content));
    assert(sizes.every(size => size <= 2_500), stage);
    assert(sizes.reduce((total, size) => total + size, 0) <= 6_000, stage);
  }
});

test('prototype guidance documents preserve all three levels without redaction or private paths', async () => {
  const { redactText } = await import('../dist/adapters/process-tree.js');
  const { safePromptText } = await import('../dist/engine/prompt-builder.js');
  const paths = [
    seam, quality,
    '.agents/skills/project-design/SKILL.md',
    '.agents/skills/project-orchestrator/SKILL.md',
    'templates/orca/bot-soul.md',
    'docs/guides/orca-bot-playbook.md',
  ];
  for (const path of paths) {
    const doc = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.match(doc, /L1 免原型[\s\S]*L2 模块工作台[\s\S]*L3 系统全景/u, path);
    assert.match(doc, /完整[^。\n]*外层导航壳[^。\n]*相邻兄弟页签/u, path);
    assert.match(doc, /共享(?:薄)?台账/u, path);
    assert.match(doc, /真实浏览器点验[^。\n]*场景目录/u, path);
    assert.match(doc, /重置演示数据[^。\n]*恢复初始样本/u, path);
    assert.match(doc, /仅审阅壳[^。\n]*[不未]迁入生产代码/u, path);
    assert.doesNotMatch(doc, /sample-business|once\.yaml|qa:\s*\{\s*where:/u, path);
    assert.doesNotMatch(doc, /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+\b/u, path);
    assert.doesNotMatch(doc, /\b(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+/iu, path);
    assert.doesNotMatch(doc, /(?:^|[\s"'`(])\/(?:[\w.-]+\/)+|(?<!\w)[a-z]:[\\/]/imu, path);
    assert.equal(redactText(doc, []), doc, path);
    assert.equal(safePromptText(doc, []), doc, path);
  }
});
