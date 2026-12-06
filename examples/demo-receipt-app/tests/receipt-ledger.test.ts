import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReceiptLedger } from '../src/receipt-ledger.ts';

test('the ledger counts a replay once and refuses a different payment with the same key', () => {
  const ledger = createReceiptLedger([{ id: 'demo', totalCents: 100 }]);
  const created = ledger.register('demo', 'key-1', 40);
  assert.equal(created.kind, 'created');
  assert.ok('receipt' in created);
  assert.deepEqual(ledger.register('demo', 'key-1', 40), { kind: 'replayed', receipt: created.receipt });
  assert.deepEqual(ledger.register('demo', 'key-1', 41), { kind: 'idempotency_conflict' });
  assert.deepEqual(ledger.getInvoice('demo'), {
    id: 'demo', totalCents: 100, receivedCents: 40, remainingCents: 60, receiptCount: 1,
  });
});

test('the ledger rejects non-integer, non-positive and unsafe cents without changing a balance', () => {
  const ledger = createReceiptLedger([{ id: 'demo', totalCents: Number.MAX_SAFE_INTEGER }]);
  for (const amount of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, '100']) {
    assert.deepEqual(ledger.register('demo', 'key-1', amount), { kind: 'invalid_receipt' });
  }
  assert.equal(ledger.getInvoice('demo')?.receivedCents, 0);
  assert.equal(ledger.register('demo', 'key-1', Number.MAX_SAFE_INTEGER).kind, 'created');
  assert.deepEqual(ledger.register('demo', 'key-2', 1), { kind: 'overpayment' });
  assert.equal(ledger.getInvoice('demo')?.remainingCents, 0);
});
