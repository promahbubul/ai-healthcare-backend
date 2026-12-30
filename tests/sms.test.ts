import { describe, expect, it } from 'vitest';
import { buildRequest, formatPhone, renderTemplate, saveSmsSchema } from '../src/modules/sms/sms.service.js';

const base = {
  method: 'POST' as const,
  url: 'https://gateway.example/send',
  bodyType: 'FORM' as const,
  params: [
    { name: 'api_key', value: '{apiKey}' },
    { name: 'to', value: '{to}' },
    { name: 'msg', value: '{message}' },
    { name: 'sender', value: '{senderId}' },
  ],
  headers: [],
  phoneFormat: 'COUNTRY' as const,
  senderId: 'AIHealth',
};
const secrets = { apiKey: 'k-123', apiSecret: '' };

describe('SMS gateway request', () => {
  it('formats a Bangladeshi number the way the gateway wants', () => {
    expect(formatPhone('+8801712345678', 'E164')).toBe('+8801712345678');
    expect(formatPhone('+8801712345678', 'COUNTRY')).toBe('8801712345678');
    expect(formatPhone('+8801712345678', 'LOCAL')).toBe('01712345678');
  });

  it('fills the message template', () => {
    expect(renderTemplate('Code {code}, {minutes} min. {unknown}', { code: '482913', minutes: '10' })).toBe('Code 482913, 10 min. {unknown}');
  });

  it('sends POST parameters as a form', () => {
    const r = buildRequest(base, secrets, '+8801712345678', 'Your code is 1 & 2');
    expect(r.method).toBe('POST');
    expect(r.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(new URLSearchParams(r.body).get('to')).toBe('8801712345678');
    expect(new URLSearchParams(r.body).get('msg')).toBe('Your code is 1 & 2');
    expect(new URLSearchParams(r.body).get('api_key')).toBe('k-123');
  });

  it('sends POST parameters as JSON, with a unique id when asked', () => {
    const r = buildRequest({ ...base, bodyType: 'JSON', params: [...base.params, { name: 'csms_id', value: '{id}' }] }, secrets, '+8801712345678', 'hi', 'abc');
    expect(r.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(r.body!)).toMatchObject({ to: '8801712345678', msg: 'hi', csms_id: 'abc', sender: 'AIHealth' });
  });

  it('puts GET parameters in the query string, encoded', () => {
    const r = buildRequest({ ...base, method: 'GET', phoneFormat: 'LOCAL' }, secrets, '+8801712345678', 'কোড ১২৩');
    const u = new URL(r.url);
    expect(r.body).toBeUndefined();
    expect(u.searchParams.get('to')).toBe('01712345678');
    expect(u.searchParams.get('msg')).toBe('কোড ১২৩');
  });

  it('fills headers, e.g. a bearer token', () => {
    const r = buildRequest({ ...base, headers: [{ name: 'Authorization', value: 'Bearer {apiKey}' }] }, secrets, '+8801712345678', 'hi');
    expect(r.headers.Authorization).toBe('Bearer k-123');
  });

  it('requires {code} in the message and a reason', () => {
    const ok = {
      mode: 'TEST',
      provider: 'X',
      ...base,
      successContains: '',
      template: 'Your code is {code}.',
      reason: 'setup',
    };
    expect(saveSmsSchema.safeParse(ok).success).toBe(true);
    expect(saveSmsSchema.safeParse({ ...ok, template: 'No code here at all' }).success).toBe(false);
    expect(saveSmsSchema.safeParse({ ...ok, reason: '' }).success).toBe(false);
    expect(saveSmsSchema.safeParse({ ...ok, url: 'ftp://x' }).success).toBe(false);
  });
});
