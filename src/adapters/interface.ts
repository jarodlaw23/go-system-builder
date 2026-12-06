import type { RuntimeSpec, ToolProfile } from '../types/index.js';
import type { ProcessResult } from './process-tree.js';

export interface AgentRequest {
  runtime: RuntimeSpec;
  model: string;
  toolProfile: ToolProfile;
  prompt: string;
  cwd: string;
  outputPath: string;
  timeoutMs: number;
  signal?: AbortSignal;
  stage?: 'design' | 'develop' | 'fix' | 'test' | 'review';
  worktreeRoot?: string;
  mockFileOut?: string;
}

export interface AgentResult extends ProcessResult {
  fileOut?: string;
}

export interface AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult>;
}
