import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { nativeWriteAllowed, retainSession, runNative } from './native.js';
import { resolveConfigDirectory } from './options.js';

export class CodexAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    const retain = retainSession(request);
    if (request.runtime.args?.length) throw new Error('Codex uses fixed arguments; use GenericCli for a custom launcher');
    const writable = await nativeWriteAllowed(request);
    return runNative(request, (output) => ({
      args: [
        'exec', '--ignore-user-config', ...(retain ? [] : ['--ephemeral']), '--skip-git-repo-check', '--json',
        '--sandbox', writable ? 'workspace-write' : 'read-only', '--config', 'approval_policy="never"',
        ...(writable ? [
          '--config', 'sandbox_workspace_write.network_access=false',
          '--config', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
          '--config', 'sandbox_workspace_write.exclude_slash_tmp=true',
        ] : request.toolProfile.allowed_tools.some(tool => ['Read', 'Glob', 'Grep'].includes(tool))
          ? ['--web-search', 'disabled', '--no-subagents']
          : ['--disable', 'shell_tool', '--disable', 'unified_exec']),
        ...(request.effort ? ['--config', `model_reasoning_effort="${request.effort}"`] : []),
        '--color', 'never', '--model', request.model, '--output-last-message', output, '-'
      ],
      stdin: request.prompt, from: 'file',
      env: request.runtime.config_dir === undefined ? undefined : {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'CODEX_HOME')),
        CODEX_HOME: resolveConfigDirectory(request.runtime.config_dir, request.cwd),
      },
    }));
  }
}
