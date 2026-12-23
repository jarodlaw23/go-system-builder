import { readFile } from 'node:fs/promises';
import { validateContract } from '../contracts/validator.js';
import { LocalTaskBackend, type DesignApproval, type TaskBackend, type TaskSpec } from '../integrations/task-backend.js';
import { routeDesign } from './router.js';
import { taskAcceptanceWarnings } from './recipe-checks.js';

export async function runDesign(
  repo: string, request: { tasks: TaskSpec[]; approval?: DesignApproval },
  backend: TaskBackend = new LocalTaskBackend(repo), options?: { environmentSummary?: string },
) {
  const routes = request.tasks.map(task => {
    validateContract('task', task);
    return { plan_key: task.plan_key, ...routeDesign(task) };
  });
  const paths = [...new Set(routes.flatMap(route => route.references))];
  const referenceContent = Object.fromEntries(await Promise.all(paths.map(async path =>
    [path, await readFile(new URL('../../' + path, import.meta.url), 'utf8')] as const,
  )));
  // The backend owns approval validation and atomic publication.
  const published = request.approval ? await backend.syncPlanByKey(request.approval, request.tasks, options) : [];
  const warnings = request.tasks.flatMap(taskAcceptanceWarnings);
  return { routes, referenceContent, published, ...(warnings.length ? { warnings } : {}) };
}
