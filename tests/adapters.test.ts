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

test('environment switches preserve native File-Out and real environment secrets are redacted', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-workflow-redaction-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'native-fixture.mjs'), `
    import { writeFileSync } from 'node:fs';
    const flags = 'network_access=' + process.env.SERVER_AUTHORIZATION_ENABLED_ASK_TO_USE;
    const mode = process.env.AUTH_TOKEN_MODE === 'true';
    writeFileSync(process.argv[3], JSON.stringify({ flags, mode, timedOut: false }));
    process.stderr.write('fixture credential value ' + process.env.API_SECRET_KEY);
  `);
  const result = await runProcess({
    binary: process.execPath, cwd, timeoutMs: 5_000,
    env: {
      ...process.env,
      SERVER_AUTHORIZATION_ENABLED_ASK_TO_USE: 'false',
      AUTH_TOKEN_MODE: 'true',
      AUTH_TOKEN_ENABLED_ASK: 'fixture-switch-value',
      AUTH_TOKEN_FORMAT_FLAG: 'fixture-flag-value',
      API_SECRET_KEY: 'fixture-secret-for-redaction-19',
      API_SECRET_SHORT: 'short12',
      API_SECRET_PLACEHOLDER: 'UnDeFiNeD',
    },
    args: ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createAgentAdapter } from ${JSON.stringify(new URL('../dist/adapters/index.js', import.meta.url).href)};
      import { environmentSecrets, redactText } from ${JSON.stringify(new URL('../dist/adapters/process-tree.js', import.meta.url).href)};
      const secrets = environmentSecrets();
      const credentials = process.env.API_SECRET_KEY;
      assert.ok(secrets.includes(credentials));
      for (const name of [
        'SERVER_AUTHORIZATION_ENABLED_ASK_TO_USE', 'AUTH_TOKEN_MODE', 'AUTH_TOKEN_ENABLED_ASK',
        'AUTH_TOKEN_FORMAT_FLAG', 'API_SECRET_SHORT', 'API_SECRET_PLACEHOLDER',
      ]) {
        assert.ok(!secrets.includes(process.env[name]), name);
      }
      const expected = { flags: 'network_access=false', mode: true, timedOut: false };
      const json = JSON.stringify(expected);
      assert.equal(redactText(json + ' ' + credentials, secrets), json + ' [REDACTED]');
      const response = await createAgentAdapter('zcode').run({
        cwd: process.cwd(), model: 'switch-fixture', prompt: 'Keep network_access=false',
        outputPath: 'file-out.json', timeoutMs: 5_000, toolProfile: { allowed_tools: [] },
        runtime: { kind: 'zcode', node_script_path: 'native-fixture.mjs', args: ['{{model}}', '{{output_path}}'] },
      });
      assert.equal(response.exitCode, 0);
      assert.deepEqual(JSON.parse(response.fileOut), expected);
      assert.equal(response.stderr, 'fixture credential value [REDACTED]');
    `],
  });
  assert.equal(result.exitCode, 0, result.stderr);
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

test('ClaudeAdapter forwards only provider env keys from user settings under --restricted', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'agent-workflow-claude-env-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, '.claude'));
  await writeFile(join(fixture, '.claude', 'settings.json'), JSON.stringify({
    hooks: { PreToolUse: ['should-not-load'] },
    env: {
      ANTHROPIC_BASE_URL: 'https://provider.example.invalid/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'fixture-provider-secret-9999',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'GLM-5.3-Flash[1M]',
      UNRELATED_CUSTOM_VAR: 'ignored',
    },
  }));
  const script = join(fixture, 'fake-claude.mjs');
  await writeFile(script, [
    'const args = process.argv.slice(2);',
    'process.stderr.write("token=" + process.env.ANTHROPIC_AUTH_TOKEN);',
    'process.stdout.write(JSON.stringify({ restricted: args.includes("--restricted"), base: process.env.ANTHROPIC_BASE_URL, mapped: process.env.ANTHROPIC_DEFAULT_SONNET_MODEL, unrelated: process.env.UNRELATED_CUSTOM_VAR ?? null, configured: process.env.ANTHROPIC_AUTH_TOKEN === "fixture-provider-secret-9999" }));',
  ].join('\n'));
  const result = await runProcess({
    binary: process.execPath, cwd: fixture, timeoutMs: 5_000,
    env: { PATH: process.env.PATH, HOME: fixture, ANTHROPIC_DEFAULT_SONNET_MODEL: 'caller-override' },
    args: ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createAgentAdapter } from ${JSON.stringify(new URL('../dist/adapters/index.js', import.meta.url).href)};
      const res = await createAgentAdapter('claude').run({
        cwd: process.cwd(), model: 'sonnet', prompt: 'Inspect', outputPath: 'file-out.json', timeoutMs: 5_000,
        toolProfile: { allowed_tools: [] }, runtime: { kind: 'claude', node_script_path: ${JSON.stringify(script)} },
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.deepEqual(JSON.parse(res.fileOut), {
        restricted: true, base: 'https://provider.example.invalid/anthropic',
        mapped: 'caller-override', unrelated: null, configured: true,
      });
      assert.doesNotMatch(res.stderr, /fixture-provider-secret-9999/);
    `],
  });
  assert.equal(result.exitCode, 0, result.stderr);
});
