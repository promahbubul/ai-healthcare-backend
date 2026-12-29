import { env } from '../../config/env.js';
import { logger } from '../../common/logger/logger.js';

/**
 * The payment gateway, behind one interface so tests and development run
 * without SSLCommerz. Nothing the browser posts back is trusted: a payment
 * counts only once `validate` has asked the gateway itself.
 */

export interface InitiateInput {
  tranId: string;
  amount: string; // "800.00"
  currency: string;
  productName: string;
  customer: { name: string; email: string; phone: string };
  appointmentId: string;
}

export interface Validation {
  /** VALID or VALIDATED: the gateway took the money. */
  valid: boolean;
  status: string;
  tranId: string;
  valId: string;
  /** amount and currency the patient paid in our order's terms */
  amount: string;
  currency: string;
  /** what reaches us after the gateway's fee */
  storeAmount: string | null;
  bankTranId: string | null;
  method: string | null;
  /** SSLCommerz marks a payment it thinks risky with 1 */
  risky: boolean;
}

export type RefundResult =
  | { state: 'done' | 'processing'; refundRefId: string }
  | { state: 'failed'; error: string };

export type RefundStatus = { state: 'refunded' | 'processing' } | { state: 'failed'; error: string };

export interface PaymentGateway {
  name: 'sslcommerz' | 'fake';
  initiate(input: InitiateInput): Promise<{ gatewayUrl: string }>;
  validate(valId: string): Promise<Validation>;
  refund(input: { bankTranId: string; refundTransId: string; amount: string; reason: string }): Promise<RefundResult>;
  refundStatus(refundRefId: string): Promise<RefundStatus>;
}

export class GatewayError extends Error {}

const TIMEOUT_MS = 20_000;

async function call(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new GatewayError(`Payment gateway unreachable: ${(err as Error).message}`);
  }
  const text = await res.text();
  if (!res.ok) throw new GatewayError(`Payment gateway answered ${res.status}`);
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GatewayError('Payment gateway sent an unreadable answer');
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

// ─────────────────────────── SSLCommerz ───────────────────────────

export function sslcommerzGateway(opts: {
  storeId: string;
  storePassword: string;
  live: boolean;
  publicApiUrl: string;
}): PaymentGateway {
  const base = opts.live ? 'https://securepay.sslcommerz.com' : 'https://sandbox.sslcommerz.com';
  const callback = (path: string) => `${opts.publicApiUrl.replace(/\/+$/, '')}/api/v1/payments/sslcommerz/${path}`;
  const auth = { store_id: opts.storeId, store_passwd: opts.storePassword };

  return {
    name: 'sslcommerz',

    async initiate(input) {
      const form = new URLSearchParams({
        ...auth,
        total_amount: input.amount,
        currency: input.currency,
        tran_id: input.tranId,
        success_url: callback('success'),
        fail_url: callback('fail'),
        cancel_url: callback('cancel'),
        ipn_url: callback('ipn'),
        shipping_method: 'NO',
        num_of_item: '1',
        product_name: input.productName,
        product_category: 'Healthcare',
        product_profile: 'non-physical-goods',
        cus_name: input.customer.name,
        cus_email: input.customer.email,
        cus_phone: input.customer.phone,
        cus_add1: 'Bangladesh',
        cus_city: 'Dhaka',
        cus_country: 'Bangladesh',
        value_a: input.appointmentId,
      });
      const body = await call(`${base}/gwprocess/v4/api.php`, { method: 'POST', body: form });
      const url = str(body.GatewayPageURL);
      if (str(body.status) !== 'SUCCESS' || !url) {
        throw new GatewayError(`SSLCommerz refused the payment: ${str(body.failedreason) || 'no reason given'}`);
      }
      return { gatewayUrl: url };
    },

    async validate(valId) {
      const q = new URLSearchParams({ val_id: valId, ...auth, format: 'json', v: '1' });
      const b = await call(`${base}/validator/api/validationserverAPI.php?${q}`);
      const status = str(b.status);
      return {
        valid: status === 'VALID' || status === 'VALIDATED',
        status,
        tranId: str(b.tran_id),
        valId: str(b.val_id) || valId,
        // currency_amount/currency_type are in the order's own terms
        amount: str(b.currency_amount) || str(b.amount),
        currency: str(b.currency_type) || str(b.currency),
        storeAmount: str(b.store_amount) || null,
        bankTranId: str(b.bank_tran_id) || null,
        method: str(b.card_type) || null,
        risky: str(b.risk_level) === '1',
      };
    },

    async refund(input) {
      const q = new URLSearchParams({
        bank_tran_id: input.bankTranId,
        refund_trans_id: input.refundTransId,
        refund_amount: input.amount,
        refund_remarks: input.reason.slice(0, 250),
        ...auth,
        format: 'json',
        v: '1',
      });
      const b = await call(`${base}/validator/api/merchantTransIDvalidationAPI.php?${q}`);
      const status = str(b.status).toLowerCase();
      const refundRefId = str(b.refund_ref_id);
      if ((status === 'success' || status === 'processing') && refundRefId) {
        return { state: status === 'success' ? 'done' : 'processing', refundRefId };
      }
      return { state: 'failed', error: str(b.errorReason) || `SSLCommerz refund ${status || 'failed'}` };
    },

    async refundStatus(refundRefId) {
      const q = new URLSearchParams({ refund_ref_id: refundRefId, ...auth, format: 'json' });
      const b = await call(`${base}/validator/api/merchantTransIDvalidationAPI.php?${q}`);
      const status = str(b.status).toLowerCase();
      if (status === 'refunded') return { state: 'refunded' };
      if (status === 'processing') return { state: 'processing' };
      return { state: 'failed', error: str(b.errorReason) || `SSLCommerz refund ${status || 'unknown'}` };
    },
  };
}

// ─────────────────────────── Fake (development and tests) ───────────────────────────

/**
 * Pays whatever it is asked to. The "gateway page" is /api/v1/payments/fake/:tranId,
 * which posts back like SSLCommerz does. Env validation forbids it in production.
 */
export function fakeGateway(publicApiUrl: string): PaymentGateway {
  const orders = new Map<string, { amount: string; currency: string }>();
  return {
    name: 'fake',
    async initiate(input) {
      orders.set(input.tranId, { amount: input.amount, currency: input.currency });
      return { gatewayUrl: `${publicApiUrl.replace(/\/+$/, '')}/api/v1/payments/fake/${input.tranId}` };
    },
    async validate(valId) {
      // the fake page sends val_id "FAKE-<tranId>"; "FAKE-RISKY-<tranId>" imitates a risky payment
      const risky = valId.startsWith('FAKE-RISKY-');
      const tranId = valId.replace(/^FAKE-(RISKY-)?/, '');
      const order = orders.get(tranId);
      if (!valId.startsWith('FAKE-') || !order) {
        return { valid: false, status: 'INVALID_TRANSACTION', tranId, valId, amount: '0', currency: 'BDT', storeAmount: null, bankTranId: null, method: null, risky: false };
      }
      const fee = (Number(order.amount) * 0.02).toFixed(2);
      return {
        valid: true,
        status: 'VALID',
        tranId,
        valId,
        amount: order.amount,
        currency: order.currency,
        storeAmount: (Number(order.amount) - Number(fee)).toFixed(2),
        bankTranId: `FAKEBANK-${tranId}`,
        method: 'BKASH-BKash',
        risky,
      };
    },
    async refund(input) {
      return { state: 'done', refundRefId: `FAKEREF-${input.refundTransId}` };
    },
    async refundStatus() {
      return { state: 'refunded' };
    },
  };
}

let current: PaymentGateway | null | undefined;

/** The configured gateway, or null when PAYMENT_PROVIDER=off (online visits are not paid in the app). */
export function paymentGateway(): PaymentGateway | null {
  if (current !== undefined) return current;
  const base = env.PUBLIC_API_URL ?? `http://localhost:${env.PORT}`;
  if (env.PAYMENT_PROVIDER === 'sslcommerz') {
    current = sslcommerzGateway({
      storeId: env.SSLC_STORE_ID!,
      storePassword: env.SSLC_STORE_PASSWORD!,
      live: env.SSLC_IS_LIVE,
      publicApiUrl: env.PUBLIC_API_URL!,
    });
    logger.info({ live: env.SSLC_IS_LIVE }, 'Payments: SSLCommerz');
  } else if (env.PAYMENT_PROVIDER === 'fake') {
    current = fakeGateway(base);
  } else {
    current = null;
  }
  return current;
}

/** For tests: use this gateway instead of the configured one (null: payments off). */
export function setPaymentGateway(g: PaymentGateway | null | undefined) {
  current = g;
}
