export interface Invoice {
  id: string;
  totalCents: number;
}

interface InvoiceBalance extends Invoice {
  receivedCents: number;
  receiptCount: number;
}

interface Receipt {
  id: string;
  invoiceId: string;
  amountCents: number;
}

type Registration =
  | { kind: 'created' | 'replayed'; receipt: Receipt }
  | { kind: 'invalid_receipt' | 'invoice_not_found' | 'idempotency_conflict' | 'overpayment' };

function positiveCents(amount: unknown): amount is number {
  return typeof amount === 'number' && Number.isSafeInteger(amount) && amount > 0;
}

export function createReceiptLedger(invoices: readonly Invoice[]) {
  const balances = new Map<string, InvoiceBalance>();
  const receiptsByKey = new Map<string, Receipt>();
  for (const { id, totalCents } of invoices) {
    if (!id || balances.has(id) || !positiveCents(totalCents)) {
      throw new Error('Invalid invoice seed');
    }
    balances.set(id, { id, totalCents, receivedCents: 0, receiptCount: 0 });
  }

  function register(invoiceId: string, key: unknown, amountCents: unknown): Registration {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(key) || !positiveCents(amountCents)) {
      return { kind: 'invalid_receipt' };
    }

    // One synchronous check-and-write section after request parsing. The map and
    // balances belong to this process, so no other request can interleave here.
    const existing = receiptsByKey.get(key);
    if (existing) {
      if (existing.invoiceId !== invoiceId || existing.amountCents !== amountCents) {
        return { kind: 'idempotency_conflict' };
      }
      return { kind: 'replayed', receipt: { ...existing } };
    }

    const balance = balances.get(invoiceId);
    if (!balance) return { kind: 'invoice_not_found' };
    if (amountCents > balance.totalCents - balance.receivedCents) {
      return { kind: 'overpayment' };
    }

    const receipt = { id: 'receipt-' + (receiptsByKey.size + 1), invoiceId, amountCents };
    receiptsByKey.set(key, receipt);
    balance.receivedCents += amountCents;
    balance.receiptCount += 1;
    return { kind: 'created', receipt: { ...receipt } };
  }

  function getInvoice(id: string) {
    const balance = balances.get(id);
    return balance && { ...balance, remainingCents: balance.totalCents - balance.receivedCents };
  }

  return { register, getInvoice };
}
