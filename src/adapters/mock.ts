import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { environmentSecrets, redactText } from './process-tree.js';

export class MockAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    if (!request.mockFileOut) throw new Error('Mock adapter requires caller-supplied File-Out');
    if (redactText(request.mockFileOut, environmentSecrets()) !== request.mockFileOut) {
      throw new Error('Mock File-Out contains unredacted sensitive text');
    }
    const aborted = request.signal?.aborted ?? false;
    return {
      exitCode: aborted ? null : 0, signal: null, timedOut: false, aborted,
      stdout: '', stderr: '', truncated: false, stdoutTruncated: false,
      fileOut: aborted ? undefined : request.mockFileOut
    };
  }
}
