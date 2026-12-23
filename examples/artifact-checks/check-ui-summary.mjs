import { readFile } from 'node:fs/promises';

try {
  if (process.argv.length !== 3) throw new Error('Usage: node check-ui-summary.mjs FILE');
  const summary = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(process.argv[2])));
  if (summary === null || typeof summary !== 'object' || Array.isArray(summary)) throw new Error('Expected a UI summary object');
  const issues = [];
  if (summary.console_errors !== 0) issues.push('console_errors must be 0');
  if (summary.overflow_count !== 0) issues.push('overflow_count must be 0');
  if (Object.hasOwn(summary, 'expected_count') &&
      (!Number.isSafeInteger(summary.expected_count) || summary.expected_count < 0 || summary.visible_count !== summary.expected_count)) {
    issues.push('expected_count must be a non-negative integer equal to visible_count');
  }
  console.log(JSON.stringify({ passed: issues.length === 0, issues }));
  if (issues.length) process.exitCode = 1;
} catch (error) {
  console.log(JSON.stringify({ passed: false, error: error.message }));
  process.exitCode = 1;
}
