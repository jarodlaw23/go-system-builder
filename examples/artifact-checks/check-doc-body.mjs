import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';

try {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { 'min-chars': { type: 'string', default: '1' } },
  });
  const minChars = Number(values['min-chars']);
  if (positionals.length !== 1 || !/^\d+$/.test(values['min-chars']) || !Number.isSafeInteger(minChars) || minChars < 1) {
    throw new Error('Usage: node check-doc-body.mjs FILE [--min-chars N]');
  }
  const [file] = positionals;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file));
  let body = text;
  if (extname(file).toLowerCase() === '.json') {
    const summary = JSON.parse(text);
    if (summary === null || typeof summary !== 'object' || Array.isArray(summary) ||
        (summary.body_text !== undefined && typeof summary.body_text !== 'string') ||
        (summary.tables !== undefined && !Array.isArray(summary.tables))) {
      throw new Error('Expected a summary with body_text or tables');
    }
    const tableText = function collect(value) {
      if (typeof value === 'string') return value;
      if (typeof value === 'number') return String(value);
      if (value && typeof value === 'object') return Object.values(value).map(collect).join(' ');
      return '';
    };
    body = [summary.body_text ?? '', tableText(summary.tables)].join(' ');
  }
  const bodyChars = [...body.trim()].length;
  const passed = bodyChars >= minChars;
  console.log(JSON.stringify({ passed, body_chars: bodyChars, min_chars: minChars }));
  if (!passed) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ passed: false, error: error.message }));
  process.exitCode = 1;
}
