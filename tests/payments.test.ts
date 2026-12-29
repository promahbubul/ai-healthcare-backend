import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAction } from '../src/modules/appointments/appointment.rules.js';
import { fakeGateway, sslcommerzGateway } from '../src/modules/payments/gateway.js';
import { fromPaisa, splitFee, toPaisa, validationProblem } from '../src/modules/payments/payment.policy.js';
import { pickPayment } from '../src/modules/payments/payment.service.js';

describe('commission split', () => {
  it('takes the percentage and gives the doctor the rest', () => {
    expect(splitFee('800', 10)).toEqual({ amount: '800.00', commissionAmount: '80.00', doctorAmount: '720.00' });
  });
  it('rounds the commission to the paisa and still adds up exactly', () => {
    const s = splitFee('333.33', 12.5);
    expect(s.commissionAmount).toBe('41.67');
    expect(toPaisa(s.commissionAmount) + toPaisa(s.doctorAmount)).toBe(toPaisa('333.33'));
  });
  it('no commission set means the doctor gets everything', () => {
    expect(splitFee('500.00', '0')).toEqual({ amount: '500.00', commissionAmount: '0.00', doctorAmount: '500.00' });
  });
  it('counts money in paisa', () => {
    expect(toPaisa('0.1') + toPaisa('0.2')).toBe(30);
    expect(fromPaisa(80050)).toBe('800.50');
  });
});

describe('checking the gateway answer', () => {
  const expected = { tranId: 'AH1', amount: '800.00', currency: 'BDT' };
  const ok = { valid: true, tranId: 'AH1', amount: '800.00', currency: 'BDT', risky: false };
  it('accepts a payment that matches', () => {
    expect(validationProblem(expected, ok)).toBeNull();
    expect(validationProblem(expected, { ...ok, amount: '800' })).toBeNull();
  });
  it('refuses anything that does not match', () => {
    expect(validationProblem(expected, { ...ok, valid: false })).toMatch(/not confirm/);
    expect(validationProblem(expected, { ...ok, tranId: 'AH2' })).toMatch(/another transaction/);
    expect(validationProblem(expected, { ...ok, amount: '8.00' })).toMatch(/Paid 8.00/);
    expect(validationProblem(expected, { ...ok, currency: 'USD' })).toMatch(/USD/);
    expect(validationProblem(expected, { ...ok, risky: true })).toMatch(/risky/);
  });
});

describe('which payment an appointment shows', () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 31, 10, m));
  it('the paid one, even if a newer attempt was cancelled', () => {
    const rows = [
      { id: 'new', status: 'CANCELLED' as const, createdAt: at(5) },
      { id: 'paid', status: 'SUCCEEDED' as const, createdAt: at(1) },
    ];
    expect(pickPayment(rows)?.id).toBe('paid');
  });
  it('otherwise the newest attempt', () => {
    const rows = [
      { id: 'old', status: 'FAILED' as const, createdAt: at(1) },
      { id: 'new', status: 'PENDING' as const, createdAt: at(5) },
    ];
    expect(pickPayment(rows)?.id).toBe('new');
    expect(pickPayment([])).toBeNull();
  });
});

describe('an unpaid booking', () => {
  const now = new Date('2026-12-31T10:00:00Z');
  const appt = { status: 'PENDING_PAYMENT' as const, startsAt: new Date('2026-12-31T10:30:00Z'), endsAt: new Date('2026-12-31T13:00:00Z'), rescheduleCount: 0, type: 'ONLINE' as const };
  it('can be let go by the patient at any time, even close to the start', () => {
    expect(checkAction(appt, 'PATIENT', 'cancel', now)).toBeNull();
    expect(checkAction(appt, 'ADMIN', 'cancel', now)).toBeNull();
  });
  it('is not the doctor\'s to touch', () => {
    expect(checkAction(appt, 'DOCTOR', 'cancel', now)?.statusCode).toBe(403);
    expect(checkAction(appt, 'DOCTOR', 'start', now)?.code).toBe('INVALID_STATUS');
  });
  it('cannot be rescheduled or checked in', () => {
    expect(checkAction(appt, 'PATIENT', 'reschedule', now)?.code).toBe('INVALID_STATUS');
    expect(checkAction(appt, 'PATIENT', 'checkIn', now)?.code).toBe('INVALID_STATUS');
  });
});

describe('SSLCommerz', () => {
  const gw = sslcommerzGateway({ storeId: 'store1', storePassword: 'pw', live: false, publicApiUrl: 'https://api.example.com/' });
  const fetchMock = vi.fn();
  afterEach(() => fetchMock.mockReset());
  vi.stubGlobal('fetch', fetchMock);
  const reply = (body: unknown) => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 200 }));

  it('opens a session on the sandbox with our callbacks', async () => {
    reply({ status: 'SUCCESS', GatewayPageURL: 'https://sandbox.sslcommerz.com/EasyCheckOut/x' });
    const r = await gw.initiate({ tranId: 'AH1', amount: '800.00', currency: 'BDT', productName: 'Online visit', customer: { name: 'A', email: 'a@b.c', phone: '+8801712345678' }, appointmentId: 'ap1' });
    expect(r.gatewayUrl).toContain('sandbox.sslcommerz.com');
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://sandbox.sslcommerz.com/gwprocess/v4/api.php');
    const form = init.body as URLSearchParams;
    expect(form.get('tran_id')).toBe('AH1');
    expect(form.get('total_amount')).toBe('800.00');
    expect(form.get('ipn_url')).toBe('https://api.example.com/api/v1/payments/sslcommerz/ipn');
    expect(form.get('success_url')).toBe('https://api.example.com/api/v1/payments/sslcommerz/success');
    expect(form.get('product_profile')).toBe('non-physical-goods');
  });

  it('says why a session was refused', async () => {
    reply({ status: 'FAILED', failedreason: 'Store Credential Error' });
    await expect(gw.initiate({ tranId: 'AH1', amount: '1.00', currency: 'BDT', productName: 'x', customer: { name: 'A', email: 'a@b.c', phone: '1' }, appointmentId: 'a' })).rejects.toThrow(/Store Credential Error/);
  });

  it('reads a validation in the order\'s own terms', async () => {
    reply({ status: 'VALID', tran_id: 'AH1', val_id: 'V1', amount: '800.00', currency_amount: '800.00', currency_type: 'BDT', store_amount: '780.00', bank_tran_id: 'B1', card_type: 'BKASH-BKash', risk_level: '0' });
    const v = await gw.validate('V1');
    expect(v).toMatchObject({ valid: true, tranId: 'AH1', amount: '800.00', currency: 'BDT', storeAmount: '780.00', bankTranId: 'B1', risky: false });
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/validator/api/validationserverAPI.php?val_id=V1');
  });

  it('treats an invalid or risky answer as such', async () => {
    reply({ status: 'INVALID_TRANSACTION' });
    expect((await gw.validate('V2')).valid).toBe(false);
    reply({ status: 'VALIDATED', tran_id: 'AH1', currency_amount: '5', currency_type: 'BDT', risk_level: '1' });
    expect((await gw.validate('V3')).risky).toBe(true);
  });

  it('asks for a refund with a fixed refund id, and reads the answer', async () => {
    reply({ APIConnect: 'DONE', status: 'success', refund_ref_id: 'R1' });
    expect(await gw.refund({ bankTranId: 'B1', refundTransId: 'RFAH1', amount: '800.00', reason: 'Doctor cancelled' })).toEqual({ state: 'done', refundRefId: 'R1' });
    const url = String(fetchMock.mock.calls[0]![0]);
    expect(url).toContain('refund_trans_id=RFAH1');
    expect(url).toContain('bank_tran_id=B1');
    reply({ APIConnect: 'DONE', status: 'failed', errorReason: 'Not refundable' });
    expect(await gw.refund({ bankTranId: 'B1', refundTransId: 'RFAH1', amount: '800.00', reason: 'x' })).toEqual({ state: 'failed', error: 'Not refundable' });
  });

  it('goes to the live gateway when told to', async () => {
    const live = sslcommerzGateway({ storeId: 's', storePassword: 'p', live: true, publicApiUrl: 'https://api.example.com' });
    reply({ status: 'refunded' });
    expect(await live.refundStatus('R1')).toEqual({ state: 'refunded' });
    expect(String(fetchMock.mock.calls[0]![0])).toMatch(/^https:\/\/securepay\.sslcommerz\.com\//);
  });

  it('reports a gateway it cannot reach', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'));
    await expect(gw.validate('V1')).rejects.toThrow(/unreachable/);
  });
});

describe('the fake gateway', () => {
  it('confirms what it was asked to take, and nothing else', async () => {
    const gw = fakeGateway('http://localhost:5000');
    const { gatewayUrl } = await gw.initiate({ tranId: 'AH9', amount: '500.00', currency: 'BDT', productName: 'x', customer: { name: 'A', email: 'a@b.c', phone: '1' }, appointmentId: 'a' });
    expect(gatewayUrl).toBe('http://localhost:5000/api/v1/payments/fake/AH9');
    expect(await gw.validate('FAKE-AH9')).toMatchObject({ valid: true, tranId: 'AH9', amount: '500.00', storeAmount: '490.00' });
    expect((await gw.validate('FAKE-RISKY-AH9')).risky).toBe(true);
    expect((await gw.validate('FAKE-OTHER')).valid).toBe(false);
  });
});
