import type { RuntimeSpec, ToolProfile } from '../types/index.js';
import type { RuntimeFailure } from './options.js';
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
  effort?: string;
  toolProfile: ToolProfile;
  prompt: string;
  cwd: string;
  outputPath: string;
  timeoutMs: number;
  stallTimeoutMs?: number;
  floodLimit?: { maxLines: number; windowMs: number };
  signal?: AbortSignal;
  stage?: 'design' | 'develop' | 'fix' | 'test' | 'review';
  worktreeRoot?: string;
  mockFileOut?: string;
  persistSession?: boolean;
  readOnlyDirs?: readonly string[];
  qaProbe?: boolean;
  onTranscript?: (entry: TranscriptEntry) => void;
}

export interface AgentUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  source: 'codex:turn.completed' | 'claude:result.usage' | 'unavailable';
  observedModel?: string | null;
}

export interface AgentResult extends ProcessResult {
  fileOut?: string;
  quotaExceeded?: boolean;
  usage?: AgentUsage;
  runtimeFailure?: RuntimeFailure;
  sessionId?: string;
}

export interface AgentAdapter {
  run(request: AgentRequest): Promise<AgentResult>;
}
