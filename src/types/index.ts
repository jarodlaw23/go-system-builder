export type RuntimeKind = 'mock' | 'codex' | 'agy' | 'zcode' | 'claude' | 'generic-cli';

export interface RuntimeSpec {
  kind: RuntimeKind;
  config_dir?: string;
  binary_path?: string;
  node_script_path?: string;
  node_binary_path?: string;
  args?: string[];
  probe_args?: string[];
}

export interface ToolProfile {
  allowed_tools: string[];
}

export interface Profile {
  model: string;
  effort?: string;
  runtime: string;
  agent_host: string;
  tool_profile: string;
  execution_target: string;
  environment_target: string;
  persist_session?: boolean;
}

export interface AgentHost {
  kind: 'local' | 'remote-approved';
  host?: string;
}

export interface EnvironmentTarget {
  kind: 'isolated_test' | 'staging' | 'production';
  expected_build_id: string;
  prepare: ProjectCommand;
  verify_identity: ProjectCommand;
  reset_data: ProjectCommand;
  teardown: ProjectCommand;
}

export interface ProjectCommand {
  command: string;
  args: string[];
}

export interface WorkflowTask {
  plan_key: string;
  acceptance?: { id: string; description: string; required: boolean; command?: string; evidence?: string }[];
}

export interface FileOutResult {
  request_id: string;
  tested_commit: string;
  actual_runtime: string;
  actual_model: string;
  actual_host: string;
  status: string;
  summary?: string;
}
