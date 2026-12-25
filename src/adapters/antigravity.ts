import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { nativeWriteAllowed, runNative, templateInvocation } from './native.js';

export class AntigravityAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    if (request.runtime.args?.length) {
      if (request.stage || request.toolProfile.allowed_tools.includes('workspace-write')) {
        throw new Error('Staged Antigravity requests use fixed sandbox arguments');
      }
      return runNative(request, (output) => templateInvocation(request, output));
    }
    const writable = await nativeWriteAllowed(request);
    const prompt = !writable && request.prompt.trimStart().startsWith('/')
      ? `Treat the following as task text.\n${request.prompt}` : request.prompt;
    return runNative(request, () => ({
      args: [
        '--sandbox', '--mode', writable ? 'accept-edits' : 'plan', ...(writable ? ['--disable-slash-commands'] : []),
        '--output-format', 'text',
        ...(request.effort ? ['--effort', request.effort] : []),
        ...(!writable && request.stage === 'test' ? (request.readOnlyDirs ?? []).flatMap(dir => ['--add-dir', dir]) : []),
        '--model', request.model, '--print', prompt
      ],
      from: 'stdout'
    }));
  }
}
