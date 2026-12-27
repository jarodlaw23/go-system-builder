import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, readData } from '../config/loader.js';
import { validateContract } from '../contracts/validator.js';
import { quickDecision, sensitiveFields } from '../engine/quick-fix.js';
import { assertKnownTargetCommand } from '../engine/recipe-checks.js';
import type { TaskSpec } from '../integrations/task-backend.js';
import { deriveDeliveryRecipe } from './workflows.js';

// Preview an unapproved draft. It must never publish a plan, trim an AC or reserve a run.
export async function triageCli(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: {
    request: { type: 'string' }, project: { type: 'string' }, global: { type: 'string' },
  } });
  const projectRoot = await realpath(resolve(values.project ?? '.'));
  const request = await readData(values.request ?? resolve(projectRoot, '.workflow/design.json')) as { tasks?: TaskSpec[] };
  if (!Array.isArray(request?.tasks) || !request.tasks.length) throw new Error('Expected a non-empty design tasks array');
  const tasks = [];
  for (const task of request.tasks) {
    validateContract('task', task);
    const { config } = await loadConfig({ projectRoot, globalPath: values.global, planKey: task.plan_key });
    const policy = config.delivery_policy;
    const fix = policy?.quick_fix;
    const selection = quickDecision(task, fix);
    const recipe = deriveDeliveryRecipe(config, task.plan_key, { task });
    const qa = config.execution_targets[config.profiles[recipe.testProfile]!.execution_target]!;
    const builds = Object.entries(qa.build_checks ?? {}).filter(([, paths]) =>
      paths.some(p => task.write_paths.some(w => p.endsWith('/') ? w.startsWith(p) : p === w))).map(([id]) => id);
    const escalation = fix?.enabled ? fix.standard_checks ?? [] : [];
    for (const id of escalation) assertKnownTargetCommand(qa, id, { message: 'Unregistered policy check: ' + id });
    if (task.hotfix && (task.hotfix.production_branch !== policy?.hotfix?.production_branch ||
        task.depends_on.length || task.task_mode === 'test_only' || !['quick_change','bug_fix'].includes(task.depth))) {
      throw new Error('Hotfix must match the registered project and have no dependencies');
    }
    const checks = [...new Set([...builds, ...recipe.fixedCheckCommands ?? []])];
    const preview = fix?.enabled ? selection : quickDecision(task, { enabled: true });
    tasks.push({ plan_key: task.plan_key, ...selection, review: {
      mode_if_enabled: preview.mode, reasons: preview.reasons, sensitive_fields: sensitiveFields(task),
      write_path_count: task.write_paths.length, fixed_check_count: checks.length,
      approved_checks_remain_required: true,
    }, lane: task.hotfix ? 'hotfix' : 'normal',
      base: task.hotfix?.deployed_sha ?? config.gitlab?.base_branch ?? 'HEAD',
      target: task.hotfix?.production_branch ?? config.gitlab?.target_branch,
      self_check: recipe.selfCheckCommand, checks,
      escalation_checks: escalation, independent_qa: true, deployment_verified: false });
  }
  console.log(JSON.stringify({ preview: true, tasks }, null, 2));
  return 0;
}
