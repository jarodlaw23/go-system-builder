import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { runNative, templateInvocation } from './native.js';

export class ZCodeAdapter implements AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult> {
    // The executable or Node entry point and non-interactive syntax come from local ZCode configuration.
    return runNative(request, (output) => templateInvocation(request, output));
  }
}
