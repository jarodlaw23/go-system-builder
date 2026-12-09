import type { RuntimeSpec, ToolProfile } from '../types/index.js';
import type { ProcessResult } from './process-tree.js';

export interface TranscriptEntry {
  type: 'session' | 'assistant' | 'tool' | 'result' | 'stderr' | 'stdout' | 'workflow' | 'truncated';
  text?: string;
  sessionId?: string;
  runtime?: string;
  model?: string;
}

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
  persistSession?: boolean;
  onTranscript?: (entry: TranscriptEntry) => void;
}

export interface AgentResult extends ProcessResult {
  fileOut?: string;
  sessionId?: string;
}

export interface AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult>;
}
