import { randomBytes } from 'node:crypto';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { env } from '../../config/env.js';
import { prisma, type Tx } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { PaymentStatus } from '../../generated/prisma/enums.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { notify } from '../notifications/notification.service.js';
import { GatewayError, paymentGateway } from './gateway.js';
import { MAX_REFUND_ATTEMPTS, REFUND_REASONS, fromPaisa, splitFee, toPaisa, validationProblem } from './payment.policy.js';

/**
 * Online visit fees through the payment gateway (SSLCommerz).
 *
 *   book online session ─▶ appointment PENDING_PAYMENT + payment PENDING ─▶ gateway page
 *        │  paid, and the gateway confirms it ─▶ appointment CONFIRMED (serial given) + payment SUCCEEDED
 *        │  not paid by paymentDueAt ─────────▶ appointment CANCELLED, place released
 *   paid visit cancelled, or never seen ─▶ payment REFUND_PENDING ─▶ gateway refund ─▶ REFUNDED
 */

// Lock-screen-safe texts: no names, no amounts.
const N = {
  booked: ['New appointment', 'A patient booked an appointment with you. Open the app for details.'],
  confirmed: ['Payment received', 'Your payment was received and your visit is confirmed. Open the app for your serial.'],
  released: ['Booking released', 'Your booking was released because the payment was not completed in time.'],
  refundStarted: ['Refund started', 'We are returning your payment. Open the app for details.'],
  refunded: ['Refund sent', 'Your payment has been returned. It can take a few working days to reach you.'],
  notSeen: ['Visit cancelled', 'Your online visit could not take place. Your payment will be returned.'],
  notSeenDoctor: ['Visit cancelled', 'An online visit you did not start was cancelled and refunded.'],
} as const;

export function paymentsEnabled() {
  return paymentGateway() !== null;
}

const ANSWERED: PaymentStatus[] = ['SUCCEEDED', 'REFUND_PENDING', 'REFUNDED'];

// ─────────────────────────── Commission ───────────────────────────

const commissionSelect = {
  id: true,
  percent: true,
  note: true,
  createdAt: true,
  createdBy: { select: { id: true, fullName: true } },
} satisfies Prisma.CommissionRateSelect;

async function currentPercent(db: Pick<Tx, 'commissionRate'> = prisma) {
  const row = await db.commissionRate.findFirst({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { percent: true } });
  return row ? row.percent.toString() : '0';
}

export async function getCommission() {
  const history = await prisma.commissionRate.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20, select: commissionSelect });
  const view = (r: (typeof history)[number]) => ({ ...r, percent: r.percent.toFixed(2) });
  return {
    /** null: never set, no commission is taken */
    current: history[0] ? view(history[0]) : null,
    percent: history[0] ? history[0].percent.toFixed(2) : '0.00',
    history: history.map(view),
  };
}

/** A new rate applies to payments started from now on; earlier ones keep theirs. */
export async function setCommission(adminId: string, percent: number, note: string | undefined, ip?: string) {
  const before = await currentPercent();
  await prisma.$transaction(async (tx) => {
    const row = await tx.commissionRate.create({ data: { percent: percent.toFixed(2), note: note ?? null, createdById: adminId } });
    await recordAudit(
      { actorId: adminId, action: 'ADMIN_COMMISSION_CHANGED', resourceType: 'commission_rate', resourceId: row.id, ip, metadata: { from: before, to: percent.toFixed(2) } },
      tx,
    );
  });
  return getCommission();
}

// ─────────────────────────── Starting a payment ───────────────────────────

/** SSLCommerz allows 30 characters. */
const newTranId = () => `AH${randomBytes(12).toString('hex').toUpperCase()}`;

/**
 * Inside the booking transaction: a new payment attempt for an unpaid visit,
 * with the commission split fixed now. Earlier pending attempts are cancelled.
 */
export async function createAttempt(tx: Tx, appointment: { id: string; feeAmount: Prisma.Decimal | null; currency: string; paymentDueAt: Date | null }) {
  if (!appointment.feeAmount) throw AppError.conflict('This visit has no fee to pay', 'NO_FEE');
  const percent = await currentPercent(tx);
  const split = splitFee(appointment.feeAmount.toString(), percent);
  await tx.payment.updateMany({ where: { appointmentId: appointment.id, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Replaced by a new attempt' } });
  return tx.payment.create({
    data: {
      appointmentId: appointment.id,
      provider: paymentGateway()?.name ?? 'none',
      idempotencyKey: newTranId(),
      amount: split.amount,
      currency: appointment.currency,
      commissionPercent: percent,
      commissionAmount: split.commissionAmount,
      doctorAmount: split.doctorAmount,
      expiresAt: appointment.paymentDueAt,
    },
  });
}

/**
 * After the booking transaction: asks the gateway for its payment page.
 * If the gateway refuses or cannot be reached, the attempt fails and the
 * caller releases the place.
 */
export async function openGateway(paymentId: string) {
  const gateway = paymentGateway();
  if (!gateway) throw AppError.serviceUnavailable('Online payment is not available');
  const p = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      idempotencyKey: true,
      amount: true,
      currency: true,
      appointment: {
        select: {
          id: true,
          doctor: { select: { user: { select: { fullName: true } } } },
          videoMeeting: { select: { patientEmail: true } },
          patient: { select: { user: { select: { fullName: true, email: true, phone: true } } } },
        },
      },
    },
  });
  const user = p.appointment.patient.user;
  try {
    const { gatewayUrl } = await gateway.initiate({
      tranId: p.idempotencyKey,
      amount: p.amount.toFixed(2),
      currency: p.currency,
      productName: `Online visit with ${p.appointment.doctor.user.fullName}`.slice(0, 100),
      customer: {
        name: user.fullName,
        email: p.appointment.videoMeeting?.patientEmail ?? user.email ?? 'patient@example.com',
        phone: user.phone ?? '01700000000',
      },
      appointmentId: p.appointment.id,
    });
    await prisma.payment.update({ where: { id: p.id }, data: { gatewayUrl } });
    return gatewayUrl;
  } catch (err) {
    const reason = err instanceof GatewayError ? err.message : 'Payment gateway error';
    logger.error({ err, paymentId }, 'Payment gateway did not open');
    await prisma.payment.updateMany({ where: { id: p.id, status: 'PENDING' }, data: { status: 'FAILED', failureReason: reason.slice(0, 255) } });
    throw new AppError(502, 'PAYMENT_UNAVAILABLE', 'Online payment is not available right now. Please try again in a few minutes');
  }
}

// ─────────────────────────── The gateway's answer ───────────────────────────

export type SettleOutcome = 'paid' | 'already' | 'refunding' | 'failed' | 'unknown';

/**
 * Settles a payment from the gateway's own validation of `valId` (never from
 * the fields the browser or the IPN posted). Safe to call any number of times:
 * the success page and the IPN usually both arrive.
 */
export async function settle(valId: string): Promise<{ outcome: SettleOutcome; appointmentId: string | null }> {
  const gateway = paymentGateway();
  if (!gateway || !valId) return { outcome: 'unknown', appointmentId: null };
  const v = await gateway.validate(valId);
  const payment = await prisma.payment.findUnique({
    where: { idempotencyKey: v.tranId },
    select: { id: true, idempotencyKey: true, amount: true, currency: true, status: true, appointmentId: true },
  });
  if (!payment) {
    logger.warn({ status: v.status }, 'Payment answer for an unknown transaction');
    return { outcome: 'unknown', appointmentId: null };
  }
  if (ANSWERED.includes(payment.status)) return { outcome: 'already', appointmentId: payment.appointmentId };
  if (!v.valid) return { outcome: 'failed', appointmentId: payment.appointmentId };

  const problem = validationProblem({ tranId: payment.idempotencyKey, amount: payment.amount.toFixed(2), currency: payment.currency }, v);
  const now = new Date();
  const paidFields = {
    providerReference: v.valId,
    bankTranId: v.bankTranId,
    storeAmount: v.storeAmount,
    method: v.method?.slice(0, 50) ?? null,
    paidAt: now,
  };

  const result = await prisma.$transaction(async (tx) => {
    // the gateway took the money: record it once, whatever happens next
    const { count } = await tx.payment.updateMany({
      where: { id: payment.id, status: { in: ['PENDING', 'CANCELLED', 'FAILED'] } },
      data: { status: 'SUCCEEDED', failureReason: null, ...paidFields },
    });
    if (count === 0) return { outcome: 'already' as const, refund: false };

    if (problem) {
      // The money came in, but not as agreed (wrong amount, or risky): give it back.
      await markForRefund(tx, payment.id, v.risky ? REFUND_REASONS.risky : problem, now);
      await recordAudit({ actorId: null, action: 'PAYMENT_REJECTED', resourceType: 'payment', resourceId: payment.id, metadata: { problem } }, tx);
      return { outcome: 'refunding' as const, refund: true };
    }

    const appt = await tx.appointment.findUniqueOrThrow({
      where: { id: payment.appointmentId },
      select: { id: true, status: true, patient: { select: { userId: true } }, doctor: { select: { userId: true } } },
    });
    const confirmed = await tx.appointment.updateMany({
      where: { id: appt.id, status: 'PENDING_PAYMENT' },
      data: { status: 'CONFIRMED', confirmedAt: now, queuedAt: now, paymentDueAt: null },
    });
    if (confirmed.count === 1) {
      await tx.payment.updateMany({
        where: { appointmentId: appt.id, status: 'PENDING', id: { not: payment.id } },
        data: { status: 'CANCELLED', failureReason: 'Another attempt was paid' },
      });
      await recordAudit({ actorId: appt.patient.userId, action: 'PAYMENT_SUCCEEDED', resourceType: 'appointment', resourceId: appt.id, metadata: { paymentId: payment.id } }, tx);
      const data = { appointmentId: appt.id };
      await notify(tx, appt.doctor.userId, 'APPOINTMENT_BOOKED', ...N.booked, data);
      await notify(tx, appt.patient.userId, 'APPOINTMENT_CONFIRMED', ...N.confirmed, data);
      return { outcome: 'paid' as const, refund: false };
    }

    // Already paid through another attempt, or the place was released meanwhile.
    const reason = appt.status === 'CANCELLED' ? REFUND_REASONS.paidLate : REFUND_REASONS.duplicate;
    await markForRefund(tx, payment.id, reason, now);
    await recordAudit({ actorId: null, action: 'PAYMENT_REFUND_REQUESTED', resourceType: 'payment', resourceId: payment.id, metadata: { reason } }, tx);
    await notify(tx, appt.patient.userId, 'PAYMENT_REFUND_STARTED', ...N.refundStarted, { appointmentId: appt.id });
    return { outcome: 'refunding' as const, refund: true };
  });

  if (result.refund) await processRefund(payment.id).catch((err: unknown) => logger.error({ err }, 'Refund failed to start'));
  return { outcome: result.outcome, appointmentId: payment.appointmentId };
}

/** The appointment a transaction id belongs to (for the return page; not trusted for anything else). */
export async function appointmentOfTransaction(tranId: string) {
  if (!tranId) return null;
  const p = await prisma.payment.findUnique({ where: { idempotencyKey: tranId }, select: { appointmentId: true } });
  return p?.appointmentId ?? null;
}

// ─────────────────────────── Refunds ───────────────────────────

async function markForRefund(tx: Tx, paymentId: string, reason: string, now: Date) {
  const p = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { amount: true } });
  await tx.payment.updateMany({
    where: { id: paymentId, status: 'SUCCEEDED' },
    data: { status: 'REFUND_PENDING', refundAmount: p.amount, refundReason: reason.slice(0, 255), refundRequestedAt: now },
  });
}

/**
 * Inside a cancellation: the paid fee goes back to the patient in full, and an
 * unpaid attempt is simply cancelled. Returns the payments to refund once the
 * transaction has committed (pass them to processRefunds).
 */
export async function onAppointmentCancelled(tx: Tx, appointmentId: string, reason: string, now = new Date()) {
  await tx.payment.updateMany({ where: { appointmentId, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Visit cancelled' } });
  const paid = await tx.payment.findMany({ where: { appointmentId, status: 'SUCCEEDED' }, select: { id: true } });
  for (const p of paid) await markForRefund(tx, p.id, reason, now);
  return paid.map((p) => p.id);
}

/** After the transaction: start the refunds. Failures are retried by the payment job. */
export async function processRefunds(ids: string[]) {
  for (const id of ids) await processRefund(id).catch((err: unknown) => logger.error({ err, paymentId: id }, 'Refund failed to start'));
}

/** Asks the gateway to refund, or how a refund it accepted is going. */
export async function processRefund(paymentId: string) {
  const gateway = paymentGateway();
  const p = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true,
      status: true,
      idempotencyKey: true,
      bankTranId: true,
      refundAmount: true,
      refundReason: true,
      refundRefId: true,
      refundAttempts: true,
      appointment: { select: { id: true, patient: { select: { userId: true } } } },
    },
  });
  if (!p || p.status !== 'REFUND_PENDING') return;
  const fail = (error: string, counts = true) =>
    prisma.payment.update({
      where: { id: p.id },
      data: { refundError: error.slice(0, 255), ...(counts ? { refundAttempts: { increment: 1 } } : {}) },
    });
  if (!gateway) return void (await fail('Online payment is turned off on this server', false));
  if (!p.bankTranId) return void (await fail('The gateway did not give a bank transaction id; refund by hand'));

  const done = async () => {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.payment.updateMany({ where: { id: p.id, status: 'REFUND_PENDING' }, data: { status: 'REFUNDED', refundedAt: new Date(), refundError: null } });
      if (count === 0) return;
      await recordAudit({ actorId: null, action: 'PAYMENT_REFUNDED', resourceType: 'payment', resourceId: p.id, metadata: { appointmentId: p.appointment.id } }, tx);
      await notify(tx, p.appointment.patient.userId, 'PAYMENT_REFUNDED', ...N.refunded, { appointmentId: p.appointment.id });
    });
  };

  try {
    if (p.refundRefId) {
      const s = await gateway.refundStatus(p.refundRefId);
      if (s.state === 'refunded') await done();
      else if (s.state === 'failed') await fail(s.error);
      return;
    }
    if (p.refundAttempts >= MAX_REFUND_ATTEMPTS) return;
    const r = await gateway.refund({
      bankTranId: p.bankTranId,
      // the same id on every try, so the gateway can never refund twice
      refundTransId: `RF${p.idempotencyKey}`.slice(0, 30),
      amount: (p.refundAmount ?? 0).toString(),
      reason: p.refundReason ?? 'Refund',
    });
    if (r.state === 'failed') return void (await fail(r.error));
    await prisma.payment.update({ where: { id: p.id }, data: { refundRefId: r.refundRefId, refundError: null, refundAttempts: { increment: 1 } } });
    if (r.state === 'done') await done();
  } catch (err) {
    await fail(err instanceof GatewayError ? err.message : 'Refund request failed');
    throw err;
  }
}

/** Admin: try a stuck refund again (the attempt count starts over). */
export async function retryRefund(adminId: string, paymentId: string, ip?: string) {
  const p = await prisma.payment.findUnique({ where: { id: paymentId }, select: { status: true } });
  if (!p) throw AppError.notFound('Payment');
  if (p.status !== 'REFUND_PENDING') throw AppError.conflict('This payment is not waiting for a refund', 'NOT_REFUNDING');
  await prisma.payment.update({ where: { id: paymentId }, data: { refundAttempts: 0, refundError: null } });
  await recordAudit({ actorId: adminId, action: 'ADMIN_REFUND_RETRIED', resourceType: 'payment', resourceId: paymentId, ip });
  await processRefund(paymentId).catch(() => undefined);
  return adminPayment(paymentId);
}

// ─────────────────────────── Background job ───────────────────────────

/**
 * Releases places nobody paid for, refunds paid online visits the doctor
 * never started, and moves refunds along. Safe to run on several instances.
 */
export async function runPaymentJobs(now = new Date()) {
  const expired = await expireUnpaid(now);
  const notSeen = await refundNotSeen(now);
  const refunds = await prisma.payment.findMany({
    where: { status: 'REFUND_PENDING', OR: [{ refundRefId: { not: null } }, { refundAttempts: { lt: MAX_REFUND_ATTEMPTS } }] },
    select: { id: true },
    orderBy: { refundRequestedAt: 'asc' },
    take: 50,
  });
  for (const r of refunds) await processRefund(r.id).catch(() => undefined);
  const result = { expired, notSeen, refundsChecked: refunds.length };
  if (expired || notSeen) logger.info(result, 'Payment jobs');
  return result;
}

async function expireUnpaid(now: Date) {
  const due = await prisma.appointment.findMany({
    where: { status: 'PENDING_PAYMENT', paymentDueAt: { lte: now } },
    select: { id: true, patient: { select: { userId: true } } },
    take: 200,
  });
  let count = 0;
  for (const a of due) {
    const released = await prisma.$transaction(async (tx) => {
      const r = await tx.appointment.updateMany({
        where: { id: a.id, status: 'PENDING_PAYMENT' },
        data: { status: 'CANCELLED', cancelledAt: now, cancellationReason: 'Payment not completed in time', paymentDueAt: null },
      });
      if (r.count === 0) return false;
      await tx.payment.updateMany({ where: { appointmentId: a.id, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Not paid in time' } });
      await notify(tx, a.patient.userId, 'APPOINTMENT_RELEASED', ...N.released, { appointmentId: a.id });
      return true;
    });
    if (released) count++;
  }
  return count;
}

async function refundNotSeen(now: Date) {
  const cutoff = new Date(now.getTime() - env.PAYMENT_NOT_SEEN_REFUND_HOURS * 3_600_000);
  const rows = await prisma.appointment.findMany({
    where: { type: 'ONLINE', status: { in: ['CONFIRMED', 'CHECKED_IN'] }, endsAt: { lte: cutoff }, payments: { some: { status: 'SUCCEEDED' } } },
    select: { id: true, status: true, patient: { select: { userId: true } }, doctor: { select: { userId: true } } },
    take: 200,
  });
  let count = 0;
  for (const a of rows) {
    const ids = await prisma.$transaction(async (tx) => {
      const r = await tx.appointment.updateMany({
        where: { id: a.id, status: a.status },
        data: { status: 'CANCELLED', cancelledAt: now, cancellationReason: REFUND_REASONS.notSeen, slotId: null },
      });
      if (r.count === 0) return [];
      const refund = await onAppointmentCancelled(tx, a.id, REFUND_REASONS.notSeen, now);
      await recordAudit({ actorId: null, action: 'APPOINTMENT_CANCELLED', resourceType: 'appointment', resourceId: a.id, metadata: { by: 'SYSTEM', reason: 'not seen' } }, tx);
      const data = { appointmentId: a.id };
      await notify(tx, a.patient.userId, 'APPOINTMENT_CANCELLED', ...N.notSeen, data);
      await notify(tx, a.doctor.userId, 'APPOINTMENT_CANCELLED', ...N.notSeenDoctor, data);
      return refund;
    });
    if (ids.length) count++;
    await processRefunds(ids);
  }
  return count;
}

// ─────────────────────────── Views ───────────────────────────

/**
 * The payment an appointment shows: the one that holds the money (paid, or being refunded)
 * if any, otherwise the latest attempt. A refunded attempt (a risky or late payment sent
 * back) must not hide a newer attempt the patient still has to pay.
 */
export function pickPayment<T extends { status: PaymentStatus; createdAt: Date }>(payments: T[]): T | null {
  const latest = [...payments].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return latest.find((p) => p.status === 'SUCCEEDED' || p.status === 'REFUND_PENDING') ?? latest[0] ?? null;
}

export const appointmentPaymentSelect = {
  id: true,
  status: true,
  amount: true,
  currency: true,
  gatewayUrl: true,
  expiresAt: true,
  method: true,
  paidAt: true,
  refundAmount: true,
  refundReason: true,
  refundRequestedAt: true,
  refundedAt: true,
  createdAt: true,
} satisfies Prisma.PaymentSelect;

type AppointmentPaymentRow = Prisma.PaymentGetPayload<{ select: typeof appointmentPaymentSelect }>;

/** Patient and admin: the amount and how it stands. The doctor sees whether it is paid. */
export function paymentView(payments: AppointmentPaymentRow[], actor: 'PATIENT' | 'DOCTOR' | 'ADMIN', paymentDueAt: Date | null) {
  const p = pickPayment(payments);
  if (!p) return null;
  if (actor === 'DOCTOR') return { status: p.status };
  const pending = p.status === 'PENDING';
  return {
    status: p.status,
    amount: p.amount.toFixed(2),
    currency: p.currency,
    method: p.method,
    paidAt: p.paidAt,
    /** while unpaid: where to pay, and until when the place is kept */
    payUrl: pending && actor === 'PATIENT' ? p.gatewayUrl : null,
    payBy: pending ? paymentDueAt : null,
    refund: p.refundRequestedAt
      ? { amount: (p.refundAmount ?? p.amount).toFixed(2), reason: p.refundReason, requestedAt: p.refundRequestedAt, refundedAt: p.refundedAt }
      : null,
  };
}

// ─────────────────────────── Admin ───────────────────────────

const adminPaymentSelect = {
  id: true,
  status: true,
  provider: true,
  idempotencyKey: true,
  amount: true,
  currency: true,
  commissionPercent: true,
  commissionAmount: true,
  doctorAmount: true,
  storeAmount: true,
  method: true,
  bankTranId: true,
  paidAt: true,
  failureReason: true,
  refundAmount: true,
  refundReason: true,
  refundRequestedAt: true,
  refundedAt: true,
  refundAttempts: true,
  refundError: true,
  createdAt: true,
  appointment: {
    select: {
      id: true,
      type: true,
      status: true,
      startsAt: true,
      doctor: { select: { id: true, user: { select: { fullName: true } } } },
      patient: { select: { id: true } },
    },
  },
} satisfies Prisma.PaymentSelect;

type AdminPaymentRow = Prisma.PaymentGetPayload<{ select: typeof adminPaymentSelect }>;

const money = (d: Prisma.Decimal | null) => (d ? d.toFixed(2) : null);

function toAdminView(p: AdminPaymentRow) {
  return {
    id: p.id,
    status: p.status,
    provider: p.provider,
    transactionId: p.idempotencyKey,
    bankTransactionId: p.bankTranId,
    amount: p.amount.toFixed(2),
    currency: p.currency,
    commissionPercent: p.commissionPercent.toFixed(2),
    commissionAmount: p.commissionAmount.toFixed(2),
    doctorAmount: p.doctorAmount.toFixed(2),
    /** what reached us after the gateway's fee */
    storeAmount: money(p.storeAmount),
    method: p.method,
    paidAt: p.paidAt,
    failureReason: p.failureReason,
    refund: p.refundRequestedAt
      ? { amount: money(p.refundAmount), reason: p.refundReason, requestedAt: p.refundRequestedAt, refundedAt: p.refundedAt, attempts: p.refundAttempts, error: p.refundError }
      : null,
    createdAt: p.createdAt,
    appointment: {
      id: p.appointment.id,
      type: p.appointment.type,
      status: p.appointment.status,
      startsAt: p.appointment.startsAt,
      doctor: { id: p.appointment.doctor.id, fullName: p.appointment.doctor.user.fullName },
      // admin screens show patients by a masked label, never their name
      patient: { id: p.appointment.patient.id, label: `Patient #${p.appointment.patient.id.slice(0, 4).toUpperCase()}` },
    },
  };
}

async function adminPayment(id: string) {
  return toAdminView(await prisma.payment.findUniqueOrThrow({ where: { id }, select: adminPaymentSelect }));
}

export async function listPayments(
  query: { status?: PaymentStatus | undefined; doctorId?: string | undefined; from?: Date | undefined; to?: Date | undefined } & Pagination,
) {
  const where: Prisma.PaymentWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.doctorId ? { appointment: { doctorId: query.doctorId } } : {}),
    ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.payment.findMany({ where, select: adminPaymentSelect, orderBy: { createdAt: 'desc' }, ...toSkipTake(query) }),
    prisma.payment.count({ where }),
  ]);
  return paginated(rows.map(toAdminView), total, query);
}

/**
 * Money per doctor for payments made in [from, to): what patients paid, the
 * platform's commission, and the doctor's share. Refunded payments earn
 * nobody anything and are counted apart.
 */
export async function paymentSummary(from: Date, to: Date) {
  const rows = await prisma.payment.findMany({
    where: { paidAt: { gte: from, lt: to }, status: { in: ANSWERED } },
    select: {
      status: true,
      amount: true,
      commissionAmount: true,
      doctorAmount: true,
      storeAmount: true,
      refundAmount: true,
      appointment: { select: { doctor: { select: { id: true, user: { select: { fullName: true } } } } } },
    },
  });
  type Line = { doctorId: string; doctorName: string; paidCount: number; gross: number; commission: number; doctorShare: number; refundCount: number; refunded: number; gatewayFees: number };
  const byDoctor = new Map<string, Line>();
  const total: Omit<Line, 'doctorId' | 'doctorName'> = { paidCount: 0, gross: 0, commission: 0, doctorShare: 0, refundCount: 0, refunded: 0, gatewayFees: 0 };
  for (const r of rows) {
    const d = r.appointment.doctor;
    const line = byDoctor.get(d.id) ?? { doctorId: d.id, doctorName: d.user.fullName, paidCount: 0, gross: 0, commission: 0, doctorShare: 0, refundCount: 0, refunded: 0, gatewayFees: 0 };
    for (const t of [line, total]) {
      if (r.status === 'SUCCEEDED') {
        t.paidCount++;
        t.gross += toPaisa(r.amount.toString());
        t.commission += toPaisa(r.commissionAmount.toString());
        t.doctorShare += toPaisa(r.doctorAmount.toString());
      } else {
        t.refundCount++;
        t.refunded += toPaisa((r.refundAmount ?? r.amount).toString());
      }
      if (r.storeAmount) t.gatewayFees += toPaisa(r.amount.toString()) - toPaisa(r.storeAmount.toString());
    }
    byDoctor.set(d.id, line);
  }
  const out = (t: Omit<Line, 'doctorId' | 'doctorName'>) => ({
    paidCount: t.paidCount,
    refundCount: t.refundCount,
    gross: fromPaisa(t.gross),
    commission: fromPaisa(t.commission),
    doctorShare: fromPaisa(t.doctorShare),
    refunded: fromPaisa(t.refunded),
    gatewayFees: fromPaisa(t.gatewayFees),
  });
  const pendingRefunds = await prisma.payment.count({ where: { status: 'REFUND_PENDING' } });
  return {
    from,
    to,
    currency: 'BDT',
    totals: out(total),
    doctors: [...byDoctor.values()].sort((a, b) => b.gross - a.gross).map((l) => ({ doctorId: l.doctorId, doctorName: l.doctorName, ...out(l) })),
    pendingRefunds,
  };
}
