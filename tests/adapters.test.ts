import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentAdapter } from '../dist/adapters/index.js';
import { runProcess } from '../dist/adapters/process-tree.js';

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
