import { createReceiptLedger, type Invoice } from './receipt-ledger.ts';

const errorStatus = {
  invalid_receipt: 422,
  invoice_not_found: 404,
  idempotency_conflict: 409,
  overpayment: 409,
} as const;

export function createReceiptApp(invoices: readonly Invoice[]) {
  const ledger = createReceiptLedger(invoices);

  return async function handle(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const route = /^\/invoices\/([a-zA-Z0-9_-]+)(\/receipts)?$/.exec(path);
    const invoiceId = route?.[1];
    if (!invoiceId) return Response.json({ error: 'not_found' }, { status: 404 });

    if (!route[2] && request.method === 'GET') {
      const invoice = ledger.getInvoice(invoiceId);
      return invoice
        ? Response.json(invoice)
        : Response.json({ error: 'invoice_not_found' }, { status: 404 });
    }

    if (!route[2] || request.method !== 'POST') {
      return Response.json({ error: 'method_not_allowed' }, {
        status: 405,
        headers: { Allow: route[2] ? 'POST' : 'GET' },
      });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    const amount = body && typeof body === 'object' && 'amountCents' in body ? body.amountCents : undefined;
    const result = ledger.register(invoiceId, request.headers.get('Idempotency-Key'), amount);
    if ('receipt' in result) {
      return Response.json(result.receipt, { status: result.kind === 'created' ? 201 : 200 });
    }
    return Response.json({ error: result.kind }, { status: errorStatus[result.kind] });
  };
}
