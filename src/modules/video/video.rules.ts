import type { AppointmentStatus, AppointmentType } from '../../generated/prisma/enums.js';
import { localDateOf, zonedTimeToUtc } from '../../common/utils/time.js';

/** A call can be open while the visit is confirmed, the patient has arrived, or it is under way. */
export const CALL_STATUSES: readonly AppointmentStatus[] = ['CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'];
/** The patient may give or change the email until the visit is over. */
export const EMAIL_STATUSES: readonly AppointmentStatus[] = ['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'];

export type Denial = { statusCode: number; code: string; message: string };

type Appt = { type: AppointmentType; status: AppointmentStatus; startsAt: Date; timezone: string };

/**
 * Online visits run as a queue: the doctor sees patients one by one and sends
 * each the link when it is their turn, possibly earlier than their booked time.
 * So the call can open any time on the day of the visit (local time).
 */
export const callOpensAt = (a: { startsAt: Date; timezone: string }) => zonedTimeToUtc(localDateOf(a.startsAt, a.timezone), '00:00', a.timezone);

/** Why the doctor cannot give the link / open the call now, or null. */
export function doctorJoinDenial(a: Appt, now = new Date()): Denial | null {
  if (a.type !== 'ONLINE') return { statusCode: 409, code: 'NOT_ONLINE', message: 'This is an in-person visit' };
  if (a.status === 'REQUESTED') return { statusCode: 409, code: 'NOT_CONFIRMED', message: 'Confirm the appointment first' };
  if (!CALL_STATUSES.includes(a.status)) return { statusCode: 409, code: 'VISIT_ENDED', message: 'This visit is over' };
  if (now < callOpensAt(a)) {
    return { statusCode: 409, code: 'TOO_EARLY', message: 'You can send the link on the day of the visit' };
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
    return { statusCode: 409, code: 'CALL_NOT_OPEN', message: 'It is not your turn yet. You will get a notification when the doctor calls you.' };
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

// ─────────────────────────── Queue ───────────────────────────

/** Still to be seen (or being seen). */
const WAITING: readonly AppointmentStatus[] = ['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'];

export type QueueEntry = { id: string; status: AppointmentStatus; linkSetAt: Date | null; hasLink: boolean };

/**
 * The doctor's online visits that day, in booking order (cancelled ones left out).
 * Serial numbers start at 1. "Now serving" is the latest one the doctor sent the
 * link to that is not over yet; null between patients or before the first.
 */
export function queuePosition(entries: QueueEntry[], id: string) {
  const index = entries.findIndex((e) => e.id === id);
  if (index < 0) return null;
  let serving: { serial: number; at: number } | null = null;
  entries.forEach((e, i) => {
    if (e.hasLink && e.linkSetAt && CALL_STATUSES.includes(e.status) && (!serving || e.linkSetAt.getTime() >= serving.at)) {
      serving = { serial: i + 1, at: e.linkSetAt.getTime() };
    }
  });
  return {
    serial: index + 1,
    total: entries.length,
    nowServing: (serving as { serial: number } | null)?.serial ?? null,
    /** waiting patients booked before this one */
    ahead: entries.slice(0, index).filter((e) => WAITING.includes(e.status)).length,
  };
}

/** The doctor's next patient after `id`: the first one still waiting who has no link yet. */
export function nextInQueue(entries: QueueEntry[], id: string) {
  const index = entries.findIndex((e) => e.id === id);
  const order = [...entries.slice(index + 1), ...entries.slice(0, Math.max(index, 0))];
  const next = order.find((e) => (e.status === 'CONFIRMED' || e.status === 'CHECKED_IN') && !e.hasLink);
  return next ? { id: next.id, serial: entries.indexOf(next) + 1 } : null;
}
