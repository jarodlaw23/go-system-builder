import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readRemoteIntent, runRemoteIntent, type RemoteIntentObservation } from '../dist/engine/dispatcher.js';
import { remoteCheck } from '../dist/cli/workflows.js';
import { GitLabCIExecutor, screenshotLink } from '../dist/executors/gitlab-ci.js';
import type { ExecutionRequest, GitLabCiTarget, RemoteStatus } from '../src/executors/interface.ts';

const sha = 'a'.repeat(40);
const ref = 'workflow/verify';
const refSha = 'b'.repeat(40);
const secret = 'glpat-this_is_a_mock_secret_only';
const tokenEnv = 'WORKFLOW_CI_MOCK_UNUSED_CREDENTIAL';
const defaultArtifacts = [
  { path: 'workflow/receipt.json', level: 1 },
  { path: 'workflow/failure.txt', level: 2 },
  { path: 'workflow/junit.xml', level: 3 },
  { path: 'workflow/oversized.bin', level: 3 },
  { path: 'workflow/binary.bin', level: 3 },
] as const;

async function setup(t: TestContext, projectId: string | number = 'group%2Fproject') {
  const prefix = '/api/v4/projects/' + projectId + '/';
  assert.equal(process.env[tokenEnv], undefined);
  const projectRoot = await mkdtemp(join(tmpdir(), 'workflow-gitlab-ci-'));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const state = {
    preflights: 0, branchSha: refSha, pipelineSha: refSha as string | undefined, listingSha: refSha,
    jobSha: refSha, jobStatus: '', marker: '', project: 'group/project',
    triggered: 0, status: 'running', exitCode: 0, responseSha: sha, discoveryError: false, hidden: false,
    buildId: undefined as string | undefined, commandId: 'verify',
    cancellations: [] as string[], variables: [] as { key: string; value: string }[], read: [] as string[],
  };
  const errors: unknown[] = [];
  const json = (res: ServerResponse, body: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(body));
  const pipeline = () => ({ id: 41, ref, status: state.status, sha: state.pipelineSha });
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://127.0.0.1');
      assert.equal(req.headers['private-token'], undefined);
      if (projectId === 7 && url.pathname === '/api/v4/projects/7') return json(res, { id: 7, path_with_namespace: state.project });
      assert.ok(url.pathname.startsWith(prefix), url.pathname);
      const path = url.pathname.slice(prefix.length);
      if (path === 'repository/branches/' + encodeURIComponent(ref)) {
        state.preflights++;
        return json(res, { name: ref, commit: { id: state.branchSha } });
      }
      if (req.method === 'POST' && path === 'pipeline') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        assert.equal(body.ref, ref);
        assert.deepEqual(body.variables.map((item: { key: string }) => item.key),
          ['CANDIDATE_SHA', 'CLIENT_REQUEST_ID', 'VERIFY_COMMAND_ID']);
        assert.equal(body.variables[0].value, sha);
        assert.equal(body.variables[2].value, 'verify');
        state.triggered++;
        state.variables = body.variables;
        return json(res, pipeline());
      }
      if (req.method === 'POST' && /^(?:pipelines\/41|jobs\/57)\/cancel$/.test(path)) {
        state.cancellations.push(path);
        return json(res, { id: 41, status: 'canceled' });
      }
      if (path === 'pipelines') {
        assert.equal(url.searchParams.get('ref'), ref);
        assert.equal(url.searchParams.get('source'), 'api');
        if (state.discoveryError) return res.writeHead(503).end(secret);
        return json(res, state.triggered && !state.hidden ? [{ ...pipeline(), sha: state.listingSha }] : []);
      }
      if (path === 'pipelines/41' && !state.hidden) return json(res, pipeline());
      if (path === 'pipelines/41/variables') return json(res, state.variables);
      if (path === 'pipelines/41/jobs') {
        return json(res, [
          { id: 57, name: 'workflow-verify', status: state.jobStatus || state.status, pipeline: { id: 41, sha: state.jobSha } },
          { id: 58, name: 'unrelated', status: 'success', pipeline: { id: 41 } },
        ]);
      }
      if (path.startsWith('jobs/57/artifacts/')) {
        const artifact = path.slice('jobs/57/artifacts/'.length);
        state.read.push(artifact);
        if (artifact === 'workflow/screenshots.txt' && state.marker) return res.end(state.marker);
        if (artifact === 'workflow/receipt.json') return json(res, {
          candidate_sha: state.responseSha, client_request_id: state.variables[1]?.value,
          verify_command_id: state.commandId, build_id: state.buildId, exit_code: state.exitCode,
        });
        if (artifact === 'workflow/failure.txt') return res.end('Failure details ' + secret);
        if (artifact === 'workflow/junit.xml') return res.end('<testsuite tests="1"/>');
        if (artifact === 'workflow/binary.bin') return res.end(Buffer.from([0, 0xff, 0]));
        if (artifact === 'workflow/oversized.bin') {
          res.write(Buffer.alloc(35_000, 'A'));
          return res.end(Buffer.alloc(35_000, 'B'));
        }
      }
      return res.writeHead(404).end();
    } catch (error) {
      errors.push(error);
      res.writeHead(500).end('Invalid Mock request');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(errors, []);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const target: GitLabCiTarget = {
    kind: 'gitlab-ci', api_base_url: 'http://127.0.0.1:' + address.port, project_id: projectId,
    token_env: tokenEnv, ref, job_name: 'workflow-verify', artifact_paths: [...defaultArtifacts],
  };
  const request: ExecutionRequest = {
    projectRoot, candidateSha: sha, clientRequestId: 'request-41', commandId: 'verify', timeoutMs: 10_000,
  };
  return { state, target, request, executor: new GitLabCIExecutor(target) };
}

test('GitLab CI triggers a controlled pipeline, checks exact job receipt, and cancels by pipeline or job', async t => {
  const { executor, request, state } = await setup(t);
  const identity = { candidateSha: sha, clientRequestId: request.clientRequestId };
  assert.equal((await executor.query(request)).state, 'not_found');
  state.discoveryError = true;
  const uncertain = await executor.execute(request);
  assert.equal(uncertain.transportUncertain, true);
  assert.doesNotMatch(JSON.stringify(uncertain), new RegExp(secret));
  assert.equal(state.triggered, 0);
  state.discoveryError = false;
  assert.deepEqual(await executor.start(request), { ...identity, state: 'running', pipelineId: '41' });
  assert.deepEqual(await executor.query(request, '41'), { ...identity, state: 'running', pipelineId: '41', jobId: '57' });
  state.status = 'failed';
  state.exitCode = 7;
  state.responseSha = 'f'.repeat(40);
  assert.equal((await executor.query(request, '41')).state, 'unknown');
  state.responseSha = sha;
  assert.deepEqual(await executor.query(request, '41'), {
    ...identity, state: 'completed', pipelineId: '41', jobId: '57', exitCode: 7,
  });
  assert.equal((await executor.execute(request)).exitCode, 7);
  assert.equal(state.triggered, 1);
  assert.equal(await executor.cancel(request, '41', '58'), false);
  assert.equal(await executor.cancel(request, '41', '57'), true);
  assert.equal(await executor.cancel(request, '41'), true);
  assert.deepEqual(state.cancellations, ['jobs/57/cancel', 'pipelines/41/cancel']);
  assert.equal(await executor.cancel({ ...request, commandId: 'other-command' }, '41'), false);
  state.hidden = true;
  assert.equal((await executor.query(request, '41')).state, 'unknown');
  state.hidden = false;
  state.triggered = 0;
  state.status = 'success';
  state.exitCode = 0;
  const direct = await executor.execute({ ...request, clientRequestId: 'other-request' });
  assert.equal(direct.exitCode, 0);
  assert.equal(direct.jobId, '57');
  assert.equal(state.preflights, 0);
  assert.equal(state.triggered, 1);
});

test('GitLab CI returns the optional Build ID only for the matching command receipt', async t => {
  const { executor, request, state } = await setup(t);
  await executor.start(request);
  state.status = 'success';
  state.buildId = 'fixture-build';
  assert.equal((await executor.execute(request)).buildId, 'fixture-build');
  state.commandId = 'other-command';
  assert.equal((await executor.query(request, '41')).state, 'unknown');
});

test('GitLab CI reuses the pipeline after a process exits between POST and recording its ID', async t => {
  const { target, request, executor, state } = await setup(t);
  const intent = { ...request, commandId: 'verify', stage: 'Testing' as const, resumePaused: true };
  const runId = 'gitlab-crash';
  const program = [
    'import { runRemoteIntent } from ' + JSON.stringify(new URL('../dist/engine/dispatcher.js', import.meta.url).href),
    'import { GitLabCIExecutor } from ' + JSON.stringify(new URL('../dist/executors/gitlab-ci.js', import.meta.url).href),
    'const [target, request, runId] = JSON.parse(process.argv[1]);',
    'await runRemoteIntent(request.projectRoot, runId, request, { async launch() {',
    '  const result = await new GitLabCIExecutor(target).start(request);',
    '  process.exit(result.state === "running" ? 73 : 74);',
    '}, async query() { throw new Error("not reached"); } });',
  ].join('\n');
  const processExit = spawn(process.execPath, ['--input-type=module', '-e', program, JSON.stringify([target, intent, runId])]);
  const [exitCode] = await once(processExit, 'exit');
  assert.equal(exitCode, 73);
  const interrupted = await readRemoteIntent(request.projectRoot, runId, intent);
  assert.equal(interrupted?.status, 'dispatching');
  assert.equal(interrupted.remoteJobId, null);
  assert.equal(interrupted.clientRequestId, state.variables[1]?.value);
  const observation = (status: RemoteStatus): RemoteIntentObservation =>
    'pipelineId' in status ? { ...status, jobId: status.pipelineId } : status;
  const recover = () => runRemoteIntent(request.projectRoot, runId, intent, {
    launch: async () => assert.fail('Reconciliation must never trigger another pipeline'),
    query: async (_identity, id) => observation(await executor.query(request, id)),
  });
  state.discoveryError = true;
  assert.equal((await recover()).status, 'paused');
  state.discoveryError = false;
  const running = await recover();
  assert.equal(running.status, 'running');
  assert.equal(running.remoteJobId, '41');
  state.status = 'success';
  const completed = await recover();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.attempts, 1);
  assert.equal(state.triggered, 1);
});

test('GitLab CI fetches only allowlisted artifact tiers, redacts text, and refuses traversal or oversized binary data', async t => {
  const { executor, request, state } = await setup(t);
  await executor.start(request);
  const firstTier = await executor.downloadArtifacts('57', request.projectRoot, 1);
  assert.deepEqual(firstTier, [defaultArtifacts[0]]);
  assert.deepEqual(state.read, ['workflow/receipt.json']);
  assert.equal(JSON.parse(await readFile(join(request.projectRoot, 'workflow/receipt.json'), 'utf8')).candidate_sha, sha);
  state.read.length = 0;
  const secondTier = await executor.downloadArtifacts('57', request.projectRoot, 2);
  assert.deepEqual(secondTier, defaultArtifacts.slice(0, 2));
  assert.deepEqual(state.read, defaultArtifacts.slice(0, 2).map(entry => entry.path));
  assert.equal(await readFile(join(request.projectRoot, 'workflow/failure.txt'), 'utf8'), 'Failure details [REDACTED]');
  const thirdTier = await executor.downloadArtifacts('57', request.projectRoot, 3);
  assert.deepEqual(thirdTier, defaultArtifacts.slice(0, 3));
  for (const { path } of defaultArtifacts.slice(3)) {
    await assert.rejects(readFile(join(request.projectRoot, path)), { code: 'ENOENT' });
    assert.ok(state.read.includes(path));
  }
  const attempts = state.read.length;
  await assert.rejects(executor.downloadArtifacts('57', request.projectRoot, 3, [{ path: '../leak.txt', level: 3 }]), /artifact path/);
  await assert.rejects(executor.downloadArtifacts('57', request.projectRoot, 2, [{ path: 'workflow/junit.xml', level: 2 }]), /allowlisted/);
  await assert.rejects(executor.downloadArtifacts('57/../58', request.projectRoot, 3), /GitLab ID/);
  assert.equal(state.read.length, attempts);
  const redirected = await mkdtemp(join(tmpdir(), 'workflow-gitlab-artifacts-'));
  t.after(() => rm(redirected, { recursive: true, force: true }));
  await symlink(join(request.projectRoot, 'workflow'), join(redirected, 'workflow'), 'junction');
  await assert.rejects(executor.downloadArtifacts('57', redirected, 1), /artifact directory/);
});

test('pinned CI checks the branch before sending, the created pipeline and both restore paths', async t => {
  const { request, state, target } = await setup(t);
  for (const expected_ref_sha of ['HEAD', refSha.toUpperCase(), refSha + '\n', 'a'.repeat(39)]) {
    assert.throws(() => new GitLabCIExecutor({ ...target, expected_ref_sha }), /Invalid GitLab CI/);
  }
  const executor = new GitLabCIExecutor({ ...target, expected_ref_sha: refSha });
  assert.equal((await executor.start(request)).state, 'unknown');
  request.expectedBuildId = 'custom-environment';
  state.branchSha = sha;
  assert.equal((await executor.start(request)).state, 'unknown');
  assert.equal(state.triggered, 0);
  state.branchSha = refSha;
  state.pipelineSha = sha;
  assert.equal((await executor.start(request)).state, 'unknown');
  assert.equal(state.triggered, 1);
  assert.equal(await executor.cancel(request, '41'), false);
  for (const observed of [sha, undefined]) {
    state.pipelineSha = observed;
    assert.equal((await executor.query(request, '41')).state, 'unknown');
    assert.equal((await executor.query(request)).state, 'unknown');
  }
  state.pipelineSha = refSha;
  state.listingSha = sha;
  assert.equal((await executor.query(request)).state, 'unknown');
  state.listingSha = refSha;
  state.jobSha = sha;
  assert.equal((await executor.query(request)).state, 'unknown');
  state.jobSha = refSha;
  assert.equal((await executor.query(request)).state, 'running');
  state.status = 'success';
  for (const build of [undefined, '', 'other']) {
    state.buildId = build;
    assert.equal((await executor.query(request, '41')).state, 'unknown');
    assert.equal((await executor.query(request)).state, 'unknown');
  }
  state.buildId = request.expectedBuildId;
  state.jobStatus = 'failed';
  assert.equal((await executor.query(request)).state, 'unknown');
  state.jobStatus = 'success';
  assert.equal((await executor.execute(request)).refSha, refSha);
  assert.equal(state.triggered, 1);
});

test('pinned CI resumes a completed intent only when its original job still matches', async t => {
  const { request, state, target } = await setup(t);
  const executor = new GitLabCIExecutor({ ...target, expected_ref_sha: refSha });
  state.status = 'success';
  request.expectedBuildId = state.buildId = 'verified';
  const check = () => remoteCheck(request.projectRoot, 'resume', executor, request, {
    ...request, commandId: 'verify', stage: 'Testing', resumePaused: true,
  });
  state.branchSha = sha;
  await assert.rejects(check, /branch SHA/);
  assert.equal(state.triggered, 0);
  state.branchSha = refSha;
  assert.equal((await check()).refSha, refSha);
  assert.equal((await check()).jobId, '57');
  state.buildId = undefined;
  await assert.rejects(check, /Saved GitLab CI receipt/);
  state.buildId = 'verified';
  state.pipelineSha = sha;
  await assert.rejects(check, /Saved GitLab CI receipt/);
  assert.equal(state.triggered, 1);
  assert.equal(state.preflights, 2);
});

test('screenshot browser links use only the configured project, command and exact export marker', async t => {
  const { state, target } = await setup(t);
  const enabled = { ...target, screenshot_checks: ['browser'] };
  assert.throws(() => new GitLabCIExecutor({ ...target, screenshot_checks: ['https://elsewhere'] }));
  assert.equal(await screenshotLink(target, 'browser', '57'), undefined);
  assert.equal(await screenshotLink(enabled, 'verify', '57'), undefined);
  assert.equal(await screenshotLink(enabled, 'browser', '57/../58'), undefined);
  assert.deepEqual(state.read, []);
  for (const marker of ['', 'SCREENSHOTS_EXPORTED=0', 'SCREENSHOTS_EXPORTED=1\nhttps://elsewhere', 'A'.repeat(129)]) {
    state.marker = marker;
    assert.equal(await screenshotLink(enabled, 'browser', '57'), undefined);
  }
  state.marker = 'SCREENSHOTS_EXPORTED=1\n';
  const link = target.api_base_url + '/group/project/-/jobs/57/artifacts/browse/workflow/screenshots/';
  assert.equal(await screenshotLink({ ...enabled, api_base_url: target.api_base_url + '/api/v4/' }, 'browser', '57'), link);
  assert.deepEqual(new Set(state.read), new Set(['workflow/screenshots.txt']));
});

test('numeric project screenshot links resolve the trusted project namespace', async t => {
  const { state, target } = await setup(t, 7);
  const enabled = { ...target, screenshot_checks: ['browser'] };
  state.marker = 'SCREENSHOTS_EXPORTED=1\n';
  const link = target.api_base_url + '/group/project/-/jobs/57/artifacts/browse/workflow/screenshots/';
  assert.equal(await screenshotLink(enabled, 'browser', '57'), link);
  state.project = '../redirect/path';
  assert.equal(await screenshotLink(enabled, 'browser', '57'), undefined);
  assert.deepEqual(new Set(state.read), new Set(['workflow/screenshots.txt']));
});
