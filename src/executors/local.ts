import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, win32 } from 'node:path';
import { assertCommandAllowed } from '../engine/policy.js';
import { runProcess } from '../adapters/process-tree.js';
import {
  executionIdentity,
  type ExecutionAdapter,
  type ExecutionRequest,
  type ExecutionResult,
  type LocalTarget,
  type ProcessRunner,
} from './interface.js';

function assertContained(root: string, candidate: string): void {
  const path = relative(root, candidate);
  if (isAbsolute(path) || path.split(/[/\\]/)[0] === '..') {
    throw new Error('Local execution path escapes the project directory');
  }
}

export class LocalExecutor implements ExecutionAdapter {
  constructor(
    private readonly target: LocalTarget,
    private readonly runner: ProcessRunner = runProcess,
  ) {}

  async execute(request: ExecutionRequest): Promise<ExecutionResult> {
    const identity = executionIdentity(request);
    const commands = this.target.commands;
    const id = request.commandId;
    const command = id && Object.hasOwn(commands, id) ? commands[id] : undefined;
    if (!command) {
      throw new Error('Local execution command is not allowlisted');
    }
    const root = await realpath(request.projectRoot);
    if (command.cwd && (isAbsolute(command.cwd) || win32.isAbsolute(command.cwd))) {
      throw new Error('Local command cwd must be project-relative');
    }
    const cwd = await realpath(resolve(root, command.cwd ?? '.'));
    assertContained(root, cwd);
    let binary = command.binary_path;
    if (!isAbsolute(binary) && /[/\\]/.test(binary)) {
      binary = await realpath(resolve(root, binary));
      assertContained(root, binary);
    }
    assertCommandAllowed(binary, command.args);
    return {
      ...await this.runner({
        binary,
        args: command.args,
        cwd,
        timeoutMs: request.timeoutMs,
        signal: request.signal,
      }),
      ...identity,
    };
  }
}
