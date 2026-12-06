import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentAdapter } from '../dist/adapters/index.js';
import { runProcess } from '../dist/adapters/process-tree.js';
import { withWorktree } from '../dist/integrations/worktree.js';

test('ZCode custom Node launcher receives a model as one argument and returns private File-Out', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-workflow-adapter-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'synthetic-zcode.mjs');
  const final = join(cwd, 'file-out.json');
  await writeFile(script, [
    "import { writeFileSync } from 'node:fs';",
    'const [model, output] = process.argv.slice(2);',
    'writeFileSync(output, JSON.stringify({ model }));',
    'process.stderr.write("Authorization: Bearer synthetic-example-key");',
  ].join('\n'));
  const model = 'local provider/任意模型';
  const response = await createAgentAdapter('zcode').run({
    cwd, model, prompt: 'Fictitious task', outputPath: final, timeoutMs: 5000,
    toolProfile: { allowed_tools: [] },
    runtime: { kind: 'zcode', node_script_path: script, args: ['{{model}}', '{{output_path}}'] },
  });
  assert.equal(response.exitCode, 0);
  assert.deepEqual(JSON.parse(response.fileOut ?? ''), { model });
  assert.match(response.stderr, /\[REDACTED\]/);
  assert.doesNotMatch(response.stderr, /synthetic-example-key/);
  await assert.rejects(readFile(final), { code: 'ENOENT' });
});

test('oversized logs are discarded and an inline shell argument is rejected before spawn', async () => {
  const cwd = process.cwd();
  const result = await runProcess({
    binary: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(1000))'],
    cwd, timeoutMs: 5000, logLimitBytes: 128,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stdoutTruncated, true);
  assert.throws(() => runProcess({ binary: 'sh', args: ['-c', 'echo fixture'], cwd, timeoutMs: 5000 }), /Inline shell/);
});

test('Codex and Antigravity use fixed write modes only for opted-in development in a registered worktree', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'agent-workflow-native-profile-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const project = join(fixture, 'project');
  await mkdir(project);
  const git = async (...args: string[]) => {
    const result = await runProcess({
      binary: 'git', args, cwd: project, timeoutMs: 5_000,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  await git('init');
  await writeFile(join(project, '.gitignore'), '/.agent-runtime/\n');
  await git('add', '.gitignore');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Fixture');
  const base = await git('rev-parse', 'HEAD');
  const script = join(fixture, 'native-argument-recorder.mjs');
  await writeFile(script, [
    "import { writeFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    'const message = JSON.stringify(args);',
    "const file = args[args.indexOf('--output-last-message') + 1];",
    "if (args.includes('--output-last-message')) writeFileSync(file, message);",
    'else process.stdout.write(message);',
  ].join('\n'));

  await withWorktree(project, 'native-profile', base, async cwd => {
    for (const [kind, flag, readMode, writeMode] of [
      ['codex', '--sandbox', 'read-only', 'workspace-write'],
      ['agy', '--mode', 'plan', 'accept-edits'],
    ] as const) {
      const adapter = createAgentAdapter(kind);
      const request = {
        cwd, worktreeRoot: cwd, model: 'fixture model',
        prompt: 'Test task', outputPath: join(fixture, 'private-output.json'), timeoutMs: 5_000,
        runtime: { kind, node_script_path: script },
      };
      const writeProfile = { allowed_tools: ['workspace-write'] };
      const readonlyProfile = { allowed_tools: [] };
      for (const stage of ['develop', 'fix'] as const) {
        const response = await adapter.run({ ...request, stage, toolProfile: writeProfile });
        assert.equal(response.exitCode, 0);
        const args = JSON.parse(response.fileOut!) as string[];
        assert.equal(args[args.indexOf(flag) + 1], writeMode);
        assert.ok(!args.includes('--dangerously-skip-permissions'));
        assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
      }
      for (const stage of ['design', 'test', 'review'] as const) {
        await assert.rejects(adapter.run({ ...request, stage, toolProfile: writeProfile }), /develop\/fix/);
        const response = await adapter.run({ ...request, stage, toolProfile: readonlyProfile });
        assert.equal(response.exitCode, 0);
        const args = JSON.parse(response.fileOut!) as string[];
        assert.equal(args[args.indexOf(flag) + 1], readMode);
      }
      await assert.rejects(adapter.run({
        ...request, cwd: project, worktreeRoot: project, stage: 'develop', toolProfile: writeProfile,
      }), /worktree/i);
      await assert.rejects(adapter.run({
        ...request, cwd: project, stage: 'develop', toolProfile: writeProfile,
      }), /cwd/);
    }
    await assert.rejects(createAgentAdapter('agy').run({
      cwd, worktreeRoot: cwd, model: 'fixture model', stage: 'test',
      prompt: 'Test task', outputPath: join(fixture, 'private-output.json'), timeoutMs: 5000,
      toolProfile: { allowed_tools: [] },
      runtime: { kind: 'agy', node_script_path: script, args: ['--mode', 'accept-edits', '{{model}}'] },
    }), /fixed sandbox/);
  });
});
