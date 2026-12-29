/**
 * Payment rules as plain functions, so they are easy to test and to read.
 * Money is handled in paisa (integers) to avoid floating-point rounding.
 */

export const COMMISSION_MIN = 0;
export const COMMISSION_MAX = 50;

/** "800.5" → 80050 paisa. */
export function toPaisa(amount: string | number): number {
  return Math.round(Number(amount) * 100);
}

/** 80050 → "800.50" */
export function fromPaisa(paisa: number): string {
  return (paisa / 100).toFixed(2);
}

/**
 * The platform's commission and the doctor's share of a fee. The commission is
 * rounded to the nearest paisa; the doctor gets the rest, so the two always add
 * up to the fee exactly.
 */
export function splitFee(fee: string | number, percent: string | number) {
  const total = toPaisa(fee);
  const commission = Math.round((total * Number(percent)) / 100);
  return { amount: fromPaisa(total), commissionAmount: fromPaisa(commission), doctorAmount: fromPaisa(total - commission) };
}

export interface ValidationLike {
  valid: boolean;
  tranId: string;
  amount: string;
  currency: string;
  risky: boolean;
}

/**
 * Whether the gateway's own account of a payment matches what we asked for.
 * Returns the reason it does not, or null when it does.
 */
export function validationProblem(expected: { tranId: string; amount: string; currency: string }, v: ValidationLike): string | null {
  if (!v.valid) return 'The gateway does not confirm this payment';
  if (v.tranId !== expected.tranId) return 'The payment belongs to another transaction';
  if (v.currency.toUpperCase() !== expected.currency.toUpperCase()) return `Paid in ${v.currency}, expected ${expected.currency}`;
  if (toPaisa(v.amount) !== toPaisa(expected.amount)) return `Paid ${v.amount}, expected ${expected.amount}`;
  if (v.risky) return 'The gateway marked this payment as risky';
  return null;
}

/*
 * Refunds: every cancellation of a paid visit is refunded in full. Patients
 * can only cancel before the change cut-off, the doctor or our team cancel for
 * their own reasons, and a visit the doctor never started is cancelled by the
 * payment job. A no-show (the doctor called, the patient did not come) is not
 * a cancellation and is not refunded.
 */

/** A refund the gateway did not accept is tried again this many times, then left to an admin. */
export const MAX_REFUND_ATTEMPTS = 5;

/** Plain refund reasons, also shown to the patient. */
export const REFUND_REASONS = {
  patientCancelled: 'You cancelled the visit',
  doctorCancelled: 'The doctor cancelled the visit',
  adminCancelled: 'Our team cancelled the visit',
  notSeen: 'The doctor could not see you in this session',
  paidLate: 'The payment arrived after the place was released',
  duplicate: 'This visit was already paid',
  risky: 'The payment could not be accepted',
} as const;
