import { basename, extname } from 'node:path/posix';
import type { TaskSpec } from '../integrations/task-backend.js';

export type QuickFixPolicy = {
  enabled: boolean;
  dev_effort?: 'low' | 'medium' | 'high';
  qa_effort?: 'low' | 'medium' | 'high';
  checks_by_path?: Record<string, string[]>;
};

type Actual = { testDelta?: 'additive' | 'changed'; paths: string[]; patch: string; fixes: number; truncated?: boolean };
type Decision = { mode: 'quick' | 'standard'; reasons: string[]; checks: string[] };

// Strip only a standalone documentation path. Keep link labels and all surrounding business text.
export function withoutDocRefs(text: string): string {
  return text.replace(/(?<![\w./-])(?:\.\/)?docs?\/[\p{L}\d_./-]+\.md(?:#[\w.-]+)?(?![\w/-]|\.\w)/giu, ' ');
}

const financial = /金额|收款|付款|支付|退款|账款|记账|结算|余额|价格|报价|单价|总价|汇率|库存|\b(?:amounts?|money|currency|billing|pricing|pay|payments?|receipts?|refunds?|invoices?|prices?|balances?|ledger|inventory|stock)\b/iu;
const access = /权限|租户|鉴权|越权|授权|认证|访问控制|白名单|黑名单|密钥|密码|凭证|登录|\b(?:permissions?|roles?|tenants?|access[- ]?control|acl|rbac|allowlist|denylist|login|auth\w*|oauth|admin|credentials?|passwords?|secrets?|tokens?)\b/iu;
const data = /幂等|并发|竞态|迁移|事务|表结构|数据库|锁定|加锁|\b(?:idempoten\w*|concurren\w*|race|mutex|locks?|transactions?|migrat\w*|schemas?|database|sql|ddl|(?:alter|drop|create|truncate)\s+(?:table|index)|for\s+update)\b/iu;

function sensitive(text: string): boolean {
  // Read identifiers such as validateTenantID and payment_total as words.
  const words = withoutDocRefs(text).replace(/_|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/gu, ' ');
  return financial.test(words) || access.test(words) || data.test(words);
}

function reproduced(text: string, hasCommand: boolean): boolean {
  if (/(?:无法|未能?|不能|待|没有|无)(?:稳定|提供)?[复重]现|[复重]现失败|\b(?:cannot|can't|no|not|unable to) repro/iu.test(text)) return false;
  return hasCommand || /[复重]现|\brepro(?:duce[ds]?|duction|ducible)?\b/iu.test(text);
}

// Match the test classification used by the QA baseline.
function isTest(path: string): boolean {
  const testDirectory = /(?:^|\/)(?:tests?|__tests__|specs?)\//i.test(path);
  const name = basename(path);
  return /\.(?:test|spec)\.[cm]?[jt]sx?$|_test\.go$|(?:^test_.*|_test)\.py$/i.test(name) ||
    (testDirectory && /\.(?:[cm]?[jt]sx?|go|py|rb|sh|java|rs|cs|php|vue)$/i.test(name));
}

function inspectDiff(actual: Actual, reasons: string[]): void {
  if (actual.fixes >= 1) reasons.push('repair');
  if (actual.truncated || !actual.paths.length || /^(?:Binary files |GIT binary patch|old mode |new file mode 1[26])/mu.test(actual.patch)) {
    reasons.push('unverified-diff');
    return;
  }
  if (Buffer.byteLength(actual.patch) > 64 * 1024) {
    reasons.push('large-diff');
    return;
  }
  const edits: string[] = [];
  let codeEdits = 0;
  let testFile = false, hunk = false, sensitiveContext = false;
  for (const line of actual.patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      hunk = false;
      const path = /^diff --git "?a\/.* "?b\/(.+?)"?\r?$/u.exec(line)?.[1];
      testFile = path !== undefined && isTest(path);
    }
    if (line.startsWith('@@ ')) {
      hunk = true;
      if (sensitive(line)) sensitiveContext = true;
    }
    if (!hunk && /^(?:---|\+\+\+) /u.test(line)) {
      const path = /^\+\+\+ "?b\/(.+?)"?\t?\r?$/u.exec(line)?.[1];
      if (path !== undefined) testFile = isTest(path);
      continue;
    }
    if (/^[+-]/u.test(line)) {
      edits.push(line.slice(1));
      if (!testFile) codeEdits++;
    }
  }
  if (!edits.length) reasons.push('unverified-diff');
  if (codeEdits > 120) reasons.push('large-diff');
  if (sensitiveContext || edits.some(sensitive)) reasons.push('sensitive-diff');
}

// Expose field names, never the contents of the task or a matched identifier.
export function sensitiveFields(task: TaskSpec): string[] {
  return [
    ...(sensitive(task.title ?? '') ? ['title'] : []),
    ...(sensitive(task.description ?? '') ? ['description'] : []),
    ...(task.write_paths.some(sensitive) ? ['write_paths'] : []),
    ...((task.acceptance ?? []).some(ac => sensitive([ac.description, ac.evidence].join(' '))) ? ['acceptance'] : []),
  ];
}

/** Classify effort only. The caller retains all original gates, checks, QA and repair limits. */
export function quickDecision(task: TaskSpec, policy: (QuickFixPolicy & { forceStandard?: boolean }) | undefined, actual?: Actual): Decision {
  if (!policy?.enabled) return { mode: 'standard', reasons: ['disabled'], checks: [] };
  const reasons: string[] = policy.forceStandard ? ['follow-up'] : [];
  const paths = [...new Set([...task.write_paths, ...(actual?.paths ?? [])])];
  const checks = new Set<string>();
  for (const [rule, commands] of Object.entries(policy.checks_by_path ?? {})) {
    if (paths.some(path => rule.endsWith('/') ? path.startsWith(rule) : path === rule)) {
      for (const id of commands) checks.add(id);
    }
  }

  if (!['bug_fix', 'quick_change'].includes(task.depth) || task.task_mode === 'test_only') reasons.push('task-kind');
  if (task.risks.length) reasons.push('declared-risk');
  const rationale = task.test_diff_justification?.reason;
  if (actual?.testDelta === 'changed' || (task.test_diff_justification &&
      (!rationale || !/新增|增加|追加|增补|补充|\b(?:add|append)(?:ing|ed)?\b/iu.test(rationale) ||
       sensitive(rationale) || (actual && actual.testDelta !== 'additive')))) reasons.push('test-revision');
  if (!paths.length || paths.length > 6 || paths.some(path => /[*?[\]]|\/$/u.test(path) || !extname(path))) {
    reasons.push('broad-scope');
  }
  if (actual?.paths.some(path => !task.write_paths.includes(path))) reasons.push('unexpected-path');
  const acceptance = task.acceptance ?? [];
  const required = acceptance.filter(ac => ac.required);
  const outline = [task.title, task.description];
  if (!required.length) reasons.push('missing-acceptance');
  if (task.depth === 'bug_fix') {
    const repro = [...outline, ...required.flatMap(ac => [ac.description, ac.evidence])].join('\n');
    if (!reproduced(repro, required.some(ac => !!ac.command))) reasons.push('missing-repro');
  }
  if (sensitiveFields(task).length || actual?.paths.some(sensitive)) reasons.push('sensitive-scope');
  if (actual) inspectDiff(actual, reasons);
  return { mode: reasons.length ? 'standard' : 'quick', reasons, checks: [...checks] };
}
