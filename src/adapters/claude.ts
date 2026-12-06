import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { runNative } from './native.js';

export class ClaudeAdapter implements AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult> {
    if (request.runtime.args?.length) throw new Error('Claude uses fixed arguments; use GenericCli for a custom launcher');
    return runNative(request, () => ({
      args: [
        '--print', '--restricted', '--strict-mcp-config', '--no-chrome', '--no-session-persistence',
        '--disable-slash-commands', '--tools', request.toolProfile.allowed_tools.join(','),
        '--model', request.model, '--output-format', 'text'
      ],
      stdin: request.prompt, from: 'stdout'
    }));
  }
}
