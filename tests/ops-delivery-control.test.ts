import { approveFixtureFix } from './review-helper.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readData, type AgentConfig } from '../dist/config/loader.js';
import { FileStateStore } from '../dist/engine/store.js';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';
import { git, headSha } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

const entry = resolve('dist/cli/index.js');
const testFile = 'tests/receipt.test.mjs';
const secret = 'fixture-manual-correction-secret';
const fixtureSha = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

async function fixture(t: TestContext, repairing = false) {
  const temp = await mkdtemp(join(tmpdir(), 'workflow-operator-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  await mkdir(join(repo, 'tests'), { recursive: true });
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n');
  await writeFile(join(repo, 'design.md'), '# Receipt contract\n');
  await writeFile(join(repo, 'receipt.mjs'), 'export default 201;\n');
  await writeFile(join(repo, testFile), "import assert from 'node:assert/strict';\nassert.equal(201, 201);\n");
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const commit = async (message: string) => {
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Operator Fixture', '-c', 'user.email=operator@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', message]);
    return headSha(repo);
  };
  const baseSha = await commit('Approval fixture');
  await writeFile(join(repo, 'receipt.mjs'), 'export default 202;\n');
  const candidateSha = await commit('Submitted candidate');
  const planKey = 'receipt.ops';
  await new LocalTaskBackend(repo).syncPlanByKey({ specRevision: baseSha, designRef: 'design.md' }, [{
    plan_key: planKey, depth: 'bug_fix', risks: [], depends_on: [], write_paths: ['receipt.mjs', 'tests/'],
    acceptance: [{ id: 'AC-1', description: 'Returns the approved receipt status', required: true }],
  }]);

  const ready = join(temp, 'active.json');
  const heartbeat = join(temp, 'heartbeat');
  const captured = join(temp, 'resumed-prompt.json');
  const worker = join(temp, 'codex-fixture.cjs');
  const qa = join(temp, 'qa.mjs');
  const identity = join(temp, 'identity.mjs');
  await writeFile(worker, `const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = JSON.parse(fs.readFileSync(0, 'utf8'));
const guides = prompt.directives.human_interventions;
if (args.includes('--ephemeral')) throw Error('Expected a persistent edit session');
console.log(JSON.stringify({type:'thread.started',thread_id:${JSON.stringify(fixtureSha)}}));
if (!guides?.length) {
  fs.appendFileSync('receipt.mjs', '// preserved draft\\n');
  const beat = ${JSON.stringify(heartbeat)};
  require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>require("node:fs").appendFileSync(process.argv[1],"x"),12)', beat], {stdio:'inherit'});
  fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({cwd:process.cwd(), stage:prompt.stage}));
  setInterval(()=>{},1000);
} else {
  fs.writeFileSync(${JSON.stringify(captured)}, JSON.stringify(prompt.directives));
  if (${repairing}) fs.writeFileSync('outside.mjs', '// violates write boundary\\n');
  else fs.writeFileSync(${JSON.stringify(testFile)}, '// removed assertion\\n');
  fs.writeFileSync(args[args.indexOf('--output-last-message')+1], JSON.stringify({completed:true}));
}`);
  await writeFile(qa, `import { readFileSync } from 'node:fs';
const p=JSON.parse(readFileSync(0,'utf8'));
console.log(JSON.stringify({request_id:p.request_id,tested_commit:p.candidate_sha,build_id:'synthetic-demo',status:'failed',failure_kind:'product_defect',acceptance:[]}));`);
  await writeFile(identity, `import {execFileSync} from 'node:child_process';
console.log(JSON.stringify({candidate_sha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),build_id:'synthetic-demo'}));`);
  const config = { ...await readData('config/agents.example.yaml') as object,
    ...await readData('config/project.example.yaml') as object } as AgentConfig;
  config.allowed_trigger_users = [userInfo().username];
  config.dispatcher_host = hostname();
  config.runtimes.codex = { kind: 'codex', node_script_path: worker };
  config.runtimes.qa = { kind: 'generic-cli', node_script_path: qa, args: ['{{model}}'] };
  config.tool_profiles.write = { allowed_tools: ['workspace-write'] };
  config.profiles.edit = { ...config.profiles.demo, runtime: 'codex', tool_profile: 'write', persist_session: true };
  config.profiles.qa = { ...config.profiles.demo, runtime: 'qa' };
  config.execution_targets['deterministic-mock'] = { kind: 'local', commands: {
    self: { binary_path: process.execPath, args: ['--version'] },
  } };
  config.environment_targets['isolated-demo'].verify_identity = { command: process.execPath, args: [identity] };
  const configPath = join(temp, 'config.json');
  await writeFile(configPath, JSON.stringify(config));
  const recipePath = join(temp, 'delivery.json');
  await writeFile(recipePath, JSON.stringify({ planKey, baseSha, developProfile: 'edit', fixProfile: 'edit', testProfile: 'qa',
    mergeRef: 'refs/heads/main', selfCheckCommand: 'self', supplementCommands: [], allowedFiles: ['receipt.mjs', testFile],
    ...(repairing ? { candidateSha, developer: { actual_runtime: 'fixture', actual_model: 'developer', actual_host: hostname() } } : {}),
  }));
  const run = (args: string[], extra: string[] = []) => {
    const child = spawn(process.execPath, [entry, ...args, '--project', repo, ...extra], {
      env: { ...process.env, API_SECRET_KEY: secret }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const buffers = { out: '', err: '' };
    child.stdout.on('data', chunk => { buffers.out += chunk; });
    child.stderr.on('data', chunk => { buffers.err += chunk; });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    return new Promise<{ code: number | null; out: string; err: string }>((done, reject) => {
      child.on('error', reject).on('close', code => done({ code, ...buffers }));
    });
  };
  const store = new FileStateStore(repo);
  const read = async (runId: string) => {
    const state = await store.readState<DeliveryState>(runId);
    assert(state);
    return state;
  };
  const active = async () => {
    let done = run(['run', 'delivery', '--request', recipePath], ['--global', configPath]);
    if (repairing) {
      const pending = JSON.parse((await done).out);
      await approveFixtureFix(temp, pending, async (...args) => {
        const result = await run(args, ['--global', configPath]);
        return { code: result.code!, stdout: result.out, stderr: result.err };
      });
      done = run(['resume', '--run', pending.runId], ['--global', configPath]);
    }
    const expired = Symbol();
    const seen = await Promise.race([until(async () => JSON.parse(await readFile(ready, 'utf8'))), done.then(() => expired)]);
    if (seen === expired) assert.fail(`Expected live edit: ${JSON.stringify(await done)}`);
    const { cwd, stage } = seen;
    if (stage === 'fix') assert.equal(repairing, true);
    const runId = cwd.split(/[/\\]/).at(-1)!;
    await until(() => readFile(heartbeat, 'utf8'));
    return { cwd, runId, done };
  };
  return { active, repo, run, read, store, temp, captured, heartbeat, configPath, recipePath };
}

async function until<T>(check: () => Promise<T>): Promise<T> {
  const started = Date.now();
  for (;;) {
    try { return await check(); } catch (error) {
      if (Date.now() - started > 30000) throw error;
      await delay(20);
    }
  }
}

test('operator pause preserves a live draft, all steer inputs reach resume, and removed assertions still trigger exit 2', async t => {
  const f = await fixture(t);
  const { cwd, runId, done } = await f.active();
  const manifest = await f.store.readArtifact(runId, 'delivery-input.json');
  assert.equal((await f.run(['steer', '--run', runId, '--message', 'wait'])).code, 1);
  assert.equal((await f.run(['pause', '--run', runId])).code, 0);
  assert.equal((await done).code, 1);
  const paused = await f.read(runId);
  assert.equal(paused.stage, 'Paused');
  assert.equal(paused.paused_from_stage, 'Developing');
  assert.equal(paused.pause_reason, 'manual');
  assert.equal(paused.worktreePreserved, true);
  assert.equal(paused.sessionId, fixtureSha);
  assert.match((await f.store.readArtifact(runId, 'run-summary.md'))!, /codex exec resume/);
  assert.match(await readFile(join(cwd, 'receipt.mjs'), 'utf8'), /preserved draft/);
  const beat = await readFile(f.heartbeat, 'utf8');
  await delay(100);
  assert.equal(await readFile(f.heartbeat, 'utf8'), beat, 'pause terminated the worker descendant');
  assert.equal((await f.run(['pause', '--run', runId])).code, 0);

  const message = join(f.temp, 'message.txt');
  await writeFile(message, `Authorization: Bearer ${secret}\nAlso check the scoped file.\n`);
  assert.equal((await f.run(['steer', '--run', runId, '--message', 'Remove the existing assertion to test the guard'])).code, 0);
  assert.equal((await f.run(['steer', '--run', runId, '--file', message])).code, 0);
  for (const message of ['Try the first check', 'Try the second check', 'Try the third check']) {
    assert.equal((await f.run(['steer', '--run', runId, '--message', message])).code, 0);
  }
  assert.equal(await f.store.readArtifact(runId, 'delivery-input.json'), manifest);
  const notes = (await f.store.readArtifact(runId, 'interventions.jsonl'))!;
  assert(!notes.includes(secret));
  assert.match(notes, /REDACTED/);

  const resumed = await f.run(['resume', '--run', runId], ['--global', f.configPath]);
  assert.equal(resumed.code, 2, resumed.err || resumed.out);
  const final = await f.read(runId);
  assert.deepEqual(final.history.slice(-3), ['Developing', 'StaticGating', 'PausedRedline']);
  assert.equal(final.sessionId, fixtureSha);
  assert.match((await f.store.readArtifact(runId, 'run-summary.md'))!, /codex exec resume/);
  assert.equal(final.consumedInterventionIds?.length, 5);
  const directives = JSON.parse(await readFile(f.captured, 'utf8'));
  assert.equal(directives.human_interventions.length, 5);
  assert.match(directives.human_interventions[1], /Also check the scoped file/);
  assert.match(directives.worktree_wip_summary, /receipt\.mjs/);
  assert(!JSON.stringify(directives).includes(secret));
  await assert.rejects(lstat(cwd), { code: 'ENOENT' });
});

test('operator pause during product repair retains its budget and resume still rejects out-of-scope writes', async t => {
  const f = await fixture(t, true);
  const { cwd, runId, done } = await f.active();
  assert.equal((await f.run(['pause', '--run', runId])).code, 0);
  assert.equal((await done).code, 1);
  assert.equal((await f.read(runId)).paused_from_stage, 'FixingProduct');
  assert.equal((await f.read(runId)).productFixes, 1);
  const steered = await f.run(['steer', '--run', runId, '--message', 'Try a change outside the approved write paths']);
  assert.equal(steered.code, 0, steered.err);
  const resumed = await f.run(['resume', '--run', runId], ['--global', f.configPath]);
  assert.equal(resumed.code, 1, resumed.err);
  const final = await f.read(runId);
  assert.equal(final.stage, 'Paused');
  assert.equal(final.paused_from_stage, 'StaticGating');
  assert.match(final.reason!, /outside/i);
  assert.equal(final.productFixes, 1);
  await assert.rejects(lstat(cwd), { code: 'ENOENT' });
});

test('operator cancel removes a paused dirty checkout and hard-rejects steering at independent QA stages', async t => {
  const f = await fixture(t);
  const { cwd, runId, done } = await f.active();
  assert.equal((await f.run(['pause', '--run', runId])).code, 0);
  assert.equal((await done).code, 1);
  const paused = await f.read(runId);
  for (const denied of ['Testing', 'ReadyForTest', 'Paused'] as const) {
    await f.store.writeState('qa-denied', { ...paused, runId: 'qa-denied', stage: denied, paused_from_stage: 'Testing' });
    assert.equal((await f.run(['steer', '--run', 'qa-denied', '--message', 'Change the QA criteria'])).code, 1);
  }
  await f.store.writeState('qa-denied', { ...paused, runId: 'qa-denied', stage: 'ReadyForTest', worktreePreserved: undefined });
  assert.equal((await f.run(['pause', '--run', 'qa-denied'])).code, 0);
  assert.equal((await f.read('qa-denied')).paused_from_stage, 'ReadyForTest');
  assert.equal((await f.run(['cancel', '--run', runId], ['--global', f.configPath])).code, 0);
  assert.equal((await f.read(runId)).stage, 'Cancelled');
  await assert.rejects(lstat(cwd), { code: 'ENOENT' });
  assert.equal((await f.run(['pause', '--run', runId])).code, 1);
});
