import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { paginationQuery, uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { env } from '../../config/env.js';
import { logger } from '../../common/logger/logger.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { COMMISSION_MAX, COMMISSION_MIN } from './payment.policy.js';
import * as service from './payment.service.js';

/**
 * Where the gateway sends the patient's browser (success, fail, cancel) and
 * its own server-to-server notice (ipn). These are public: what they post is
 * only a hint, and a payment counts only after the gateway confirms it itself.
 */
export const paymentCallbackRouter = Router();
paymentCallbackRouter.use(express.urlencoded({ extended: false, limit: '20kb' }));

const field = (req: Request, name: string) => {
  const v = (req.body as Record<string, unknown> | undefined)?.[name] ?? req.query[name];
  return typeof v === 'string' ? v.slice(0, 100) : '';
};

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Sends the browser back to the app, with a page to tap if it does not go by itself. */
function backToApp(res: Response, status: 'paid' | 'failed' | 'cancelled' | 'pending', appointmentId: string | null) {
  const url = new URL(env.PAYMENT_RETURN_URL);
  url.searchParams.set('status', status);
  if (appointmentId) url.searchParams.set('appointmentId', appointmentId);
  const href = escapeHtml(url.toString());
  const text = {
    paid: ['Payment received', 'Your visit is confirmed.'],
    pending: ['Checking your payment', 'Open the app: your visit shows as confirmed once the payment is checked.'],
    failed: ['Payment not completed', 'No money was taken. You can try again from the app before your place is released.'],
    cancelled: ['Payment cancelled', 'You can pay from the app before your place is released.'],
  }[status];
  res
    .status(200)
    .type('html')
    .send(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<meta http-equiv="refresh" content="0;url=${href}"><title>${text[0]}</title>` +
        `<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;text-align:center;color:#1b1b1b}` +
        `a{display:inline-block;margin-top:24px;padding:14px 28px;border-radius:24px;background:#0f766e;color:#fff;text-decoration:none}</style></head>` +
        `<body><h1>${text[0]}</h1><p>${text[1]}</p><a href="${href}">Return to the app</a></body></html>`,
    );
}

paymentCallbackRouter.post('/sslcommerz/success', async (req: Request, res: Response) => {
  const valId = field(req, 'val_id');
  try {
    const r = await service.settle(valId);
    const appointmentId = r.appointmentId ?? (await service.appointmentOfTransaction(field(req, 'tran_id')));
    backToApp(res, r.outcome === 'paid' || r.outcome === 'already' ? 'paid' : r.outcome === 'failed' ? 'failed' : 'pending', appointmentId);
  } catch (err) {
    // the IPN or the payment job will settle it; never show the patient an error page for a taken payment
    logger.error({ err }, 'Payment success callback failed');
    backToApp(res, 'pending', await service.appointmentOfTransaction(field(req, 'tran_id')).catch(() => null));
  }
});

paymentCallbackRouter.post('/sslcommerz/fail', async (req: Request, res: Response) => {
  backToApp(res, 'failed', await service.appointmentOfTransaction(field(req, 'tran_id')));
});

paymentCallbackRouter.post('/sslcommerz/cancel', async (req: Request, res: Response) => {
  backToApp(res, 'cancelled', await service.appointmentOfTransaction(field(req, 'tran_id')));
});

/** Instant Payment Notification: the gateway's server tells ours, even if the patient closed the browser. */
paymentCallbackRouter.post('/sslcommerz/ipn', async (req: Request, res: Response) => {
  const valId = field(req, 'val_id');
  const status = field(req, 'status');
  if (valId && (status === 'VALID' || status === 'VALIDATED')) {
    const r = await service.settle(valId);
    res.json({ received: true, outcome: r.outcome });
    return;
  }
  res.json({ received: true });
});

// ── Fake gateway page (PAYMENT_PROVIDER=fake: development and tests only) ──

if (env.PAYMENT_PROVIDER === 'fake') {
  const tranParam = z.object({ tranId: z.string().regex(/^[A-Z0-9]{1,30}$/) });

  paymentCallbackRouter.get('/fake/:tranId', (req: Request, res: Response) => {
    const { tranId } = parse(tranParam, req.params);
    const form = (result: string, label: string) =>
      `<form method="post" action="/api/v1/payments/fake/${tranId}"><input type="hidden" name="result" value="${result}"><button>${label}</button></form>`;
    res
      .type('html')
      .send(
        `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Test payment</title></head>` +
          `<body style="font-family:system-ui;max-width:420px;margin:10vh auto;padding:0 24px"><h1>Test payment</h1>` +
          `<p>No real money. Choose what happens.</p>${form('success', 'Pay')}${form('fail', 'Fail')}${form('cancel', 'Cancel')}</body></html>`,
      );
  });

  paymentCallbackRouter.post('/fake/:tranId', async (req: Request, res: Response) => {
    const { tranId } = parse(tranParam, req.params);
    const result = field(req, 'result');
    if (result === 'success' || result === 'risky') {
      const r = await service.settle(result === 'risky' ? `FAKE-RISKY-${tranId}` : `FAKE-${tranId}`);
      backToApp(res, r.outcome === 'paid' || r.outcome === 'already' ? 'paid' : 'pending', r.appointmentId);
      return;
    }
    backToApp(res, result === 'cancel' ? 'cancelled' : 'failed', await service.appointmentOfTransaction(tranId));
  });
}

// ── Admin: commission, payments, money per doctor ──

export const paymentAdminRouter = Router();

const commissionSchema = z.object({
  percent: z.coerce.number().min(COMMISSION_MIN).max(COMMISSION_MAX).multipleOf(0.01),
  note: z.string().trim().max(255).optional(),
});

const listQuery = paginationQuery.extend({
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'REFUND_PENDING', 'REFUNDED', 'CANCELLED']).optional(),
  doctorId: z.uuid().optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

const summaryQuery = z
  .object({ from: z.coerce.date(), to: z.coerce.date() })
  .refine((q) => q.to > q.from, { message: 'to must be after from', path: ['to'] })
  .refine((q) => q.to.getTime() - q.from.getTime() <= 366 * 86_400_000, { message: 'At most one year', path: ['to'] });

paymentAdminRouter.get('/commission', async (_req: Request, res: Response) => {
  res.json({ success: true, data: await service.getCommission() });
});

paymentAdminRouter.put('/commission', async (req: Request, res: Response) => {
  const body = parse(commissionSchema, req.body);
  res.json({ success: true, data: await service.setCommission(requireAuth(req).userId, body.percent, body.note, req.ip) });
});

paymentAdminRouter.get('/summary', async (req: Request, res: Response) => {
  const q = parse(summaryQuery, req.query);
  res.json({ success: true, data: await service.paymentSummary(q.from, q.to) });
});

paymentAdminRouter.get('/', async (req: Request, res: Response) => {
  const q = parse(listQuery, req.query);
  res.json({ success: true, data: await service.listPayments(q) });
});

paymentAdminRouter.post('/:id/retry-refund', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.retryRefund(requireAuth(req).userId, id, req.ip) });
});
