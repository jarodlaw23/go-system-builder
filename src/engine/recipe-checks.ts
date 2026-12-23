import { safeExecutionId, type ExecutionTarget } from '../executors/interface.js';
import type { TaskSpec } from '../integrations/task-backend.js';

export type DiagnosticCode =
  | 'AW_WRONG_DISPATCHER_HOST'
  | 'AW_UNKNOWN_CHECK_COMMAND'
  | 'AW_INVALID_CHECK_RECIPE'
  | 'AW_LOW_DISK_SPACE'
  | 'AW_DISK_CHECK_UNAVAILABLE'
  | 'AW_TEST_REDLINE'
  | 'AW_INVALID_TEST_FILENAME'
  | 'AW_FORBIDDEN_PATH'
  | 'AW_WRITE_SCOPE';

export function formatDiagnostic(code: DiagnosticCode, message: string, hint?: string): string {
  return hint ? `[${code}] ${message} (${hint})` : `[${code}] ${message}`;
}

export function assertKnownTargetCommand(target: ExecutionTarget, command: unknown,
  context: { message: string; hint?: string }): void {
  if (safeExecutionId(command) && command !== 'preflight' &&
      (target.kind !== 'local' || Object.hasOwn(target.commands, command)) &&
      ((target.kind !== 'gitlab-ci' && target.kind !== 'ssh') ||
        target.known_commands === undefined || target.known_commands.includes(command))) return;
  throw new Error(formatDiagnostic('AW_UNKNOWN_CHECK_COMMAND', context.message, context.hint));
}

export function taskAcceptanceWarnings(task: TaskSpec): string[] {
  return (task.acceptance ?? []).filter(ac => ac.required && ac.command === undefined && ac.evidence === undefined)
    .map(ac => `Task ${task.plan_key} AC ${ac.id} has no check command or evidence reference`);
}

export function validateTaskAcceptanceChecks(task: TaskSpec, qaTarget: ExecutionTarget,
  options?: { strictOptionalPreflight?: boolean }): string[] {
  for (const ac of task.acceptance ?? []) {
    const { command, id } = ac;
    if (command === undefined || (!ac.required && command === 'preflight' && !options?.strictOptionalPreflight)) continue;
    const invalidRemoteId = (qaTarget.kind === 'gitlab-ci' || qaTarget.kind === 'ssh') &&
      (!safeExecutionId(command) || command === 'preflight');
    assertKnownTargetCommand(qaTarget, command, {
      message: `Task ${task.plan_key} AC ${id} references unknown check command "${command}"`,
      hint: invalidRemoteId ? `Task ${task.plan_key} AC ${id} requires a valid remote check ID` : 'use a registered QA check command',
    });
  }
  return taskAcceptanceWarnings(task);
}

interface CheckRecipe {
  selfCheckCommand: string;
  fixedCheckCommands?: string[];
  supplementCommands: string[];
  reverify?: boolean;
}

export function validateRecipeTargetCommands(recipe: CheckRecipe, devTarget: ExecutionTarget, qaTarget: ExecutionTarget,
  options?: { skipSelfCheck?: boolean }): void {
  if (!options?.skipSelfCheck && !recipe.reverify) {
    assertKnownTargetCommand(devTarget, recipe.selfCheckCommand, {
      message: recipe.selfCheckCommand ? `Unknown self-check command "${recipe.selfCheckCommand}"`
        : 'Expected Build ID and self-check command are required',
      hint: 'set selfCheckCommand to a registered development check',
    });
  }
  for (const [field, commands] of Object.entries({
    fixedCheckCommands: recipe.fixedCheckCommands ?? [], supplementCommands: recipe.supplementCommands,
  })) {
    if (!Array.isArray(commands)) {
      throw new Error(formatDiagnostic('AW_INVALID_CHECK_RECIPE', `${field} must be an array`, 'list registered QA checks'));
    }
    for (const command of commands) assertKnownTargetCommand(qaTarget, command, {
      message: `Unknown check command "${command}" in ${field}`, hint: 'use a registered QA check command',
    });
  }
}

export function validateRecipeTaskCoverage(recipe: CheckRecipe, task: TaskSpec, qaTarget: ExecutionTarget): void {
  validateTaskAcceptanceChecks(task, qaTarget);
  const scheduled = new Set([
    ...(recipe.fixedCheckCommands ?? []), ...recipe.supplementCommands, ...Object.keys(qaTarget.build_checks ?? {}),
  ]);
  for (const ac of task.acceptance ?? []) {
    if (ac.required && ac.command !== undefined && !scheduled.has(ac.command)) {
      throw new Error(formatDiagnostic('AW_INVALID_CHECK_RECIPE',
        `Task ${task.plan_key} AC ${ac.id} requires command "${ac.command}" which is not scheduled in the delivery recipe`,
        'add the command to the recipe or target build_checks'));
    }
  }
}
