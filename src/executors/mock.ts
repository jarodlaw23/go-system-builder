import {
  executionIdentity,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
} from './interface.js';

export class MockExecutionAdapter implements ExecutionAdapter {
  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    return {
      ...executionIdentity(request),
      exitCode: request.signal?.aborted ? null : 0,
      signal: null,
      timedOut: false,
      aborted: request.signal?.aborted ?? false,
      stdout: '',
      stderr: '',
      truncated: false,
      stdoutTruncated: false,
    };
  }
}
