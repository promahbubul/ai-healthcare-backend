import type { AppointmentStatus, AppointmentType } from '../../generated/prisma/enums.js';
import { SchedulingPolicy } from '../scheduling/scheduling.policy.js';

/** A call can be open while the visit is confirmed, the patient has arrived, or it is under way. */
export const CALL_STATUSES: readonly AppointmentStatus[] = ['CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'];
/** The patient may give or change the email until the visit is over. */
export const EMAIL_STATUSES: readonly AppointmentStatus[] = ['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'];

export type Denial = { statusCode: number; code: string; message: string };

type Appt = { type: AppointmentType; status: AppointmentStatus; startsAt: Date };

/** When the call opens: as early as a consultation may start. */
export const callOpensAt = (a: { startsAt: Date }) => new Date(a.startsAt.getTime() - SchedulingPolicy.START_EARLY_MINUTES * 60_000);

/** Why the doctor cannot give the link / open the call now, or null. */
export function doctorJoinDenial(a: Appt, now = new Date()): Denial | null {
  if (a.type !== 'ONLINE') return { statusCode: 409, code: 'NOT_ONLINE', message: 'This is an in-person visit' };
  if (a.status === 'REQUESTED') return { statusCode: 409, code: 'NOT_CONFIRMED', message: 'Confirm the appointment first' };
  if (!CALL_STATUSES.includes(a.status)) return { statusCode: 409, code: 'VISIT_ENDED', message: 'This visit is over' };
  if (now < callOpensAt(a)) {
    return {
      statusCode: 409,
      code: 'TOO_EARLY',
      message: `The call opens ${SchedulingPolicy.START_EARLY_MINUTES} minutes before the visit`,
    };
  }
  return null;
}

/** Why the patient cannot get the link now, or null. */
export function patientJoinDenial(a: Appt, meetingReady: boolean): Denial | null {
  if (a.type !== 'ONLINE') return { statusCode: 409, code: 'NOT_ONLINE', message: 'This is an in-person visit' };
  if (!CALL_STATUSES.includes(a.status)) {
    return a.status === 'REQUESTED'
      ? { statusCode: 409, code: 'NOT_CONFIRMED', message: 'The doctor has not confirmed this appointment yet' }
      : { statusCode: 409, code: 'VISIT_ENDED', message: 'This visit is over' };
  }
  if (!meetingReady) {
    return { statusCode: 409, code: 'CALL_NOT_OPEN', message: 'The doctor has not opened the call yet. You will get a notification.' };
  }
  return null;
}

export const normalizeEmail = (e: string) => e.trim().toLowerCase();

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/;

/**
 * A Google Meet link as the doctor pasted it (full link, without https, with
 * ?authuser=…, or just the code) → https://meet.google.com/xxx-xxxx-xxx, or null.
 * Only Meet: no other sites, so the app never sends a patient elsewhere.
 */
export function parseMeetLink(input: string): string | null {
  const raw = input.trim();
  if (MEET_CODE.test(raw.toLowerCase())) return `https://meet.google.com/${raw.toLowerCase()}`;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'meet.google.com' || url.username || url.password || url.port) return null;
  const code = url.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  return MEET_CODE.test(code) ? `https://meet.google.com/${code}` : null;
}
