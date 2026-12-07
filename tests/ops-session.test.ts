import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { beginDelivery, deliveryRecipe } from '../dist/cli/workflows.js';
import { readData, loadConfig } from '../dist/config/loader.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git } from '../dist/integrations/git.js';
import { LocalTaskBackend } from '../dist/integrations/task-backend.js';

const commit = (repo: string) => git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
  '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture']);

test('delivery persists opt-in Codex development and Claude repair sessions but rejects persistence for independent QA', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-ops-sessions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '--quiet', '--initial-branch=main']);
  await writeFile(join(repo, 'design.md'), '# Approved design\n');
  await writeFile(join(repo, 'receipt.txt'), 'base\n');
  await git(repo, ['add', '.']);
  await commit(repo);
  const baseSha = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await new LocalTaskBackend(repo).syncPlanByKey({ designRef: 'design.md', specRevision: baseSha }, [{
    plan_key: 'receipt.delivery', depends_on: [], depth: 'feature', risks: [], write_paths: ['receipt.txt'],
    acceptance: [{ id: 'AC-1', required: true, description: 'Verify a fixed synthetic receipt.' }],
  }]);
  const nativeScript = join(root, 'native-fixture.mjs');
  await writeFile(nativeScript, `import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const prompt = JSON.parse(readFileSync(0, 'utf8'));
const response = JSON.stringify({ completed: true });
if (prompt.stage === 'develop') {
  assert.ok(args.includes('--json'));
  assert.ok(!args.includes('--ephemeral'));
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-dev-session' }));
  writeFileSync(args[args.indexOf('--output-last-message') + 1], response);
} else {
  assert.equal(prompt.stage, 'fix');
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(!args.includes('--no-session-persistence'));
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-fix-session' }));
  console.log(JSON.stringify({ type: 'result', is_error: false, result: response }));
}
appendFileSync('receipt.txt', prompt.stage + '\\n');`);
  const globalPath = join(root, 'config.json');
  const agents = await readData('config/agents.example.yaml') as any;
  const project = await readData('config/project.example.yaml') as any;
  const configInput = { ...agents, ...project,
    profiles: { demo: agents.profiles.demo,
      develop: { ...agents.profiles.demo, runtime: 'codex', model: 'codex-fixture', persist_session: true },
      fix: { ...agents.profiles.demo, runtime: 'claude', model: 'claude-fixture', persist_session: true } },
    runtimes: { ...agents.runtimes, codex: { kind: 'codex', node_script_path: nativeScript },
      claude: { kind: 'claude', node_script_path: nativeScript } },
    execution_targets: { 'deterministic-mock': { kind: 'local', commands: {
      check: { binary_path: process.execPath, args: ['-e', 'process.exit(1)'] },
    } } },
  };
  await writeFile(globalPath, JSON.stringify(configInput));
  const { config, config_hash } = await loadConfig({ projectRoot: repo, globalPath });
  const recipe = { planKey: 'receipt.delivery', baseSha, mergeRef: 'refs/heads/main', developProfile: 'develop',
    testProfile: 'demo', fixProfile: 'fix', selfCheckCommand: 'check', supplementCommands: [] };
  await assert.rejects(deliveryRecipe(repo, config, { ...recipe, testProfile: 'fix' }), /Independent QA.*persist_session/);
  const run = await beginDelivery(repo, config, config_hash, recipe, { runId: 'session-delivery' });
  const store = new FileStateStore(repo);
  const persisted = await store.readState<typeof run>(run.runId);
  assert.equal(run.stage, 'Paused');
  assert.equal(run.paused_from_stage, 'SelfChecking');
  assert.equal(run.selfFixes, 1);
  assert.equal(persisted?.sessionId, 'claude-fix-session');
  assert.deepEqual(persisted?.sessions, [
    { runtime: 'codex', sessionId: 'codex-dev-session' }, { runtime: 'claude', sessionId: 'claude-fix-session' },
  ]);
  const summary = await store.readArtifact(run.runId, 'run-summary.md');
  assert.match(summary!, /codex exec resume codex-dev-session/);
  assert.match(summary!, /claude --resume claude-fix-session/);
  const trace = await store.readTranscript(run.runId);
  assert.deepEqual(trace.filter(entry => entry.type === 'session').map(entry => entry.sessionId),
    ['codex-dev-session', 'claude-fix-session']);
});
