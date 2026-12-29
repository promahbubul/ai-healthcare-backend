import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { bookAppointmentSchema, rescheduleSchema } from '../src/modules/appointments/appointment.schema.js';
import { checkAction } from '../src/modules/appointments/appointment.rules.js';
import { setAvailabilitySchema } from '../src/modules/scheduling/availability.schema.js';
import { callOpensAt, doctorJoinDenial, nextInQueue, parseMeetLink, patientJoinDenial, queuePosition, type QueueEntry } from '../src/modules/video/video.rules.js';

const app = createApp();
const ID = '2b1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const DOCTOR = '3c1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
// 6 PM in Dhaka (UTC+6); that day starts at 2026-12-29T18:00Z
const startsAt = new Date('2026-12-30T12:00:00Z');
const timezone = 'Asia/Dhaka';
const online = { type: 'ONLINE' as const, status: 'CONFIRMED' as const, startsAt, timezone };
const minutes = (m: number) => new Date(startsAt.getTime() + m * 60_000);

describe('booking an online visit', () => {
  const base = { doctorId: DOCTOR, startsAt: '2026-12-30T12:00:00Z' };

  it('requires the Google account email', () => {
    const r = bookAppointmentSchema.safeParse({ ...base, type: 'ONLINE' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0]?.path).toEqual(['videoEmail']);
  });

  it('normalizes the email', () => {
    const r = bookAppointmentSchema.safeParse({ ...base, type: 'ONLINE', videoEmail: '  Rahima.B@Gmail.com ' });
    expect(r.success && r.data.videoEmail).toBe('rahima.b@gmail.com');
  });

  it('rejects a malformed email', () => {
    expect(bookAppointmentSchema.safeParse({ ...base, type: 'ONLINE', videoEmail: 'rahima@' }).success).toBe(false);
  });

  it('does not take an email for in-person visits', () => {
    expect(bookAppointmentSchema.safeParse({ ...base, type: 'IN_PERSON', videoEmail: 'a@b.com' }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ ...base, type: 'IN_PERSON' }).success).toBe(true);
  });
});

describe('booking a session (serial)', () => {
  const SESSION = '4d1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
  const session = { sessionId: SESSION, date: '2026-12-30' };

  it('takes a session and a date; the session decides clinic or online', () => {
    expect(bookAppointmentSchema.safeParse(session).success).toBe(true);
    expect(bookAppointmentSchema.safeParse({ ...session, videoEmail: 'patient@gmail.com' }).success).toBe(true);
    expect(bookAppointmentSchema.safeParse({ ...session, type: 'ONLINE', videoEmail: 'patient@gmail.com' }).success).toBe(true);
  });

  it('needs both sessionId and date, and never a time or a held slot with them', () => {
    expect(bookAppointmentSchema.safeParse({ sessionId: SESSION }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ date: '2026-12-30', doctorId: DOCTOR, type: 'ONLINE', videoEmail: 'a@gmail.com' }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ ...session, startsAt: '2026-12-30T12:00:00Z' }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ ...session, slotId: ID }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ ...session, date: '30-12-2026' }).success).toBe(false);
  });

  it('a time booking (older clients) still needs a type', () => {
    expect(bookAppointmentSchema.safeParse({ doctorId: DOCTOR, startsAt: '2026-12-30T12:00:00Z' }).success).toBe(false);
    expect(bookAppointmentSchema.safeParse({ doctorId: DOCTOR, startsAt: '2026-12-30T12:00:00Z', type: 'IN_PERSON' }).success).toBe(true);
  });

  it('moves to another session (sessionId + date) or to a time, not both', () => {
    expect(rescheduleSchema.safeParse(session).success).toBe(true);
    expect(rescheduleSchema.safeParse({ startsAt: '2026-12-31T12:00:00Z' }).success).toBe(true);
    expect(rescheduleSchema.safeParse({ ...session, startsAt: '2026-12-31T12:00:00Z' }).success).toBe(false);
    expect(rescheduleSchema.safeParse({ date: '2026-12-31' }).success).toBe(false);
    expect(rescheduleSchema.safeParse({}).success).toBe(false);
  });
});

describe("doctor's weekly sessions", () => {
  const rule = { weekday: 3, startTime: '13:00', endTime: '15:00' };

  it('are at the clinic with 30 patients unless the doctor says otherwise', () => {
    const r = setAvailabilitySchema.parse({ rules: [rule] }).rules[0]!;
    expect(r.type).toBe('IN_PERSON');
    expect(r.maxPatients).toBe(30);
  });

  it('can be online, with the doctor\'s own limit (e.g. 25)', () => {
    const r = setAvailabilitySchema.parse({ rules: [{ ...rule, type: 'ONLINE', maxPatients: 25 }] }).rules[0]!;
    expect(r).toMatchObject({ type: 'ONLINE', maxPatients: 25 });
  });

  it('refuses a limit outside 1-100', () => {
    for (const bad of [0, 101, 2.5]) expect(setAvailabilitySchema.safeParse({ rules: [{ ...rule, maxPatients: bad }] }).success).toBe(false);
  });
});

describe('when the call can be opened', () => {
  it('opens on the day of the visit (doctors call patients early in a queue)', () => {
    expect(callOpensAt({ startsAt, timezone })).toEqual(new Date('2026-12-29T18:00:00Z'));
    expect(doctorJoinDenial(online, new Date('2026-12-29T17:59:00Z'))?.code).toBe('TOO_EARLY');
    expect(doctorJoinDenial(online, new Date('2026-12-29T18:00:00Z'))).toBeNull();
    expect(doctorJoinDenial(online, minutes(-300))).toBeNull();
    expect(doctorJoinDenial({ ...online, status: 'IN_PROGRESS' }, minutes(30))).toBeNull();
  });

  it('lets an online consultation start early that day, but not an in-person one', () => {
    const base = { status: 'CONFIRMED' as const, startsAt, endsAt: minutes(15), rescheduleCount: 0, timezone };
    expect(checkAction({ ...base, type: 'ONLINE' }, 'DOCTOR', 'start', minutes(-120))).toBeNull();
    expect(checkAction({ ...base, type: 'ONLINE' }, 'DOCTOR', 'start', new Date('2026-12-29T17:00:00Z'))?.code).toBe('NOT_ALLOWED_NOW');
    expect(checkAction({ ...base, type: 'IN_PERSON' }, 'DOCTOR', 'start', minutes(-120))?.code).toBe('NOT_ALLOWED_NOW');
  });

  it('needs a confirmed online visit that is not over', () => {
    expect(doctorJoinDenial({ ...online, type: 'IN_PERSON' }, minutes(0))?.code).toBe('NOT_ONLINE');
    expect(doctorJoinDenial({ ...online, status: 'REQUESTED' }, minutes(0))?.code).toBe('NOT_CONFIRMED');
    for (const status of ['COMPLETED', 'CANCELLED', 'NO_SHOW'] as const) {
      expect(doctorJoinDenial({ ...online, status }, minutes(0))?.code).toBe('VISIT_ENDED');
    }
  });

  it('gives the patient the link only after the doctor opened the call', () => {
    expect(patientJoinDenial(online, false)?.code).toBe('CALL_NOT_OPEN');
    expect(patientJoinDenial(online, true)).toBeNull();
    expect(patientJoinDenial({ ...online, status: 'COMPLETED' }, true)?.code).toBe('VISIT_ENDED');
  });
});

describe('queue', () => {
  const e = (id: string, status: QueueEntry['status'], linkAtMin?: number): QueueEntry => ({
    id,
    status,
    hasLink: linkAtMin !== undefined,
    linkSetAt: linkAtMin !== undefined ? minutes(linkAtMin) : null,
  });

  it('numbers patients in booking order and shows who is being seen', () => {
    const q = [e('a', 'COMPLETED', 0), e('b', 'IN_PROGRESS', 10), e('c', 'CONFIRMED'), e('d', 'CONFIRMED')];
    expect(queuePosition(q, 'd')).toEqual({ serial: 4, total: 4, nowServing: 2, ahead: 2 });
    expect(queuePosition(q, 'b')).toEqual({ serial: 2, total: 4, nowServing: 2, ahead: 0 });
    expect(queuePosition(q, 'x')).toBeNull();
  });

  it('has nobody "now" between patients, and skips no-shows when counting who is ahead', () => {
    const q = [e('a', 'COMPLETED', 0), e('b', 'NO_SHOW'), e('c', 'CONFIRMED')];
    expect(queuePosition(q, 'c')).toEqual({ serial: 3, total: 3, nowServing: null, ahead: 0 });
  });

  it('follows the latest link when the doctor sends the next one early', () => {
    const q = [e('a', 'IN_PROGRESS', 0), e('b', 'CONFIRMED', 5), e('c', 'CONFIRMED')];
    expect(queuePosition(q, 'c')?.nowServing).toBe(2);
  });

  it('gives the doctor the next patient still waiting without a link', () => {
    const q = [e('a', 'COMPLETED', 0), e('b', 'IN_PROGRESS', 10), e('c', 'CANCELLED'), e('d', 'CONFIRMED'), e('e', 'CONFIRMED')];
    expect(nextInQueue(q, 'b')).toEqual({ id: 'd', serial: 4 });
    expect(nextInQueue([e('a', 'COMPLETED', 0)], 'a')).toBeNull();
    // someone skipped earlier is offered after the ones behind
    expect(nextInQueue([e('a', 'CONFIRMED'), e('b', 'IN_PROGRESS', 1)], 'b')).toEqual({ id: 'a', serial: 1 });
  });
});

describe('Meet link from the doctor', () => {
  const want = 'https://meet.google.com/abc-defg-hij';

  it('accepts the usual ways of pasting it', () => {
    for (const input of [
      want,
      ' https://meet.google.com/abc-defg-hij ',
      'meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij?authuser=0',
      'https://meet.google.com/ABC-DEFG-HIJ/',
      'http://meet.google.com/abc-defg-hij',
      'abc-defg-hij',
    ]) {
      expect(parseMeetLink(input), input).toBe(input.startsWith('http://') ? null : want);
    }
  });

  it('refuses anything that is not a Meet meeting', () => {
    for (const input of [
      'https://evil.example/abc-defg-hij',
      'https://meet.google.com.evil.example/abc-defg-hij',
      'https://user@meet.google.com/abc-defg-hij',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://meet.google.com/',
      'https://meet.google.com/new',
      'https://meet.google.com/abc-defg-hi',
      'javascript:alert(1)',
      'hello',
    ]) {
      expect(parseMeetLink(input), input).toBeNull();
    }
  });
});

describe('video routes', () => {
  it('require a signed-in user', async () => {
    expect((await request(app).get(`/api/v1/appointments/${ID}/video`)).status).toBe(401);
    expect((await request(app).post(`/api/v1/appointments/${ID}/video/join`)).status).toBe(401);
    expect((await request(app).put(`/api/v1/appointments/${ID}/video/link`).send({ joinUrl: 'https://meet.google.com/abc-defg-hij' })).status).toBe(401);
    expect((await request(app).put(`/api/v1/appointments/${ID}/video/email`).send({ email: 'a@b.com' })).status).toBe(401);
  });

  it('are never cached', async () => {
    const res = await request(app).get(`/api/v1/appointments/${ID}/video`);
    expect(res.headers['cache-control']).toContain('no-store');
  });
});
