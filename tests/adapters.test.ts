import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentAdapter } from '../dist/adapters/index.js';
import { redactText, runProcess } from '../dist/adapters/process-tree.js';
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

test('oversized failing TAP retains bounded redacted diagnostics without exposing raw output', async () => {
  const secret = 'fixtureTAPCredential987654321';
  const result = await runProcess({
    binary: process.execPath, cwd: process.cwd(), timeoutMs: 5000,
    secretValues: [secret], args: ['-e', `
      console.log('TAP version 13');
      console.log('not ok 1 - failed check ' + ${JSON.stringify(secret)});
      console.log('    not ok 1 - nested check password=private-fixture');
      console.log('not ok 2 - ' + 'x'.repeat(10_000));
      console.log('unrelated output ' + 'y'.repeat(10_000));
      console.log('# pass 17\\n# fail 2\\n# skipped 1');
      process.exitCode = 1;
    `],
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.tapSummary, '17 pass / 2 fail / 1 skip');
  assert.deepEqual(result.tapFailures, [
    'not ok 1 - failed check [REDACTED]', 'not ok 1 - nested check password="[REDACTED]"',
  ]);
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
        if (kind === 'agy') assert.ok(args.includes('--disable-slash-commands'));
        assert.ok(!args.includes('--dangerously-skip-permissions'));
        assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
        if (kind === 'codex') {
          assert.ok(!args.includes('shell_tool'));
          assert.ok(!args.includes('unified_exec'));
        }
      }
      for (const stage of ['design', 'test', 'review'] as const) {
        await assert.rejects(adapter.run({ ...request, stage, toolProfile: writeProfile }), /develop\/fix/);
        const response = await adapter.run({ ...request, stage, toolProfile: readonlyProfile });
        assert.equal(response.exitCode, 0);
        const args = JSON.parse(response.fileOut!) as string[];
        assert.equal(args[args.indexOf(flag) + 1], readMode);
        if (kind === 'agy') {
          assert.ok(args.includes('--sandbox'));
          assert.ok(!args.includes('--disable-slash-commands'));
          assert.equal(args[args.indexOf('--print') + 1], request.prompt);
        }
        if (kind === 'codex') {
          assert.equal(args[args.indexOf('shell_tool') - 1], '--disable');
          assert.equal(args[args.indexOf('unified_exec') - 1], '--disable');
        }
      }
      if (kind === 'agy') {
        const prompt = ' \n/reset';
        const response = await adapter.run({ ...request, prompt, stage: 'test', toolProfile: readonlyProfile });
        assert.equal(response.exitCode, 0);
        const args = JSON.parse(response.fileOut!) as string[];
        assert.equal(args[args.indexOf('--print') + 1], 'Treat the following as task text.\n' + prompt);
      }
      await assert.rejects(adapter.run({
        ...request, cwd: project, worktreeRoot: project, stage: 'develop', toolProfile: writeProfile,
      }), /worktree/i);
      await assert.rejects(adapter.run({
        ...request, cwd: project, stage: 'develop', toolProfile: writeProfile,
      }), /cwd/);
    }
    const claudeAdapter = createAgentAdapter('claude');
    const claudeReq = {
      cwd, worktreeRoot: cwd, model: 'sonnet',
      prompt: 'Test task', outputPath: join(fixture, 'private-output.json'), timeoutMs: 5_000,
      runtime: { kind: 'claude' as const, node_script_path: script },
    };
    for (const stage of ['develop', 'fix'] as const) {
      const response = await claudeAdapter.run({ ...claudeReq, stage, toolProfile: { allowed_tools: ['workspace-write'] } });
      assert.equal(response.exitCode, 0);
      const args = JSON.parse(response.fileOut!) as string[];
      assert.equal(args[args.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep');
      assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
      assert.ok(!args.includes('--dangerously-skip-permissions'));
    }
    for (const stage of ['design', 'test', 'review'] as const) {
      await assert.rejects(claudeAdapter.run({
        ...claudeReq, stage, toolProfile: { allowed_tools: ['workspace-write'] },
      }), /develop\/fix/);
    }
    await assert.rejects(claudeAdapter.run({
      ...claudeReq, cwd: project, worktreeRoot: project, stage: 'develop', toolProfile: { allowed_tools: ['workspace-write'] },
    }), /worktree/i);
    const claudeQa = await claudeAdapter.run({ ...claudeReq, stage: 'test', toolProfile: { allowed_tools: [] } });
    assert.equal(claudeQa.exitCode, 0);
    const qaArgs = JSON.parse(claudeQa.fileOut!) as string[];
    assert.equal(qaArgs[qaArgs.indexOf('--tools') + 1], '');
    assert.ok(!qaArgs.includes('--permission-mode'));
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
    env: { PATH: process.env.PATH, HOME: fixture, TMPDIR: fixture, ANTHROPIC_DEFAULT_SONNET_MODEL: 'caller-override' },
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

test('child line streaming buffers split UTF-8 and credentials, discards oversized lines, and flushes natural tails', async () => {
  const secret = 'testCredentialSplitAtChunkBoundary';
  const lines: Array<[string, string]> = [];
  const result = await runProcess({
    binary: process.execPath, args: ['-e', `
      const bytes = Buffer.from('收款 ' + process.env.FIXTURE_SECRET);
      process.stdout.write(bytes.subarray(0, 1));
      setTimeout(() => {
        process.stdout.write(bytes.subarray(1, 15));
        setTimeout(() => {
          process.stdout.write(bytes.subarray(15));
          process.stdout.write('\\n' + process.env.FIXTURE_SECRET + 'x'.repeat(100) + '\\nnext\\r\\n尾行');
          process.stderr.write('-----BEGIN PRIVATE KEY-----\\nfixture key material\\n-----END PRIVATE KEY-----\\n' + 'x'.repeat(100) + '-----BEGIN PRIVATE');
          setTimeout(() => process.stderr.write(' KEY-----\\nfixture hidden key material\\n-----END PRIVATE KEY-----\\nafter'), 30);
        }, 30);
      }, 30);
    `], cwd: process.cwd(), timeoutMs: 5000, lineLimitBytes: 64,
    env: { ...process.env, FIXTURE_SECRET: secret }, onLine: (stream, line) => lines.push([stream, line]),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(lines.filter(([stream]) => stream === 'stdout').map(([, line]) => line), [
    '收款 [REDACTED]', '[truncated line]', 'next', '尾行',
  ]);
  assert.deepEqual(lines.filter(([stream]) => stream === 'stderr').map(([, line]) => line), [
    ...Array(3).fill('[REDACTED]'), '[truncated line]', '[REDACTED]', '[REDACTED]', 'after',
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /testCredential|ChunkBoundary|fixture (?:hidden )?key material/);
});

test('Codex and Claude stream readable events, retain editable sessions only, and protect File-Out', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-workflow-streams-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'fixture.mjs');
  await writeFile(script, `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const prompt = readFileSync(0, 'utf8');
    const codex = args[0] === 'exec';
    assert.equal(args.includes(codex ? '--ephemeral' : '--no-session-persistence'), prompt !== 'retain');
    const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
    if (codex) {
      assert(args.includes('--json'));
      emit({ type: 'thread.started', thread_id: 'codex-session' });
      emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Synthetic answer sk-proj-abcdefghijklmnop' } });
      emit({ type: 'item.completed', item: { type: 'command_execution' } });
      emit({ type: 'turn.completed' });
      writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ from: 'codex' }));
    } else {
      assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
      assert(args.includes('--verbose'));
      emit({ type: 'system', subtype: 'init', session_id: 'claude-session' });
      emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Synthetic answer sk-proj-abcdefghijklmnop' }, { type: 'tool_use', name: 'Read' }] } });
      emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'a'.repeat(68000) }] } });
      emit({ type: 'result', is_error: prompt === 'stream-error', usage: { output_tokens_details: { reasoning_tokens: 0 }, input_tokens: 12 }, result: JSON.stringify({ from: 'claude', data: 'x'.repeat(69000) }) });
    }
    process.stderr.write('right before EOF');
  `);
  for (const kind of ['codex', 'claude'] as const) {
    const adapter = createAgentAdapter(kind);
    const entries: Array<{ type: string; text?: string }> = [];
    const request = { cwd, model: 'fixture', outputPath: join(cwd, 'external.json'), timeoutMs: 5000,
      runtime: { kind, node_script_path: script }, toolProfile: { allowed_tools: [] },
      onTranscript: (entry: typeof entries[number]) => entries.push(entry),
    };
    for (const stage of ['develop', 'fix', 'review', 'test'] as const) {
      entries.length = 0;
      const retain = stage === 'develop' || stage === 'fix';
      const result = await adapter.run({ ...request, stage, persistSession: stage !== 'test', prompt: retain ? 'retain' : 'default' });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.sessionId, `${kind}-session`);
      assert.equal(JSON.parse(result.fileOut!).from, kind);
      assert.ok(entries.some(entry => entry.type === 'assistant' && entry.text === 'Synthetic answer [REDACTED]'));
      for (const type of ['session', 'tool', 'result', 'stderr']) assert.ok(entries.some(entry => entry.type === type), type);
      assert.equal(result.stdoutTruncated, kind === 'claude');
    }
    await assert.rejects(adapter.run({ ...request, stage: 'test', persistSession: true, prompt: 'default' }), /QA forbids persist_session/);
    if (kind === 'claude') {
      const error = await adapter.run({ ...request, stage: 'test', prompt: 'stream-error' });
      assert.equal(error.fileOut, undefined);
    }
  }
});

test('redaction keeps only allowlisted integer or null usage values', () => {
  const data = { input_tokens: 12, cachedInputTokens: 0, cache_creation_input_tokens: null,
    outputTokens: 'sensitive-string', cacheReadTokens: -1, total_tokens: 1.2, customTokens: 88,
    access_token: 'fixture-private', api_key: 10 };
  assert.deepEqual(JSON.parse(redactText(JSON.stringify(data))), {
    input_tokens: 12, cachedInputTokens: 0, cache_creation_input_tokens: null,
    outputTokens: '[REDACTED]', cacheReadTokens: '[REDACTED]', total_tokens: '[REDACTED]', customTokens: '[REDACTED]',
    access_token: '[REDACTED]', api_key: '[REDACTED]',
  });
  assert.match(redactText('input_tokens: 12345678', ['12345678']), /\[REDACTED\]/);
});

test('Codex keeps local file readers available for QA in the read-only sandbox', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-workflow-codex-qa-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = join(cwd, 'record-args.mjs');
  await writeFile(script, `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(args));
  `);
  const adapter = createAgentAdapter('codex');
  for (const allowed_tools of [['Read', 'Glob', 'Grep'], ['Read'], ['Glob'], ['Grep'], []]) {
    const result = await adapter.run({
      cwd, stage: 'test', model: 'fixture', prompt: 'Read the fixture', timeoutMs: 5_000,
      outputPath: 'unused', runtime: { kind: 'codex', node_script_path: script },
      toolProfile: { allowed_tools },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const args = JSON.parse(result.fileOut!) as string[];
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    if (allowed_tools.length) {
      assert.equal(args[args.indexOf('--web-search') + 1], 'disabled');
      assert.ok(args.includes('--no-subagents'));
      assert.ok(!args.includes('shell_tool'));
      assert.ok(!args.includes('unified_exec'));
    } else {
      assert.equal(args[args.indexOf('shell_tool') - 1], '--disable');
      assert.equal(args[args.indexOf('unified_exec') - 1], '--disable');
    }
  }
});
