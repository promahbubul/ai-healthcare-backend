import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { bookAppointmentSchema } from '../src/modules/appointments/appointment.schema.js';
import { fakeVideoProvider } from '../src/modules/video/video.provider.js';
import { callOpensAt, doctorJoinDenial, patientJoinDenial } from '../src/modules/video/video.rules.js';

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

describe('fake video provider', () => {
  it('makes Meet-shaped links', async () => {
    const m = await fakeVideoProvider.createMeeting({ requestId: 'x', startsAt, endsAt: minutes(15), timezone: 'Asia/Dhaka', attendees: ['a@b.com', 'c@d.com'] });
    expect(m.joinUrl).toMatch(/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect(m.restricted).toBe(true);
  });
});

describe('video routes', () => {
  it('require a signed-in user', async () => {
    expect((await request(app).get(`/api/v1/appointments/${ID}/video`)).status).toBe(401);
    expect((await request(app).post(`/api/v1/appointments/${ID}/video/join`)).status).toBe(401);
    expect((await request(app).put(`/api/v1/appointments/${ID}/video/email`).send({ email: 'a@b.com' })).status).toBe(401);
  });

  it('are never cached', async () => {
    const res = await request(app).get(`/api/v1/appointments/${ID}/video`);
    expect(res.headers['cache-control']).toContain('no-store');
  });
});

describe('Google Meet provider (fetch stubbed)', () => {
  it('creates a private event with only the two guests, and waits for the Meet link', async () => {
    const { googleMeetProvider } = await import('../src/modules/video/video.provider.js');
    const calls: { url: string; method: string; body: unknown }[] = [];
    let polls = 0;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fake = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : String(init?.body ?? '') });
      if (url.includes('oauth2.googleapis.com/token')) return json(200, { access_token: 'at', expires_in: 3600 });
      if (method === 'POST') return json(200, { id: 'ev1' }); // Meet still being created
      polls++;
      return json(200, { id: 'ev1', hangoutLink: 'https://meet.google.com/abc-defg-hij' });
    });
    vi.stubGlobal('fetch', fake);
    try {
      const m = await googleMeetProvider.createMeeting({
        requestId: 'r1',
        startsAt,
        endsAt: minutes(15),
        timezone: 'Asia/Dhaka',
        attendees: ['doctor@gmail.com', 'patient@gmail.com'],
      });
      expect(m).toEqual({ eventId: 'ev1', joinUrl: 'https://meet.google.com/abc-defg-hij', restricted: true });
      expect(polls).toBe(1);

      const tokenCall = calls[0]!;
      expect(String(tokenCall.body)).toContain('grant_type=refresh_token');
      const create = calls.find((c) => c.method === 'POST' && c.url.includes('/calendar/v3/'))!;
      expect(create.url).toContain('conferenceDataVersion=1');
      expect(create.url).toContain('sendUpdates=all');
      const body = create.body as Record<string, unknown>;
      expect(body.attendees).toEqual([{ email: 'doctor@gmail.com' }, { email: 'patient@gmail.com' }]);
      expect(body).toMatchObject({ guestsCanInviteOthers: false, guestsCanSeeOtherGuests: false, guestsCanModify: false, visibility: 'private' });
      expect(JSON.stringify(body)).not.toMatch(/patient name|reason/i);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('treats an already-deleted event as removed', async () => {
    const { googleMeetProvider } = await import('../src/modules/video/video.provider.js');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) =>
      String(input).includes('/token')
        ? new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), { status: 200 })
        : new Response(null, { status: 410 }),
    ));
    try {
      await expect(googleMeetProvider.remove('gone')).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
