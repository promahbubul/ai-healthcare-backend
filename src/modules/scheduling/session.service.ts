import { AppError } from '../../common/errors/app-error.js';
import { addDays, localDateOf, rangesOverlap, timeToMinutes, weekdayOf, zonedTimeToUtc } from '../../common/utils/time.js';
import { prisma, type Tx } from '../../database/prisma.js';
import type { AppointmentType } from '../../generated/prisma/enums.js';
import { SchedulingPolicy } from './scheduling.policy.js';

/**
 * A session is one of the doctor's weekly hours on a given date, either at the
 * clinic (IN_PERSON) or online. Patients book a session, not a time: they get
 * the next serial, everyone waits from the start, and the doctor sees them in
 * serial order. Each session takes at most `maxPatients` bookings.
 */

type Rule = {
  id: string;
  doctorId: string;
  weekday: number;
  startTime: string;
  endTime: string;
  timezone: string;
  type: AppointmentType;
  maxPatients: number;
};

export type SessionClosed = 'OVER' | 'FULL' | 'DOCTOR_AWAY' | 'TOO_FAR';

export interface SessionView {
  /** the weekly rule's id; book with { sessionId, date } */
  id: string;
  type: AppointmentType;
  date: string;
  startTime: string;
  endTime: string;
  startsAt: Date;
  endsAt: Date;
  maxPatients: number;
  booked: number;
  left: number;
  /** null when it can be booked */
  closed: SessionClosed | null;
  /** the viewing patient already has a serial in it */
  mine?: boolean;
}

export const sessionWindow = (rule: Pick<Rule, 'startTime' | 'endTime' | 'timezone'>, date: string) => ({
  startsAt: zonedTimeToUtc(date, rule.startTime, rule.timezone),
  endsAt: zonedTimeToUtc(date, rule.endTime, rule.timezone),
});

/** Bookings that fill a session: every appointment in its window except cancelled ones. */
export function countSessionBookings(db: Pick<Tx, 'appointment'>, doctorId: string, startsAt: Date, endsAt: Date, excludeId?: string) {
  return db.appointment.count({
    where: { doctorId, status: { not: 'CANCELLED' }, startsAt: { gte: startsAt, lt: endsAt }, ...(excludeId ? { NOT: { id: excludeId } } : {}) },
  });
}

/**
 * Unpaid online bookings past their time to pay give their place back here
 * too, so a full session opens up at once instead of at the payment job's next run.
 */
async function releaseUnpaid(tx: Tx, doctorId: string, window: { startsAt: Date; endsAt: Date }, now = new Date()) {
  const overdue = await tx.appointment.findMany({
    where: { doctorId, status: 'PENDING_PAYMENT', paymentDueAt: { lte: now }, startsAt: { gte: window.startsAt, lt: window.endsAt } },
    select: { id: true },
  });
  if (!overdue.length) return;
  const ids = overdue.map((a) => a.id);
  await tx.appointment.updateMany({
    where: { id: { in: ids }, status: 'PENDING_PAYMENT' },
    data: { status: 'CANCELLED', cancelledAt: now, cancellationReason: 'Payment not completed in time', paymentDueAt: null },
  });
  await tx.payment.updateMany({ where: { appointmentId: { in: ids }, status: 'PENDING' }, data: { status: 'CANCELLED', failureReason: 'Not paid in time' } });
}

export const sessionFull = (max: number) =>
  new AppError(409, 'SESSION_FULL', `Bookings for this date are full (${max} patients). Please book another date`, { maxPatients: max });

/**
 * Inside a booking transaction: locks the doctor's row so two bookings at the
 * same moment cannot both take the last place, then checks the session's count.
 */
export async function lockSessionAndCheck(
  tx: Tx,
  doctorId: string,
  window: { startsAt: Date; endsAt: Date },
  maxPatients: number,
  excludeId?: string,
) {
  await tx.$queryRaw`SELECT id FROM doctor_profiles WHERE id = ${doctorId} FOR UPDATE`;
  await releaseUnpaid(tx, doctorId, window);
  const booked = await countSessionBookings(tx, doctorId, window.startsAt, window.endsAt, excludeId);
  if (booked >= maxPatients) throw sessionFull(maxPatients);
  return booked;
}

/** The doctor's sessions for `days` local dates from `from`, with how full each is (an unpaid booking holds its place). */
export async function listSessions(doctorId: string, from: string, days: number, timezone: string, viewerPatientId?: string) {
  const rules: Rule[] = await prisma.doctorAvailability.findMany({ where: { doctorId } });
  const rangeStart = zonedTimeToUtc(from, '00:00', timezone);
  const rangeEnd = zonedTimeToUtc(addDays(from, days), '00:00', timezone);
  const [timeOff, bookings] = await Promise.all([
    prisma.doctorTimeOff.findMany({
      where: { doctorId, startsAt: { lt: rangeEnd }, endsAt: { gt: rangeStart } },
      select: { startsAt: true, endsAt: true },
    }),
    prisma.appointment.findMany({
      where: { doctorId, status: { not: 'CANCELLED' }, startsAt: { gte: rangeStart, lt: rangeEnd } },
      select: { startsAt: true, patientId: true },
    }),
  ]);
  const now = new Date();
  const latest = new Date(now.getTime() + SchedulingPolicy.MAX_ADVANCE_DAYS * 86_400_000);

  const out = new Map<string, SessionView[]>();
  for (let i = 0; i < days; i++) {
    const date = addDays(from, i);
    const views = rules
      .filter((r) => r.weekday === weekdayOf(date))
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime))
      .map((rule): SessionView => {
        const { startsAt, endsAt } = sessionWindow(rule, date);
        const inside = bookings.filter((b) => b.startsAt >= startsAt && b.startsAt < endsAt);
        const booked = inside.length;
        const closed: SessionClosed | null =
          endsAt <= now
            ? 'OVER'
            : startsAt > latest
              ? 'TOO_FAR'
              : timeOff.some((t) => rangesOverlap(startsAt, endsAt, t.startsAt, t.endsAt))
                ? 'DOCTOR_AWAY'
                : booked >= rule.maxPatients
                  ? 'FULL'
                  : null;
        return {
          id: rule.id,
          type: rule.type,
          date,
          startTime: rule.startTime,
          endTime: rule.endTime,
          startsAt,
          endsAt,
          maxPatients: rule.maxPatients,
          booked,
          left: Math.max(0, rule.maxPatients - booked),
          closed,
          ...(viewerPatientId ? { mine: inside.some((b) => b.patientId === viewerPatientId) } : {}),
        };
      });
    out.set(date, views);
  }
  return out;
}

/** One session on one date, checked for booking; throws when it cannot be booked. */
export async function requireOpenSession(sessionId: string, date: string) {
  const rule: Rule | null = await prisma.doctorAvailability.findUnique({ where: { id: sessionId } });
  if (!rule) throw AppError.notFound('Session');
  if (weekdayOf(date) !== rule.weekday) {
    throw AppError.badRequest('The doctor does not hold this session on that date', [{ path: 'date', message: 'Wrong weekday' }]);
  }
  if (date < localDateOf(new Date(), rule.timezone)) {
    throw AppError.badRequest('Choose today or a later date', [{ path: 'date', message: 'In the past' }]);
  }
  const view = (await listSessions(rule.doctorId, date, 1, rule.timezone)).get(date)!.find((s) => s.id === rule.id)!;
  if (view.closed === 'OVER') throw AppError.conflict('This session is over. Please choose another date', 'SESSION_OVER');
  if (view.closed === 'TOO_FAR') {
    throw AppError.badRequest(`Bookings open ${SchedulingPolicy.MAX_ADVANCE_DAYS} days ahead`, [{ path: 'date', message: 'Too far ahead' }]);
  }
  if (view.closed === 'DOCTOR_AWAY') throw AppError.conflict('The doctor is away on this day. Please choose another date', 'DOCTOR_AWAY');
  if (view.closed === 'FULL') throw sessionFull(rule.maxPatients);
  return { rule, view };
}

/**
 * Serial numbers: an appointment's place among the session's bookings (same
 * doctor and start), in booking order, cancelled ones left out.
 */
export async function serialsFor(rows: { id: string; doctorId: string; startsAt: Date; status: string }[]) {
  const map = new Map<string, number>();
  const groups = new Map<string, { doctorId: string; startsAt: Date }>();
  // An unpaid booking holds a place but gets its serial only once paid (queuedAt is then the payment time).
  for (const r of rows) if (r.status !== 'CANCELLED' && r.status !== 'PENDING_PAYMENT') groups.set(`${r.doctorId}|${r.startsAt.toISOString()}`, r);
  await Promise.all(
    [...groups.values()].map(async ({ doctorId, startsAt }) => {
      const ids = await prisma.appointment.findMany({
        where: { doctorId, startsAt, status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } },
        orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      ids.forEach((x, i) => map.set(x.id, i + 1));
    }),
  );
  return map;
}
