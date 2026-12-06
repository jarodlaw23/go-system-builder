import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import test, { type TestContext } from 'node:test';
import {
  consumeTestRequest, dispatchOnce, readRemoteIntent, runRemoteIntent,
  type DispatchOptions, type RemoteIntentRequest, type TestNote, type TestRequest,
} from '../dist/engine/dispatcher.js';

const runFile = promisify(execFile);
const moduleUrl = new URL('../dist/engine/dispatcher.js', import.meta.url).href;
const remoteRequest: RemoteIntentRequest = {
  stage: 'Testing', candidateSha: 'a'.repeat(40), commandId: 'supplement-check',
};
const child = `
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const [moduleUrl, root, runId, mode, stage, expectedJob] = process.argv.slice(1);
const { readRemoteIntent, runRemoteIntent } = await import(moduleUrl);
const request = { stage, candidateSha: 'a'.repeat(40), commandId: 'supplement-check' };
const jobPath = join(root, 'mock-remote-' + runId + '.json');
const started = mode === 'initial' || mode === 'crash';
const result = await runRemoteIntent(root, runId, request, {
  async launch(identity) {
    assert(started, 'recovery must not relaunch a remote job');
    const prewrite = await readRemoteIntent(root, runId, request);
    assert.equal(prewrite.status, 'dispatching');
    assert.equal(prewrite.remoteJobId, null);
    assert.equal(prewrite.clientRequestId, identity.clientRequestId);
    const job = { ...identity, jobId: 'job-' + runId };
    await writeFile(jobPath, JSON.stringify(job), { flag: 'wx', flush: true });
    await writeFile(join(root, 'report-' + runId + '.json'), JSON.stringify({ exitCode: 0 }), { flush: true });
    if (mode === 'crash') process.exit(73);
    return { ...job, state: 'running' };
  },
  async query(identity, remoteJobId) {
    assert(!started, 'initial transport must launch rather than query');
    assert.equal(remoteJobId, expectedJob || undefined);
    const job = JSON.parse(await readFile(jobPath, 'utf8'));
    assert.equal(job.clientRequestId, identity.clientRequestId);
    assert.equal(job.candidateSha, identity.candidateSha);
    if (mode === 'unknown') return { ...identity, state: 'unknown' };
    if (mode === 'running') return { ...job, state: 'running' };
    const report = 'report-' + runId + '.json';
    const receipt = JSON.parse(await readFile(join(root, report), 'utf8'));
    return { ...job, state: 'completed', exitCode: receipt.exitCode, evidenceRef: report };
  },
});
process.stdout.write(JSON.stringify(result));
`;

async function temp(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'v03-dispatch-fault-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t: TestContext) {
  const repo = await temp(t);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  await writeFile(join(repo, 'receipt.txt'), 'approved synthetic receipt acceptance\n');
  git('add', 'receipt.txt');
  git('-c', 'user.name=Receipt', '-c', 'user.email=receipt@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'Candidate');
  const sha = git('rev-parse', 'HEAD');
  const options: DispatchOptions = {
    repo, project: 'fixtures/receipt', dispatcherHost: hostname(), allowedActors: ['qa-lead'], allowedProfiles: ['qa'],
  };
  const request: TestRequest = {
    project: options.project, issue: '1', request_id: 'receipt-case-1', candidate_sha: sha, spec_revision: sha, profile: 'qa',
  };
  const note: TestNote = { note_id: '101', actor: 'qa-lead', body: '/agent test profile=qa', request };
  return { options, request, note };
}

function remote(root: string, runId: string, mode: string, expectedJob?: string) {
  return runFile(process.execPath,
    ['--input-type=module', '-e', child, moduleUrl, root, runId, mode, remoteRequest.stage, expectedJob ?? ''],
    { timeout: 5000, encoding: 'utf8' }).then(({ stdout }) => JSON.parse(stdout));
}

export function registerDispatchFaultCases(): void {
  test('Fault 08 — recorded remote Job ID survives restart and reconciles before reuse', async t => {
    const root = await temp(t);
    const started = await remote(root, 'fault8', 'initial');
    assert.equal(started.status, 'running');
    assert.equal(started.remoteJobId, 'job-fault8');
    const restored = await remote(root, 'fault8', 'completed', started.remoteJobId);
    assert.equal(restored.status, 'completed');
    assert.equal(restored.clientRequestId, started.clientRequestId);
    assert.equal(restored.exitCode, 0);
    assert.equal(restored.evidenceRef, 'report-fault8.json');
    const replay = await runRemoteIntent(root, 'fault8', remoteRequest, {
      launch: async () => { throw new Error('existing report must be reused'); },
      query: async () => { throw new Error('completed intent must not query again'); },
    });
    assert.deepEqual(replay, restored);
  });

  test('Fault 09 — duplicate note, duplicate request and earlier direct run share one claim', async t => {
    const { options, request, note } = await fixture(t);
    const seen: string[] = [];
    const consume = async (accepted: Readonly<TestRequest>, context: { cwd: string }) => {
      assert.notEqual(context.cwd, options.repo);
      assert.match(context.cwd, /worktrees[/\\]/);
      assert.match(basename(context.cwd), /^qa-/);
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: context.cwd, encoding: 'utf8' }).trim(), accepted.candidate_sha);
      assert.match(await readFile(join(context.cwd, 'receipt.txt'), 'utf8'), /synthetic/);
      seen.push(accepted.request_id);
    };
    const first = await dispatchOnce(options, [note, note, { ...note, note_id: '102' }], consume);
    assert.deepEqual(first.map(item => item.state), ['consumed', 'duplicate', 'duplicate']);
    const early = { ...request, request_id: 'receipt-direct' };
    assert.equal((await consumeTestRequest(options, early, note.actor, consume)).state, 'consumed');
    const polled = await dispatchOnce(options, [
      { ...note, note_id: '103', request: early },
      { ...note, note_id: '104', request: { ...early, issue: '2' } },
    ], consume);
    assert.deepEqual(polled.map(item => item.state), ['duplicate', 'rejected']);
    assert.deepEqual(seen, [request.request_id, early.request_id]);
  });

  test('Fault 10 — machine replies, unauthorized actors and code examples cannot trigger QA', async t => {
    const { options, note } = await fixture(t);
    const changes = [
      { actor: 'qa-lead', body: '<!-- workflow-dispatcher:reply kind=design_defect -->\n/agent test profile=qa' },
      { actor: 'unapproved', body: '/agent test profile=qa' },
      { actor: 'qa-lead', body: '````md\n```\n/agent test profile=qa\n````' },
      { actor: 'qa-lead', body: '    /agent test profile=qa\n\t/agent test\n> /agent test' },
      { actor: 'qa-lead', body: '~~~text\n/agent test profile=qa\n~~~' },
      { actor: 'qa-lead', body: '<!-- comment\n/agent test profile=qa\n-->' },
      { actor: 'qa-lead', body: '/agent test profile=unapproved' },
      { actor: 'qa-lead', body: '/agent test profile=qa\n/agent test profile=qa' },
    ];
    const outcomes = await dispatchOnce(options,
      changes.map((change, index) => ({ ...note, ...change, note_id: String(index + 1) })),
      async () => assert.fail('filtered notes must not launch QA'));
    assert.deepEqual(outcomes.map(outcome => outcome.state),
      ['ignored', 'rejected', 'ignored', 'ignored', 'ignored', 'ignored', 'rejected', 'ignored']);
  });

  test('Fault 13 — crash before job ID recovers completed, running and ambiguous intents by client ID', async t => {
    const root = await temp(t);
    for (const mode of ['completed', 'running', 'unknown']) {
      const runId = 'fault13-' + mode;
      await assert.rejects(remote(root, runId, 'crash'), { code: 73 });
      const stranded = await readRemoteIntent(root, runId, remoteRequest);
      assert.equal(stranded?.status, 'dispatching');
      assert.equal(stranded.remoteJobId, null);
      assert.equal(stranded.attempts, 1);
      const recovered = await remote(root, runId, mode);
      assert.equal(recovered.clientRequestId, stranded.clientRequestId);
      assert.equal(recovered.status, mode === 'unknown' ? 'paused' : mode);
      assert.equal(recovered.attempts, 1);
      if (mode === 'unknown') {
        assert.equal(recovered.remoteJobId, null);
        assert.equal(recovered.paused_from_stage, 'Testing');
      } else {
        assert.equal(recovered.remoteJobId, 'job-' + runId);
        if (mode === 'completed') assert.equal(recovered.exitCode, 0);
      }
    }
  });
}
