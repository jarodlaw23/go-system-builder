import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { RuntimeSpec } from '../types/index.js';
import { environmentSecrets, redactText } from './process-tree.js';

export function configDirectoryError(runtime: RuntimeSpec): string | undefined {
  const dir = runtime.config_dir;
  if (dir === undefined) return;
  if (runtime.kind !== 'claude' && runtime.kind !== 'codex') return 'config_dir is only supported for claude and codex';
  if (typeof dir !== 'string' || !dir.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(dir) ||
      redactText(dir, environmentSecrets()) !== dir) return 'Invalid or sensitive config_dir';
}

export function resolveConfigDirectory(dir: string, cwd: string): string {
  return dir.startsWith('~/') ? resolve(join(process.env.HOME || homedir(), dir.slice(2))) : resolve(cwd, dir);
}

// The adapter knows which arguments it can send, not which models the account can access.
export function optionError(runtime: RuntimeSpec, effort?: string, tools: readonly string[] = [], model?: string): string | undefined {
  const configIssue = configDirectoryError(runtime);
  if (configIssue) return configIssue;
  const { kind, args = [] } = runtime;
  if (effort !== undefined && !/^[a-z][a-z0-9_-]{0,31}$/.test(effort)) return 'Invalid effort level';
  if (args.length && (kind === 'codex' || kind === 'claude')) return 'Use generic-cli for custom arguments';
  if (kind === 'generic-cli' || kind === 'zcode' || (kind === 'agy' && args.length)) {
    if (!args.includes('{{model}}')) return 'Runtime args must contain a standalone {{model}} slot';
    if (tools.length && !args.includes('{{allowed_tools}}')) return 'Runtime args must map the requested Tool Profile via {{allowed_tools}}';
    if (effort && !args.includes('{{effort}}')) return 'Runtime does not support effort without a standalone {{effort}} slot';
    if (!effort && args.includes('{{effort}}')) return 'Runtime {{effort}} slot requires an explicit profile effort';
    return;
  }
  if (effort === undefined) return;
  const levels = {
    codex: model === 'gpt-6.2-sol' || /^gpt-6(?:\.\d+)?-(?:astra|sol)$/i.test(model ?? '')
      ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    claude: ['low', 'medium', 'high', 'xhigh', 'max'],
    agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    mock: [] as string[],
  };
  if (!levels[kind].includes(effort)) {
    return `${kind} does not support effort=${effort}（框架支持 ${levels[kind].join(', ') || '客户端默认'}）`;
  }
}

export function quotaExceeded(message: string): boolean {
  if (/\b(?:disk|storage|filesystem) quota\b/i.test(message)) return false;
  return /\b(?:insufficient[_ ](?:quota|credits)|quota[_ ](?:exceeded|exhausted)|exceeded your (?:current )?quota)\b/iu.test(message) ||
    /\b(?:(?:hit|reached|exceeded) (?:your |the )?(?:usage|session|weekly) limit|usage[_ ]limit[_ ](?:reached|exceeded))\b/iu.test(message) ||
    /已达到\s*(?:\d+\s*小时的使用|Token\s*Plan\s*用量)上限/iu.test(message) ||
    /\b(?:out of credits|credit balance is too low)\b|(?:配额|额度|余额)(?:已)?(?:不足|耗尽|用完|用尽|超限)/iu.test(message);
}

export const runtimeAdvice = {
  quota: '模型额度不足，请等待额度恢复后重试。',
  rate_limit: '模型服务限流（429），请等待服务端指定的重试时间后再试。',
  auth: '模型客户端认证失败，请在配置的主机上检查登录状态和凭据。',
  model: '模型或参数被拒绝，请核对客户端版本、模型访问权限与 effort。对本单的对应角色使用 role set --effort default，保存 effort: null 并交由客户端决定。',
  permissions: '无头模式无法授权工具，请检查客户端是否支持只读访问。请保留沙箱和 QA 权限限制。',
};
export type RuntimeFailure = keyof typeof runtimeAdvice;

export function withoutRuntimeWarnings(message: string): string {
  return message.split(/\r?\n/u).filter(line =>
    !/^\s*\[claude-code:unrecognized_model\]/u.test(line) &&
    !/^\s*Warning:\s*-c\/--config for model_reasoning_effort is deprecated\./iu.test(line)).join('\n');
}

// Only inspect diagnostics from a failed request. Never infer exhaustion from HTTP 429 alone.
export function runtimeFailure(message: string): RuntimeFailure | undefined {
  message = withoutRuntimeWarnings(message);
  if (quotaExceeded(message)) return 'quota';
  if (/\b(?:headless mode cannot prompt|auto-denied|permission denied|permission_denied)\b|无头模式.*拒绝/iu.test(message)) return 'permissions';
  if (/\b(?:401|unauthorized|not (?:logged|signed) in|authentication[_ ](?:failed|error|required)|invalid[_ ]api[_ ]key|login required)\b|未登录|认证失败/iu.test(message)) return 'auth';
  if (/\b(?:429|too many requests|rate[_ -]?limit(?:ed|ing|[_ ](?:error|exceeded))?)\b|请求过于频繁|限流/iu.test(message)) return 'rate_limit';
  if (/(?:model|effort|模型|推理强度)/iu.test(message) &&
      /invalid|unsupported|not (?:supported|found|available)|does not (?:exist|support)|unknown|unexpected|unrecognized|model_not_found|不支持|无效|不可用/iu.test(message)) return 'model';
}
