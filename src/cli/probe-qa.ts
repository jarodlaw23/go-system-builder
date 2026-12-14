import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAgentAdapter } from '../adapters/index.js';
import { configDirectoryError, resolveConfigDirectory, runtimeAdvice } from '../adapters/options.js';
import { assertAgentHost, type AgentConfig } from '../config/loader.js';
import { parseJsonOutput } from '../integrations/orca.js';

// Exercise the same native QA restrictions as delivery. No project files or acceptance evidence.
export async function probeQa(config: AgentConfig, root: string,
  profileName = config.profiles.qa ? 'qa' : config.default_profile, signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const fail = (detail: string) => ({ ok: false, detail });
  const qa = Object.hasOwn(config.profiles, profileName) ? config.profiles[profileName] : undefined;
  if (!qa) return fail('请先配置 qa 角色。');
  const toolProfile = config.tool_profiles[qa.tool_profile]!;
  if (qa.persist_session || toolProfile.allowed_tools.some(tool => !['Read', 'Glob', 'Grep'].includes(tool))) {
    return fail('QA 探测仅允许只读工具和新会话，未发起请求。');
  }
  assertAgentHost(config.agent_hosts[qa.agent_host]!);
  const runtime = { ...config.runtimes[qa.runtime]! };
  if (!['codex', 'claude', 'agy'].includes(runtime.kind) || runtime.args?.length) {
    return fail('当前通道未经验证。仅支持使用固定参数的 Codex、Claude 或 agy 只读客户端。');
  }
  if (runtime.node_script_path) runtime.node_script_path = resolve(root, runtime.node_script_path);
  if (configDirectoryError(runtime)) return fail('QA 通道的配置目录无效，未发起请求。');
  if (runtime.config_dir !== undefined) runtime.config_dir = resolveConfigDirectory(runtime.config_dir, root);
  for (const key of ['binary_path', 'node_binary_path'] as const) {
    const path = runtime[key];
    if (path && /[\\/]/.test(path)) runtime[key] = resolve(root, path);
  }
  const cwd = await mkdtemp(join(tmpdir(), 'agent-workflow-qa-'));
  try {
    const value = randomUUID(), path = join(cwd, 'probe.txt');
    await writeFile(path, value, { flag: 'wx', mode: 0o400 });
    const read = toolProfile.allowed_tools.includes('Read');
    const input = read ? 'Read only ./probe.txt.' : `Use the supplied file contents: ${value}. Do not use tools.`;
    const result = await createAgentAdapter(runtime.kind).run({
      stage: 'test', qaProbe: true, signal, runtime, model: qa.model, effort: qa.effort,
      toolProfile, persistSession: qa.persist_session,
      prompt: input + ' Do not modify files. Return just one JSON object {"value":"<exact file contents>"}.',
      cwd, outputPath: join(cwd, 'reply.json'), timeoutMs: Math.min(config.stage_timeout_ms ?? 60_000, 60_000),
    });
    if (result.runtimeFailure) return fail(runtimeAdvice[result.runtimeFailure]);
    if (result.timedOut) return fail('请求超时，请检查客户端连接。');
    const stat = await lstat(path).catch(() => undefined);
    if (!stat?.isFile() || stat.size !== value.length || (await readdir(cwd)).length !== 1 || await readFile(path, 'utf8') !== value) {
      return fail('临时工作区发生变化，请检查只读配置。');
    }
    const reply = parseJsonOutput(result.fileOut ?? '');
    const body = reply.ok && reply.value && typeof reply.value === 'object' ? reply.value as Record<string, unknown> : undefined;
    if (result.exitCode !== 0 || !body || Object.keys(body).length !== 1 || body.value !== value) {
      return fail('未收到匹配合成文件的 JSON 回复，请检查客户端只读工具和输出格式。');
    }
    return { ok: true, detail: read ? '已读取合成文件并返回匹配的 JSON' : '已验证内联合成输入的 JSON 回复，未验证读文件' };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
