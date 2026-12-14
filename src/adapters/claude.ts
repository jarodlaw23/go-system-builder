import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { nativeWriteAllowed, retainSession, runNative } from './native.js';

async function claudeProviderEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  // --restricted ignores ~/.claude/settings.json; forward only provider env keys without enabling hooks.
  const path = join(process.env.HOME || homedir(), '.claude', 'settings.json');
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const parsed = JSON.parse(await file.readFile('utf8')) as { env?: Record<string, unknown> };
      if (!parsed?.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) return undefined;
      const forwarded: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.env)) {
        if (/^(?:ANTHROPIC_|CLAUDE_CODE_)/.test(key) && typeof value === 'string' && process.env[key] === undefined) {
          forwarded[key] = value;
        }
      }
      return Object.keys(forwarded).length ? { ...forwarded, ...process.env } : undefined;
    } finally { await file.close(); }
  } catch { return undefined; }
}

export class ClaudeAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    const retain = retainSession(request);
    if (request.runtime.args?.length) throw new Error('Claude uses fixed arguments; use GenericCli for a custom launcher');
    const writable = request.toolProfile.allowed_tools.includes('workspace-write') ? await nativeWriteAllowed(request) : false;
    const tools = writable ? ['Read', 'Edit', 'Write', 'Glob', 'Grep'] : request.toolProfile.allowed_tools;
    const env = await claudeProviderEnv() ?? (request.effort ? { ...process.env } : undefined);
    if (env && request.effort) delete env.CLAUDE_CODE_EFFORT_LEVEL;
    return runNative(request, () => ({
      args: [
        '--print', '--restricted', '--strict-mcp-config', '--no-chrome', ...(retain ? [] : ['--no-session-persistence']),
        '--disable-slash-commands', ...(writable ? ['--permission-mode', 'acceptEdits'] : []),
        ...(request.effort ? ['--effort', request.effort] : []),
        '--tools', tools.join(','), '--model', request.model, '--output-format', 'stream-json', '--verbose'
      ],
      stdin: request.prompt, env, from: 'stdout'
    }));
  }
}
