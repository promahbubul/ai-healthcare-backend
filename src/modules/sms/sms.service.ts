import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { decryptField, encryptField } from '../../common/utils/encryption.js';
import { logger } from '../../common/logger/logger.js';
import { prisma } from '../../database/prisma.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';

/**
 * Text messages (SMS) through a gateway the admin sets up in the dashboard.
 *
 * Until a gateway is bought and switched on, the app runs in TEST mode: a phone number
 * is verified with the fixed code 123456 and nothing is sent. In SMS mode the code is
 * random and goes to the number through the gateway.
 *
 * Bangladeshi gateways each have their own API, so the gateway is described here rather
 * than coded: method, URL, parameters and headers, with placeholders such as {to} and
 * {message}. The API key and secret are stored encrypted and never sent back.
 */

export const TEST_OTP_CODE = '123456';
const SETTING_KEY = 'sms_gateway';
const SEND_TIMEOUT_MS = 10_000;

export const PHONE_FORMATS = ['E164', 'COUNTRY', 'LOCAL'] as const;
type PhoneFormat = (typeof PHONE_FORMATS)[number];

const pair = z.object({ name: z.string().trim().min(1).max(100), value: z.string().max(500) }).strict();

const gatewayFields = {
  /** a label for the admin, e.g. "BulkSMSBD" */
  provider: z.string().trim().max(60),
  method: z.enum(['GET', 'POST']),
  url: z.url({ protocol: /^https?$/ }).max(500),
  /** how POST parameters are sent */
  bodyType: z.enum(['FORM', 'JSON']),
  params: z.array(pair).max(20),
  headers: z.array(pair).max(10),
  phoneFormat: z.enum(PHONE_FORMATS),
  senderId: z.string().trim().max(50),
  /** the response must contain this text to count as sent (empty: any 2xx answer) */
  successContains: z.string().trim().max(100),
  /** the message, with {code} and {minutes} */
  template: z
    .string()
    .trim()
    .min(10)
    .max(300)
    .refine((t) => t.includes('{code}'), 'The message must contain {code}'),
};

/** what an admin saves; secrets are optional so a save keeps the stored ones */
export const saveSmsSchema = z
  .object({
    mode: z.enum(['TEST', 'SMS']),
    ...gatewayFields,
    apiKey: z.string().max(500).optional(),
    apiSecret: z.string().max(500).optional(),
    /** remove the stored secret */
    clearApiSecret: z.boolean().optional(),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export type SaveSmsInput = z.infer<typeof saveSmsSchema>;

export const testSmsSchema = z.object({ phone: z.string().trim().regex(/^\+8801\d{9}$/, 'A Bangladeshi number, e.g. +8801712345678') }).strict();

type Stored = Omit<SaveSmsInput, 'apiKey' | 'apiSecret' | 'clearApiSecret' | 'reason'> & {
  apiKeyEnc: string | null;
  apiSecretEnc: string | null;
};

const DEFAULTS: Stored = {
  mode: 'TEST',
  provider: '',
  method: 'POST',
  url: 'https://example.com/send',
  bodyType: 'FORM',
  params: [],
  headers: [],
  phoneFormat: 'COUNTRY',
  senderId: '',
  successContains: '',
  template: 'Your AI Healthcare code is {code}. It expires in {minutes} minutes. Do not share it.',
  apiKeyEnc: null,
  apiSecretEnc: null,
};

async function load(): Promise<{ stored: Stored; configured: boolean; updatedAt: Date | null; updatedBy: { id: string; fullName: string } | null }> {
  const row = await prisma.systemSetting.findUnique({
    where: { key: SETTING_KEY },
    include: { updatedBy: { select: { id: true, fullName: true } } },
  });
  if (!row) return { stored: DEFAULTS, configured: false, updatedAt: null, updatedBy: null };
  return { stored: { ...DEFAULTS, ...(row.value as Partial<Stored>) }, configured: true, updatedAt: row.updatedAt, updatedBy: row.updatedBy };
}

/** true when codes go out by SMS; false in TEST mode (fixed code, nothing sent) */
export async function smsLive(): Promise<boolean> {
  return (await load()).stored.mode === 'SMS';
}

/** the admin's view: every setting except the secrets, which only say whether they are set */
export async function getSmsSettings() {
  const { stored, configured, updatedAt, updatedBy } = await load();
  const { apiKeyEnc, apiSecretEnc, ...rest } = stored;
  return {
    ...rest,
    configured,
    hasApiKey: !!apiKeyEnc,
    hasApiSecret: !!apiSecretEnc,
    testCode: TEST_OTP_CODE,
    updatedAt,
    updatedBy,
  };
}

export async function saveSmsSettings(adminId: string, input: SaveSmsInput, ip?: string) {
  const { stored: before } = await load();
  const { apiKey, apiSecret, clearApiSecret, reason, ...fields } = input;
  const next: Stored = {
    ...fields,
    apiKeyEnc: apiKey?.trim() ? encryptField(apiKey.trim()) : before.apiKeyEnc,
    apiSecretEnc: clearApiSecret ? null : apiSecret?.trim() ? encryptField(apiSecret.trim()) : before.apiSecretEnc,
  };
  if (next.mode === 'SMS') {
    const usesKey = [...next.params, ...next.headers].some((p) => p.value.includes('{apiKey}')) || next.url.includes('{apiKey}');
    if (usesKey && !next.apiKeyEnc) throw AppError.badRequest('Add the API key before turning SMS on');
    if (![...next.params.map((p) => p.value), next.url].some((v) => v.includes('{to}'))) {
      throw AppError.badRequest('One parameter must contain {to}, the phone number');
    }
    if (![...next.params.map((p) => p.value), next.url].some((v) => v.includes('{message}'))) {
      throw AppError.badRequest('One parameter must contain {message}, the text');
    }
  }
  await prisma.$transaction(async (tx) => {
    await tx.systemSetting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, value: next as never, updatedById: adminId },
      update: { value: next as never, updatedById: adminId },
    });
    await recordAudit(
      {
        actorId: adminId,
        action: 'SMS_GATEWAY_CHANGED',
        resourceType: 'system_settings',
        reason,
        ip,
        // never the secrets; only whether they changed
        metadata: {
          from: before.mode,
          to: next.mode,
          provider: next.provider,
          apiKeyChanged: !!apiKey?.trim(),
          apiSecretChanged: !!apiSecret?.trim() || !!clearApiSecret,
        },
      },
      tx,
    );
  });
  return getSmsSettings();
}

// ───────── sending ─────────

/** +8801712345678 → the form the gateway wants */
export function formatPhone(e164: string, format: PhoneFormat): string {
  const digits = e164.replace(/^\+/, '');
  if (format === 'E164') return `+${digits}`;
  if (format === 'LOCAL') return digits.startsWith('880') ? `0${digits.slice(3)}` : digits;
  return digits;
}

export function renderTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => values[k] ?? m);
}

/** the HTTP request for one message (pure, so it can be tested without a gateway) */
export function buildRequest(
  g: Pick<Stored, 'method' | 'url' | 'bodyType' | 'params' | 'headers' | 'phoneFormat' | 'senderId'>,
  secrets: { apiKey: string; apiSecret: string },
  to: string,
  message: string,
  id: string = randomUUID(),
) {
  const values = { to: formatPhone(to, g.phoneFormat), message, apiKey: secrets.apiKey, apiSecret: secrets.apiSecret, senderId: g.senderId, id };
  const params = g.params.map((p) => [p.name, renderTemplate(p.value, values)] as const);
  const headers: Record<string, string> = Object.fromEntries(g.headers.map((h) => [h.name, renderTemplate(h.value, values)]));
  // placeholders in the URL are encoded; the rest of the URL is kept as typed
  let url = g.url.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? encodeURIComponent(values[k as keyof typeof values]) : m));
  let body: string | undefined;
  if (g.method === 'GET') {
    const u = new URL(url);
    for (const [k, v] of params) u.searchParams.set(k, v);
    url = u.toString();
  } else if (g.bodyType === 'JSON') {
    headers['Content-Type'] ??= 'application/json';
    body = JSON.stringify(Object.fromEntries(params));
  } else {
    headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
    body = new URLSearchParams(params.map(([k, v]) => [k, v])).toString();
  }
  return { url, method: g.method, headers, body };
}

type SendResult = { ok: boolean; status: number | null; response: string };

async function send(stored: Stored, to: string, message: string): Promise<SendResult> {
  const secrets = {
    apiKey: stored.apiKeyEnc ? decryptField(stored.apiKeyEnc) : '',
    apiSecret: stored.apiSecretEnc ? decryptField(stored.apiSecretEnc) : '',
  };
  const req = buildRequest(stored, secrets, to, message);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, signal: controller.signal });
    // a short, secret-free excerpt for the admin and the log
    let response = (await res.text()).slice(0, 300);
    for (const s of [secrets.apiKey, secrets.apiSecret]) if (s) response = response.split(s).join('***');
    const ok = res.ok && (!stored.successContains || response.includes(stored.successContains));
    return { ok, status: res.status, response };
  } catch (err) {
    return { ok: false, status: null, response: controller.signal.aborted ? 'The gateway did not answer in time' : (err as Error).message.slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/** an OTP by SMS; throws when the gateway refuses, so the person can try again */
export async function sendOtpSms(to: string, code: string, minutes: number): Promise<void> {
  const { stored } = await load();
  const result = await send(stored, to, renderTemplate(stored.template, { code, minutes: String(minutes) }));
  if (!result.ok) {
    logger.error({ provider: stored.provider, status: result.status, response: result.response }, 'SMS gateway refused the message');
    throw AppError.serviceUnavailable('We could not send the code by SMS. Please try again in a minute.');
  }
}

/** the admin's "send a test message" button; works in either mode */
export async function sendTestSms(adminId: string, phone: string, ip?: string): Promise<SendResult> {
  const { stored, configured } = await load();
  if (!configured) throw AppError.badRequest('Save the gateway settings first');
  const result = await send(stored, phone, 'AI Healthcare test message: your SMS gateway works.');
  await recordAudit({
    actorId: adminId,
    action: 'SMS_TEST_SENT',
    resourceType: 'system_settings',
    ip,
    metadata: { provider: stored.provider, ok: result.ok, status: result.status },
  });
  return result;
}
