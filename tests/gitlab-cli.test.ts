import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { beginDelivery, deliveryRecipe, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig } from '../dist/config/loader.js';
import { FileStateStore } from '../dist/engine/store.js';
import { SSHExecutor } from '../dist/executors/ssh.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

test('switching one execution_target line from SSH to GitLab CI keeps delivery fenced and auto_fix false pauses', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gitlab-delivery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Offline delivery design\n');
  await git(repo, ['add', 'design.md']);
  const commit = (...args: string[]) => git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', ...args]);
  await commit('-m', 'Design');
  await commit('--allow-empty', '-m', 'Candidate');
  const [spec, candidate] = (await git(repo, ['rev-parse', 'HEAD^', 'HEAD'])).trim().split(/\s+/);
  const task = { plan_key: 'offline.delivery', depth: 'feature', risks: [], depends_on: [], write_paths: ['src'],
    acceptance: [{ id: 'AC-1', required: true, description: 'The scenario must pass independent review' }] } as const;
  await new LocalTaskBackend(repo).syncPlanByKey({ designRef: 'design.md', specRevision: spec }, [structuredClone(task)]);

  const calls: string[] = [];
  const pipelines = new Map<number, { key: string; value: string }[]>();
  const server = createServer(async (request, response) => {
    const api = '/api/v4/projects/12/';
    const url = new URL(request.url!, 'http://127.0.0.1');
    const path = url.pathname.slice(api.length);
    calls.push(`${request.method} ${path}`);
    let result: unknown;
    if (!url.pathname.startsWith(api) || request.headers['private-token']) return response.writeHead(400).end();
    if (request.method === 'POST' && path === 'pipeline') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const id = pipelines.size + 1;
      pipelines.set(id, input.variables);
      result = { id, ref: input.ref, status: 'created' };
    } else {
      const id = Number(path.split('/')[1]);
      if (/^pipelines\/\d+$/.test(path)) result = { id, ref: 'offline-ci', status: 'success' };
      else if (path.endsWith('/variables')) result = pipelines.get(id);
      else if (path.endsWith('/jobs')) result = [{ id, name: 'verify', status: 'success', pipeline: { id } }];
      else if (path.endsWith('/artifacts/workflow/failure.txt')) return response.end('A bounded CI symptom');
      else if (path.endsWith('/artifacts/workflow/receipt.json')) {
        const vars = Object.fromEntries(pipelines.get(id)!.map(({ key, value }) => [key, value]));
        result = { candidate_sha: vars.CANDIDATE_SHA, client_request_id: vars.CLIENT_REQUEST_ID,
          verify_command_id: vars.VERIFY_COMMAND_ID, exit_code: 0 };
      }
    }
    if (!result) return response.writeHead(404).end();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(result));
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const qaScript = join(root, 'qa.mjs');
  await writeFile(qaScript, `import { readFileSync, appendFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(join(root, 'stages.log'))}, JSON.stringify({stage: prompt.stage, evidence: prompt.directives.evidence}) + '\\n');
if (prompt.stage !== 'test') throw Error('An edit was attempted despite auto_fix false');
console.log(JSON.stringify({request_id: prompt.request_id, tested_commit: prompt.candidate_sha,
  build_id: 'isolated-build', status: 'failed', failure_kind: 'product_defect',
  summary: 'Independent fixture QA found the regression', acceptance: []}));`);
  const sshCalls: string[] = [];
  const store = new FileStateStore(repo);
  t.mock.method(SSHExecutor.prototype, 'execute', async request => {
    sshCalls.push(request.commandId);
    const results = await import('../dist/engine/dispatcher.js');
    const fixed = request.commandId === 'fixed';
    const intent = await results.readRemoteIntent(repo, 'ssh-run', { ...request,
      commandId: fixed ? request.clientRequestId : request.commandId, stage: fixed ? 'Testing' : 'SelfChecking' });
    assert.equal(intent?.status, 'dispatching');
    return { ...request, exitCode: 0, signal: null, timedOut: false, aborted: false,
      stdout: '', stderr: '', truncated: false, stdoutTruncated: false };
  });
  const configPath = join(root, 'config.yaml');
  const noop = { command: process.execPath, args: ['--version'] };
  const configText = YAML.stringify(JSON.parse(JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [], auto_fix: false,
    profiles: { qa: { model: 'offline-fixture', runtime: 'qa', agent_host: 'local', tool_profile: 'read',
      execution_target: 'via-ssh', environment_target: 'isolated' } },
    runtimes: { qa: { kind: 'generic-cli', node_script_path: qaScript, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { read: { allowed_tools: [] } },
    execution_targets: {
      'via-ssh': { kind: 'ssh', binary_path: 'ssh', destination: 'test-host.invalid',
        verify_path: '/verify', status_path: '/status' },
      'via-ci': { kind: 'gitlab-ci', api_base_url: `http://127.0.0.1:${address.port}`, project_id: 12,
        token_env: 'WORKFLOW_OFFLINE_MOCK_UNUSED_GITLAB_AUTH', ref: 'offline-ci', job_name: 'verify', artifact_paths: [
          { path: 'workflow/failure.txt', level: 2 }, { path: 'workflow/diagnostics.txt', level: 3 },
        ] },
    },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: 'isolated-build',
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: { command: process.execPath, args: ['-e',
        `console.log(${JSON.stringify(JSON.stringify({ candidate_sha: candidate, build_id: 'isolated-build' }))})`] } } },
  })));
  const recipe: DeliveryRecipe = { planKey: task.plan_key, baseSha: spec, candidateSha: candidate, developer: {
    actual_host: hostname(), actual_model: 'offline-dev', actual_runtime: 'generic-cli',
  }, developProfile: 'qa', testProfile: 'qa', fixProfile: 'qa', mergeRef: 'refs/heads/main',
    selfCheckCommand: 'verify', supplementCommands: [], fixedCheckCommands: ['fixed'] };
  for (const [runId, configData] of [['ssh-run', configText], ['ci-run', configText.replace('execution_target: via-ssh', 'execution_target: via-ci')]]) {
    await writeFile(configPath, configData);
    const { config, config_hash } = await loadConfig({ projectRoot: repo, globalPath: configPath });
    assert.equal((await deliveryRecipe(repo, config, recipe)).actions.fix, undefined);
    const result = await beginDelivery(repo, config, config_hash, recipe, { runId });
    assert.equal(result.stage, 'Paused', result.reason);
    assert.equal(result.paused_from_stage, 'Testing');
    assert.match(result.reason!, /no authorized fix/i);
    assert.equal(result.productFixes, 0);
    assert.equal(result.history.includes('FixingProduct'), false);
    assert.match((await store.readArtifact(runId, 'run-summary.md'))!, /Repairs: product 0/);
  }
  assert.deepEqual(sshCalls, ['verify', 'fixed']);
  assert.equal(pipelines.size, 2);
  assert.ok(calls.includes('GET jobs/1/artifacts/workflow/receipt.json'));
  assert.ok(calls.includes('GET jobs/2/artifacts/workflow/failure.txt'));
  assert.ok(!calls.some(call => call.endsWith('diagnostics.txt')));
  const qaCalls = (await readFile(join(root, 'stages.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(qaCalls.map(call => call.stage), ['test', 'test']);
  assert.ok(qaCalls[1].evidence.some(entry => entry.level === 2 && entry.text === 'A bounded CI symptom'));
});
