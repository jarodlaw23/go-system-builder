import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { nativeWriteAllowed, retainSession, runNative } from './native.js';
import { resolveConfigDirectory } from './options.js';

const providerVariable = /^(?:ANTHROPIC_|CLAUDE_CODE_)/i;

// --restricted ignores settings.json. Read only provider variables and leave hooks disabled.
async function readProviderEnv(path: string, inherited: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  try {
    if (!(await lstat(path)).isFile()) return {};
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await file.stat()).isFile()) return {};
      const parsed = JSON.parse(await file.readFile('utf8')) as { env?: Record<string, unknown> };
      if (!parsed?.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return {};
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(parsed.env)) {
        if (/^(?:ANTHROPIC_|CLAUDE_CODE_)/.test(key) && typeof value === 'string' && inherited[key] === undefined) {
          env[key] = value;
        }
      }
      return env;
    } finally { await file.close(); }
  } catch { return {}; }
}

async function claudeProviderEnv(request: AgentRequest): Promise<NodeJS.ProcessEnv> {
  const configured = request.runtime.config_dir;
  const dir = configured === undefined ? join(process.env.HOME || homedir(), '.claude')
    : resolveConfigDirectory(configured, request.cwd);
  const inherited = configured === undefined ? process.env : Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !providerVariable.test(key) && key.toUpperCase() !== 'CLAUDE_CONFIG_DIR'));
  const env = { ...await readProviderEnv(join(dir, 'settings.json'), inherited), ...inherited };
  if (configured !== undefined) env.CLAUDE_CONFIG_DIR = dir;
  if (request.effort) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'CLAUDE_CODE_EFFORT_LEVEL') delete env[key];
  }
  return env;
}

export class ClaudeAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    const retain = retainSession(request);
    if (request.runtime.args?.length) throw new Error('Claude uses fixed arguments; use GenericCli for a custom launcher');
    const writable = request.toolProfile.allowed_tools.includes('workspace-write') ? await nativeWriteAllowed(request) : false;
    const tools = writable ? ['Read', 'Edit', 'Write', 'Glob', 'Grep'] : request.toolProfile.allowed_tools;
    return runNative(request, async () => ({
      args: [
        '--print', '--restricted', '--strict-mcp-config', '--no-chrome', ...(retain ? [] : ['--no-session-persistence']),
        '--disable-slash-commands', ...(writable ? ['--permission-mode', 'acceptEdits'] : []),
        ...(request.effort ? ['--effort', request.effort] : []),
        ...(!writable && request.stage === 'test' ? (request.readOnlyDirs ?? []).flatMap(dir => ['--add-dir', dir]) : []),
        '--tools', tools.join(','), '--model', request.model, '--output-format', 'stream-json', '--verbose'
      ],
      stdin: request.prompt, env: await claudeProviderEnv(request), from: 'stdout'
    }));
  }
}
