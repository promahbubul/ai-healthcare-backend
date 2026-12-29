import { createSign, randomBytes } from 'node:crypto';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { env } from '../../config/env.js';

/**
 * Where online visits happen. Google Meet meetings are created as Calendar events
 * on the clinic's Workspace account (GOOGLE_MEET_ORGANIZER), with the doctor and
 * the patient as the only guests, and the Meet set to "only invitees join
 * without knocking". Nobody in the call is the host, so a knock is never answered.
 */
export interface MeetingInput {
  /** Idempotency key for the conference request. */
  requestId: string;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  attendees: string[];
}

export interface CreatedMeeting {
  eventId: string;
  joinUrl: string;
  /** true when access was set to invitees only */
  restricted: boolean;
}

export interface VideoProvider {
  readonly name: 'google_meet' | 'fake';
  createMeeting(input: MeetingInput): Promise<CreatedMeeting>;
  setAttendees(eventId: string, attendees: string[]): Promise<void>;
  move(eventId: string, startsAt: Date, endsAt: Date, timezone: string): Promise<void>;
  remove(eventId: string): Promise<void>;
}

// ─────────────────────────── Fake (development, tests) ───────────────────────────

const letters = (n: number) =>
  Array.from(randomBytes(n), (b) => String.fromCharCode(97 + (b % 26))).join('');

export const fakeVideoProvider: VideoProvider = {
  name: 'fake',
  async createMeeting() {
    return { eventId: `fake-${letters(12)}`, joinUrl: `https://meet.google.com/${letters(3)}-${letters(4)}-${letters(3)}`, restricted: true };
  },
  async setAttendees() {},
  async move() {},
  async remove() {},
};

// ─────────────────────────── Google ───────────────────────────

const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  // Change the access type of Meets created through Calendar.
  'https://www.googleapis.com/auth/meetings.space.settings',
];
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const MEET = 'https://meet.googleapis.com/v2';
const TIMEOUT_MS = 15_000;

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

let cachedToken: { value: string; expiresAt: number } | null = null;

/** Service-account JWT grant, acting as the organizer (domain-wide delegation). */
async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(
    JSON.stringify({
      iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      sub: env.GOOGLE_MEET_ORGANIZER,
      scope: SCOPES.join(' '),
      aud: TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  );
  const key = env.GOOGLE_SERVICE_ACCOUNT_KEY!.replace(/\\n/g, '\n');
  const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key).toString('base64url');

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${header}.${claims}.${signature}` }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !json.access_token) {
    logger.error({ status: res.status, error: json.error }, 'Google token request failed');
    throw unavailable();
  }
  cachedToken = { value: json.access_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
  return json.access_token;
}

const unavailable = () => new AppError(502, 'VIDEO_UNAVAILABLE', 'Could not set up the video call. Please try again.');

async function google<T>(method: string, url: string, body?: unknown, okStatuses: number[] = []): Promise<T | null> {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${await accessToken()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (okStatuses.includes(res.status)) return null;
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: { status?: string; message?: string } };
    // No emails or event details in logs.
    logger.error({ status: res.status, reason: err.error?.status, path: new URL(url).pathname.split('/').slice(0, 4).join('/') }, 'Google API call failed');
    throw unavailable();
  }
  return res.status === 204 ? null : ((await res.json()) as T);
}

type CalendarEvent = {
  id: string;
  hangoutLink?: string;
  conferenceData?: { conferenceId?: string; createRequest?: { status?: { statusCode?: string } } };
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Only invitees join without knocking (Meet REST API). Best effort: false if it failed. */
async function restrictToInvitees(meetingCode: string) {
  try {
    const space = await google<{ name: string }>('GET', `${MEET}/spaces/${encodeURIComponent(meetingCode)}`);
    if (!space?.name) return false;
    await google('PATCH', `${MEET}/${space.name}?updateMask=config.accessType`, { config: { accessType: 'RESTRICTED' } });
    return true;
  } catch {
    logger.warn('Could not set the Meet to invitees only; the Workspace default access applies');
    return false;
  }
}

export const googleMeetProvider: VideoProvider = {
  name: 'google_meet',

  async createMeeting(input) {
    const time = (d: Date) => ({ dateTime: d.toISOString(), timeZone: input.timezone });
    let event = await google<CalendarEvent>('POST', `${CALENDAR}?conferenceDataVersion=1&sendUpdates=all`, {
      // No names or health details: the invite lands in personal inboxes.
      summary: 'Online doctor visit',
      description: 'Join from the AI Healthcare app, or with this Google Meet link. Sign in with the email you were invited on.',
      start: time(input.startsAt),
      end: time(input.endsAt),
      attendees: input.attendees.map((email) => ({ email })),
      guestsCanInviteOthers: false,
      guestsCanModify: false,
      guestsCanSeeOtherGuests: false,
      visibility: 'private',
      reminders: { useDefault: false },
      conferenceData: { createRequest: { requestId: input.requestId, conferenceSolutionKey: { type: 'hangoutsMeet' } } },
    });
    // The Meet is sometimes still being created when the event comes back.
    for (let i = 0; event && !event.hangoutLink && i < 4; i++) {
      await wait(750);
      event = await google<CalendarEvent>('GET', `${CALENDAR}/${encodeURIComponent(event.id)}?conferenceDataVersion=1`);
    }
    if (!event?.hangoutLink) {
      if (event?.id) await this.remove(event.id).catch(() => undefined);
      throw unavailable();
    }
    const code = event.conferenceData?.conferenceId ?? new URL(event.hangoutLink).pathname.slice(1);
    const restricted = await restrictToInvitees(code);
    return { eventId: event.id, joinUrl: event.hangoutLink, restricted };
  },

  async setAttendees(eventId, attendees) {
    await google('PATCH', `${CALENDAR}/${encodeURIComponent(eventId)}?sendUpdates=all`, { attendees: attendees.map((email) => ({ email })) });
  },

  async move(eventId, startsAt, endsAt, timezone) {
    await google('PATCH', `${CALENDAR}/${encodeURIComponent(eventId)}?sendUpdates=all`, {
      start: { dateTime: startsAt.toISOString(), timeZone: timezone },
      end: { dateTime: endsAt.toISOString(), timeZone: timezone },
    });
  },

  async remove(eventId) {
    // Already gone is fine.
    await google('DELETE', `${CALENDAR}/${encodeURIComponent(eventId)}?sendUpdates=all`, undefined, [404, 410]);
  },
};

export function videoProvider(): VideoProvider {
  return env.VIDEO_PROVIDER === 'google_meet' ? googleMeetProvider : fakeVideoProvider;
}
