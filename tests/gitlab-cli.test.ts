import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import YAML from 'yaml';
import { deliveryRecipe, type DeliveryRecipe } from '../dist/cli/workflows.js';
import { loadConfig } from '../dist/config/loader.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

const exec = promisify(execFile);
const cliPath = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));

test('switching one execution_target line from SSH to GitLab CI keeps delivery fenced and auto_fix false pauses', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gitlab-delivery-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const buildId = 'fixture\\build "isolated"';
  const env = { ...process.env, HOME: root, USERPROFILE: root, GIT_ALLOW_PROTOCOL: 'file', WORKFLOW_BUILD_ID: buildId };
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Offline delivery design\n');
  const sharedSource = await readFile(new URL('../templates/ci/remote-verify.sh', import.meta.url), 'utf8');
  const sharedScript = sharedSource.replace("  printf 'Project verification commands are not configured.\\n' >&2\n  return 69", `  case "$command_id" in
    self-check) git diff --check HEAD^ HEAD ;;
    fixed-e2e)
      git diff --quiet HEAD^ HEAD || return 1
      if [[ -n \${VERIFY_ARTIFACT_DIR:-} ]]; then
        printf 'A bounded CI symptom' > "$VERIFY_ARTIFACT_DIR/failure.txt"
      fi ;;
  esac`);
  assert.notEqual(sharedScript, sharedSource, 'fixture registers real commands in the shared template');
  const trustedVerify = join(repo, 'scripts', 'ci', 'remote-verify.sh');
  await mkdir(join(repo, 'scripts', 'ci'), { recursive: true });
  await writeFile(trustedVerify, sharedScript);
  await git(repo, ['add', 'design.md', 'scripts/ci/remote-verify.sh']);
  const commit = (...args: string[]) => git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--quiet', ...args]);
  await commit('-m', 'Design');
  await commit('--allow-empty', '-m', 'Candidate');
  const [spec, candidate] = (await git(repo, ['rev-parse', 'HEAD^', 'HEAD'])).trim().split(/\s+/);
  const task = { plan_key: 'offline.delivery', depth: 'feature', risks: [], depends_on: [], write_paths: ['src'],
    acceptance: [{ id: 'AC-1', required: true, description: 'The scenario must pass independent review' }] } as const;
  await new LocalTaskBackend(repo).syncPlanByKey({ designRef: 'design.md', specRevision: spec }, [structuredClone(task)]);

  const pipelineTemplate = YAML.parse(await readFile(new URL('../templates/ci/gitlab-ci.yml', import.meta.url), 'utf8'));
  const ciScript = join(root, 'ci-job.sh');
  await writeFile(ciScript, pipelineTemplate['workflow-verify'].script[0]);
  const calls: string[] = [];
  const pipelines = new Map<number, { variables: { key: string; value: string }[]; cwd: string }>();
  const errors: string[] = [];
  const server = createServer(async (request, response) => {
    try {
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
        const cwd = join(root, `runner-${id}`);
        await exec('git', ['clone', '--quiet', '--no-hardlinks', repo, cwd], { env });
        const variables = Object.fromEntries(input.variables.map(({ key, value }) => [key, value]));
        await exec('bash', [ciScript], { cwd, env: { ...env, ...variables, CI_COMMIT_SHA: spec } });
        pipelines.set(id, { variables: input.variables, cwd });
        result = { id, ref: input.ref, status: 'created', sha: spec };
      } else if (path === 'repository/branches/offline-ci') {
        result = { name: 'offline-ci', commit: { id: spec } };
      } else {
        const id = Number(path.split('/')[1]);
        if (/^pipelines\/\d+$/.test(path)) result = { id, ref: 'offline-ci', status: 'success', sha: spec };
        else if (path.endsWith('/variables')) result = pipelines.get(id)?.variables;
        else if (path.endsWith('/jobs')) result = [{ id, name: 'verify', status: 'success', pipeline: { id } }];
        else if (/\/artifacts\/workflow\/(?:failure\.txt|receipt\.json)$/.test(path) && pipelines.has(id)) {
          return response.end(await readFile(join(pipelines.get(id)!.cwd, 'workflow', path.split('/').at(-1)!)));
        }
      }
      if (!result) return response.writeHead(404).end();
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(result));
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const qaScript = join(root, 'qa.mjs');
  await writeFile(qaScript, `import { readFileSync, appendFileSync } from 'node:fs';
const prompt = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(join(root, 'stages.log'))}, JSON.stringify({stage: prompt.stage, evidence: prompt.directives.evidence}) + '\\n');
if (prompt.stage !== 'test') throw Error('An edit was attempted despite auto_fix false');
console.log(JSON.stringify({request_id: prompt.request_id, tested_commit: prompt.candidate_sha,
  build_id: ${JSON.stringify(buildId)}, status: 'failed', failure_kind: 'product_defect',
  summary: 'Independent fixture QA found the regression', acceptance: []}));`);
  const store = new FileStateStore(repo);
  const sshLog = join(root, 'ssh-commands.log');
  const ssh = join(root, 'ssh-fixture');
  await writeFile(ssh, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const { appendFileSync, readdirSync, readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const [host, remote, ...argv] = process.argv.slice(process.argv.indexOf('--') + 1);
const [candidateSha, clientRequestId, commandId] = argv;
assert.equal(host, 'test-host.invalid');
assert.equal(remote, '/verify');
assert.equal(argv.length, 3);
const runs = ${JSON.stringify(join(repo, '.agent-runtime', 'runs'))};
const intent = readdirSync(runs).filter(id => id.startsWith('remote-'))
  .map(id => JSON.parse(readFileSync(join(runs, id, 'state.json'), 'utf8')))
  .find(state => state.clientRequestId === clientRequestId);
assert.equal(intent?.status, 'dispatching');
assert.equal(intent.candidateSha, candidateSha);
appendFileSync(${JSON.stringify(sshLog)}, commandId + '\\n');
const result = spawnSync('bash', [${JSON.stringify(trustedVerify)}, ...argv], { stdio: 'inherit' });
process.exit(result.status ?? 255);
`, { mode: 0o700 });
  const configPath = join(root, 'config.yaml');
  const noop = { command: process.execPath, args: ['--version'] };
  const configText = YAML.stringify(JSON.parse(JSON.stringify({
    default_profile: 'qa', dispatcher_host: hostname(), allowed_trigger_users: [], auto_fix: false,
    profiles: { qa: { model: 'offline-fixture', runtime: 'qa', agent_host: 'local', tool_profile: 'read',
      execution_target: 'via-ssh', environment_target: 'isolated' } },
    runtimes: { qa: { kind: 'generic-cli', node_script_path: qaScript, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { read: { allowed_tools: [] } },
    execution_targets: {
      'via-ssh': { kind: 'ssh', binary_path: ssh, destination: 'test-host.invalid',
        verify_path: '/verify', status_path: '/status' },
      'via-ci': { kind: 'gitlab-ci', api_base_url: `http://127.0.0.1:${address.port}`, project_id: 12,
        token_env: 'WORKFLOW_OFFLINE_MOCK_UNUSED_GITLAB_AUTH', ref: 'offline-ci', expected_ref_sha: spec, job_name: 'verify', artifact_paths: [
          { path: 'workflow/failure.txt', level: 2 }, { path: 'workflow/diagnostics.txt', level: 3 },
        ] },
    },
    environment_targets: { isolated: { kind: 'isolated_test', expected_build_id: buildId,
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: { command: process.execPath, args: ['-e',
        `console.log(${JSON.stringify(JSON.stringify({ candidate_sha: candidate, build_id: buildId }))})`] } } },
  })));
  const recipe: DeliveryRecipe = { planKey: task.plan_key, baseSha: spec, candidateSha: candidate, developer: {
    actual_host: hostname(), actual_model: 'offline-dev', actual_runtime: 'generic-cli',
  }, developProfile: 'qa', testProfile: 'qa', fixProfile: 'qa', mergeRef: 'refs/heads/main',
    selfCheckCommand: 'self-check', supplementCommands: [], fixedCheckCommands: ['fixed-e2e'] };
  const requestPath = join(root, 'delivery.json');
  await writeFile(requestPath, JSON.stringify(recipe));
  const ciConfig = configText.replace('execution_target: via-ssh', 'execution_target: via-ci');
  assert.equal(ciConfig.replace('execution_target: via-ci', 'execution_target: via-ssh'), configText);
  for (const configData of [configText, ciConfig]) {
    await writeFile(configPath, configData);
    const { config } = await loadConfig({ projectRoot: repo, globalPath: configPath });
    assert.equal((await deliveryRecipe(repo, config, recipe)).actions.fix, undefined);
    const execution = await exec(process.execPath, [cliPath, 'run', 'delivery', '--project', repo,
      '--global', configPath, '--request', requestPath], { env }).catch(error => error as { code: number; stdout: string; stderr: string });
    assert.equal('code' in execution && execution.code, 1, execution.stderr || JSON.stringify(errors));
    const result = JSON.parse(execution.stdout);
    assert.equal(result.stage, 'Paused', result.reason);
    assert.equal(result.paused_from_stage, 'Testing');
    assert.match(result.reason!, /no authorized fix/i);
    assert.equal(result.productFixes, 0);
    assert.equal(result.history.includes('FixingProduct'), false);
    const snapshot = (await store.readArtifact(result.runId, 'run-summary.md'))!.split('\n').find(row => row.includes('交接快照'))!;
    assert.match(snapshot, /本地 · MR 未绑定.*独立 QA 失败.*首份回执 fixed-client-/);
    if (configData === ciConfig) assert.match(snapshot, /作业 2$/);
    else assert.doesNotMatch(snapshot, /GitLab/);
    if (configData === ciConfig) {
      const seal = JSON.parse((await store.readArtifact(result.runId, 'result-seal.json'))!);
      const [ref] = Object.keys(seal.proofs);
      assert.deepEqual(seal.proofs[ref!], { producer: 'ci_fixed', exitCode: 0, commandId: 'fixed-e2e', jobId: '2' });
      assert.equal(JSON.parse((await store.readArtifact(result.runId, ref!))!).refSha, spec);
    }
    assert.match((await store.readArtifact(result.runId, 'run-summary.md'))!, /Repairs: product 0/);
  }
  const sshCalls = (await readFile(sshLog, 'utf8')).trim().split('\n');
  assert.deepEqual(sshCalls, ['self-check', 'fixed-e2e']);
  assert.equal(pipelines.size, 2);
  const ciReceipts = await Promise.all([...pipelines.values()].map(async ({ cwd }) =>
    JSON.parse(await readFile(join(cwd, 'workflow', 'receipt.json'), 'utf8'))));
  assert.deepEqual(ciReceipts.map(receipt => receipt.verify_command_id), sshCalls);
  assert.ok(ciReceipts.every(receipt => receipt.build_id === buildId));
  assert.ok(calls.includes('GET jobs/1/artifacts/workflow/receipt.json'));
  assert.ok(calls.includes('GET jobs/2/artifacts/workflow/failure.txt'));
  assert.ok(!calls.some(call => call.endsWith('diagnostics.txt')));
  const qaCalls = (await readFile(join(root, 'stages.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(qaCalls.map(call => call.stage), ['test', 'test']);
  assert.ok(qaCalls[1].evidence.some(entry => entry.level === 2 && entry.text === 'A bounded CI symptom'));
});
