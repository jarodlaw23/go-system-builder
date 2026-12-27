import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as format from '../dist/cli/report-format.js';
import * as workflows from '../dist/cli/workflows.js';
import type { AgentConfig } from '../dist/config/loader.js';
import { withLease } from '../dist/engine/lease.js';
import { FileStateStore } from '../dist/engine/store.js';
import type { ExecutionTarget } from '../dist/executors/interface.js';
import { git, headSha } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

test('release manifests declare 0.5.10 and exactly three runtime dependencies', async () => {
  const [manifest, lock] = await Promise.all(['package.json', 'package-lock.json'].map(async file =>
    JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'))));
  assert.equal(manifest.version, '0.5.10');
  assert.equal(lock.version, '0.5.10');
  assert.equal(lock.packages[''].version, '0.5.10');
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['ajv', 'ajv-formats', 'yaml']);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
});

test('workflow formatting exports retain their original module identity', () => {
  assert.equal(workflows.formatBusinessHandoff, format.formatBusinessHandoff);
  assert.equal(workflows.formatExecutionTopology, format.formatExecutionTopology);
  assert.equal(workflows.formatTopologySummary, format.formatTopologySummary);
});

const local = { kind: 'local', commands: { check: { binary_path: 'node', args: ['--test'] } } } satisfies ExecutionTarget;
const ssh = { kind: 'ssh', binary_path: 'ssh', destination: 'qa@example.invalid', port: 2222,
  verify_path: '/verify', status_path: '/status' } satisfies ExecutionTarget;
const ci = { kind: 'gitlab-ci', api_base_url: 'https://example.invalid', project_id: 1,
  token_env: 'REPORT_FIXTURE_TOKEN', ref: 'main', job_name: 'test', artifact_paths: [] } satisfies ExecutionTarget;
const mock = { kind: 'mock' } satisfies ExecutionTarget;

test('topology and command formatting cover each target and missing configuration', () => {
  const profile = { model: 'fixture', runtime: 'fixture', agent_host: 'local', tool_profile: 'read', environment_target: 'isolated' };
  const config = { default_profile: 'default', profiles: {
    default: { ...profile, execution_target: 'mock' }, dev: { ...profile, execution_target: 'local' },
    qa: { ...profile, execution_target: 'ssh' }, ci: { ...profile, execution_target: 'ci' },
  }, execution_targets: { local, ssh, ci, mock } };
  const localText = `\`local\` · 本机隔离工作区（${process.platform}/${process.arch}，Node ${process.version}）`;
  const sshText = '`ssh` · 远端测试主机 qa@example.invalid:2222（/verify）';
  assert.equal(format.formatExecutionTopology(config, 'dev'), localText);
  assert.equal(format.formatExecutionTopology(config, 'qa'), sshText);
  assert.equal(format.formatExecutionTopology(config, 'ci'), '`gitlab-ci` · 远端 CI 流水线（ref `main`，job `test`）');
  assert.equal(format.formatExecutionTopology(config, 'unknown'), '`mock`');
  assert.equal(format.formatExecutionTopology({ ...config, profiles: {} }), '`local`（本机隔离工作区）');
  assert.equal(format.formatTopologySummary(config), `dev: ${localText} ｜ qa: ${sshText}`);
  assert.equal(format.formatTopologySummary(config, 'qa', 'qa'), sshText);
  assert.equal(format.formatTopologySummary({ ...config, profiles: { default: config.profiles.default } }), '`mock`');
  assert.equal(format.formatCommandSpec(local, 'check'), 'node --test');
  assert.equal(format.formatCommandSpec(ssh, 'check'), 'ssh qa@example.invalid /verify (check)');
  assert.equal(format.formatCommandSpec(ci, 'check'), 'gitlab-ci main/test (check)');
  for (const target of [local, mock, undefined]) assert.equal(format.formatCommandSpec(target, 'missing'), 'missing');
});

test('TAP summaries use totals when present and otherwise count result lines', () => {
  assert.equal(format.parseTapSummary('ok 1 - ignored by totals\n# pass 2\n# fail 1\n# skipped 1\n'), '2 pass / 1 fail / 1 skip');
  assert.equal(format.parseTapSummary('# pass 0\n# skipped 0'), '0 pass / 0 fail');
  assert.equal(format.parseTapSummary('ok 1 - valid\nnot ok 2 - invalid\n  ok 3 - nested'), '1/2 passed');
  assert.equal(format.parseTapSummary('prefix ok 1\n# pass none'), undefined);
});

test('model prose and block reasons redact secrets before normalizing and truncating', t => {
  const secret = 'fixture-report-authorization-value';
  const previous = process.env.REPORT_FORMAT_FIXTURE_SECRET;
  process.env.REPORT_FORMAT_FIXTURE_SECRET = secret;
  t.after(() => {
    if (previous === undefined) delete process.env.REPORT_FORMAT_FIXTURE_SECRET;
    else process.env.REPORT_FORMAT_FIXTURE_SECRET = previous;
  });
  assert.equal(format.modelProse('正常说明。'), '正常说明。');
  assert.equal(format.modelProse(`${secret}\n/close\n/Users/fixture/private\n<!-- hidden -->\`#@<通告>\` https://example.invalid`),
    '[REDACTED]\n[指令已移除]\n[本机路径]\n＜通告＞ ');
  assert.equal(format.modelProse('说明<!-- unfinished'), '说明');
  assert.equal(format.fixReason({ reason: 'invalid' }), '');
  assert.equal(format.fixReason(` \t${secret}\n说明 `), '[REDACTED] 说明');
  assert.equal(format.fixReason('甲'.repeat(299) + '乙丙'), '甲'.repeat(299) + '乙');
});

test('handoff formatting preserves the legacy string and bounds each structured field', () => {
  const legacy = '甲'.repeat(1_000);
  const summary = '乙'.repeat(250);
  assert.equal(format.businessHandoff(legacy), legacy);
  assert.equal(format.businessHandoff(legacy + '尾'), '甲'.repeat(999) + '…');
  assert.deepEqual(format.businessHandoff({ summary }), { summary });
  const fields = { summary: summary + '尾', behavior: 'Bearer fictional-value', limitations: 2, extra: 'ignored' };
  const clipped = '乙'.repeat(249) + '…';
  assert.deepEqual(format.businessHandoff(fields), { summary: clipped, behavior: 'Bearer [REDACTED]' });
  assert.deepEqual(format.businessHandoff(['invalid']), {});
  assert.deepEqual(format.formatBusinessHandoff(' \t旧交接\n'), ['- **行为、边界与复测**：旧交接']);
  assert.deepEqual(format.formatBusinessHandoff(fields), [
    `- **本轮摘要**：${clipped}`, '- **行为变化**：Bearer [REDACTED]', '- **边界与限制**：未提供', '- **复测建议**：未提供',
  ]);
  assert.match(format.formatBusinessHandoff({ summary: '  ' })[0], /本轮未提供/);
});

test('audit summary bounds finding count and text while notes split long bullets', () => {
  assert.deepEqual(format.formatAuditSummary('<!-- hidden -->'), []);
  assert.deepEqual(format.formatAuditSummary('* 甲\r\n• 乙；③丙④丁'), ['- 甲', '- 乙', '- ③丙', '- ④丁']);
  const findings = Array.from({ length: 11 }, (_, i) => `发现 ${i + 1}`);
  assert.deepEqual(format.formatAuditSummary(findings.join('\n')), findings.slice(0, 10).map(value => `- ${value}`));
  assert.deepEqual(format.formatAuditSummary('甲'.repeat(1_800) + '乙'), ['- ' + '甲'.repeat(1_799) + '…']);
  assert.deepEqual(format.formatAuditSummary('甲'.repeat(10) + '。' + '乙'.repeat(15), 20), ['- ' + '甲'.repeat(10) + '。…']);

  assert.deepEqual(format.formatAuditNotes('Bearer fictional-value', true), {
    lead: '#### 代码与测试审计结论\n- Bearer [REDACTED]', more: '',
  });
  assert.deepEqual(format.formatAuditNotes('', false), { lead: '#### 中断原因\n- 本轮未提供中断原因。', more: '' });
  const fitting = '甲'.repeat(218);
  assert.deepEqual(format.formatAuditNotes(fitting, true), { lead: '#### 代码与测试审计结论\n- ' + fitting, more: '' });
  assert.deepEqual(format.formatAuditNotes(fitting + '乙', true), {
    lead: '#### 代码与测试审计结论\n- ' + '甲'.repeat(178) + '…',
    more: '#### 审计补充\n- …' + '甲'.repeat(40) + '乙',
  });
});

test('report tables retain whole rows and QA details truncate at safe boundaries', () => {
  const rows = ['标题', '|证据|', '|---|', '|通过|'];
  const table = rows.join('\n');
  const omitted = '部分明细已省略，完整回执见本次运行记录。';
  assert.equal(format.reportTable([], 100), '');
  assert.equal(format.reportTable(rows, 49), '');
  assert.equal(format.reportTable(rows, 50), table);
  assert.equal(format.reportTable([...rows.slice(0, 3), '长'.repeat(100)], 50), omitted);
  assert.equal(format.reportTable([...rows, '长'.repeat(100)], 50), table + '\n\n' + omitted);
  assert.equal(format.reportTable(rows, 50, true), table + '\n\n' + omitted);

  assert.equal(format.qaNoteDetail('<!-- hidden -->'), '');
  assert.equal(format.qaNoteDetail(' \tBearer fictional-value\n说明= '), 'Bearer [REDACTED] 说明');
  assert.equal(format.qaNoteDetail('甲'.repeat(600)), '甲'.repeat(600));
  const sentence = '甲'.repeat(300) + '。';
  assert.equal(format.qaNoteDetail(sentence + '乙'.repeat(400)), sentence + '…');
  const prefix = '甲'.repeat(598);
  assert.equal(format.qaNoteDetail(prefix + '😀乙'), prefix + '…');
});

test('QA Step 2 explicitly requires expansion when the envelope omits receipt bodies', async t => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'report-format-qa-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  await git(repo, ['init', '-q', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), 'Frozen receipt design');
  await git(repo, ['add', 'design.md']);
  await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Frozen design fixture']);
  const baseSha = await headSha(repo);
  const approval = { designRef: 'design.md', specRevision: baseSha };
  const task: TaskSpec = { plan_key: 'receipt.inspect', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['receipt.txt'], acceptance: [{ id: 'AC-1', required: true, description: 'Inspect the receipt.' }] };
  await new LocalTaskBackend(repo).syncPlanByKey(approval, [task]);

  const capture = join(repo, 'prompt.json');
  const runtime = join(repo, 'agent.mjs');
  await writeFile(runtime, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const raw = readFileSync(0, 'utf8');
    writeFileSync(${JSON.stringify(capture)}, raw);
    const prompt = JSON.parse(raw);
    const { actual_host: runner_host, ...identity } = prompt.identity;
    const { producer, evidence_ref } = prompt.directives.evidence[0];
    console.log(JSON.stringify({ request_id: prompt.request_id, tested_commit: prompt.candidate_sha,
      build_id: prompt.directives.build_id, status: 'passed', summary: '收据核验', acceptance: [
        { acceptance_id: 'AC-1', executed: true, status: 'passed', producer, evidence_ref, runner_host, ...identity },
      ] }));
  `);
  const buildId = 'fixture-build';
  const noop = { command: process.execPath, args: ['--version'] };
  const config: AgentConfig = {
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [],
    profiles: { qa: { model: 'fixture', runtime: 'qa', agent_host: 'local', tool_profile: 'read',
      execution_target: 'local', environment_target: 'isolated' } },
    runtimes: { qa: { kind: 'generic-cli', node_script_path: runtime, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { read: { allowed_tools: [] } },
    execution_targets: { local }, environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: buildId,
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: noop } },
  };
  const { actions } = await workflows.deliveryRecipe(repo, config, { planKey: task.plan_key, baseSha,
    developProfile: 'qa', testProfile: 'qa', selfCheckCommand: 'check', supplementCommands: [] });
  const store = new FileStateStore(repo);
  const runId = 'qa-inspection';
  const evidenceRoot = await store.artifactDirectory(runId);
  const proof = { producer: 'ci_fixed', evidence_ref: 'large-receipt.json', exit_code: 0 } as const;
  await store.writeArtifact(runId, proof.evidence_ref, JSON.stringify({ ...proof, stdout: 'v'.repeat(8_000) }));

  await withLease(repo, runId, async lease => {
    const context = { cwd: repo, runId, requestId: 'qa-request', candidateSha: baseSha, buildId, approval,
      stage: 'Testing' as const, lease, sessionId: 'qa-session', evidenceRoot, fixedEvidence: [proof],
      handoff: { actual_runtime: 'codex', actual_model: 'fixture', actual_host: hostname() },
      supplementCommands: [], supplement: async () => { throw new Error('Unexpected supplement'); } };
    await actions.test({ ...context, task });
    const complete = JSON.parse(await readFile(capture, 'utf8'));
    assert.equal(complete.context_pack.design_excerpt, 'Frozen receipt design');
    assert.equal(complete.directives.receipt_bodies_omitted, undefined);
    assert.ok(complete.directives.evidence.some(item => item.path === proof.evidence_ref));

    const description = 'd'.repeat(59_500);
    await actions.test({ ...context, task: { ...task, description } });
    const raw = await readFile(capture, 'utf8');
    const prompt = JSON.parse(raw);
    assert.ok(Buffer.byteLength(raw) <= 65_536);
    assert.equal(prompt.directives.receipt_bodies_omitted, true);
    assert.equal(prompt.task.description, description);
    assert.deepEqual(prompt.directives.evidence, [proof]);
    const { instructions } = prompt.directives;
    assert.ok(instructions.includes('Step 2 (bounded expansion): Use Read/Glob/Grep on relevant files if ' +
      'route.riskLevel === "high", a diff trigger in (2) applies, design_truncated === true, ' +
      'context_pack.design_excerpt is missing or empty, directives.receipt_bodies_omitted === true, ' +
      'or Step 1 reveals anomalies or integration boundaries.'));
    for (const text of [
      'command receipts match candidate_sha/request; environment identity checked via verify_identity) and the pass gate requires exit_code === 0. Check each receipt in directives.evidence for its exit_code and verify coverage of every required AC. Report failed if any receipt has a nonzero exit_code;',
      'changed_files_truncated === true, diff_truncated === true, or diff_error is present',
      'Deleted files or old lines need baseline evidence. Keep status="inconclusive" if required baseline diff evidence is unavailable',
      'Step 1 (all risk levels, mandatory; current risk_level=low)',
      'route.riskLevel === "high"', 'design_truncated === true',
      'read the frozen approval.designRef at approval.specRevision',
      'With risk_level=low, complete context, no errors and a clean Step 1, converge',
      'Do not open summary by restating agreement among candidate_sha, build_id, and expected_ref_sha.',
      '① 阻断缺陷（含文件:行号与复现/反例；通过时省略）→ ② 覆盖缺口与人工实测项 → ③ 结论',
      'single raw JSON object', 'For an unexecuted AC use skipped or not_run and a null evidence_ref.',
    ]) assert.ok(instructions.includes(text), text);
  });
});
