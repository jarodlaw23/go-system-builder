import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runProcess } from '../dist/adapters/process-tree.js';
import { readData } from '../dist/config/loader.js';
import { validateContract } from '../dist/contracts/validator.js';

const cli = resolve('dist/cli/index.js');
const demo = resolve('examples/demo-receipt-app');
const syntheticTask = {
  plan_key: 'demo.receipt.cli-smoke', depth: 'feature', risks: [], depends_on: [], write_paths: [],
  description: 'For a synthetic invoice of 100 cents, describe how two simultaneous receipts of 60 cents should be handled. No actual checks were executed.',
};

async function isolatedDemo(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-workflow-demo-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const cwd = join(temporary, 'demo-receipt-app');
  await cp(demo, cwd, { recursive: true });
  const git = async (...args: string[]) => {
    const run = await runProcess({ binary: 'git', args, cwd, timeoutMs: 10_000 });
    assert.equal(run.exitCode, 0, run.stderr);
    return run.stdout.trim();
  };
  await git('init', '--quiet');
  await git('add', '.');
  await git('-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Synthetic Demo', '-c', 'user.email=demo@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture baseline');
  const sha = await git('rev-parse', 'HEAD');
  const taskPath = join(temporary, 'task.json');
  await writeFile(taskPath, JSON.stringify(syntheticTask));
  const globalPath = join(temporary, 'global.json');
  await writeFile(globalPath, JSON.stringify({
    ...await readData('config/agents.example.yaml') as object,
    ...await readData('config/project.example.yaml') as object,
  }));
  const overridePath = join(temporary, 'override.yaml');
  return { cwd, temporary, sha, taskPath, globalPath, overridePath };
}

async function smokeRun(
  project: Awaited<ReturnType<typeof isolatedDemo>>,
  runtime: string, model: string, requestId: string, extraArgs: string[] = []
) {
  const result = await runProcess({
    binary: process.execPath,
    args: [cli, 'run', '--project', project.cwd, '--global', project.globalPath, '--override', project.overridePath,
      '--task', project.taskPath, '--commit', project.sha, '--request-id', requestId,
      '--timeout-ms', '35000', ...extraArgs],
    cwd: project.cwd, timeoutMs: 45_000,
  });
  assert.equal(result.exitCode, 0, `CLI run exit ${result.exitCode}, timeout=${result.timedOut}: ${result.stderr}`);
  const { file_out } = JSON.parse(result.stdout) as { file_out: string };
  const output = JSON.parse(await readFile(file_out, 'utf8'));
  validateContract('result', output);
  assert.equal(output.request_id, requestId);
  assert.equal(output.tested_commit, project.sha);
  assert.equal(output.actual_runtime, runtime);
  assert.equal(output.actual_model, model);
  assert.equal(output.actual_host, hostname());
  assert.equal(output.status, 'inconclusive');
  assert.deepEqual(output.acceptance, []);
}

test('single run persists a validated mock File-Out and supports changing the model through YAML', async t => {
  const project = await isolatedDemo(t);
  const fixture = join(project.temporary, 'reply.json');
  for (const model of ['synthetic-model-one', 'synthetic-model-two']) {
    await writeFile(project.overridePath, `profiles: { demo: { model: ${model} } }\n`);
    await writeFile(fixture, JSON.stringify({
      request_id: model, tested_commit: project.sha, actual_runtime: 'mock', actual_model: model,
      actual_host: hostname(), status: 'inconclusive', failure_kind: 'insufficient_evidence', acceptance: [],
    }));
    await smokeRun(project, 'mock', model, model, ['--fixture', fixture]);
  }
});

test('Codex and Claude File-Out on the synthetic receipt project', { skip: process.env.RUN_REAL_CLI_TESTS !== '1' }, async t => {
  const project = await isolatedDemo(t);
  for (const [runtime, envName] of [['codex', 'REAL_CODEX_MODEL'], ['claude', 'REAL_CLAUDE_MODEL']] as const) {
    await t.test(runtime, async () => {
      const model = process.env[envName];
      assert(model, `Set ${envName} to an available model ID before opting into native inference`);
      await writeFile(project.overridePath,
        `profiles:\n  demo:\n    runtime: ${runtime}\n    model: ${JSON.stringify(model)}\n`);
      await smokeRun(project, runtime, model, `native-${runtime}`);
    });
  }
});
