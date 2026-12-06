import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReceiptApp } from '../../../src/app.ts';

const invoiceUrl = 'https://receipt.demo.invalid/invoices/demo-invoice';

function postReceipt(key: string, amountCents: number): Request {
  return new Request(invoiceUrl + '/receipts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({ amountCents }),
  });
}

test('competing registrations cannot exceed the invoice balance', async () => {
  const handle = createReceiptApp([{ id: 'demo-invoice', totalCents: 10_000 }]);
  const responses = await Promise.all([
    handle(postReceipt('payment-a', 6_000)),
    handle(postReceipt('payment-b', 6_000)),
  ]);
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 409]);
  const rejected = responses.find(result => result.status === 409);
  assert.deepEqual(await rejected?.json(), { error: 'overpayment' });

  const final = await handle(new Request(invoiceUrl));
  assert.equal(final.status, 200);
  assert.deepEqual(await final.json(), {
    id: 'demo-invoice', totalCents: 10_000, receivedCents: 6_000, remainingCents: 4_000, receiptCount: 1,
  });
});

test('concurrent retries return the same receipt and adjusted retries are rejected', async () => {
  const handle = createReceiptApp([{ id: 'demo-invoice', totalCents: 10_000 }]);
  const responses = await Promise.all([
    handle(postReceipt('one-payment', 10_000)),
    handle(postReceipt('one-payment', 10_000)),
  ]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 201]);
  assert.deepEqual(await responses[0]?.json(), await responses[1]?.json());
  const conflict = await handle(postReceipt('one-payment', 9_999));
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'idempotency_conflict' });
  assert.deepEqual(await (await handle(new Request(invoiceUrl))).json(), {
    id: 'demo-invoice', totalCents: 10_000, receivedCents: 10_000, remainingCents: 0, receiptCount: 1,
  });
});
