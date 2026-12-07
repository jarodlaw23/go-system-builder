import type { AgentAdapter, AgentRequest, AgentResult } from './interface.js';
import { validateRequest } from './native.js';
import { environmentSecrets, redactText } from './process-tree.js';

export class MockAdapter implements AgentAdapter {
  async run(request: AgentRequest): Promise<AgentResult> {
    validateRequest(request);
    if (!request.mockFileOut) throw new Error('Mock adapter requires caller-supplied File-Out');
    if (redactText(request.mockFileOut, environmentSecrets()) !== request.mockFileOut) {
      throw new Error('Mock File-Out contains unredacted sensitive text');
    }
    const aborted = request.signal?.aborted ?? false;
    if (!aborted) for (const text of request.mockFileOut.split(/\r?\n/)) {
      request.onTranscript?.({ type: 'stdout', text, runtime: 'mock', model: request.model });
    }
    return {
      exitCode: aborted ? null : 0, signal: null, timedOut: false, aborted,
      stdout: '', stderr: '', truncated: false, stdoutTruncated: false,
      fileOut: aborted ? undefined : request.mockFileOut
    };
  }
}
