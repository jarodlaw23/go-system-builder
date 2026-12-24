import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import YAML from 'yaml';
import { createAgentAdapter } from '../dist/adapters/index.js';
import { environmentSecrets, isSensitiveKey, REDACTED, redactText, runProcess } from '../dist/adapters/process-tree.js';
import { deliveryRecipe, type DeliveryRecipe } from '../dist/cli/workflows.js';
import type { AgentConfig } from '../dist/config/loader.js';
import { assembleStageContext, safePromptText, stripRedactedKeyPrefixes } from '../dist/engine/prompt-builder.js';
import { runDelivery } from '../dist/engine/runner-delivery.js';
import { FileStateStore } from '../dist/engine/store.js';
import { git, headSha } from '../dist/integrations/git.js';
import { LocalTaskBackend, type TaskSpec } from '../dist/integrations/task-backend.js';

async function scratch(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'workflow-redaction-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('sensitive keys match word suffixes and API key segments across case and digit boundaries', () => {
  for (const key of [
    'secretary', 'secretary_corp_registered_address', 'SECRETARY_NAME', 'companySecretary', 'secretarial',
    'tokenizer', 'tokenized', 'primaryKey', 'plan_key', 'api_version',
  ]) {
    assert.equal(isSensitiveKey(key), false, key);
    const text = `${key}='ordinary business value'`;
    assert.equal(redactText(text), text, key);
  }
  for (const key of [
    'secret', 'secrets', 'client_secret', 'clientSecret', 'JWT_SECRET', 'SECRET2', 'JWT_SECRET2', 'SECRETKEY',
    'AWS_SECRETKEY', 'api_key', 'api_keys', 'apiKeys', 'MYAPI_KEY', 'apikey', 'token', 'tokens', 'customTokens',
    'TOKEN1', 'password', 'PASSWORD2', 'passwd', 'credential', 'credentials', 'authorization', 'authorizations',
  ]) {
    assert.equal(isSensitiveKey(key), true, key);
    assert.equal(redactText(`${key}='fixture value'`), `${key}="${REDACTED}"`, key);
  }
  assert.deepEqual(environmentSecrets({
    SECRETARY_NAME: 'ordinary company name', JWT_SECRET2: 'synthetic env value', AWS_SECRETKEY: 'another env value',
    TOKEN_ENABLED: 'configured', API_KEY_MODE: 'configured', SECRET_FLAG: 'configured', AUTH_TOKEN: 'disabled',
  }), ['synthetic env value', 'another env value']);
});

test('text scanning continues through ordinary field values and preserves only exact telemetry keys', () => {
  for (const input of [
    JSON.stringify({ message: "reason: password='fixture material'" }),
    'Error: password=fixture-material',
    'https://example.invalid/?foo=1&access_token=fixture-material',
    'reference: value "token" : "fixture material"',
  ]) {
    const output = redactText(input);
    assert(output.includes(REDACTED));
    assert.doesNotMatch(output, /fixture/);
  }
  const longOrdinaryKey = 'A'.repeat(50_000) + ': ordinary';
  assert.equal(redactText(longOrdinaryKey), longOrdinaryKey);

  const counters = Object.fromEntries([
    'thinking_tokens', 'ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens', 'cacheReadInputTokens',
    'cacheCreationInputTokens', 'maxOutputTokens', 'thinkingTokens', 'cacheCreationEphemeral5mInputTokens',
    'cacheCreationEphemeral1hInputTokens', 'reasoning_tokens', 'reasoningTokens', 'cached_tokens', 'cachedTokens',
    'max_output_tokens', 'prompt_tokens', 'completion_tokens', 'promptTokens', 'completionTokens',
  ].map((key, i) => [key, i % 3 === 0 ? null : i - 1]));
  assert.deepEqual(JSON.parse(redactText(JSON.stringify({
    ...counters, customTokens: 2, outputTokens: -1, inputTokens: '2', total_tokens: 1.25,
  }))), { ...counters, customTokens: REDACTED, outputTokens: REDACTED, inputTokens: REDACTED, total_tokens: REDACTED });
  const maskedCount = redactText('thinking_tokens: 12345', ['234']);
  assert(maskedCount.includes(REDACTED));
  assert.doesNotMatch(maskedCount, /234/);
});

test('prompt sanitizers retain ordinary keys and remove sensitive placeholder prefixes in all quote styles', () => {
  const parts = ['SECRET2', 'apiKeys', 'customTokens'].map((key, i) =>
    `${key}=${['"', "'", ''][i]}${REDACTED}${['"', "'", ''][i]}`);
  const text = [...parts, `secretary: ${REDACTED}`].join(' ');
  const expected = [REDACTED, REDACTED, REDACTED, `secretary: ${REDACTED}`].join(' ');
  assert.equal(stripRedactedKeyPrefixes(text), expected);
  assert.equal(safePromptText(text, []), expected);
});

test('JSON lines retain structure, redact nested content and restrict telemetry values and containers', async () => {
  const privateValue = 'first segment\nsecond "segment"';
  const deepValue = Array.from({ length: 70 }).reduce<unknown>(inner => [inner], 'beyond limit');
  const event = {
    secretary_corp_registered_address: "Company's registered office",
    message: "description: password='fixture material'",
    usage: {
      input_tokens: 0, completionTokens: null, thinkingTokens: 12345, outputTokens: Number.MAX_SAFE_INTEGER + 1,
      output_tokens_details: { reasoning_tokens: 7, customTokens: 2 },
      promptTokensDetails: { cachedTokens: 4 },
      input_tokens_details: [{ cached_tokens: 3 }], completionTokensDetails: 'fixture material',
    },
    secrets: ['fixture list'],
    credentials: { harmless: 'fixture object' },
    records: [{ detail: privateValue }, 'first segment'],
    [privateValue]: 'safe value',
    ['__proto__']: { credential: 'fixture prototype' },
    deepValue,
  };
  const crossingSyntax = ',"second":';
  const lines: string[] = [];
  const result = await runProcess({
    binary: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], cwd: process.cwd(),
    stdin: `\x1b[33m${JSON.stringify(event)}\x1b[0m\r\n{"first":1,"second":2}\n{broken: password='fixture malformed'}`,
    timeoutMs: 5000, secretValues: [privateValue, '234', crossingSyntax],
    onLine: (_stream, line) => lines.push(line),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(lines.length, 3);
  const parsed = JSON.parse(lines[0]!);
  assert.equal(parsed.secretary_corp_registered_address, event.secretary_corp_registered_address);
  assert.equal(parsed.message, `description: password="${REDACTED}"`);
  assert.deepEqual(parsed.usage, {
    input_tokens: 0, completionTokens: null, thinkingTokens: REDACTED, outputTokens: REDACTED,
    output_tokens_details: { reasoning_tokens: 7, customTokens: REDACTED },
    promptTokensDetails: { cachedTokens: 4 }, input_tokens_details: REDACTED, completionTokensDetails: REDACTED,
  });
  assert.equal(parsed.secrets, REDACTED);
  assert.equal(parsed.credentials, REDACTED);
  assert.deepEqual(parsed.records, [{ detail: REDACTED }, REDACTED]);
  assert.equal(parsed[REDACTED], 'safe value');
  assert(Object.hasOwn(parsed, '__proto__'));
  assert.deepEqual(parsed.__proto__, { credential: REDACTED });
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  let deep = parsed.deepValue;
  for (let i = 0; i < 64; i++) deep = deep[0];
  assert.equal(deep, REDACTED);
  assert.equal(lines[1], `{"first":1${REDACTED}2}`);
  assert(lines[2]!.includes(REDACTED));
  assert.doesNotMatch(lines.join('\n'), /fixture|first segment|beyond limit|\x1b/);
});

test('Claude stream JSON preserves ordinary file output and rejects redacted or sensitive output', async t => {
  const cwd = await scratch(t);
  const script = join(cwd, 'claude-fixture.mjs');
  await writeFile(script, `
    import { readFileSync } from 'node:fs';
    const mode = readFileSync(0, 'utf8');
    const replies = {
      ordinary: { summary: "The secretary='Company Office' field was reviewed." },
      masked: { summary: "Error: password='fixture material'" },
      structured: { credentials: { ordinary: 'fixture object' }, secrets: ['fixture list'] },
    };
    const usage = { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 3, thinking_tokens: 4 };
    console.log(JSON.stringify({ type: 'result', usage, session_id: 'v052-fixture', result: JSON.stringify(replies[mode]) }));
  `);
  const adapter = createAgentAdapter('claude');
  const run = (prompt: string) => adapter.run({
    cwd, prompt, timeoutMs: 5000, stage: 'test', model: 'fixture', outputPath: join(cwd, 'unused.json'),
    runtime: { kind: 'claude', node_script_path: script, config_dir: cwd }, toolProfile: { allowed_tools: [] },
  });
  const ordinary = await run('ordinary');
  assert.equal(ordinary.exitCode, 0);
  assert.equal(ordinary.sessionId, 'v052-fixture');
  assert.deepEqual(JSON.parse(ordinary.fileOut!), { summary: "The secretary='Company Office' field was reviewed." });
  assert.equal(ordinary.usage?.inputTokens, 12);
  for (const mode of ['masked', 'structured']) {
    const result = await run(mode);
    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, 'v052-fixture');
    assert.equal(result.fileOut, undefined);
  }
});

test('private fix File-Out discards unsafe diagnostic paths and protects the rest of the receipt', async t => {
  const cwd = await scratch(t);
  const script = join(cwd, 'private-fixture.mjs');
  const previous = process.env.FIXTURE_PRIVATE_SECRET;
  process.env.FIXTURE_PRIVATE_SECRET = 'fixture-private-path-material';
  t.after(() => {
    if (previous === undefined) delete process.env.FIXTURE_PRIVATE_SECRET;
    else process.env.FIXTURE_PRIVATE_SECRET = previous;
  });
  await writeFile(script, `
    import { writeFileSync } from 'node:fs';
    const [, , mode, output] = process.argv;
    const material = process.env.FIXTURE_PRIVATE_SECRET;
    const reply = { completed: false, blocked_reason: mode === 'reason' ? material : 'Needs another file.',
      blocked_files: ['src/allowed.ts', 'src/' + material] };
    const encoded = JSON.stringify(reply).replaceAll(material, String.fromCharCode(92) + 'u0066' + material.slice(1));
    writeFileSync(output, encoded);
  `);
  const adapter = createAgentAdapter('zcode');
  const run = (stage: 'fix' | 'test', model: string) => adapter.run({
    cwd, stage, model, prompt: 'Return a diagnostic receipt.', timeoutMs: 5000, outputPath: join(cwd, 'unused.json'),
    runtime: { kind: 'zcode', node_script_path: script, args: ['{{model}}', '{{output_path}}'] },
    toolProfile: { allowed_tools: [] },
  });
  const fix = await run('fix', 'path');
  assert.equal(fix.exitCode, 0);
  assert.deepEqual(JSON.parse(fix.fileOut!), {
    completed: false, blocked_reason: 'Needs another file.', blocked_files: ['src/allowed.ts'],
  });
  assert.equal((await run('fix', 'reason')).fileOut, undefined);
  assert.equal((await run('test', 'path')).fileOut, undefined);
});

test('context and 64 KiB QA envelope shed replaceable text before the diff', async t => {
  const repo = await scratch(t);
  const capture = join(repo, 'prompt.json');
  const script = join(repo, 'qa.mjs');
  const task: TaskSpec = {
    plan_key: 'qa.audit', title: 'Audit receipt', depth: 'feature', risks: [], depends_on: [],
    write_paths: ['receipt.txt'], description: 'x'.repeat(38_000),
    acceptance: [{ id: 'AC-1', command: 'verify', required: true, description: 'Check the receipt.' }],
  };
  await git(repo, ['init', '-q', '--initial-branch=main']);
  const commit = async () => {
    await git(repo, ['add', '.']);
    await git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '-qm', 'Test fixture']);
    return headSha(repo);
  };
  await mkdir(join(repo, 'docs', 'solutions'), { recursive: true });
  await mkdir(join(repo, '.agents', 'skills', 'project-test'), { recursive: true });
  await mkdir(join(repo, '.agents', 'references'), { recursive: true });
  for (const name of ['design-router-and-tracks', 'domain-modeling', 'database-change']) {
    await writeFile(join(repo, '.agents', 'references', name + '.md'), 'reference '.repeat(250));
  }
  await writeFile(join(repo, '.agents', 'skills', 'project-test', 'SKILL.md'), 'guide '.repeat(850));
  await writeFile(join(repo, 'docs', 'solutions', 'receipt.md'), 'receipt solution '.repeat(250));
  await writeFile(join(repo, 'design.md'), 'audit design '.repeat(850));
  await writeFile(join(repo, '.gitignore'), '/.agent-runtime/\n/prompt.json\n/qa.mjs\n');
  await writeFile(join(repo, 'receipt.txt'), 'original receipt\n');
  const baseSha = await commit();
  await writeFile(join(repo, 'receipt.txt'), 'updated receipt ' + 'x'.repeat(7_000) + '\noutput_tokens: 30,\n' + 'x'.repeat(800) + '\n');
  const candidateSha = await commit();
  const approval = { designRef: 'design.md', specRevision: baseSha };
  await new LocalTaskBackend(repo).syncPlanByKey(approval, [task]);
  const options = { repo, cwd: repo, stage: 'test' as const, task, approval, baseSha, candidateSha, runId: 'v052',
    store: new FileStateStore(repo) };
  const full = await assembleStageContext(options);
  const { matched_references, compound_solutions, skill_guide, ...essential } = full;
  assert(matched_references?.length && compound_solutions?.length && skill_guide);
  const audit = essential.candidate_audit!;
  assert.match(audit.diff, /\+updated receipt/);
  const budget = Buffer.byteLength(JSON.stringify(essential));
  const compact = await assembleStageContext({ ...options, maxPackBytes: budget });
  assert.deepEqual(compact, essential);
  const tighter = await assembleStageContext({ ...options, maxPackBytes: budget - 600 });
  assert.equal(tighter.candidate_audit?.diff_truncated, true);
  assert(tighter.candidate_audit.diff.length > 0 && audit.diff.startsWith(tighter.candidate_audit.diff));
  assert(Buffer.byteLength(JSON.stringify(tighter)) <= budget - 600);
  const target = audit.diff.indexOf('output_tokens:') + 'output_tokens:'.length;
  const atSeparator = await assembleStageContext({ ...options, maxPackBytes: budget - audit.diff.length + target + 64 });
  assert.equal(atSeparator.candidate_audit?.diff, audit.diff.slice(0, target - 1));
  assert.equal(atSeparator.candidate_audit?.diff_truncated, true);

  await writeFile(script, `
    import { readFileSync, writeFileSync } from 'node:fs';
    const raw = readFileSync(0, 'utf8');
    writeFileSync(${JSON.stringify(capture)}, raw);
    const p = JSON.parse(raw);
    const proof = p.directives.evidence.find(entry => Object.hasOwn(entry, 'exit_code'));
    console.log(JSON.stringify({
      request_id: p.request_id, tested_commit: p.candidate_sha, build_id: p.directives.build_id,
      summary: "已核对 secretary 字段及收据。", status: 'passed',
      acceptance: [{ acceptance_id: 'AC-1', executed: true, status: 'passed', producer: proof.producer,
        runner_host: p.identity.actual_host, actual_runtime: p.identity.actual_runtime,
        actual_model: p.identity.actual_model, evidence_ref: proof.evidence_ref }],
    }));
  `);
  const noop = { command: process.execPath, args: ['-e', ''] };
  const profile = { agent_host: 'local', tool_profile: 'ro', execution_target: 'local', environment_target: 'local',
    runtime: 'fixture', model: 'fixture' };
  const config = {
    default_profile: 'qa', dispatcher_host: hostname(), profiles: { qa: profile, dev: profile },
    runtimes: { fixture: { kind: 'generic-cli', node_script_path: script, args: ['{{model}}'] } },
    agent_hosts: { local: { kind: 'local' } }, tool_profiles: { ro: { allowed_tools: [] } },
    execution_targets: { local: { kind: 'local', commands: { verify: { binary_path: noop.command, args: noop.args } } } },
    environment_targets: { local: { kind: 'isolated_test', expected_build_id: 'fixture-build',
      prepare: noop, reset_data: noop, teardown: noop, verify_identity: {
        command: process.execPath, args: ['-e', `console.log(JSON.stringify({
          candidate_sha: require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          build_id: 'fixture-build'
        }))`],
      } } },
  } as AgentConfig;
  const recipe: DeliveryRecipe = {
    planKey: task.plan_key, baseSha, candidateSha, developProfile: 'dev', testProfile: 'qa',
    developer: { actual_runtime: 'fixture', actual_model: 'developer', actual_host: 'fixture-host' },
    selfCheckCommand: 'verify', fixedCheckCommands: ['verify'], supplementCommands: [],
  };
  const { input, actions } = await deliveryRecipe(repo, config, recipe, true);
  const state = await runDelivery({ ...input, runId: 'v052' }, {
    ...actions,
    async check(...args) {
      const receipt = await actions.check(...args);
      return { ...receipt, secretary_corp_registered_address: 'Company Office', SECRET2: 'fixture receipt material' };
    },
  });
  assert.equal(state.stage, 'AwaitingMerge', state.reason);
  const prompt = await readFile(capture, 'utf8');
  const envelope = JSON.parse(prompt);
  assert(Buffer.byteLength(JSON.stringify({ ...envelope, context_pack: full })) > 64 * 1024);
  assert(Buffer.byteLength(prompt) <= 64 * 1024);
  assert.equal(envelope.context_pack.matched_references, undefined);
  assert.equal(envelope.context_pack.candidate_audit.diff_truncated, false);
  assert.equal(envelope.context_pack.candidate_audit.diff === audit.diff, true);
  const { evidence_ref } = envelope.directives.evidence.find((entry: object) => Object.hasOwn(entry, 'exit_code'));
  const receipt = JSON.parse((await options.store.readArtifact(state.runId, evidence_ref))!);
  assert.equal(receipt.secretary_corp_registered_address, 'Company Office');
  assert.equal(receipt.SECRET2, REDACTED);
});

test('GitLab template fixes fetch settings and clears stale artifacts before invalid parameters exit', async t => {
  const template = YAML.parse(await readFile(new URL('../templates/ci/gitlab-ci.yml', import.meta.url), 'utf8'));
  const job = template['workflow-verify'];
  assert.deepEqual(job.variables, {
    GIT_STRATEGY: 'fetch', GIT_DEPTH: '0', GIT_CLEAN_FLAGS: '-ffdx', GIT_FETCH_EXTRA_FLAGS: '--prune --quiet --no-tags',
  });
  assert.match(job.script[0], /^set -eu\nrm -rf -- workflow\n/);
  assert.equal(job.artifacts.when, 'always');
  const cwd = await scratch(t);
  await mkdir(join(cwd, 'workflow'));
  await writeFile(join(cwd, 'workflow', 'receipt.json'), '{}');
  const script = join(cwd, 'job.sh');
  await writeFile(script, job.script[0]);
  const result = spawnSync('bash', [script], { cwd, env: { ...process.env, VERIFY_COMMAND_ID: 'unregistered' } });
  assert.equal(result.status, 64, result.stderr.toString());
  await assert.rejects(readFile(join(cwd, 'workflow', 'receipt.json')), { code: 'ENOENT' });
});
