import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { runNative, templateInvocation } from './native.js';

export class GenericCliAdapter implements AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult> {
    return runNative(request, (output) => templateInvocation(request, output));
  }
}
