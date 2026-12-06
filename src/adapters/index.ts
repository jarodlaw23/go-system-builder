import type { RuntimeSpec } from '../types/index.js';
import { AntigravityAdapter } from './antigravity.js';
import { ClaudeAdapter } from './claude.js';
import { CodexAdapter } from './codex.js';
import { GenericCliAdapter } from './generic-cli.js';
import type { AgentAdapter } from './interface.js';
import { MockAdapter } from './mock.js';
import { ZCodeAdapter } from './zcode.js';

export { probeRuntime } from './native.js';

export function createAgentAdapter(kind: RuntimeSpec['kind']): AgentAdapter {
  switch (kind) {
    case 'mock': return new MockAdapter();
    case 'codex': return new CodexAdapter();
    case 'agy': return new AntigravityAdapter();
    case 'zcode': return new ZCodeAdapter();
    case 'claude': return new ClaudeAdapter();
    case 'generic-cli': return new GenericCliAdapter();
  }
}
