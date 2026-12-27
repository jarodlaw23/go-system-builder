import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeliveryState } from '../dist/engine/runner-delivery.js';

// Test dispatcher only. Exercise the same two commands and authorization as a real Bot.
export async function approveFixtureFix(root: string, state: DeliveryState, run: (...args: string[]) =>
    Promise<{ code: number; stdout: string; stderr: string }>) {
  assert.equal(state.stage, 'Paused', state.reason);
  assert.ok(state.reviewPending);
  const args = ['review-qa', '--run', state.runId];
  const preview = await run(...args);
  assert.equal(preview.code, 0, preview.stderr);
  const { review_id, candidate, request, kind } = JSON.parse(preview.stdout);
  assert.equal(candidate, state.candidateSha);
  assert.equal(request, state.requestId);
  assert.equal(kind, state.qa);
  const path = join(root, 'review-' + review_id + '.json');
  await writeFile(path, JSON.stringify({ review_id, decision: 'fix', scope: 'Only the reported fixture regression',
    evidence: 'Reproduced against the approved acceptance case', reason: 'Required behavior is broken' }));
  const result = await run(...args, '--request', path);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).stage, state.qa === 'product_defect' ? 'FixingProduct' : 'FixingTest');
}
