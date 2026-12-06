import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { runNative, templateInvocation } from './native.js';

export class AntigravityAdapter implements AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult> {
    if (request.runtime.args?.length) return runNative(request, (output) => templateInvocation(request, output));
    if (request.toolProfile.allowed_tools.length) {
      throw new Error('The default Antigravity launcher has no per-tool flags; configure an explicit Tool Profile mapping');
    }
    return runNative(request, () => ({
      args: [
        '--sandbox', '--mode', 'plan', '--disable-slash-commands', '--output-format', 'text',
        '--model', request.model, '--print', request.prompt
      ],
      from: 'stdout'
    }));
  }
}
