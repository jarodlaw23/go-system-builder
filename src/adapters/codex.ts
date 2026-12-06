import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { runNative } from './native.js';

export class CodexAdapter implements AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult> {
    if (request.runtime.args?.length) throw new Error('Codex uses fixed arguments; use GenericCli for a custom launcher');
    if (request.toolProfile.allowed_tools.length) {
      throw new Error('The built-in Codex adapter only supports the non-interactive, read-only smoke profile');
    }
    return runNative(request, (output) => ({
      args: [
        'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
        '--sandbox', 'read-only', '--config', 'approval_policy="never"',
        '--disable', 'shell_tool', '--disable', 'unified_exec',
        '--color', 'never', '--model', request.model, '--output-last-message', output, '-'
      ],
      stdin: request.prompt, from: 'file'
    }));
  }
}
