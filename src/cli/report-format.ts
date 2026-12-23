import type { AgentConfig } from '../config/loader.js';
import { publicText } from '../integrations/gitlab.js';

export function formatExecutionTopology(
  config: Pick<AgentConfig, 'profiles' | 'execution_targets' | 'default_profile'>, profileName?: string,
): string {
  const profile = config.profiles[profileName ?? config.default_profile] ?? Object.values(config.profiles)[0];
  const target = profile ? config.execution_targets[profile.execution_target] : undefined;
  if (!target) return '`local`（本机隔离工作区）';
  if (target.kind === 'local') return `\`local\` · 本机隔离工作区（${process.platform}/${process.arch}，Node ${process.version}）`;
  if (target.kind === 'ssh') return `\`ssh\` · 远端测试主机 ${target.destination}${target.port ? `:${target.port}` : ''}（${target.verify_path}）`;
  if (target.kind === 'gitlab-ci') return `\`gitlab-ci\` · 远端 CI 流水线（ref \`${target.ref}\`，job \`${target.job_name}\`）`;
  return `\`${target.kind}\``;
}
export function formatTopologySummary(
  config: Pick<AgentConfig, 'profiles' | 'execution_targets' | 'default_profile'>, devName?: string, qaName?: string,
): string {
  const dev = formatExecutionTopology(config, devName ?? (Object.hasOwn(config.profiles, 'dev') ? 'dev' : config.default_profile));
  const qa = formatExecutionTopology(config, qaName ?? (Object.hasOwn(config.profiles, 'qa') ? 'qa' : config.default_profile));
  return dev === qa ? qa : `dev: ${dev} ｜ qa: ${qa}`;
}

export function formatCommandSpec(target: AgentConfig['execution_targets'][string] | undefined, commandId: string): string {
  if (!target) return commandId;
  if (target.kind === 'local') { const c = target.commands[commandId]; return c ? `${c.binary_path} ${c.args.join(' ')}`.trim() : commandId; }
  return target.kind === 'ssh' ? `ssh ${target.destination} ${target.verify_path} (${commandId})`
    : target.kind === 'gitlab-ci' ? `gitlab-ci ${target.ref}/${target.job_name} (${commandId})` : commandId;
}
export function parseTapSummary(stdout: string): string | undefined {
  const pass = /^# pass (\d+)/mu.exec(stdout)?.[1], fail = /^# fail (\d+)/mu.exec(stdout)?.[1], skip = /^# skipped (\d+)/mu.exec(stdout)?.[1];
  if (pass !== undefined) return `${pass} pass / ${fail ?? '0'} fail${Number(skip ?? '0') > 0 ? ` / ${Number(skip ?? '0')} skip` : ''}`;
  const okCount = (stdout.match(/^ok \d+/gmu) ?? []).length, failCount = (stdout.match(/^not ok \d+/gmu) ?? []).length;
  return okCount + failCount > 0 ? `${okCount}/${okCount + failCount} passed` : undefined;
}

// Treat model-authored notes as plain text, including when reading legacy artifacts.
export function modelProse(raw: string): string {
  return publicText(raw).replace(/<!--[\s\S]*?(?:-->|$)|https?:\/\/\S+|\]\([^)]*\)/giu, '')
    .replace(/</gu, '＜').replace(/>/gu, '＞').replace(/[`#@]/gu, '');
}
export const fixReason = (value: unknown) => typeof value === 'string'
  ? modelProse(value).replace(/\s+/gu, ' ').trim().slice(0, 300) : '';

const handoffLabels = { summary: '本轮摘要', behavior: '行为变化', limitations: '边界与限制', retest: '复测建议' };
const handoffKeys = Object.keys(handoffLabels) as (keyof typeof handoffLabels)[];
export function businessHandoff(raw: unknown) {
  const clean = (text: string, max: number) => {
    const value = modelProse(text).replace(/\s+/gu, ' ').trim();
    return value.length > max ? value.slice(0, max - 1) + '…' : value;
  };
  if (typeof raw === 'string') return clean(raw, 1000);
  const fields: Partial<Record<keyof typeof handoffLabels, string>> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of handoffKeys) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === 'string') fields[key] = clean(value, 250);
    }
  }
  return fields;
}
export function formatBusinessHandoff(raw: unknown): string[] {
  const handoff = businessHandoff(raw);
  if (typeof handoff === 'string' && handoff) return ['- **行为、边界与复测**：' + handoff];
  if (typeof handoff !== 'string' && handoffKeys.some(k => handoff[k])) {
    return handoffKeys.map(k => '- **' + handoffLabels[k] + '**：' + (handoff[k] || '未提供'));
  }
  return ['- **交接说明**：本轮未提供行为、边界与复测说明，请结合 MR 差异和验收条件复核。'];
}
export function formatAuditSummary(raw: string, maxChars = 1_800): string[] {
  const clean = modelProse(raw).replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  let clipped = clean;
  if (clipped.length > maxChars) {
    const win = clipped.slice(0, maxChars - 1);
    const cut = Math.max(win.lastIndexOf('。'), win.lastIndexOf('；'), win.lastIndexOf('\n'), win.lastIndexOf('. '), win.lastIndexOf('; '), win.lastIndexOf(' '));
    clipped = (cut >= Math.floor(maxChars * 0.5) ? win.slice(0, cut + (win[cut] === '。' || win[cut] === '；' ? 1 : 0)) : win).trimEnd() + '…';
  }
  const parts = clipped.replace(/([^\n])\s*(?=[①②③④⑤])/g, '$1\n').split(/\n+|；+/u).map(s => s.replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  return (parts.length ? parts : [clipped]).slice(0, 10).map(p => `- ${p}`);
}
export function formatAuditNotes(summary: string, hasReport: boolean) {
  const lead = [hasReport ? '#### 代码与测试审计结论' : '#### 中断原因'];
  const more: string[] = [];
  for (const bullet of formatAuditSummary(summary)) {
    // Keep the first part of every finding visible even when one is unusually long.
    if (bullet.length <= 220) lead.push(bullet);
    else {
      const split = Math.max(180, bullet.lastIndexOf(' ', 219));
      lead.push(bullet.slice(0, split).trimEnd() + '…');
      more.push('- …' + bullet.slice(split).trimStart());
    }
  }
  if (lead.length === 1) lead.push(hasReport ? '- 本轮未提供审计说明，覆盖范围请核对逐项证据。' : '- 本轮未提供中断原因。');
  return { lead: lead.join('\n'), more: more.length ? ['#### 审计补充', ...more].join('\n') : '' };
}
export function reportTable(lines: string[], limit: number, moreRows = false): string {
  if (!lines.length || limit < 50) return '';
  const header = lines.slice(0, 3).join('\n');
  let table = header;
  const omitted = '部分明细已省略，完整回执见本次运行记录。';
  for (const row of lines.slice(3)) {
    if (table.length + row.length + 32 > limit) {
      return (table === header ? '' : table + '\n\n') + omitted;
    }
    table += '\n' + row;
  }
  return moreRows ? table + '\n\n' + omitted : table;
}

export function qaNoteDetail(summary: string): string {
  const maxChars = 600;
  const clean = modelProse(summary).replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxChars) return clean.replace(/[:=]$/u, '');
  const window = clean.slice(0, maxChars - 1);
  const sentenceEnd = Math.max(window.lastIndexOf('。'), window.lastIndexOf('；'), window.lastIndexOf('. '), window.lastIndexOf('; '));
  const space = window.lastIndexOf(' ');
  const cut = sentenceEnd + 1 >= maxChars / 2 ? sentenceEnd + 1 : space >= maxChars / 2 ? space : window.length;
  return window.slice(0, cut).replace(/[\uD800-\uDBFF]$/u, '').trimEnd().replace(/[:=]$/u, '') + '…';
}
