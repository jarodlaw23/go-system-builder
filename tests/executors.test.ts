import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProcessOptions, ProcessResult } from '../src/adapters/process-tree.ts';
import { LocalExecutor } from '../dist/executors/local.js';
import { createHash } from 'node:crypto';
import { readRemoteIntent, runRemoteIntent } from '../dist/engine/dispatcher.js';
import { FileStateStore } from '../dist/engine/store.js';
import { MockExecutionAdapter } from '../dist/executors/mock.js';
import { SSHExecutor } from '../dist/executors/ssh.js';
import { git, headSha } from '../dist/integrations/git.js';
import type { ExecutionRequest, SshTarget } from '../src/executors/interface.ts';

const makeRequest = (projectRoot: string): ExecutionRequest => ({
  projectRoot,
  candidateSha: 'a'.repeat(40),
  clientRequestId: 'request-42',
  commandId: 'verify',
  timeoutMs: 2_500,
});

function processResult(patch: Partial<ProcessResult> = {}): ProcessResult {
  return {
    exitCode: 0, signal: null, timedOut: false, aborted: false, stdout: '', stderr: '',
    truncated: false, stdoutTruncated: false, ...patch,
  };
}

test('remote check reconciliation queries the legacy request and writes completion only to the new ledger', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-remote-ledger-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new FileStateStore(root);
  const { commandId, candidateSha, clientRequestId } = makeRequest(root);
  const request = { commandId, candidateSha, stage: 'Testing' } as const, runId = 'existing-run';
  const key = createHash('sha256').update(JSON.stringify([runId, request.stage, commandId, candidateSha])).digest('hex');
  const legacy = { ...request, clientRequestId, status: 'running', remoteJobId: 'job-123', attempts: 1 };
  await store.writeState('remote-' + key, legacy);
  assert.deepEqual(await readRemoteIntent(root, runId, request), legacy);
  const completed = await runRemoteIntent(root, runId, request, {
    launch: async () => assert.fail('An existing remote check must not be launched again'),
    query: async (identity, jobId) => {
      assert.deepEqual(identity, { commandId, candidateSha, clientRequestId });
      assert.equal(jobId, legacy.remoteJobId);
      return { ...identity, state: 'completed', jobId, exitCode: 0 };
    },
  });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.exitCode, 0);
  assert.equal(completed.attempts, 1);
  assert.deepEqual(await readRemoteIntent(root, runId, request), JSON.parse(JSON.stringify(completed)));
  assert.deepEqual(await store.readState('remote-' + key), legacy);
});

test('mock execution reports the candidate and request it was given', async () => {
  const request = makeRequest(tmpdir());
  const result = await new MockExecutionAdapter().execute(request);
  assert.equal(result.exitCode, 0);
  assert.equal(result.candidateSha, request.candidateSha);
  assert.equal(result.clientRequestId, request.clientRequestId);
});

test('local execution only runs a configured command in its contained cwd', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-executor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'fixture'));
  let invoked: ProcessOptions | undefined;
  const executor = new LocalExecutor({ kind: 'local', commands: {
    verify: { binary_path: process.execPath, args: ['fixture.js', 'value with spaces'], cwd: 'fixture' },
    outside: { binary_path: process.execPath, args: [], cwd: '..' },
  } }, async (options) => {
    invoked = options;
    return processResult({ exitCode: 4 });
  });

  const request = makeRequest(root);
  assert.equal((await executor.execute(request)).exitCode, 4);
  assert.equal(invoked?.binary, process.execPath);
  assert.equal(invoked?.cwd, await realpath(join(root, 'fixture')));
  assert.deepEqual(invoked?.args, ['fixture.js', 'value with spaces']);
  invoked = undefined;
  await assert.rejects(executor.execute({ ...request, commandId: 'toString' }), /not allowlisted/);
  await assert.rejects(executor.execute({ ...request, commandId: 'outside' }), /escapes/);
  assert.equal(invoked, undefined);
});

test('SSH status binds the returned receipt to the exact SHA and request ID', async () => {
  const request = makeRequest(tmpdir());
  const target: SshTarget = {
    kind: 'ssh', binary_path: 'transport-fixture', destination: 'ci@runner.invalid',
    verify_path: '/fixture/run', status_path: '/fixture/status', port: 2222,
  };
  const receipt = {
    candidate_sha: request.candidateSha, client_request_id: request.clientRequestId,
    state: 'completed', job_id: '42', exit_code: 7,
  };
  let response = processResult({ stdout: JSON.stringify(receipt) });
  const invocations: ProcessOptions[] = [];
  const executor = new SSHExecutor(target, async (options) => {
    invocations.push(options);
    return response;
  });
  const result = await executor.query(request);
  assert.equal(result.state, 'completed');
  assert.equal(result.state === 'completed' && result.exitCode, 7);
  assert.deepEqual(invocations.at(-1)?.args.slice(-7), [
    '2222', '--', 'ci@runner.invalid', '/fixture/status', request.candidateSha, request.clientRequestId, 'verify',
  ]);

  response = processResult({ stdout: JSON.stringify({ ...receipt, client_request_id: 'other' }) });
  assert.equal((await executor.query(request)).state, 'unknown');
  response = processResult({ stdout: JSON.stringify(receipt), stdoutTruncated: true });
  assert.equal((await executor.query(request)).state, 'unknown');
  response = processResult({ stdout: 'SSH handshake failed', exitCode: 255 });
  assert.equal((await executor.query(request)).state, 'unknown');

  const beforeExecute = invocations.length;
  const execution = await executor.execute(request);
  assert.equal(execution.transportUncertain, true);
  assert.equal(invocations.length, beforeExecute + 1);
  assert.deepEqual(invocations.at(-1)?.args.slice(-4), ['/fixture/run', request.candidateSha, request.clientRequestId, 'verify']);
});

test('SSH rejects unexpected script, destination, and request tokens before transport', async () => {
  const target: SshTarget = {
    kind: 'ssh', binary_path: 'transport-fixture', destination: 'ci@runner.invalid',
    verify_path: '/fixture/run', status_path: '/fixture/status',
  };
  const runner = async () => {
    assert.fail('invalid input reached SSH transport');
  };
  assert.throws(() => new SSHExecutor({ ...target, verify_path: '/fixture/run other' }, runner), /safe absolute/);
  assert.throws(() => new SSHExecutor({ ...target, status_path: '/fixture/status\n' }, runner), /safe absolute/);
  assert.throws(() => new SSHExecutor({ ...target, destination: '-oProxyCommand=whatever' }, runner), /approved destination/);
  await assert.rejects(
    new SSHExecutor(target, runner).execute({ ...makeRequest(tmpdir()), clientRequestId: 'a;b' }),
    /safe client request ID/,
  );
  await assert.rejects(
    new SSHExecutor(target, runner).query({ ...makeRequest(tmpdir()), candidateSha: 'a'.repeat(40) + '\n' }),
    /candidate SHA/,
  );
  const executor = new SSHExecutor({ ...target, cancel_path: '/fixture/cancel' }, runner);
  const invalid = { ...makeRequest(tmpdir()), commandId: 'verify extra' };
  await assert.rejects(executor.execute(invalid), /command ID/);
  await assert.rejects(executor.query(invalid), /command ID/);
  await assert.rejects(executor.cancel(invalid), /command ID/);
});

test('SSH uses one configured cancel command bound to candidate, request, and optional job ID', async () => {
  const request = makeRequest(tmpdir());
  const target: SshTarget = {
    kind: 'ssh', binary_path: 'transport-fixture', destination: 'ci@runner.invalid',
    verify_path: '/fixture/run', status_path: '/fixture/status',
  };
  const invocations: ProcessOptions[] = [];
  let response = processResult();
  const runner = async (options: ProcessOptions) => {
    invocations.push(options);
    return response;
  };
  assert.equal(await new SSHExecutor(target, runner).cancel(request, 'job-42'), false);
  assert.equal(invocations.length, 0);
  assert.throws(() => new SSHExecutor({ ...target, cancel_path: '/fixture/../unapproved' }, runner), /safe absolute/);

  const executor = new SSHExecutor({ ...target, cancel_path: '/fixture/cancel' }, runner);
  await assert.rejects(executor.cancel(request, 'job; unsafe'), /Unsafe remote job ID/);
  assert.equal(invocations.length, 0);
  assert.equal(await executor.cancel(request, 'job-42'), true);
  assert.deepEqual(invocations[0]?.args.slice(-5),
    ['/fixture/cancel', request.candidateSha, request.clientRequestId, 'verify', 'job-42']);

  response = processResult({ exitCode: 255 });
  assert.equal(await executor.cancel(request), false);
  assert.equal(invocations.length, 2);
  assert.deepEqual(invocations[1]?.args.slice(-4), ['/fixture/cancel', request.candidateSha, request.clientRequestId, 'verify']);
});

test('SSH verification binds command, reported exit code and optional Build ID on startup and recovery', async () => {
  const request = { ...makeRequest(tmpdir()), commandId: 'fixed-e2e' };
  const identity = { candidate_sha: request.candidateSha, client_request_id: request.clientRequestId,
    build_id: 'isolated-build', exit_code: 1, verify_command_id: 'fixed-e2e' };
  const invocations: ProcessOptions[] = [];
  let response = processResult({ exitCode: 1, stdout: JSON.stringify(identity) });
  const executor = new SSHExecutor({ kind: 'ssh', binary_path: 'fixture', destination: 'runner.invalid',
    verify_path: '/fixture/run', status_path: '/fixture/status' }, async options => {
    invocations.push(options);
    return response;
  });
  const result = await executor.execute(request);
  assert.equal(result.exitCode, 1);
  assert.equal(result.buildId, 'isolated-build');
  assert.deepEqual(invocations.at(-1)?.args.slice(-4), ['/fixture/run', request.candidateSha, request.clientRequestId, 'fixed-e2e']);
  response = processResult({ exitCode: 0, stdout: JSON.stringify(identity) });
  assert.equal((await executor.execute(request)).transportUncertain, true);
  response = processResult({ stdout: JSON.stringify({ ...identity, state: 'completed', job_id: 'job-42' }) });
  const recovered = await executor.query(request, 'job-42');
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.state === 'completed' && recovered.buildId, 'isolated-build');
  assert.deepEqual(invocations.at(-1)?.args.slice(-5),
    ['/fixture/status', request.candidateSha, request.clientRequestId, 'fixed-e2e', 'job-42']);
  response = processResult({ stdout: JSON.stringify({ ...identity, state: 'completed', verify_command_id: 'self-check' }) });
  assert.equal((await executor.query(request)).state, 'unknown');
  response = processResult({ stdout: JSON.stringify(identity) });
  assert.equal((await executor.query(request)).state, 'unknown');
  response = processResult({ exitCode: 1, stdout: JSON.stringify({ ...identity, candidate_sha: 'b'.repeat(40) }) });
  assert.equal((await executor.execute(request)).transportUncertain, true);
});

test('shared remote verification script validates three tokens and emits a single bound receipt', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workflow-remote-verify-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ['init', '--quiet']);
  await git(root, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-qm', 'Fixture']);
  const sha = await headSha(root);
  const script = fileURLToPath(new URL('../templates/ci/remote-verify.sh', import.meta.url));
  const buildId = 'fixture\\build "isolated"';
  const run = (...args: string[]) => spawnSync('bash', args, { cwd: root, encoding: 'utf8',
    env: { ...process.env, HOME: root, USERPROFILE: root, WORKFLOW_BUILD_ID: buildId } });
  assert.equal(run('-n', script).status, 0);
  for (const args of [[sha, 'verify-id'], [sha, 'verify-id', 'verify extra'], [sha, 'bad id', 'verify'],
    ['invalid-sha', 'verify-id', 'verify'], [sha, 'verify-id', 'not-registered']]) {
    const rejected = run(script, ...args);
    assert.equal(rejected.status, 64);
    assert.equal(rejected.stdout, '');
  }
  const stale = run(script, 'b'.repeat(40), 'verify-id', 'verify');
  assert.equal(stale.status, 65);
  assert.equal(stale.stdout, '');
  const check = run(script, sha, 'verify-id', 'self-check');
  assert.equal(check.status, 69, check.stderr);
  assert.equal(check.stdout.trim().split('\n').length, 1);
  assert.deepEqual(JSON.parse(check.stdout), { candidate_sha: sha, client_request_id: 'verify-id',
    verify_command_id: 'self-check', build_id: buildId, exit_code: 69 });
});
