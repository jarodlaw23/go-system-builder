import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { deriveDeliveryRecipe } from '../dist/cli/workflows.js';
import type { AgentConfig } from '../dist/config/loader.js';
import { git, headSha } from '../dist/integrations/git.js';

function recipe(kind: 'ssh' | 'gitlab-ci', checks: [string | undefined, boolean][]) {
  const config = {
    profiles: { dev: { execution_target: 'workstation' }, qa: { execution_target: 'runner' } },
    execution_targets: { workstation: { kind: 'local', commands: { 'self-check': {} } }, runner: { kind } },
  } as AgentConfig;
  return deriveDeliveryRecipe(config, 'billing', {
    task: { plan_key: 'billing', depth: 'feature', risks: [], depends_on: [], write_paths: [],
      acceptance: checks.map(([command, required], index) => ({ id: 'AC-' + index, description: 'Verify', required, command })) },
  });
}

for (const [kind, base] of [['ssh', 'fixed-e2e'], ['gitlab-ci', 'ci-verify']] as const) {
  test(`${kind} keeps local self-check and schedules each required remote ID once`, () => {
    assert.deepEqual(recipe(kind, [[undefined, true]]).fixedCheckCommands, [base]);
    const plan = recipe(kind, [
      ['web-unit', true], ['web-build', false], ['web-e2e', true], ['web-build', true],
      [base, true], ['web-unit', true], ['optional-report', false], ['optional-report', false],
    ]);
    assert.equal(plan.selfCheckCommand, 'self-check');
    assert.deepEqual(plan.fixedCheckCommands, [base, 'web-unit', 'web-e2e', 'web-build']);
    assert.deepEqual(plan.supplementCommands, ['optional-report']);
    const optional = recipe(kind, [[base, false], ['web-unit', true]]);
    assert.deepEqual(optional.fixedCheckCommands, ['web-unit']);
    assert.deepEqual(optional.supplementCommands, [base]);
    assert.throws(() => recipe(kind, [[base, false]]), /non-optional/);
    for (const command of ['preflight', 'run more', 'build\n', 'unit;echo', '../test']) {
      assert.throws(() => recipe(kind, [[command, true]]), /valid remote check ID/);
    }
  });
}

test('CI runs the protected script against the pinned candidate and reports unconfigured checks as failures', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'remote-checks-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await git(cwd, ['init', '--quiet']);
  await mkdir(join(cwd, 'scripts', 'ci'), { recursive: true });
  const path = 'scripts/ci/remote-verify.sh';
  const commit = async (body: string) => {
    await writeFile(join(cwd, path), body);
    await git(cwd, ['add', path]);
    await git(cwd, ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--quiet', '-m', 'Fixture']);
    return headSha(cwd);
  };
  const candidate = await commit('#!/usr/bin/env bash\nexit 0\n');
  const trusted = await commit(await readFile(new URL('../templates/ci/remote-verify.sh', import.meta.url), 'utf8'));
  const job = YAML.parse(await readFile(new URL('../templates/ci/gitlab-ci.yml', import.meta.url), 'utf8'))['workflow-verify'];
  const run = (command: string) => spawnSync('bash', ['-c', job.script[0]], {
    cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, CI_COMMIT_SHA: trusted, CANDIDATE_SHA: candidate,
      CLIENT_REQUEST_ID: 'request-one', VERIFY_COMMAND_ID: command, WORKFLOW_BUILD_ID: 'billing' },
  });
  for (const command of ['not-registered', 'ci-verify; echo', '']) {
    const denied = run(command);
    assert.equal(denied.status, 64);
    assert.match(denied.stderr, /not allowlisted/);
  }
  const result = run('ci-verify');
  assert.equal(result.status, 69, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(join(cwd, 'workflow', 'receipt.json'), 'utf8')), {
    candidate_sha: candidate, client_request_id: 'request-one', verify_command_id: 'ci-verify',
    build_id: 'billing', exit_code: 69,
  });
});
