import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { bookAppointmentSchema } from '../src/modules/appointments/appointment.schema.js';
import { callOpensAt, doctorJoinDenial, parseMeetLink, patientJoinDenial } from '../src/modules/video/video.rules.js';

const app = createApp();
const ID = '2b1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const DOCTOR = '3c1e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const startsAt = new Date('2026-12-30T12:00:00Z');
const online = { type: 'ONLINE' as const, status: 'CONFIRMED' as const, startsAt };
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

describe('when the call can be opened', () => {
  it('opens 15 minutes before the visit', () => {
    expect(callOpensAt({ startsAt })).toEqual(minutes(-15));
    expect(doctorJoinDenial(online, minutes(-16))?.code).toBe('TOO_EARLY');
    expect(doctorJoinDenial(online, minutes(-15))).toBeNull();
    expect(doctorJoinDenial({ ...online, status: 'IN_PROGRESS' }, minutes(30))).toBeNull();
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
