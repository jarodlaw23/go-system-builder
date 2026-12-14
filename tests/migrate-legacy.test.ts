import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { initProject } from '../dist/cli/init.js';
import { inspectLegacy } from '../dist/cli/migrate.js';

const cliPath = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

async function makeTempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-workflow-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function gitSync(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@example.com' },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
}

function runCli(home: string, args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_WORKFLOW_ORCA: '0' },
  });
}

test('AC-1: doctor detects mixed loop-harness remnants and prints migrate --dry-run guidance', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home);
  await mkdir(repo);
  await writeTree(repo, {
    '.agents/skills/project-dev/SKILL.md': '# dev\n',
    '.claude/bin/loop-harness': '#!/bin/sh\n',
    '.claude/loop-state.json': '{"bound_req":"REQ-1"}\n',
    '.claude/agents/qa.md': '# old qa\n',
    '.claude/skills/bug-resolution/SKILL.md': '# old bug\n',
    'package.json': JSON.stringify({
      name: 'legacy-app',
      scripts: {
        dev: 'node scripts/loop-env.mjs dev',
        loop: '.claude/bin/loop-harness',
        'loop:doctor': '.claude/bin/loop-harness doctor --root .',
      },
    }, null, 2) + '\n',
  });

  const res = runCli(home, ['doctor', '--project', repo]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Legacy loop-harness remnants detected/);
  assert.match(res.stdout, /\.claude\/bin/);
  assert.match(res.stdout, /\.claude\/loop-state\.json/);
  assert.match(res.stdout, /\.claude\/agents/);
  assert.match(res.stdout, /\.claude\/skills\/bug-resolution/);
  assert.match(res.stdout, /"loop:doctor"/);
  assert.match(res.stdout, /agent-workflow migrate --cleanup-legacy --project .* --dry-run/);
});

test('AC-2: migrate defaults to dry-run without deleting files and protects whitelist, gitignored, and untracked local files', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home);
  await mkdir(repo);
  assert.equal(runCli(home, ['setup']).status, 0);
  await initProject(repo, { mode: 'init', minimal: true });
  await writeTree(repo, {
    '.gitignore': '.claude/glm.json\n.claude/tmp/\n',
    'CLAUDE.local.md': '# private instructions\n',
    '.claude/rules/go.md': '# go rule\n',
    '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [{ command: '.claude/bin/loop-harness hook' }] } }, null, 2),
    '.claude/skills/ui-prototyping/SKILL.md': '# active ui skill\n',
    '.claude/skills/bug-resolution/SKILL.md': '# legacy stock skill\n',
    '.claude/bin/loop-harness': '#!/bin/sh\n',
    '.claude/agents/qa.md': '# old qa\n',
    '.claude/evidence/REQ-1/log.txt': 'evidence\n',
  });
  gitSync(repo, ['init']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'seed mixed repo']);
  // Add gitignored and untracked private local files after commit
  await writeTree(repo, {
    '.claude/glm.json': '{"secret":"local-only"}\n',
    '.claude/minimax.json': '{"secret":"untracked-local"}\n',
    '.claude/tmp/receipt.json': '{"active":true}\n',
  });

  // Default mode (no --dry-run and no --apply) MUST be dry-run
  const defaultRun = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo]);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.match(defaultRun.stdout, /DRY-RUN 预览，未删除任何文件/);
  assert.match(defaultRun.stdout, /\.claude\/rules\//);
  assert.match(defaultRun.stdout, /\.claude\/settings\.json/);
  assert.match(defaultRun.stdout, /CLAUDE\.local\.md/);
  assert.match(defaultRun.stdout, /\.claude\/glm\.json/);
  assert.match(defaultRun.stdout, /\.claude\/minimax\.json/);
  assert.match(defaultRun.stdout, /\.claude\/tmp\//);
  assert.match(defaultRun.stdout, /\.claude\/skills\/project-orchestrator\//);
  assert.match(defaultRun.stdout, /\.claude\/skills\/ui-prototyping\//);
  assert.match(defaultRun.stdout, /loop-harness hooks/);

  // Explicit --dry-run behaves identically and deletes nothing
  const dryRun = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--dry-run']);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(await exists(join(repo, '.claude/bin/loop-harness')), true);
  assert.equal(await exists(join(repo, '.claude/skills/bug-resolution/SKILL.md')), true);
  assert.equal(await exists(join(repo, '.claude/agents/qa.md')), true);
  assert.equal(await exists(join(repo, '.claude/glm.json')), true);
  assert.equal(await exists(join(repo, '.claude/minimax.json')), true);
});

test('AC-3: custom skills, modified manifest skills, extra references/, and git-deleted skill history are flagged for rescue and never silently deleted', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home);
  await mkdir(repo);

  const stockBug = '# stock bug-resolution\n';
  const stockGorm = '# stock gorm\n';
  const stockBe = '# stock backend\n';
  const manifest = {
    installed_files: {
      '.claude/skills/bug-resolution/SKILL.md': sha256(stockBug),
      '.claude/skills/gorm/SKILL.md': sha256(stockGorm),
      '.claude/skills/backend-engineering/SKILL.md': sha256(stockBe),
      '.claude/docs/standard.md': sha256('# stock doc\n'),
    },
  };
  await writeTree(repo, {
    '.claude/framework-installation.json': JSON.stringify(manifest, null, 2),
    '.claude/skills/bug-resolution/SKILL.md': stockBug,
    '.claude/skills/gorm/SKILL.md': '# customized gorm with tenant rules\n',
    '.claude/skills/backend-engineering/SKILL.md': stockBe,
    '.claude/skills/backend-engineering/references/hk-document-variables.md': '# 21 HK Word templates\n',
    '.claude/skills/invoice-prototype-style/SKILL.md': '# custom invoice domain semantics\n',
    '.claude/skills/deleted-custom/SKILL.md': '# soon deleted\n',
    '.claude/docs/standard.md': '# stock doc\n',
    '.claude/docs/business-custom.md': '# custom domain doc\n',
  });
  gitSync(repo, ['init']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'seed with custom skills']);
  await rm(join(repo, '.claude/skills/deleted-custom'), { recursive: true, force: true });
  gitSync(repo, ['add', '-A']);
  gitSync(repo, ['commit', '-m', 'remove deleted-custom skill']);

  const dry = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\[需先抢救\/确认去向（绝不自动静默删除）\]/);
  assert.match(dry.stdout, /\.claude\/skills\/gorm — 相对标准清单已修改/);
  assert.match(dry.stdout, /\.claude\/skills\/backend-engineering — 清单外新增文件/);
  assert.match(dry.stdout, /\.claude\/skills\/invoice-prototype-style — 不在 loop-harness 标准发行清单中/);
  assert.match(dry.stdout, /\.claude\/docs — 清单外新增文件/);
  assert.match(dry.stdout, /docs\/architecture\/ 或 docs\/solutions\//);
  assert.match(dry.stdout, /Git 历史核查提示/);
  assert.match(dry.stdout, /remove deleted-custom skill/);

  // Applying must ONLY remove unmodified stock bug-resolution, deferring framework-installation.json while rescue items remain
  const applied = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply']);
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(await exists(join(repo, '.claude/skills/bug-resolution')), false);
  assert.equal(await exists(join(repo, '.claude/framework-installation.json')), true);
  assert.equal(await exists(join(repo, '.claude/skills/gorm/SKILL.md')), true);
  assert.equal(await exists(join(repo, '.claude/skills/backend-engineering/references/hk-document-variables.md')), true);
  assert.equal(await exists(join(repo, '.claude/skills/invoice-prototype-style/SKILL.md')), true);
  assert.equal(await exists(join(repo, '.claude/docs/business-custom.md')), true);

  // A SECOND --apply before rescue items are resolved MUST NOT flip customized gorm or .claude/docs into safe removals
  const appliedAgain = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply']);
  assert.equal(appliedAgain.status, 0, appliedAgain.stderr);
  assert.equal(await exists(join(repo, '.claude/skills/gorm/SKILL.md')), true);
  assert.equal(await exists(join(repo, '.claude/docs/business-custom.md')), true);
  assert.equal(await exists(join(repo, '.claude/framework-installation.json')), true);

  // Also test heuristic rescue when NO framework-installation.json exists (including symlink inside stock skill)
  const repoNoManifest = join(base, 'repo-no-manifest');
  await mkdir(repoNoManifest);
  await writeTree(repoNoManifest, {
    'docs/external-domain.md': '# external doc\n',
    '.claude/skills/gin/SKILL.md': '# stock gin\n',
    '.claude/skills/eslint/SKILL.md': '# stock eslint\n',
    '.claude/skills/user-flow-design/SKILL.md': '# stock flow\n',
    '.claude/skills/user-flow-design/references/hk-custom-flow.md': '# custom ref\n',
    '.claude/skills/custom-finance-domain/SKILL.md': '# custom finance\n',
  });
  await symlink(join(repoNoManifest, 'docs/external-domain.md'), join(repoNoManifest, '.claude/skills/eslint/linked-doc.md'));
  const dry2 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repoNoManifest, '--dry-run']);
  assert.equal(dry2.status, 0, dry2.stderr);
  assert.match(dry2.stdout, /\.claude\/skills\/eslint — 包含额外定制\/参考文件：linked-doc\.md\(symlink\)/);
  assert.match(dry2.stdout, /\.claude\/skills\/user-flow-design — 包含额外定制\/参考文件/);
  assert.match(dry2.stdout, /\.claude\/skills\/custom-finance-domain — 非标准 loop-harness Skill/);
  const apply2 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repoNoManifest, '--apply']);
  assert.equal(apply2.status, 0, apply2.stderr);
  assert.equal(await exists(join(repoNoManifest, '.claude/skills/gin')), false);
  assert.equal(await exists(join(repoNoManifest, '.claude/skills/eslint/SKILL.md')), true);
  assert.equal(await exists(join(repoNoManifest, '.claude/skills/user-flow-design/references/hk-custom-flow.md')), true);
  assert.equal(await exists(join(repoNoManifest, '.claude/skills/custom-finance-domain/SKILL.md')), true);
});

test('AC-4: --apply cleans legacy remnants, updates package.json & README, preserves rules/whitelist/local files, handles --purge-evidence, and clears doctor warning', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home);
  await mkdir(repo);
  assert.equal(runCli(home, ['setup']).status, 0);
  await initProject(repo, { mode: 'init', minimal: true });

  const stockBug = '# stock bug\n';
  const stockGin = '# stock gin\n';
  const stockDoc = '# stock doc\n';
  await writeTree(repo, {
    '.gitignore': '.claude/glm.json\n/.agent-runtime/\n',
    '.workflow/project.yaml': [
      'keep_skills:',
      '  - team-custom-skill',
      'execution_targets:',
      '  project-local:',
      '    kind: local',
      '    commands:',
      '      test: { binary_path: "node", args: ["--version"] }',
      'environment_targets:',
      '  isolated-project:',
      '    kind: isolated_test',
      '    expected_build_id: test-1',
      '    prepare: { command: "node", args: ["--version"] }',
      '    verify_identity: { command: "node", args: ["--version"] }',
      '    reset_data: { command: "node", args: ["--version"] }',
      '    teardown: { command: "node", args: ["--version"] }',
    ].join('\n') + '\n',
    'server/main.go': 'package main\nfunc main() {}\n',
    '.claude/rules/go.md': '# preserve go rule\n',
    '.claude/settings.json': JSON.stringify({ permissions: { deny: ['Bash(git push --force:*)'] } }, null, 2) + '\n',
    '.claude/README.md': '方法论主 Skill 是 `skills/loop-orchestration/SKILL.md`，运行 `npm run loop:doctor`。\n',
    '.claude/framework-installation.json': JSON.stringify({
      installed_files: {
        '.claude/skills/bug-resolution/SKILL.md': sha256(stockBug),
        '.claude/skills/gin/SKILL.md': sha256(stockGin),
        '.claude/docs/old-report.md': sha256(stockDoc),
      },
    }, null, 2),
    '.claude/skills/ui-prototyping/SKILL.md': '# active ui2\n',
    '.claude/skills/team-custom-skill/SKILL.md': '# registered keep skill\n',
    '.claude/skills/bug-resolution/SKILL.md': stockBug,
    '.claude/skills/gin/SKILL.md': stockGin,
    '.claude/agents/backend-builder.md': '# old agent\n',
    '.claude/bin/loop-harness': '#!/bin/sh\n',
    '.claude/bin/loop-harness.ps1': '# ps1\n',
    '.claude/bin/my-project-tool.sh': '#!/bin/sh\necho keep\n',
    '.claude/loop.md': '# old loop\n',
    '.claude/loop-state.json': '{"bound_req":"REQ-1"}\n',
    '.claude/loop-events.jsonl': '{}\n',
    '.claude/docs/old-report.md': stockDoc,
    '.claude/evidence/REQ-1/a.json': '{}\n',
    '.claude/assignments/a.json': '{}\n',
    '.claude/decisions/d.json': '{}\n',
    '.claude/workgroups/w.json': '{}\n',
    '.claude/review/r.json': '{}\n',
    'package.json': JSON.stringify({
      name: 'sample-test',
      scripts: {
        dev: 'node scripts/loop-env.mjs dev',
        'env:doctor': 'node scripts/loop-env.mjs doctor',
        loop: '.claude/bin/loop-harness',
        'loop:doctor': '.claude/bin/loop-harness doctor --root .',
        'loop:validate': '.claude\\bin\\loop-harness validate --all --root .',
        'test:dev:entry': 'node --test scripts/entry.test.mjs',
      },
    }, null, 2) + '\n',
  });
  gitSync(repo, ['init']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'initial mixed repo']);
  await writeTree(repo, {
    '.claude/glm.json': '{"token":"keep-me"}\n',
    '.claude/minimax.json': '{"token":"keep-me-2"}\n',
  });

  // First --apply WITHOUT --purge-evidence
  const apply1 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply']);
  assert.equal(apply1.status, 0, apply1.stderr);
  assert.match(apply1.stdout, /APPLY 已执行安全清理/);
  assert.match(apply1.stdout, /已刷新精简版 \.claude\/README\.md/);
  assert.match(apply1.stdout, /--purge-evidence/);

  // Legacy items removed
  for (const gone of [
    '.claude/skills/bug-resolution',
    '.claude/skills/gin',
    '.claude/agents',
    '.claude/bin/loop-harness',
    '.claude/bin/loop-harness.ps1',
    '.claude/loop.md',
    '.claude/loop-state.json',
    '.claude/loop-events.jsonl',
    '.claude/framework-installation.json',
    '.claude/docs',
  ]) {
    assert.equal(await exists(join(repo, gone)), false, `expected ${gone} to be removed`);
  }

  // Protected & custom items 100% preserved
  for (const kept of [
    '.claude/rules/go.md',
    '.claude/settings.json',
    '.claude/glm.json',
    '.claude/minimax.json',
    '.claude/bin/my-project-tool.sh',
    '.claude/skills/project-orchestrator/SKILL.md',
    '.claude/skills/project-dev/SKILL.md',
    '.claude/skills/ui-prototyping/SKILL.md',
    '.claude/skills/team-custom-skill/SKILL.md',
    'server/main.go',
  ]) {
    assert.equal(await exists(join(repo, kept)), true, `expected ${kept} to be preserved`);
  }

  // Evidence dirs retained until --purge-evidence
  for (const ev of ['.claude/evidence', '.claude/assignments', '.claude/decisions', '.claude/workgroups', '.claude/review']) {
    assert.equal(await exists(join(repo, ev)), true, `expected ${ev} retained without --purge-evidence`);
  }

  // package.json scripts selectively cleaned
  const pkg = JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['dev', 'env:doctor', 'test:dev:entry']);

  // .claude/README.md refreshed
  const readme = await readFile(join(repo, '.claude/README.md'), 'utf8');
  assert.match(readme, /agent-workflow/);
  assert.doesNotMatch(readme, /loop-orchestration/);

  // Doctor now reports clean (no mixed-framework alarm)
  const docAfter = runCli(home, ['doctor', '--project', repo]);
  assert.equal(docAfter.status, 0, docAfter.stderr);
  assert.match(docAfter.stdout, /Legacy check: clean/);
  assert.doesNotMatch(docAfter.stdout, /WARNING: Legacy loop-harness remnants detected/);

  // Now run --apply --purge-evidence
  const apply2 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply', '--purge-evidence']);
  assert.equal(apply2.status, 0, apply2.stderr);
  for (const ev of ['.claude/evidence', '.claude/assignments', '.claude/decisions', '.claude/workgroups', '.claude/review']) {
    assert.equal(await exists(join(repo, ev)), false, `expected ${ev} purged with --purge-evidence`);
  }
  assert.equal(await exists(join(repo, '.claude/rules/go.md')), true);
  assert.equal(await exists(join(repo, '.claude/glm.json')), true);
});

test('AC-5 & Layer 3: clean project is idempotent, init warns on legacy remnants, and invalid migrate flags fail closed', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const cleanRepo = join(base, 'clean');
  const legacyRepo = join(base, 'legacy-init');
  await mkdir(home);
  await mkdir(cleanRepo);
  await mkdir(legacyRepo);

  // 1) Pure new project via CLI init --minimal
  const initClean = runCli(home, ['init', cleanRepo, '--minimal']);
  assert.equal(initClean.status, 0, initClean.stderr);
  assert.doesNotMatch(initClean.stdout, /detected legacy loop-harness/);
  await writeTree(cleanRepo, { '.claude/rules/arch.md': '# keep\n' });

  const docClean = runCli(home, ['doctor', '--project', cleanRepo]);
  assert.equal(docClean.status, 0, docClean.stderr);
  assert.match(docClean.stdout, /Legacy check: clean/);

  // Repeated --apply on clean project is idempotent and does not touch rules/.agents or create spurious README
  for (let i = 0; i < 2; i++) {
    const mig = runCli(home, ['migrate', '--cleanup-legacy', '--project', cleanRepo, '--apply']);
    assert.equal(mig.status, 0, mig.stderr);
    assert.match(mig.stdout, /无待清理的旧框架残留/);
    assert.equal(await exists(join(cleanRepo, '.claude/rules/arch.md')), true);
    assert.equal(await exists(join(cleanRepo, '.agents/skills/project-orchestrator/SKILL.md')), true);
    assert.equal(await exists(join(cleanRepo, '.claude/README.md')), false);
  }

  // 2) Layer 3: init on a project with legacy remnants prints one-line migrate guidance
  await writeTree(legacyRepo, {
    '.claude/bin/loop-harness': '#!/bin/sh\n',
    '.claude/skills/bug-resolution/SKILL.md': '# old\n',
  });
  const initLegacy = runCli(home, ['init', legacyRepo, '--minimal']);
  assert.equal(initLegacy.status, 0, initLegacy.stderr);
  assert.match(initLegacy.stdout, /Warning: detected legacy loop-harness remnants/);
  assert.match(initLegacy.stdout, /agent-workflow migrate --cleanup-legacy --project .* --dry-run/);

  // 3) CLI safety checks fail closed
  assert.notEqual(runCli(home, ['migrate', '--project', cleanRepo]).status, 0);
  assert.notEqual(runCli(home, ['migrate', '--cleanup-legacy', '--project', cleanRepo, '--dry-run', '--apply']).status, 0);
  assert.notEqual(runCli(home, ['migrate', '--cleanup-legacy', '--project', cleanRepo, '--keep-skill', '../evil']).status, 0);
});

test('code/test reference protection shields referenced legacy paths while docs hygiene flags only tracked logs, reports, and screenshot piles', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'repo');
  await mkdir(home);
  await mkdir(repo);
  assert.equal(runCli(home, ['setup']).status, 0);
  await initProject(repo, { mode: 'init', minimal: true });

  const files: Record<string, string> = {
    'AGENTS.md': 'Old prose mentions .claude/loop.md only as documentation.\n',
    '.claude/loop.md': '# old loop doc\n',
    '.claude/docs/old-report.md': '# legacy doc referenced by test\n',
    '.claude/skills/gin/SKILL.md': '# stock gin\n',
    '.claude/skills/bug-resolution/SKILL.md': '# stock bug\n',
    'tests/legacy-contract.spec.ts': 'const a = ".claude/docs/old-report.md"; const b = ".claude/skills/gin/SKILL.md";\n',
    'docs/design/prototypes/ui-v2/index.html': '<!doctype html>\n',
    'docs/design/prototypes/ui-v2/shot-1.png': 'png',
    'docs/design/prototypes/ui-v2/shot-2.png': 'png',
    'docs/design/prototypes/ui-v2/shot-3.png': 'png',
  };
  await writeTree(repo, files);
  gitSync(repo, ['init']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'seed ref guard and clean docs']);

  // Normal prototype HTML + 3 images must NOT trigger docs hygiene advisory
  const doc1 = runCli(home, ['doctor', '--project', repo]);
  assert.equal(doc1.status, 0, doc1.stderr);
  assert.doesNotMatch(doc1.stdout, /Docs hygiene advisory/);

  // Referenced .claude/docs and .claude/skills/gin are shielded as rescue items; unreferenced .claude/loop.md & bug-resolution are removed
  const apply1 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply']);
  assert.equal(apply1.status, 0, apply1.stderr);
  assert.match(apply1.stdout, /源码\/测试\/脚本中存在硬编码引用：tests\/legacy-contract\.spec\.ts/);
  assert.equal(await exists(join(repo, '.claude/docs/old-report.md')), true);
  assert.equal(await exists(join(repo, '.claude/skills/gin/SKILL.md')), true);
  assert.equal(await exists(join(repo, '.claude/loop.md')), false);
  assert.equal(await exists(join(repo, '.claude/skills/bug-resolution')), false);

  // After migrating fixture out of legacy paths, second --apply cleans them cleanly
  await writeFile(join(repo, 'tests/legacy-contract.spec.ts'), 'const fixture = "testdata/report.md";\n', 'utf8');
  gitSync(repo, ['add', 'tests/legacy-contract.spec.ts']);
  gitSync(repo, ['commit', '-m', 'migrate test fixture to testdata']);
  const apply2 = runCli(home, ['migrate', '--cleanup-legacy', '--project', repo, '--apply']);
  assert.equal(apply2.status, 0, apply2.stderr);
  assert.equal(await exists(join(repo, '.claude/docs')), false);
  assert.equal(await exists(join(repo, '.claude/skills/gin')), false);

  // Add tracked runtime logs, playwright-report, and a 16-screenshot pile under docs/ -> doctor flags Docs hygiene advisory
  const polluted: Record<string, string> = {
    'docs/reports/qa-run.log': 'run log\n',
    'docs/reports/playwright-report/index.html': '<html></html>\n',
  };
  for (let i = 1; i <= 16; i++) polluted[`docs/reports/shots/s${i}.png`] = 'png';
  await writeTree(repo, polluted);
  gitSync(repo, ['add', 'docs']);
  gitSync(repo, ['commit', '-m', 'add transient evidence to docs']);

  const doc2 = runCli(home, ['doctor', '--project', repo]);
  assert.equal(doc2.status, 0, doc2.stderr);
  assert.match(doc2.stdout, /Legacy check: clean/);
  assert.match(doc2.stdout, /Docs hygiene advisory/);
  assert.match(doc2.stdout, /docs\/reports\/qa-run\.log/);
  assert.match(doc2.stdout, /docs\/reports\/playwright-report\//);
  assert.match(doc2.stdout, /docs\/reports\/shots\/（堆叠 16 张截图\/图片）/);
  assert.match(doc2.stdout, /\.agent-runtime\//);
});

test('large docs/ (> 4 KiB git ls-files) with UTF-8 Chinese paths is never truncated and caps CLI output cleanly', async t => {
  const base = await makeTempDir(t);
  const home = join(base, 'home');
  const repo = join(base, 'large-repo');
  await mkdir(home);
  await mkdir(repo);
  assert.equal(runCli(home, ['setup']).status, 0);
  await initProject(repo, { mode: 'init', minimal: true });
  assert.equal(await exists(join(repo, 'docs/README.md')), true);

  // Create 12 screenshot-pile directories (16 PNGs each = 192 tracked files -> > 8 KiB git ls-files stdout)
  // including a UTF-8 Chinese path and a worst pile with 20 images to verify sorting & cap.
  const tree: Record<string, string> = {};
  for (let d = 1; d <= 11; d++) {
    const dir = d === 1 ? 'docs/归档/截图证据-中文目录' : `docs/archive/long-verification-evidence-dir-${String(d).padStart(2, '0')}`;
    const n = d === 1 ? 20 : 15;
    for (let i = 1; i <= n; i++) tree[`${dir}/screenshot-evidence-${String(i).padStart(2, '0')}.png`] = 'png';
  }
  tree['docs/archive/large-run-trace.log'] = 'log\n';
  await writeTree(repo, tree);
  gitSync(repo, ['init']);
  gitSync(repo, ['add', '.']);
  gitSync(repo, ['commit', '-m', 'seed large docs tree']);

  const report = await inspectLegacy(repo);
  assert.equal(report.docsHygieneIssues.length, 12);
  assert.ok(report.docsHygieneIssues.includes('docs/归档/截图证据-中文目录/（堆叠 20 张截图/图片）'));
  assert.ok(report.docsHygieneIssues.includes('docs/archive/large-run-trace.log（运行日志/过程产物）'));

  const doc = runCli(home, ['doctor', '--project', repo]);
  assert.equal(doc.status, 0, doc.stderr);
  assert.match(doc.stdout, /Docs hygiene advisory/);
  assert.match(doc.stdout, /docs\/归档\/截图证据-中文目录\/（堆叠 20 张截图\/图片）/);
  assert.match(doc.stdout, /\.\.\. 另有 2 项/);
});
