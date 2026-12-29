/**
 * End-to-end test of paid online visits, with the fake payment gateway.
 * Do not run this file directly: `npm run test:integration` runs it after the
 * main test, on a second server started with PAYMENT_PROVIDER=fake (see run.ts).
 *
 * Creates its own doctor (directly in the test database), patients
 * (pay-*@example.com) and appointments, and moves times in the database to skip waiting.
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../../src/database/prisma.js';
import { totpAt, timeStep } from '../../src/common/utils/totp.js';
import { hashPassword } from '../../src/modules/auth/auth.service.js';

const BASE = process.env.INTEGRATION_BASE_URL ?? 'http://localhost:5056';
const API = `${BASE}/api/v1`;
const LOG = process.env.INTEGRATION_SERVER_LOG!;
let pass = 0;
const failed: string[] = [];

function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) pass++;
  else failed.push(name);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 400) : ''}`);
}

type Res = { status: number; body: any; text: string };
async function call(method: string, path: string, opts: { token?: string; body?: unknown; form?: Record<string, string> } = {}): Promise<Res> {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    ...(opts.form ? { body: new URLSearchParams(opts.form).toString() } : {}),
    redirect: 'manual',
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body, text };
}
const ok = (r: Res, status = 200) => r.status === status;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits for the payment job (PAYMENT_JOB_INTERVAL_MS=1000 in run.ts) to do something. */
async function until(test: () => Promise<boolean>, ms = 15_000) {
  for (let t = 0; t < ms; t += 500) {
    if (await test()) return true;
    await sleep(500);
  }
  return false;
}

function otpFor(destination: string): string | null {
  const text = readFileSync(LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
  const esc = destination.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`destination: "${esc}"[\\s\\S]*?otp: "(\\d{6})"`, 'g');
  let m, last: string | null = null;
  while ((m = re.exec(text))) last = m[1]!;
  return last;
}

const stamp = Date.now();
const PW = 'Smoke12345';
async function patient(tag: string) {
  const email = `pay-${tag}-${stamp}@example.com`;
  const reg = await call('POST', '/auth/register', { body: { fullName: `Pay ${tag}`, email, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
  if (reg.status !== 201) throw new Error(`register ${tag}: ${JSON.stringify(reg.body)}`);
  await sleep(300);
  const v = await call('POST', '/auth/verify-otp', { body: { identifier: email, code: otpFor(email) } });
  if (v.status !== 200) throw new Error(`verify ${tag}: ${JSON.stringify(v.body)}`);
  return v.body.data.accessToken as string;
}

const dhakaDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(d);
const fakePay = (payUrl: string, result: 'success' | 'fail' | 'cancel' | 'risky') => call('POST', payUrl, { form: { result } });
const tranOf = (payUrl: string) => payUrl.split('/').pop()!;

// ═════════════════════════ Admin (MFA) ═════════════════════════
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL!.toLowerCase();
const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
const resetAdmin = async () => {
  await prisma.mfaRecoveryCode.deleteMany({ where: { userId: admin.id } });
  await prisma.user.update({ where: { id: admin.id }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaPendingSecretEnc: null, mfaLastUsedStep: null, failedLoginAttempts: 0, lockedUntil: null } });
};
await resetAdmin();
let r = await call('POST', '/auth/login', { body: { identifier: ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD } });
const noMfa = r.body?.data?.accessToken;
r = await call('POST', '/auth/mfa/setup', { token: noMfa });
const secret = r.body?.data?.secret;
const enabledAt = timeStep();
await call('POST', '/auth/mfa/enable', { token: noMfa, body: { code: totpAt(secret, enabledAt) } });
// each code works once: wait for the next 30-second step
while (timeStep() <= enabledAt) await sleep(1000);
r = await call('POST', '/auth/login', { body: { identifier: ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD } });
r = await call('POST', '/auth/mfa/verify', { body: { mfaToken: r.body?.data?.mfaToken, code: totpAt(secret, timeStep()) } });
const A = r.body?.data?.accessToken;
check('admin signs in with MFA', ok(r) && A, r.body);

// ═════════════════════════ Commission ═════════════════════════
r = await call('PUT', '/admin/payments/commission', { token: A, body: { percent: 80 } });
check('commission over 50% → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/payments/commission', { token: A, body: { percent: 12.5, note: 'Launch rate' } });
check('PUT /admin/payments/commission 12.5%', ok(r) && r.body.data.percent === '12.50' && r.body.data.current.createdBy.id === admin.id, r.body);
r = await call('GET', '/admin/payments/commission', { token: A });
check('GET /admin/payments/commission keeps the history', ok(r) && r.body.data.history[0].note === 'Launch rate', r.body);

// ═════════════════════════ A doctor with an online session tomorrow ═════════════════════════
const tomorrow = dhakaDate(new Date(Date.now() + 86_400_000));
const weekday = new Date(`${tomorrow}T12:00:00Z`).getUTCDay();
const doctorPhone = `+8801${String(stamp).slice(-9)}`;
const doctorUser = await prisma.user.create({
  data: {
    fullName: 'Dr. Pay Test',
    phone: doctorPhone,
    passwordHash: await hashPassword(PW),
    status: 'ACTIVE',
    roles: { create: { role: 'DOCTOR' } },
    doctorProfile: { create: { registrationNumber: `PAY-${stamp}`, consultationFee: '800.00', verificationStatus: 'APPROVED', experienceYears: 5, languages: 'BN' } },
  },
  select: { doctorProfile: { select: { id: true } } },
});
const doctorId = doctorUser.doctorProfile!.id;
const rule = await prisma.doctorAvailability.create({
  data: { doctorId, weekday, startTime: '16:00', endTime: '19:00', timezone: 'Asia/Dhaka', type: 'ONLINE', maxPatients: 6 },
});
r = await call('POST', '/auth/login', { body: { identifier: doctorPhone, password: PW } });
const D = r.body?.data?.accessToken;
const session = { sessionId: rule.id, date: tomorrow, videoEmail: 'patient.video@example.com' };
const doctorList = async () => (await call('GET', `/doctors/me/appointments?date=${tomorrow}`, { token: D })).body?.data?.items ?? [];
const getAppt = async (token: string, id: string) => (await call('GET', `/appointments/${id}`, { token })).body?.data;

// ═════════════════════════ Book, pay, get a serial ═════════════════════════
const P1 = await patient('one');
r = await call('POST', '/appointments', { token: P1, body: session });
const a1 = r.body?.data;
check('booking an online session → PENDING_PAYMENT', ok(r, 201) && a1.status === 'PENDING_PAYMENT', r.body);
check('…with no serial yet, and a page to pay 800.00', a1?.serial === null && a1?.payment?.amount === '800.00' && a1?.payment?.payUrl?.includes('/payments/fake/') && a1?.payment?.payBy, a1);
check('the doctor does not see an unpaid booking', !(await doctorList()).some((x: any) => x.id === a1?.id));
r = await call('POST', '/appointments', { token: P1, body: session });
check('booking the same session again → 409 PAYMENT_PENDING', r.status === 409 && r.body.error.code === 'PAYMENT_PENDING', r.body);

const firstUrl = a1.payment.payUrl as string;
r = await call('POST', `/appointments/${a1.id}/payment`, { token: P1 });
const secondUrl = r.body?.data?.payment?.payUrl as string;
check('POST /appointments/:id/payment gives a new page', ok(r) && secondUrl && secondUrl !== firstUrl, r.body);

r = await fakePay(secondUrl, 'fail');
check('a failed payment sends the patient back to the app', ok(r) && r.text.includes('mobile://payment-result?status=failed'), r.text.slice(0, 200));
check('…and the booking still waits for payment', (await getAppt(P1, a1.id))?.status === 'PENDING_PAYMENT');

r = await fakePay(secondUrl, 'success');
check('paying confirms the visit (return page)', ok(r) && r.text.includes('status=paid'), r.text.slice(0, 200));
let v1 = await getAppt(P1, a1.id);
check('…CONFIRMED, serial 1, payment SUCCEEDED by bKash', v1?.status === 'CONFIRMED' && v1?.serial === 1 && v1?.payment?.status === 'SUCCEEDED' && v1?.payment?.method === 'BKASH-BKash' && v1?.payment?.payUrl === null, v1);
check('…and now the doctor sees it', (await doctorList()).some((x: any) => x.id === a1.id && x.payment?.status === 'SUCCEEDED' && x.payment?.amount === undefined));

r = await call('POST', '/payments/sslcommerz/ipn', { form: { val_id: `FAKE-${tranOf(secondUrl)}`, status: 'VALID' } });
check('the IPN for the same payment changes nothing', ok(r) && r.body.outcome === 'already', r.body);

r = await fakePay(firstUrl, 'success');
const dup = await prisma.payment.findUnique({ where: { idempotencyKey: tranOf(firstUrl) } });
check('paying the replaced first page too is refunded', dup?.status === 'REFUNDED' && dup.refundReason === 'This visit was already paid', dup);

// ═════════════════════════ Cancelling a paid visit refunds it ═════════════════════════
r = await call('POST', `/appointments/${a1.id}/cancel`, { token: P1, body: { reason: 'Feeling better' } });
v1 = r.body?.data;
check('patient cancels a paid visit → full refund', ok(r) && v1.status === 'CANCELLED' && v1.payment.status === 'REFUNDED' && v1.payment.refund.amount === '800.00', r.body);

// ═════════════════════════ Not paid in time ═════════════════════════
const P2 = await patient('two');
r = await call('POST', '/appointments', { token: P2, body: session });
const a2 = r.body?.data;
await prisma.appointment.update({ where: { id: a2.id }, data: { paymentDueAt: new Date(Date.now() - 1000) } });
check('an unpaid booking past its time is released by the job', await until(async () => (await getAppt(P2, a2.id))?.status === 'CANCELLED'));
r = await call('POST', `/appointments/${a2.id}/payment`, { token: P2 });
check('paying again after release → 409', r.status === 409 && r.body.error.code === 'NOT_AWAITING_PAYMENT', r.body);
r = await fakePay(a2.payment.payUrl, 'success');
const late = await prisma.payment.findUnique({ where: { idempotencyKey: tranOf(a2.payment.payUrl) } });
check('a payment that arrives after the release is refunded', late?.status === 'REFUNDED' && late.refundReason === 'The payment arrived after the place was released', late);

// ═════════════════════════ A risky payment ═════════════════════════
const P3 = await patient('three');
r = await call('POST', '/appointments', { token: P3, body: session });
const a3 = r.body?.data;
r = await fakePay(a3.payment.payUrl, 'risky');
const risky = await prisma.payment.findUnique({ where: { idempotencyKey: tranOf(a3.payment.payUrl) } });
check('a risky payment is refunded, not accepted', risky?.status === 'REFUNDED' && (await getAppt(P3, a3.id))?.status === 'PENDING_PAYMENT', risky);
r = await call('POST', `/appointments/${a3.id}/payment`, { token: P3 });
r = await fakePay(r.body.data.payment.payUrl, 'success');
const v3 = await getAppt(P3, a3.id);
check('paying again normally confirms it', v3?.status === 'CONFIRMED' && v3?.serial === 1, v3);

// ═════════════════════════ The doctor never started a paid visit ═════════════════════════
const P4 = await patient('four');
r = await call('POST', '/appointments', { token: P4, body: session });
const a4 = r.body?.data;
await fakePay(a4.payment.payUrl, 'success');
check('a second paid patient gets serial 2', (await getAppt(P4, a4.id))?.serial === 2);
await prisma.appointment.update({ where: { id: a4.id }, data: { startsAt: new Date(Date.now() - 12 * 3_600_000), endsAt: new Date(Date.now() - 9 * 3_600_000) } });
check('a paid visit never started is cancelled and refunded by the job', await until(async () => {
  const x = await getAppt(P4, a4.id);
  return x?.status === 'CANCELLED' && x?.payment?.status === 'REFUNDED';
}));

// ═════════════════════════ Old way of booking online ═════════════════════════
r = await call('POST', '/appointments', { token: P4, body: { doctorId, startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), type: 'ONLINE', videoEmail: 'x@example.com' } });
check('booking online by time (old clients) → 400, sessions only', r.status === 400, r.body);

// ═════════════════════════ Admin reports ═════════════════════════
const from = new Date(Date.now() - 3_600_000).toISOString();
const to = new Date(Date.now() + 3_600_000).toISOString();
r = await call('GET', `/admin/payments/summary?from=${from}&to=${to}`, { token: A });
const line = r.body?.data?.doctors?.find((d: any) => d.doctorId === doctorId);
check('summary: one paid visit, 12.5% commission, doctor gets 700', ok(r) && line?.paidCount === 1 && line.gross === '800.00' && line.commission === '100.00' && line.doctorShare === '700.00', line ?? r.body);
check('summary: refunds counted apart', line?.refundCount === 5 && line.refunded === '4000.00', line);
r = await call('GET', `/admin/payments?status=REFUNDED&doctorId=${doctorId}`, { token: A });
check('GET /admin/payments?status=REFUNDED', ok(r) && r.body.data.items.length === 5 && r.body.data.items.every((p: any) => p.refund?.refundedAt), r.body);
r = await call('GET', `/admin/payments?doctorId=${doctorId}&pageSize=50`, { token: A });
check('every payment keeps the 12.5% it was made at', ok(r) && r.body.data.items.every((p: any) => p.commissionPercent === '12.50'), r.body);
r = await call('GET', '/admin/payments', { token: P1 });
check('a patient cannot see payments → 403', r.status === 403, r.body);

// ═════════════════════════ Clean up ═════════════════════════
await resetAdmin();
const logText = readFileSync(LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
const errorLines = logText.split('\n').filter((l) => /\bERROR\b|\bFATAL\b|"level":(50|60)/.test(l));
check('no server errors in the log', errorLines.length === 0, errorLines.slice(0, 5));

console.log(failed.length ? `\n${pass} passed, ${failed.length} FAILED:\n - ${failed.join('\n - ')}` : `\nALL ${pass} PASSED`);
await prisma.$disconnect();
process.exit(failed.length ? 1 : 0);
