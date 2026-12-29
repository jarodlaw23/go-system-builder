import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createAgentAdapter } from '../dist/adapters/index.js';
import { loadConfig, quotaAdvice } from '../dist/config/loader.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workflow-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.workflow'));
  return root;
}

test('doctor probes isolated Claude backends and Codex homes without inheriting workflow credentials', async t => {
  const root = await fixture(t), global = join(root, 'global.yaml'), override = join(root, 'override.yaml');
  for (const name of ['.claude', 'first', 'second', 'linked', 'codex-home']) await mkdir(join(root, name));
  for (const [name, model] of [['.claude', 'wrong-default'], ['first', 'first-alias'], ['second', 'second-alias']]) {
    await writeFile(join(root, name, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_API_KEY: 'fixture-provider-credential',
      CLAUDE_CODE_EFFORT_LEVEL: 'low', GITLAB_TOKEN: 'fixture-workflow-credential',
    } }));
  }
  await symlink(join(root, 'first/settings.json'), join(root, 'linked/settings.json'));
  await writeFile(global, `
qa: { runtime: claude-first, model: first, effort: max }
runtimes:
  claude-first: { kind: claude, node_script_path: fixture.mjs, config_dir: ~/first }
  claude-second: { kind: claude, node_script_path: fixture.mjs, config_dir: second }
  claude-linked: { kind: claude, node_script_path: fixture.mjs, config_dir: linked }
  codex-private: { kind: codex, node_script_path: fixture.mjs, config_dir: ~/codex-home }
checks: {}
`);
  await writeFile(join(root, 'fixture.mjs'), `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    const option = key => args[args.indexOf(key) + 1];
    const model = option('--model');
    const env = process.env;
    assert.equal(env.GITLAB_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.CLAUDE_CODE_FOREIGN_SETTING, undefined);
    const reply = JSON.stringify({ value: readFileSync('probe.txt', 'utf8') });
    if (args[0] === 'exec') {
      assert.equal(env.CODEX_HOME, join(env.HOME, 'codex-home'));
      assert.equal(option('--sandbox'), 'read-only');
      writeFileSync(option('--output-last-message'), reply);
    } else {
      assert.equal(env.CLAUDE_CONFIG_DIR, join(env.HOME, model));
      assert.equal(option('--effort'), 'max');
      assert.equal(option('--tools'), 'Read,Glob,Grep');
      assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, model === 'linked' ? undefined : model + '-alias');
      assert.equal(env.ANTHROPIC_API_KEY, model === 'linked' ? undefined : 'fixture-provider-credential');
      console.log(JSON.stringify({ type: 'result', is_error: false, result: reply }));
    }
  `);
  for (const [runtime, model, effort] of [
    ['claude-first', 'first', 'max'], ['claude-second', 'second', 'max'],
    ['claude-linked', 'linked', 'max'], ['codex-private', 'codex', 'high'],
  ]) {
    await writeFile(override, `qa: { runtime: ${runtime}, model: ${model}, effort: ${effort} }`);
    const result = spawnSync(process.execPath, ['dist/cli/index.js', 'doctor', '--project', root, '--global', global,
      '--probe-qa', '--override', override], { encoding: 'utf8', env: {
        ...process.env, HOME: root, CLAUDE_CONFIG_DIR: '/ambient-claude', CODEX_HOME: '/ambient-codex',
        GITLAB_TOKEN: 'ambient-workflow-credential', ANTHROPIC_AUTH_TOKEN: 'ambient-provider-auth',
        ANTHROPIC_API_KEY: 'ambient-provider-key', ANTHROPIC_DEFAULT_SONNET_MODEL: 'ambient-alias',
        CLAUDE_CODE_FOREIGN_SETTING: 'ambient-setting', CLAUDE_CODE_EFFORT_LEVEL: 'low',
      } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /QA probe: OK/);
    assert.doesNotMatch(result.stdout + result.stderr, /(?:ambient|fixture)-(?:claude|codex|workflow|provider)/);
  }
});

test('profile fields follow layer order across both syntaxes and doctor shows effective requests', async t => {
  const projectRoot = await fixture(t);
  const globalPath = join(projectRoot, 'global.yaml'), overridePath = join(projectRoot, 'once.yaml');
  const project = join(projectRoot, '.workflow/project.yaml');
  await writeFile(globalPath, `
dev: { runtime: codex, model: original, effort: medium }
qa: { runtime: claude, model: alias, effort: low, where: local }
fix: { runtime: codex, model: repair }
auto_fix: false
checks: { test: [node, '--version'] }
runtimes:
  codex: { kind: codex, binary_path: node, probe_args: ['--version'] }
  claude: { kind: claude, binary_path: node, probe_args: ['--version'] }
`);
  await writeFile(join(projectRoot, '.workflow/agents.yaml'), `
agent_hosts: { selected: { kind: local } }
tool_profiles: { limited: { allowed_tools: [Read] } }
execution_targets: { local: { kind: mock } }
profiles:
  qa: { agent_host: selected, tool_profile: limited, execution_target: local, environment_target: isolated-dev }
`);
  await writeFile(project, 'dev: { model: project, build_id: app }\nqa: { model: project-alias }');
  await writeFile(overridePath, 'profiles: { dev: { model: once, effort: high } }\nqa: { model: once-alias }');
  const base = await loadConfig({ projectRoot, globalPath });
  const effective = await loadConfig({ projectRoot, globalPath, overridePath });
  const { dev, qa, fix } = effective.config.profiles;
  assert.equal(base.config.profiles.dev.model, 'project');
  assert.deepEqual(dev, { ...base.config.profiles.dev, model: 'once', effort: 'high' });
  assert.deepEqual(qa, { runtime: 'claude', model: 'once-alias', effort: 'low', agent_host: 'selected',
    tool_profile: 'limited', execution_target: 'local', environment_target: 'isolated-dev' });
  assert.equal(fix.model, 'repair');
  assert.equal(effective.config.auto_fix, false);
  const doctor = () => spawnSync(process.execPath, ['dist/cli/index.js', 'doctor', '--project', projectRoot,
    '--global', globalPath, '--override', overridePath], { encoding: 'utf8', env: { ...process.env, HOME: projectRoot } });
  const result = doctor();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dev: codex:once .*effort=high.*model=override.*effort=override/);
  assert.match(result.stdout, /qa: claude:once-alias .*effort=low.*runtime=global.*model=override.*effort=global/);
  assert.match(result.stdout, /fix: codex:repair .*客户端默认.*自动返修已关闭/);
  assert.match(result.stdout, /实际推理强度未知/);
  await writeFile(overridePath, 'dev: { model: once, effort: high }\nprofiles: { qa: { model: once-alias } }');
  assert.equal((await loadConfig({ projectRoot, globalPath, overridePath })).config_hash, effective.config_hash);
  await writeFile(overridePath, 'dev: { effort: low }');
  assert.notEqual((await loadConfig({ projectRoot, globalPath, overridePath })).config_hash, base.config_hash);
  await writeFile(overridePath, 'qa: { effort: minimal }');
  assert.match(doctor().stdout, /qa: .*不支持.*effort=minimal/);
  await writeFile(overridePath, 'qa: { effort: "--tools" }');
  await assert.rejects(loadConfig({ projectRoot, globalPath, overridePath }), /Invalid agent-config/);
});

test('native and custom launchers receive explicit effort as argv while QA remains read-only', async t => {
  const cwd = await fixture(t), script = join(cwd, 'record.mjs');
  const prior = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'medium';
  t.after(() => {
    if (prior === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = prior;
  });
  await writeFile(script, `import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args.includes('--restricted')) args.push('env=' + process.env.CLAUDE_CODE_EFFORT_LEVEL);
    if (args.includes('--output-last-message')) writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(args));
    else console.log(JSON.stringify(args));`);
  const common = { cwd, stage: 'test' as const, model: 'example alias', prompt: 'test', timeoutMs: 5000,
    outputPath: 'unused', toolProfile: { allowed_tools: ['Read'] } };
  for (const kind of ['codex', 'claude', 'agy', 'generic-cli', 'zcode'] as const) {
    const adapter = createAgentAdapter(kind);
    const args = kind === 'generic-cli' || kind === 'zcode' ? ['{{model}}', '{{effort}}', '{{allowed_tools}}'] : undefined;
    const runtime = { kind, node_script_path: script, args };
    const { fileOut } = await adapter.run({ ...common, runtime, effort: 'high' });
    const argv = JSON.parse(fileOut!);
    if (args) {
      assert.deepEqual(argv, ['example alias', 'high', 'Read']);
      await assert.rejects(adapter.run({ ...common, runtime }), /requires an explicit profile effort/);
      await assert.rejects(adapter.run({ ...common, runtime: { ...runtime, args: args.slice(0, 2) }, effort: 'high' }), /allowed_tools/);
      await assert.rejects(adapter.run({ ...common, runtime: { ...runtime, args: ['{{model}}', '{{allowed_tools}}'] },
        effort: 'high' }), /standalone .*effort/);
      await assert.rejects(adapter.run({ ...common, runtime, effort: 'high', toolProfile: { allowed_tools: ['Write'] } }), /read-only/);
    } else {
      if (kind === 'codex') {
        assert.ok(argv.includes('model_reasoning_effort="high"'));
        assert.equal(argv[argv.indexOf('--sandbox') + 1], 'read-only');
      } else assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
      if (kind === 'claude') assert.equal(argv[argv.indexOf('--tools') + 1], 'Read');
      if (kind === 'agy') assert.equal(argv[argv.indexOf('--mode') + 1], 'plan');
      const defaults = (await adapter.run({ ...common, runtime })).fileOut!;
      assert.doesNotMatch(defaults, /effort/);
      if (kind === 'claude') {
        assert.ok(argv.includes('env=undefined'));
        assert.match(defaults, /env=medium/);
        assert.equal(process.env.CLAUDE_CODE_EFFORT_LEVEL, 'medium');
      }
    }
  }
});

test('quota diagnostics require explicit exhaustion and only suggest compatible channels', async t => {
  const cwd = await fixture(t), script = join(cwd, 'failure.mjs');
  const runtime = { kind: 'claude' as const, node_script_path: script };
  const run = () => createAgentAdapter('claude').run({ cwd, runtime, model: 'alias', prompt: 'test',
    timeoutMs: 5000, outputPath: 'unused', toolProfile: { allowed_tools: [] } });
  await writeFile(script, 'console.error("HTTP 401 network failure checking quota"); process.exit(1)');
  assert.equal((await run()).quotaExceeded, false);
  await writeFile(script, 'console.error("Disk quota exceeded"); process.exit(1)');
  assert.equal((await run()).quotaExceeded, false);
  await writeFile(script, 'console.log(JSON.stringify({ type: "result", is_error: true, result: "insufficient_quota" }))');
  assert.equal((await run()).quotaExceeded, true);
  for (const [message, expected] of [
    ['API Error: Request rejected (429) · [已达到 5 小时的使用上限。您的限额将在稍后重置。]', true],
    ['API Error: Request rejected (429)', false], ['Not logged in · Please run /login', false],
  ] as const) {
    await writeFile(script, `console.log(JSON.stringify({ type: "result", is_error: true, result: ${JSON.stringify(message)} }))`);
    assert.equal((await run()).quotaExceeded, expected, message);
  }
  const globalPath = join(cwd, 'global.yaml');
  await writeFile(globalPath, 'dev: { runtime: codex, model: original }\nqa: { runtime: claude, model: alias }\nchecks: {}');
  const { config } = await loadConfig({ projectRoot: cwd, globalPath });
  const overridePath = join(cwd, 'repair.yaml');
  await writeFile(overridePath, 'fix: { effort: low }');
  const override = await loadConfig({ projectRoot: cwd, globalPath, overridePath });
  assert.deepEqual(override.config.profiles.fix, { ...config.profiles.dev, effort: 'low' });
  assert.match(quotaAdvice(config, 'qa'), /等待.*--override.*profiles.qa/);
  assert.doesNotMatch(quotaAdvice(config, 'qa'), /codex:original/);
  config.profiles.backup = { ...config.profiles.qa, runtime: 'codex', model: 'review' };
  assert.match(quotaAdvice(config, 'qa'), /codex:review.*未验证/);
  assert.equal(config.profiles.qa.model, 'alias');
});

test('Codex model limits and one-shot effort clearing survive profile expansion and native invocation', async t => {
  const projectRoot = await fixture(t);
  const globalPath = join(projectRoot, 'global.yaml'), overridePath = join(projectRoot, 'once.yaml');
  const project = join(projectRoot, '.workflow/project.yaml');
  const initial = 'dev: { model: gpt-6.2-sol }\nprofiles: { qa: { effort: medium } }';
  await writeFile(globalPath, `
dev: { runtime: codex, model: older, effort: high }
qa: { runtime: codex, model: gpt-6.2-sol, effort: low }
checks: {}
runtimes: { codex: { kind: codex, binary_path: node, probe_args: ['--version'] } }
`);
  await writeFile(project, initial);
  const before = await loadConfig({ projectRoot, globalPath });
  const doctor = () => spawnSync(process.execPath, ['dist/cli/index.js', 'doctor', '--project', projectRoot,
    '--global', globalPath, '--override', overridePath], { encoding: 'utf8' });
  const script = join(projectRoot, 'record.mjs');
  await writeFile(script, `import { writeFileSync } from 'node:fs';
    writeFileSync(process.argv[process.argv.indexOf('--output-last-message') + 1], JSON.stringify(process.argv));`);
  const run = (model: string, effort?: string) => createAgentAdapter('codex').run({
    runtime: { kind: 'codex', node_script_path: script }, model, effort, cwd: projectRoot,
    prompt: 'test', timeoutMs: 5000, outputPath: 'unused', toolProfile: { allowed_tools: [] },
  });
  for (const effort of ['max', 'ultra']) {
    await writeFile(overridePath, `dev: { effort: ${effort} }\nprofiles: { qa: { effort: null } }`);
    const { config } = await loadConfig({ projectRoot, globalPath, overridePath });
    assert.equal(config.profiles.fix.effort, effort);
    assert.equal(Object.hasOwn(config.profiles.qa, 'effort'), false);
    const result = doctor();
    assert.equal(result.status, 0, result.stdout);
    assert.match(result.stdout, new RegExp('dev: codex:gpt-6.2-sol .*effort=' + effort));
    assert.match(result.stdout, /qa: .*客户端默认.*effort=override/);
    const { fileOut } = await run('gpt-6.2-sol', effort);
    assert.ok(JSON.parse(fileOut!).includes(`model_reasoning_effort="${effort}"`));
    await assert.rejects(run('older', effort), /does not support effort/);
  }
  await writeFile(overridePath, 'profiles: { dev: { effort: null } }\nqa: { effort: null }');
  const clean = await loadConfig({ projectRoot, globalPath, overridePath });
  for (const profile of Object.values(clean.config.profiles)) assert.equal(Object.hasOwn(profile, 'effort'), false);
  assert.doesNotMatch((await run('gpt-6.2-sol', clean.config.profiles.qa.effort)).fileOut!, /model_reasoning_effort/);
  await writeFile(overridePath, 'fix: { effort: null }');
  const fix = await loadConfig({ projectRoot, globalPath, overridePath });
  assert.equal(fix.config.profiles.fix.effort, undefined);
  assert.equal(fix.config.profiles.dev.effort, 'high');
  assert.equal(fix.config.profiles.qa.effort, 'medium');
  await writeFile(overridePath, 'profiles: { fix: { effort: null } }');
  assert.equal((await loadConfig({ projectRoot, globalPath, overridePath })).config_hash, fix.config_hash);
  await writeFile(overridePath, 'qa: { effort: minimal }');
  const rejected = doctor();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stdout, /框架支持 low, medium, high, xhigh, max, ultra/);
  assert.equal(await readFile(project, 'utf8'), initial);
  assert.equal((await loadConfig({ projectRoot, globalPath })).config_hash, before.config_hash);
  await writeFile(project, 'qa: { effort: null }');
  await assert.rejects(loadConfig({ projectRoot, globalPath }), /Invalid agent-config/);
});

test('native runtime failures are actionable without treating successful content as diagnostics', async t => {
  const cwd = await fixture(t), script = join(cwd, 'agent.mjs');
  const run = (kind: 'claude' | 'codex' | 'agy') => createAgentAdapter(kind).run({
    cwd, runtime: { kind, node_script_path: script }, model: 'alias', prompt: 'test',
    timeoutMs: 5000, outputPath: 'unused', toolProfile: { allowed_tools: [] },
  });
  const message = 'API Error: Request rejected (429) · 已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)';
  for (const is_error of [true, false]) {
    const events = [
      { type: 'assistant', message: { content: [{ type: 'text', text: message }] } },
      { type: 'result', is_error, result: is_error ? 'Request rejected (429)' : JSON.stringify({ summary: message }) },
    ];
    await writeFile(script, `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e));`);
    const result = await run('claude');
    assert.equal(result.quotaExceeded, is_error);
    assert.equal(result.runtimeFailure, is_error ? 'quota' : undefined);
    if (!is_error) assert.equal(JSON.parse(result.fileOut!).summary, message);
  }
  for (const [kind, text, issue, advice] of [
    ['agy', 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.', 'permissions', /无头.*只读/],
    ['codex', 'unsupported value for model_reasoning_effort', 'model', /effort: null/],
    ['claude', 'Not logged in · Please run /login', 'auth', /登录/],
    ['claude', 'API Error: Request rejected (429)', 'rate_limit', /限流/],
  ] as const) {
    await writeFile(script, `console.error(${JSON.stringify(text + ' opaque-data')}); process.exitCode = 1;`);
    const result = await run(kind);
    assert.equal(result.quotaExceeded, false);
    assert.equal(result.runtimeFailure, issue);
    assert.match(result.stderr, advice);
    assert.doesNotMatch(result.stderr + result.stdout, /opaque-data/);
    if (issue === 'model') {
      assert.match(result.stderr, /role set --effort default/);
      assert.doesNotMatch(result.stderr, /--override/);
    }
  }
});

test('doctor only probes QA on explicit request, isolates the input and verifies the response', async t => {
  const root = await fixture(t);
  const global = join(root, 'global.yaml'), log = join(root, 'calls'), once = join(root, 'once.yaml');
  await writeFile(global, `
qa: { runtime: claude, model: example, effort: high }
runtimes: { claude: { kind: claude, node_script_path: agent.mjs } }
tool_profiles: { qa-readonly: { allowed_tools: [Read] } }
checks: {}
`);
  await writeFile(join(root, 'agent.mjs'), `import { appendFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const args = process.argv.slice(2);
    if (args.includes('--help')) process.exit(0);
    const opt = key => args[args.indexOf(key)+1];
    const prompt = readFileSync(0, 'utf8');
    appendFileSync(${JSON.stringify(log)}, process.cwd() + '\\n');
    assert.deepEqual(readdirSync('.'), ['probe.txt']);
    assert.ok(!process.env.GITLAB_TOKEN && !process.env.OTHER_SECRET);
    assert.ok(args.includes('--restricted') && args.includes('--no-session-persistence'));
    assert.equal(opt('--effort'), 'high');
    const value = readFileSync('probe.txt', 'utf8');
    assert.equal(opt('--tools'), opt('--model') === 'inline' ? '' : 'Read');
    assert.equal(prompt.includes(value), opt('--tools') === '');
    if (opt('--model') === 'write') writeFileSync('unexpected', 'changed');
    if (opt('--model') === 'quota') {
      console.error('API Error: Request rejected (429) · 已达到 Token Plan 用量上限：opaque-data');
      process.exit(1);
    }
    if (['empty', 'invalid-json'].includes(opt('--model'))) {
      console.error('[claude-code:unrecognized_model] Unrecognized model alias, using configured routing');
      if (opt('--model') === 'invalid-json') console.log(JSON.stringify({ type: 'result', result: '{bad JSON' }));
      process.exit(0);
    }
    console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({
      value: opt('--model') === 'wrong' ? 'opaque-data' : value }) }));`);
  const doctor = (...flags: string[]) => spawnSync(process.execPath,
    ['dist/cli/index.js', 'doctor', '--project', root, '--global', global, ...flags],
    { encoding: 'utf8', env: { ...process.env, HOME: root, GITLAB_TOKEN: 'private-token', OTHER_SECRET: 'private-env' } });
  const ordinary = doctor();
  assert.equal(ordinary.status, 0, ordinary.stderr);
  assert.match(ordinary.stdout, /help\/version OK/);
  await assert.rejects(readFile(log), { code: 'ENOENT' });
  for (const [model, status, text] of [
    ['example', 0, /QA probe: OK .*已读取/], ['inline', 0, /QA probe: OK .*未验证读文件/],
    ['wrong', 1, /FAIL .*JSON/], ['write', 1, /FAIL .*工作区/], ['quota', 1, /FAIL .*额度/],
  ] as const) {
    await writeFile(once, `qa: { model: ${model} }\n` + (model === 'inline' ? 'tool_profiles: { qa-readonly: { allowed_tools: [] } }' : ''));
    const result = doctor('--probe-qa', '--override', once);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout, text);
    assert.doesNotMatch(result.stdout + result.stderr, /opaque-data|private-token|private-env/);
    assert.doesNotMatch(result.stdout + result.stderr, /模型或参数被拒绝|unrecognized_model/);
  }
  await writeFile(once, 'tool_profiles: { qa-readonly: { allowed_tools: [Write] } }');
  assert.equal(doctor('--probe-qa', '--override', once).status, 1);
  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(calls.length, 5);
  for (const cwd of calls) {
    assert.notEqual(cwd, root);
    await assert.rejects(readFile(join(cwd, 'probe.txt')), { code: 'ENOENT' });
  }
  for (const model of ['empty', 'invalid-json']) {
    await writeFile(once, `qa: { model: ${model} }\n`);
    const result = doctor('--probe-qa', '--override', once);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /FAIL .*未收到匹配合成文件的 JSON 回复/);
    assert.doesNotMatch(result.stdout + result.stderr, /模型或参数被拒绝|unrecognized_model/);
  }
});

test('QA probe honors the read-only default profile and Claude alias mappings without exposing unrelated settings', async t => {
  const root = await fixture(t), global = join(root, 'global.yaml'), log = join(root, 'calls');
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, '.claude/settings.json'), JSON.stringify({ env: {
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'mapped-opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'settings-sonnet',
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'mapped-haiku', ANTHROPIC_OTHER_SECRET: 'hidden-provider-key',
    CLAUDE_CODE_OTHER_SETTING: 'hidden-setting',
  } }));
  await writeFile(join(root, 'agent.mjs'), `import { appendFileSync, readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    appendFileSync(${JSON.stringify(log)}, 'launched');
    const args = process.argv.slice(2);
    assert.equal(args[args.indexOf('--model') + 1], 'sonnet');
    assert.ok(args.includes('--no-session-persistence'));
    assert.equal(args[args.indexOf('--tools') + 1], 'Read');
    const env = process.env;
    assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'mapped-opus');
    assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'shell-sonnet');
    assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'mapped-haiku');
    assert.equal(env.ANTHROPIC_OTHER_SECRET, undefined);
    assert.equal(env.CLAUDE_CODE_OTHER_SETTING, undefined);
    console.log(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify({
      value: readFileSync('probe.txt', 'utf8') }) }));`);
  const env = { ...process.env, HOME: root, ANTHROPIC_DEFAULT_SONNET_MODEL: 'shell-sonnet' };
  delete env.ANTHROPIC_DEFAULT_OPUS_MODEL;
  delete env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
  for (const [tools, persist, allowed] of [['Read', false, true], ['Read', true, false], ['Write', false, false]] as const) {
    await writeFile(global, `
dev: { runtime: claude, model: sonnet, persist_session: ${persist} }
runtimes: { claude: { kind: claude, node_script_path: agent.mjs } }
tool_profiles: { dev-write: { allowed_tools: [${tools}] } }
checks: {}
`);
    const result = spawnSync(process.execPath, ['dist/cli/index.js', 'doctor', '--project', root, '--global', global,
      '--probe-qa'], { encoding: 'utf8', env });
    assert.equal(result.status, allowed ? 0 : 1, result.stdout + result.stderr);
    assert.match(result.stdout, /qa: claude:sonnet .*继承 dev/);
    assert.match(result.stdout, allowed ? /QA probe: OK/ : /QA probe: FAIL .*未发起请求/);
    assert.doesNotMatch(result.stdout + result.stderr, /hidden-provider-key|hidden-setting|mapped-opus|shell-sonnet/);
  }
  assert.equal(await readFile(log, 'utf8'), 'launched');
});

test('combined fix overrides retain the effective role, including its target, tools and session policy', async t => {
  const projectRoot = await fixture(t);
  const globalPath = join(projectRoot, 'global.yaml'), overridePath = join(projectRoot, 'once.yaml');
  const project = join(projectRoot, '.workflow/project.yaml');
  await writeFile(globalPath, `
dev: { runtime: codex, model: original, effort: high, host: primary, persist_session: true, build_id: dev-build }
checks: {}
agent_hosts: { primary: { kind: local }, repair: { kind: local } }
tool_profiles: { limited: { allowed_tools: [Read] } }
execution_targets: { alternate: { kind: local, commands: {} } }
runtimes: { codex: { kind: codex, binary_path: node, probe_args: ['--version'] } }
`);
  for (const original of [
    'profiles: { dev: { tool_profile: limited } }',
    'fix: { model: repair, host: repair, where: alternate, build_id: fix-build, persist_session: false }',
    'fix: { runtime: codex, model: repair, effort: medium, host: repair, where: alternate, build_id: fix-build }',
    'profiles: { fix: { runtime: codex, model: repair, effort: low, agent_host: repair, tool_profile: limited, execution_target: alternate, environment_target: isolated-dev, persist_session: false } }',
  ]) {
    await writeFile(project, original);
    const base = await loadConfig({ projectRoot, globalPath });
    for (const effort of [undefined, null, 'max', 'ultra']) {
      const patch = { model: 'gpt-6.2-sol', effort };
      const expected = structuredClone(base.config);
      expected.profiles.fix.model = patch.model;
      if (effort === null) delete expected.profiles.fix.effort;
      else if (effort) expected.profiles.fix.effort = effort;
      for (const overlay of [{ profiles: { fix: patch } }, { fix: patch }]) {
        await writeFile(overridePath, JSON.stringify(overlay));
        const actual = await loadConfig({ projectRoot, globalPath, overridePath });
        assert.deepEqual(actual.config, expected, original + ' / ' + JSON.stringify(overlay));
      }
    }
    assert.equal(await readFile(project, 'utf8'), original);
    assert.equal((await loadConfig({ projectRoot, globalPath })).config_hash, base.config_hash);
  }
  // A full dev profile without shorthand also supplies the role used by doctor.
  await writeFile(project, '{}');
  const { config } = await loadConfig({ projectRoot, globalPath });
  delete config.profiles.fix;
  await writeFile(globalPath, JSON.stringify(config));
  await writeFile(overridePath, 'profiles: { fix: { model: gpt-6.2-sol, effort: null } }');
  const expected = { ...config.profiles.dev, model: 'gpt-6.2-sol' };
  delete expected.effort;
  const resolved = await loadConfig({ projectRoot, globalPath, overridePath });
  assert.deepEqual(resolved.config.profiles.fix, expected);
  assert.deepEqual(resolved.config.profiles.dev, config.profiles.dev);
});


test('Claude model alias warning does not replace results or real diagnostics', async t => {
  const cwd = await fixture(t), script = join(cwd, 'warning.mjs');
  const warning = '[claude-code:unrecognized_model] Unrecognized model alias, using configured routing';
  const run = (lines: string[]) => createAgentAdapter('claude').run({
    cwd, runtime: { kind: 'claude', node_script_path: script }, model: 'alias', prompt: 'test',
    timeoutMs: 5000, outputPath: 'unused', toolProfile: { allowed_tools: [] },
    onTranscript: entry => { if (entry.text) lines.push(entry.text); },
  });
  for (const [stderr, body, exit, expected] of [
    ['', '{"ok":true}', 0, undefined],
    ['quota_exceeded', '', 1, 'quota'],
    ['429 Too many requests', '', 1, 'rate_limit'],
    ['not logged in', '', 1, 'auth'],
    ['permission denied', '', 1, 'permissions'],
    ['', '', 0, undefined],
    ['', '{broken JSON', 0, undefined],
    ['unsupported value for effort', '', 1, 'model'],
    ['model_not_found', '', 1, 'model'],
  ] as const) {
    await writeFile(script, [
      'console.error(' + JSON.stringify(warning) + ');',
      stderr ? 'console.error(' + JSON.stringify(stderr) + ');' : '',
      body ? 'console.log(' + JSON.stringify(JSON.stringify({ type: 'result', result: body })) + ');' : '',
      'process.exitCode = ' + exit + ';',
    ].join('\n'));
    const lines: string[] = [];
    const result = await run(lines);
    assert.equal(result.exitCode, exit);
    assert.equal(result.fileOut, body || undefined);
    assert.equal(result.runtimeFailure, expected, stderr || body);
    assert.doesNotMatch(lines.join('\n') + result.stderr, /unrecognized_model/);
    if (expected === 'model') assert.match(lines.join('\n'), /模型或参数被拒绝/);
    else assert.doesNotMatch(lines.join('\n'), /模型或参数被拒绝/);
    if (stderr) {
      await writeFile(script, [
        'console.error(' + JSON.stringify(stderr) + ');',
        'console.error(' + JSON.stringify(warning) + ');',
        'process.exitCode = ' + exit + ';',
      ].join('\n'));
      const trailingLines: string[] = [];
      const trailing = await run(trailingLines);
      assert.equal(trailing.exitCode, exit);
      assert.equal(trailing.runtimeFailure, expected, stderr);
      assert.doesNotMatch(trailingLines.join('\n') + trailing.stderr, /unrecognized_model/);
      if (expected !== 'model') assert.doesNotMatch(trailingLines.join('\n'), /模型或参数被拒绝/);
    }
  }
});

test('native usage counts Codex completions and only the final Claude result', async t => {
  const cwd = await fixture(t), script = join(cwd, 'usage.mjs');
  const run = async (kind: 'claude' | 'codex', events: unknown[]) => {
    await writeFile(script, 'for (const event of ' + JSON.stringify(events) + ') console.log(JSON.stringify(event));');
    return createAgentAdapter(kind).run({
      cwd, runtime: { kind, node_script_path: script }, model: 'alias', prompt: 'test',
      timeoutMs: 5000, outputPath: 'unused', toolProfile: { allowed_tools: [] },
    });
  };
  const prior = { type: 'turn.completed', turn_id: 'one', usage: { input_tokens: 12, output_tokens: 0, cached_input_tokens: 3 } };
  const codex = await run('codex', [
    { type: 'turn.started' }, prior, prior,
    { type: 'turn.started' }, { type: 'turn.completed', turn_id: 'two', usage: { input_tokens: 12, output_tokens: 8 } },
  ]);
  assert.deepEqual(codex.usage, { inputTokens: 24, outputTokens: 8, cachedInputTokens: 3,
    source: 'codex:turn.completed', observedModel: null });
  const claude = await run('claude', [
    { type: 'assistant', message: { model: 'actual-a', usage: { input_tokens: 60, output_tokens: 99 } } },
    { type: 'assistant', message: { model: 'actual-b', usage: { input_tokens: 60, output_tokens: 99 } } },
    { type: 'result', result: '{}', usage: { input_tokens: 60, output_tokens: 4, cache_read_input_tokens: 0,
      cache_creation_input_tokens: 20 } },
  ]);
  assert.deepEqual(claude.usage, { inputTokens: 60, outputTokens: 4, cachedInputTokens: 0,
    source: 'claude:result.usage', observedModel: null });
  const missing = await run('claude', [{ type: 'result', result: '{}', usage: { input_tokens: '60', output_tokens: -1 } }]);
  assert.deepEqual(missing.usage, { inputTokens: null, outputTokens: null, cachedInputTokens: null,
    source: 'unavailable', observedModel: null });
});

test('Codex forwards high, max and ultra effort for GPT-6.3 Astra', async t => {
  const cwd = await fixture(t), script = join(cwd, 'record-effort.mjs');
  await writeFile(script, `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(args));
  `);
  const adapter = createAgentAdapter('codex');
  for (const effort of ['high', 'max', 'ultra']) {
    const result = await adapter.run({
      cwd, model: 'gpt-6.3-astra', effort, prompt: 'test', timeoutMs: 5_000, outputPath: 'unused',
      runtime: { kind: 'codex', node_script_path: script }, toolProfile: { allowed_tools: [] },
    });
    assert.equal(result.exitCode, 0, result.stderr);
    const args = JSON.parse(result.fileOut!) as string[];
    const setting = `model_reasoning_effort="${effort}"`;
    assert.equal(args[args.indexOf(setting) - 1], '--config');
  }
});

test('Codex effort deprecation warning does not obscure the actual failure', async t => {
  const cwd = await fixture(t), script = join(cwd, 'warn.mjs');
  const warning = 'Warning: -c/--config for model_reasoning_effort is deprecated.';
  const error = 'unsupported fixture transport';
  await writeFile(script, `
    console.error(${JSON.stringify(error)});
    console.error(${JSON.stringify(warning)});
    process.exitCode = 1;
  `);
  const lines: string[] = [];
  const result = await createAgentAdapter('codex').run({
    cwd, model: 'gpt-6.3-astra', effort: 'high', prompt: 'test', timeoutMs: 5_000, outputPath: 'unused',
    runtime: { kind: 'codex', node_script_path: script }, toolProfile: { allowed_tools: [] },
    onTranscript: entry => { if (entry.type === 'stderr' && entry.text) lines.push(entry.text); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.runtimeFailure, undefined);
  assert.equal(result.stderr.trim(), error);
  assert.deepEqual(lines, [error]);
});
