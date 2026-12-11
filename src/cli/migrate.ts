import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runProcess } from '../adapters/process-tree.js';
import { readData } from '../config/loader.js';
import { git } from '../integrations/git.js';

const safeSkillName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const managedSkillPattern = /^project-[a-z0-9-]+$/;
const legacyScriptPattern = /(?:^|[\s"'`/\\])\.claude[/\\]bin[/\\]loop-harness\b/;
const loopHarnessBinPattern = /^loop-harness(?:$|[-.])/;
const stockLoopSkills = new Set([
  'acceptance-and-handoff', 'agent-dispatch', 'api-contracts', 'backend-engineering', 'bug-resolution',
  'casbin-authorization', 'clean-round-evaluation', 'code-quality', 'dag-design', 'database-change',
  'design-critic', 'design-foundation', 'document-verification', 'domain-driven-design', 'e2e-browser-testing',
  'eslint', 'frontend-engineering', 'gin', 'gorm', 'http-api-design', 'impact-analysis',
  'integration-verification', 'jwt-authentication', 'loop-orchestration', 'openapi-swagger', 'performance-review',
  'pinia', 'playwright-e2e', 'prettier', 'reliability-review', 'requirement-funnel', 'runtime-recovery',
  's3-object-storage', 'scenario-model-design', 'security-review', 'specification-planning', 'state-machine-design',
  'structured-logging', 'team-planning', 'testing-strategy', 'typescript-type-safety', 'user-flow-design',
  'user-story-design', 'vitest', 'vue-devtools', 'vue-router',
]);
const legacyRootFiles = new Set(['.claude/loop-state.json', '.claude/loop-events.jsonl', '.claude/loop.md', '.claude/framework-installation.json']);
const evidenceDirs = new Set(['.claude/evidence', '.claude/assignments', '.claude/decisions', '.claude/workgroups', '.claude/review']);
const protectedTopEntries = new Set(['rules', 'settings.json', 'tmp', '.DS_Store', 'glm.json', 'minimax.json']);

const cleanClaudeReadme = `# Claude Code 目录说明

本目录仅保留 Claude Code 宿主配置与现役入口，完整工程规范与工作流技能均由 \`.agents/\` 统一维护（受 \`agent-workflow\` 管理）。

| 路径 | 职责 |
| --- | --- |
| \`.claude/rules/\` | 项目工程与技术栈硬规则（永久保留） |
| \`.claude/settings.json\` | Claude Code 权限与工作区设置（永久保留；如残留旧 \`loop-harness\` hooks 请手工移除 \`hooks\` 段） |
| \`.claude/skills/\` | 指向 \`.agents/skills/\` 的现役 Skill 入口（\`project-*\`、\`ui-prototyping\` 及项目登记的保留 Skill） |

> 本地私密配置与运行临时文件（如 \`.gitignore\` 忽略的配置文件、\`.claude/tmp/\`）保持本地隔离，不纳入 Git 追踪。
`;

export interface ProtectedItem { path: string; reason: string }
export interface RemovalItem { path: string; kind: 'skill' | 'dir' | 'file'; reason: string }
export interface RescueItem { path: string; reason: string; suggestion: string }
export interface LegacyScriptItem { name: string; command: string }
export interface LegacyReport {
  projectDir: string; hasLegacy: boolean; protectedItems: ProtectedItem[]; safeRemovals: RemovalItem[];
  rescueCandidates: RescueItem[]; evidenceDirs: string[]; legacyScripts: LegacyScriptItem[];
  docsHygieneIssues: string[];
  settingsHasLegacyHooks: boolean; readmeNeedsRefresh: boolean; gitDeletedSkillHints: string[];
  isGitRepo: boolean; hasGitCommits: boolean;
}
export interface MigrateApplyResult {
  removedPaths: string[]; purgedEvidence: string[]; removedScripts: string[]; refreshedReadme: boolean;
}

const errCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;
async function statNoFollow(path: string) {
  try { return await lstat(path); } catch (error) { if (errCode(error) !== 'ENOENT') throw error; }
}

async function listFilesRecursive(base: string, relPrefix: string): Promise<{ rel: string; isSymlink: boolean }[]> {
  const out: { rel: string; isSymlink: boolean }[] = [];
  for (const entry of await readdir(base, { withFileTypes: true }).catch(() => [])) {
    if (entry.name === '.DS_Store') continue;
    const full = join(base, entry.name), rel = `${relPrefix}/${entry.name}`;
    if (entry.isSymbolicLink()) out.push({ rel, isSymlink: true });
    else if (entry.isDirectory()) out.push(...await listFilesRecursive(full, rel));
    else if (entry.isFile()) out.push({ rel, isSymlink: false });
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function gitQuery(root: string, args: string[], input?: string): Promise<{ ok: boolean; stdout: string }> {
  if (input === undefined) {
    try { return { ok: true, stdout: await git(root, args) }; } catch { return { ok: false, stdout: '' }; }
  }
  const res = await runProcess({
    binary: 'git', args: ['-c', 'core.quotePath=false', ...args], cwd: root, timeoutMs: 5_000, stdin: input,
    stdoutLimitBytes: 1_048_576, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).catch(() => ({ exitCode: null, stdout: '' }));
  return { ok: res.exitCode === 0, stdout: res.stdout };
}

async function detectGitState(root: string, candidates: string[]) {
  const ignored = new Set<string>(), tracked = new Set<string>(), deletedSkillHints: string[] = [];
  const inGit = await gitQuery(root, ['rev-parse', '--is-inside-work-tree']);
  if (!inGit.ok || inGit.stdout.trim() !== 'true') {
    return { isGitRepo: false, hasGitCommits: false, ignored, tracked, deletedSkillHints };
  }
  const hasGitCommits = (await gitQuery(root, ['rev-parse', '--verify', 'HEAD'])).ok;
  if (candidates.length > 0) {
    const check = await gitQuery(root, ['check-ignore', '-z', '--stdin'], candidates.join('\0') + '\0');
    for (const item of check.stdout.split('\0')) if (item) ignored.add(item.replace(/\/+$/, ''));
  }
  for (const item of (await gitQuery(root, ['ls-files', '-z', '--', '.claude'])).stdout.split('\0')) {
    if (item) tracked.add(item);
  }
  if (hasGitCommits) {
    const log = await gitQuery(root, ['log', '-n', '3', '--diff-filter=D', '--format=%h %s', '--', '.claude/skills']);
    for (const line of log.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) deletedSkillHints.push(line);
  }
  return { isGitRepo: true, hasGitCommits, ignored, tracked, deletedSkillHints };
}

async function readManifest(root: string): Promise<Record<string, string> | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(root, '.claude/framework-installation.json'), 'utf8')) as {
      installed_files?: Record<string, unknown>;
    };
    if (!raw || typeof raw.installed_files !== 'object' || !raw.installed_files) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.installed_files)) {
      if (typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v)) out[k] = v.toLowerCase();
    }
    return out;
  } catch { return undefined; }
}

async function readKeepSkills(root: string, cliKeep: string[] = []): Promise<Set<string>> {
  const keep = new Set<string>(['ui-prototyping']);
  for (const name of cliKeep) {
    if (!safeSkillName.test(name)) throw new Error(`Invalid skill name in --keep-skill: ${name}`);
    keep.add(name);
  }
  for (const entry of await readdir(join(root, '.agents/skills'), { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && safeSkillName.test(entry.name)) keep.add(entry.name);
  }
  const projectCfg = await readData(join(root, '.workflow/project.yaml'), true).catch(() => undefined) as
    { keep_skills?: unknown } | undefined;
  if (Array.isArray(projectCfg?.keep_skills)) {
    for (const item of projectCfg.keep_skills) if (typeof item === 'string' && safeSkillName.test(item)) keep.add(item);
  }
  return keep;
}

const isStockSkillFileAllowed = (skill: string, sub: string) =>
  sub === 'SKILL.md' || sub === 'agents/openai.yaml' ||
  (skill === 'runtime-recovery' && sub === 'references/runtime-recovery-reference.md');

async function checkAgainstManifest(root: string, dirRel: string, manifest: Record<string, string>): Promise<string[]> {
  const reasons: string[] = [];
  for (const { rel, isSymlink } of await listFilesRecursive(join(root, dirRel), dirRel)) {
    if (isSymlink) { reasons.push(`清单外符号链接 ${rel}`); continue; }
    const expected = manifest[rel];
    if (!expected) { reasons.push(`清单外新增文件 ${rel}`); continue; }
    const sha = createHash('sha256').update(await readFile(join(root, rel))).digest('hex');
    if (sha !== expected) reasons.push(`相对标准清单已修改 ${rel}`);
  }
  return reasons;
}

const docsPollutionExt = /\.(?:log|jsonl|tap)$/i;
const docsPollutionDir = /(?:^|\/)(?:playwright-report|test-results)\//i;
const docsImageExt = /\.(?:png|jpe?g|webp|gif)$/i;

async function findCodeReferences(root: string, targets: string[], isGitRepo: boolean): Promise<Map<string, string[]>> {
  const refs = new Map<string, string[]>();
  if (!isGitRepo || targets.length === 0) return refs;
  const grepArgs = ['grep', '-F', '-l', ...targets.flatMap(t => ['-e', t]), '--', ':!.claude/**', ':!docs/**', ':!*.md', ':!package.json', ':!package-lock.json'];
  const res = await gitQuery(root, grepArgs);
  if (!res.ok || !res.stdout.trim()) return refs;
  for (const file of res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 64)) {
    const info = await statNoFollow(join(root, file));
    if (!info?.isFile() || info.size > 512_000) continue;
    const text = await readFile(join(root, file), 'utf8').catch(() => '');
    for (const target of targets) {
      if (text.includes(target)) refs.set(target, [...(refs.get(target) ?? []), file]);
    }
  }
  return refs;
}

async function inspectDocsHygiene(root: string, isGitRepo: boolean): Promise<string[]> {
  const docsDir = join(root, 'docs');
  if (!(await statNoFollow(docsDir))?.isDirectory()) return [];
  const files = isGitRepo
    ? (await gitQuery(root, ['ls-files', '-z', '--', 'docs'])).stdout.split('\0').filter(Boolean)
    : (await listFilesRecursive(docsDir, 'docs')).filter(f => !f.isSymlink).map(f => f.rel);
  const issues: string[] = [], logs: string[] = [];
  const pollutedDirs = new Set<string>(), imagesByDir = new Map<string, number>();
  for (const rel of files) {
    if (docsPollutionDir.test(rel)) {
      const m = /^(.+?\/(?:playwright-report|test-results))\//i.exec(rel);
      if (m && !pollutedDirs.has(m[1]!)) { pollutedDirs.add(m[1]!); issues.push(`${m[1]}/（测试报告/临时产物目录）`); }
    } else if (docsPollutionExt.test(rel)) logs.push(`${rel}（运行日志/过程产物）`);
    else if (docsImageExt.test(rel)) imagesByDir.set(dirname(rel), (imagesByDir.get(dirname(rel)) ?? 0) + 1);
  }
  issues.push(...logs.slice(0, 12));
  if (logs.length > 12) issues.push(`docs/ 另有 ${logs.length - 12} 个追踪的运行日志/过程产物`);
  for (const [dir, count] of [...imagesByDir.entries()].filter(([, n]) => n >= 15).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    issues.push(`${dir}/（堆叠 ${count} 张截图/图片）`);
  }
  return issues;
}

export async function inspectLegacy(projectDir: string, options: { keepSkills?: string[] } = {}): Promise<LegacyReport> {
  const root = await realpath(resolve(projectDir));
  if (!(await statNoFollow(root))?.isDirectory()) throw new Error(`Expected a project directory: ${projectDir}`);
  const protectedItems: ProtectedItem[] = [], safeRemovals: RemovalItem[] = [], rescueCandidates: RescueItem[] = [];
  const foundEvidence: string[] = [], legacyScripts: LegacyScriptItem[] = [];
  if (await statNoFollow(join(root, '.agents'))) protectedItems.push({ path: '.agents/', reason: 'agent-workflow 托管与现役规范目录' });
  if (await statNoFollow(join(root, 'CLAUDE.local.md'))) protectedItems.push({ path: 'CLAUDE.local.md', reason: '本地私有 Claude 指令文件' });

  const claudeDir = join(root, '.claude');
  const claudeEntries = await readdir(claudeDir, { withFileTypes: true }).catch(() => []);
  const skillEntries = await readdir(join(claudeDir, 'skills'), { withFileTypes: true }).catch(() => []);
  const candidates = [...claudeEntries.map(e => `.claude/${e.name}`), ...skillEntries.map(e => `.claude/skills/${e.name}`)];
  const [gitState, keepSkills, manifest] = await Promise.all([
    detectGitState(root, candidates), readKeepSkills(root, options.keepSkills), readManifest(root),
  ]);
  const manifestSkills = new Set(Object.keys(manifest ?? {}).filter(k => k.startsWith('.claude/skills/')).map(k => k.split('/')[2]!));
  const hasTrackedUnder = (prefix: string) => [...gitState.tracked].some(p => p === prefix || p.startsWith(prefix + '/'));
  let hasCoreFingerprint = false, settingsHasLegacyHooks = false, readmeIsLegacy = false;

  for (const entry of claudeEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `.claude/${entry.name}`, full = join(claudeDir, entry.name), isIgnored = gitState.ignored.has(rel);
    if (entry.name === 'rules') { protectedItems.push({ path: '.claude/rules/', reason: '项目工程硬规则（永久保护）' }); continue; }
    if (entry.name === 'settings.json') {
      protectedItems.push({ path: '.claude/settings.json', reason: 'Claude Code 权限与工作区配置（永久保护）' });
      if (/loop-harness/.test(await readFile(full, 'utf8').catch(() => ''))) settingsHasLegacyHooks = true;
      continue;
    }
    if (entry.name === 'README.md') {
      if (/loop-harness|loop-orchestration/.test(await readFile(full, 'utf8').catch(() => ''))) readmeIsLegacy = true;
      continue;
    }
    if (entry.name === 'skills') continue;
    if (legacyRootFiles.has(rel)) {
      hasCoreFingerprint = true;
      safeRemovals.push({ path: rel, kind: 'file', reason: '旧版 loop-harness 状态/清单/文档残留' });
      continue;
    }
    if (entry.name === 'agents' && entry.isDirectory()) {
      hasCoreFingerprint = true;
      safeRemovals.push({ path: '.claude/agents', kind: 'dir', reason: '旧版 loop-harness 角色定义目录' });
      continue;
    }
    if (entry.name === 'bin' && entry.isDirectory()) {
      const binEntries = await readdir(full, { withFileTypes: true }).catch(() => []);
      const legacyBins = binEntries.filter(b => loopHarnessBinPattern.test(b.name));
      const customBins = binEntries.filter(b => b.name !== '.DS_Store' && !loopHarnessBinPattern.test(b.name));
      if (legacyBins.length > 0) {
        hasCoreFingerprint = true;
        if (customBins.length === 0) safeRemovals.push({ path: '.claude/bin', kind: 'dir', reason: '旧版 loop-harness 二进制目录' });
        else {
          for (const b of legacyBins) safeRemovals.push({ path: `.claude/bin/${b.name}`, kind: 'file', reason: '旧版 loop-harness 二进制文件' });
          for (const b of customBins) protectedItems.push({ path: `.claude/bin/${b.name}`, reason: '非 loop-harness 自定义脚本（保留）' });
        }
      } else protectedItems.push({ path: '.claude/bin/', reason: '非 loop-harness 本地脚本目录（保留）' });
      continue;
    }
    if (entry.name === 'docs' && entry.isDirectory() && !isIgnored) {
      const reasons = manifest ? await checkAgainstManifest(root, '.claude/docs', manifest) : [];
      if (reasons.length > 0) {
        rescueCandidates.push({ path: '.claude/docs', reason: reasons.slice(0, 3).join('；'),
          suggestion: '建议先将其中定制文档迁入 docs/architecture/ 或 docs/solutions/ 后再移除' });
      } else safeRemovals.push({ path: '.claude/docs', kind: 'dir', reason: '旧版 loop-harness 内置文档目录' });
      continue;
    }
    if (evidenceDirs.has(rel) && entry.isDirectory()) { foundEvidence.push(rel); continue; }
    if (isIgnored || protectedTopEntries.has(entry.name) || /\.local\b/.test(entry.name) ||
        (gitState.hasGitCommits && !hasTrackedUnder(rel))) {
      protectedItems.push({
        path: entry.isDirectory() ? `${rel}/` : rel,
        reason: isIgnored ? 'Git 忽略的本地私密/临时文件（永久保护）' : '未追踪本地配置或受保护临时项（永久保护）',
      });
    }
  }

  for (const entry of skillEntries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const rel = `.claude/skills/${entry.name}`;
    if (managedSkillPattern.test(entry.name) || keepSkills.has(entry.name)) {
      protectedItems.push({ path: `${rel}/`, reason: 'agent-workflow 现役/受管白名单 Skill（永久保护）' });
      continue;
    }
    if (gitState.ignored.has(rel)) { protectedItems.push({ path: `${rel}/`, reason: 'Git 忽略的本地 Skill（永久保护）' }); continue; }
    if (manifest) {
      if (manifestSkills.has(entry.name)) {
        const reasons = await checkAgainstManifest(root, rel, manifest);
        if (reasons.length === 0) safeRemovals.push({ path: rel, kind: 'skill', reason: '与 loop-harness 安装清单 SHA-256 完全一致（无业务定制）' });
        else rescueCandidates.push({ path: rel, reason: reasons.slice(0, 3).join('；'),
          suggestion: '建议先导出业务参考至 docs/architecture/ 或 docs/solutions/，或确认留用后登记到 keep_skills' });
      } else {
        rescueCandidates.push({ path: rel, reason: '不在 loop-harness 标准发行清单中，疑似项目专属定制 Skill',
          suggestion: '建议先人工核对并抢救业务知识至 docs/architecture/ 或 docs/solutions/，或迁入 .agents/skills/ 留用' });
      }
    } else if (stockLoopSkills.has(entry.name)) {
      const extras = (await listFilesRecursive(join(root, rel), rel))
        .filter(f => f.isSymlink || !isStockSkillFileAllowed(entry.name, f.rel.slice(rel.length + 1)))
        .map(f => f.isSymlink ? `${f.rel.slice(rel.length + 1)}(symlink)` : f.rel.slice(rel.length + 1));
      if (extras.length > 0) {
        rescueCandidates.push({ path: rel, reason: `包含额外定制/参考文件：${extras.slice(0, 3).join(', ')}`,
          suggestion: '建议先导出额外参考文档至 docs/architecture/ 或 docs/solutions/ 后再清理' });
      } else safeRemovals.push({ path: rel, kind: 'skill', reason: '标准 loop-harness 旧 Skill（无额外参考文件）' });
    } else {
      rescueCandidates.push({ path: rel, reason: '非标准 loop-harness Skill，疑似项目定制领域规范',
        suggestion: '建议先抢救有效规范至 docs/architecture/ 或 docs/solutions/，或迁入 .agents/skills/ 登记留用' });
    }
  }

  const codeRefs = await findCodeReferences(root, safeRemovals.map(i => i.path), gitState.isGitRepo);
  for (let idx = safeRemovals.length - 1; idx >= 0; idx--) {
    const item = safeRemovals[idx]!;
    const hitFiles = codeRefs.get(item.path);
    if (!hitFiles || hitFiles.length === 0) continue;
    safeRemovals.splice(idx, 1);
    rescueCandidates.push({
      path: item.path,
      reason: `源码/测试/脚本中存在硬编码引用：${hitFiles.slice(0, 3).join(', ')}`,
      suggestion: '请先解除代码/测试对该路径的依赖（稳定夹具请迁至 testdata/ 或 fixtures/），再清理该旧项',
    });
  }

  if (rescueCandidates.length > 0) {
    const manifestIdx = safeRemovals.findIndex(i => i.path === '.claude/framework-installation.json');
    if (manifestIdx >= 0) {
      safeRemovals.splice(manifestIdx, 1);
      protectedItems.push({
        path: '.claude/framework-installation.json',
        reason: '尚存待抢救定制项，暂保留以维持 SHA-256 复检基线（定制项处理完后再清理）',
      });
    }
  }

  try {
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
    for (const [name, cmd] of Object.entries(pkg?.scripts ?? {})) {
      if (typeof cmd === 'string' && legacyScriptPattern.test(cmd)) legacyScripts.push({ name, command: cmd });
    }
  } catch { /* No root package.json */ }

  const hasNonManagedSkills = safeRemovals.some(i => i.kind === 'skill') || rescueCandidates.some(i => i.path.startsWith('.claude/skills/'));
  const hasLegacy = hasCoreFingerprint || hasNonManagedSkills || legacyScripts.length > 0;
  const readmeNeedsRefresh = Boolean(await statNoFollow(claudeDir)) && (hasLegacy || readmeIsLegacy);
  const docsHygieneIssues = await inspectDocsHygiene(root, gitState.isGitRepo);
  return {
    projectDir: root, hasLegacy, protectedItems, safeRemovals, rescueCandidates, evidenceDirs: foundEvidence,
    legacyScripts, docsHygieneIssues, settingsHasLegacyHooks, readmeNeedsRefresh, gitDeletedSkillHints: gitState.deletedSkillHints,
    isGitRepo: gitState.isGitRepo, hasGitCommits: gitState.hasGitCommits,
  };
}

async function cleanLegacyPackageScripts(root: string, scriptNames: string[]): Promise<string[]> {
  if (scriptNames.length === 0) return [];
  const pkgPath = join(root, 'package.json'), raw = await readFile(pkgPath, 'utf8');
  const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
  if (!pkg.scripts || typeof pkg.scripts !== 'object') return [];
  const removed = scriptNames.filter(name => Object.hasOwn(pkg.scripts!, name));
  for (const name of removed) delete pkg.scripts[name];
  if (removed.length === 0) return [];
  const indent = /^\{\r?\n([ \t]+)"/.exec(raw)?.[1] ?? '  ', eol = raw.includes('\r\n') ? '\r\n' : '\n';
  await writeFile(pkgPath, JSON.stringify(pkg, null, indent).replace(/\n/g, eol) + (raw.endsWith('\n') ? eol : ''), 'utf8');
  return removed;
}

export async function migrateLegacy(
  projectDir: string, options: { apply?: boolean; purgeEvidence?: boolean; keepSkills?: string[] } = {},
): Promise<{ report: LegacyReport; applied?: MigrateApplyResult }> {
  const report = await inspectLegacy(projectDir, { keepSkills: options.keepSkills });
  if (!options.apply) return { report };
  const root = report.projectDir, removedPaths: string[] = [], purgedEvidence: string[] = [];
  for (const item of report.safeRemovals) {
    const target = join(root, item.path), relCheck = relative(root, target);
    if (!relCheck || relCheck.startsWith('..')) throw new Error(`Unsafe cleanup path: ${item.path}`);
    await rm(target, { recursive: true, force: true });
    removedPaths.push(item.path);
  }
  if (options.purgeEvidence) {
    for (const dir of report.evidenceDirs) { await rm(join(root, dir), { recursive: true, force: true }); purgedEvidence.push(dir); }
  }
  const removedScripts = await cleanLegacyPackageScripts(root, report.legacyScripts.map(s => s.name));
  let refreshedReadme = false;
  const claudeDir = join(root, '.claude');
  if ((removedPaths.length > 0 || purgedEvidence.length > 0 || report.readmeNeedsRefresh) && await statNoFollow(claudeDir)) {
    const readmePath = join(claudeDir, 'README.md');
    if (await readFile(readmePath, 'utf8').catch(() => '') !== cleanClaudeReadme) {
      await writeFile(readmePath, cleanClaudeReadme, 'utf8');
      refreshedReadme = true;
    }
  }
  return { report, applied: { removedPaths, purgedEvidence, removedScripts, refreshedReadme } };
}

const capBullets = (items: string[], max = 10) => items.length <= max
  ? items.map(i => `  - ${i}`) : [...items.slice(0, max).map(i => `  - ${i}`), `  - ... 另有 ${items.length - max} 项`];

export function formatLegacyDoctorWarning(report: LegacyReport, projectArg?: string): string[] {
  const hygiene = report.docsHygieneIssues.length
    ? ['Docs hygiene advisory (docs/ contains tracked logs/reports/screenshot piles; keep transient evidence in .agent-runtime/ or GitLab Issue / CI Artifacts):',
      ...capBullets(report.docsHygieneIssues)]
    : [];
  if (!report.hasLegacy) {
    return [
      'Legacy check: clean (no loop-harness remnants detected)',
      ...(report.settingsHasLegacyHooks ? ['Advisory: .claude/settings.json (protected) still references loop-harness hooks; remove the hooks block manually.'] : []),
      ...hygiene,
    ];
  }
  const target = projectArg ?? report.projectDir;
  return [
    'WARNING: Legacy loop-harness remnants detected (mixed-framework risk):',
    ...report.safeRemovals.map(i => `  - [legacy] ${i.path} (${i.reason})`),
    ...report.rescueCandidates.map(i => `  - [custom/rescue] ${i.path} (${i.reason})`),
    ...report.legacyScripts.map(s => `  - [package.json script] "${s.name}": ${s.command}`),
    ...(report.settingsHasLegacyHooks ? ['  - [advisory] .claude/settings.json still contains loop-harness hooks (protected; edit manually)'] : []),
    `Next: agent-workflow migrate --cleanup-legacy --project ${target} --dry-run`,
    ...hygiene,
  ];
}

export function formatMigrateReport(report: LegacyReport, applied?: MigrateApplyResult, projectArg?: string): string {
  const target = projectArg ?? report.projectDir;
  const lines = [
    applied ? '=== Legacy Migration Report [APPLY 已执行安全清理] ===' : '=== Legacy Migration Report [DRY-RUN 预览，未删除任何文件] ===',
    `Project: ${report.projectDir}`,
    '\n[受保护保留（永久不触碰）]',
    ...(report.protectedItems.length ? report.protectedItems.map(i => `  - ${i.path} — ${i.reason}`) : ['  (无)']),
    '\n[需先抢救/确认去向（绝不自动静默删除）]',
    ...(report.rescueCandidates.length
      ? report.rescueCandidates.flatMap(i => [`  - ${i.path} — ${i.reason}`, `    建议：${i.suggestion}`]) : ['  (无)']),
    ...(report.gitDeletedSkillHints.length
      ? ['  Git 历史核查提示（最近删除过 .claude/skills/ 的提交，若疑误删可按 SHA 核查恢复）：',
        ...report.gitDeletedSkillHints.map(h => `    * ${h}`)] : []),
    applied ? '\n[已清理的旧框架残留]' : '\n[可安全清理的旧框架残留]',
    ...(report.safeRemovals.length || report.legacyScripts.length
      ? [...report.safeRemovals.map(i => `  - ${i.path} — ${i.reason}`),
        ...report.legacyScripts.map(s => `  - package.json#scripts.${s.name} (${s.command})`)] : ['  (无待清理的旧框架残留)']),
    ...(applied?.refreshedReadme ? ['  - 已刷新精简版 .claude/README.md']
      : !applied && report.readmeNeedsRefresh ? ['  - (执行 --apply 时将同步刷新精简版 .claude/README.md)'] : []),
    '\n[历史只读证据目录]',
    ...(report.evidenceDirs.length === 0 ? ['  (无)']
      : applied && applied.purgedEvidence.length > 0
        ? [`  已确认旧基线留存（--purge-evidence），已清理：${applied.purgedEvidence.join(', ')}`,
          ...(!report.hasGitCommits ? ['  提示：当前目录未检测到已提交 Git 历史，请自行确认旧基线已备份。'] : [])]
        : [...report.evidenceDirs.map(d => `  - ${d}/（默认保留）`), '  提示：确认旧基线分支已在 Git 历史留存后，可追加 --purge-evidence 一并清理。']),
  ];
  if (report.docsHygieneIssues.length > 0) {
    lines.push('\n[仓库卫生提示（docs/）] 运行日志、QA/E2E 截图堆与过程证据建议留在 .agent-runtime/ 或 GitLab Issue / CI Artifacts，不提交进 Git docs/：',
      ...capBullets(report.docsHygieneIssues));
  }
  if (report.settingsHasLegacyHooks) lines.push('\n[手工提示] .claude/settings.json（永久受保护未自动修改）仍含 loop-harness hooks，请手工移除 hooks 段。');
  if (!applied && (report.safeRemovals.length || report.legacyScripts.length || report.evidenceDirs.length || report.readmeNeedsRefresh)) {
    lines.push(`\n下一步确认执行：agent-workflow migrate --cleanup-legacy --project ${target} --apply`);
  } else if (applied) lines.push(`\n复核命令：agent-workflow doctor --project ${target}`);
  return lines.join('\n');
}

export async function migrateCli(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('agent-workflow migrate --cleanup-legacy [--project DIR] [--dry-run | --apply] [--purge-evidence] [--keep-skill NAME]');
    return 0;
  }
  const { values } = parseArgs({ args: argv, options: {
    'cleanup-legacy': { type: 'boolean' }, project: { type: 'string' }, 'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' }, 'purge-evidence': { type: 'boolean' }, 'keep-skill': { type: 'string', multiple: true },
  } });
  if (!values['cleanup-legacy']) throw new Error('migrate requires --cleanup-legacy (use --dry-run to preview or --apply to clean)');
  if (values['dry-run'] && values.apply) throw new Error('--dry-run and --apply are mutually exclusive');
  const { report, applied } = await migrateLegacy(values.project ?? '.', {
    apply: values.apply === true, purgeEvidence: values['purge-evidence'] === true, keepSkills: values['keep-skill'],
  });
  console.log(formatMigrateReport(report, applied, values.project));
  return 0;
}
