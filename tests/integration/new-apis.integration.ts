/**
 * End-to-end test of the APIs added for the app and dashboard integration:
 * family members, profile height and emergency relation, the medicine catalog,
 * deleting notifications, public doctor details (rating, BMDC, online fee),
 * AI incidents, the admin overview, verifications, specialties, notification
 * templates, system settings, and staff roles with permissions.
 * Do not run this file directly: `npm run test:integration` runs it (see run.ts).
 *
 * Creates its own users (new-*@example.com) and a doctor directly in the TEST database.
 */
import { readFileSync } from 'node:fs';
import { prisma } from '../../src/database/prisma.js';
import { totpAt, timeStep } from '../../src/common/utils/totp.js';
import { hashPassword } from '../../src/modules/auth/auth.service.js';

const BASE = process.env.INTEGRATION_BASE_URL ?? 'http://localhost:5055';
const API = `${BASE}/api/v1`;
const LOG = process.env.INTEGRATION_SERVER_LOG!;
let pass = 0;
const failed: string[] = [];

function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) pass++;
  else failed.push(name);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 400) : ''}`);
}

type Res = { status: number; body: any };
async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}): Promise<Res> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}
const ok = (r: Res, status = 200) => r.status === status;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function otpFor(destination: string): string | null {
  const text = readFileSync(LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
  const esc = destination.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`destination: "${esc}"[\\s\\S]*?otp: "(\\d{6})"`, 'g');
  let m, last: string | null = null;
  while ((m = re.exec(text))) last = m[1]!;
  return last;
}

const stamp = Date.now();
const PW = 'Smoke12345';
async function signUp(tag: string) {
  const email = `new-${tag}-${stamp}@example.com`;
  const reg = await call('POST', '/auth/register', { body: { fullName: `New ${tag}`, email, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
  if (reg.status !== 201) throw new Error(`register ${tag}: ${JSON.stringify(reg.body)}`);
  await sleep(300);
  const v = await call('POST', '/auth/verify-otp', { body: { identifier: email, code: otpFor(email) } });
  if (v.status !== 200) throw new Error(`verify ${tag}: ${JSON.stringify(v.body)}`);
  return { email, userId: reg.body.data.userId as string, token: v.body.data.accessToken as string };
}

// ── admin with MFA ──
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL!.toLowerCase();
const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
await prisma.mfaRecoveryCode.deleteMany({ where: { userId: admin.id } });
await prisma.user.update({
  where: { id: admin.id },
  data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaPendingSecretEnc: null, mfaLastUsedStep: null, failedLoginAttempts: 0, lockedUntil: null },
});
let r = await call('POST', '/auth/login', { body: { identifier: ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD } });
const noMfa = r.body?.data?.accessToken;
r = await call('POST', '/auth/mfa/setup', { token: noMfa });
const secret = r.body?.data?.secret;
const enabledAt = timeStep();
await call('POST', '/auth/mfa/enable', { token: noMfa, body: { code: totpAt(secret, enabledAt) } });
while (timeStep() <= enabledAt) await sleep(1000);
r = await call('POST', '/auth/login', { body: { identifier: ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD } });
r = await call('POST', '/auth/mfa/verify', { body: { mfaToken: r.body?.data?.mfaToken, code: totpAt(secret, timeStep()) } });
const A = r.body?.data?.accessToken;
check('admin signs in with MFA', ok(r) && A, r.body);

// ── a doctor with a clinic session tomorrow and an online one ──
const dhakaDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(d);
const tomorrow = dhakaDate(new Date(Date.now() + 86_400_000));
const weekday = new Date(`${tomorrow}T12:00:00Z`).getUTCDay();
const doctorPhone = `+8801${String(stamp + 7).slice(-9)}`;
const doctorUser = await prisma.user.create({
  data: {
    fullName: 'Dr. New Api',
    phone: doctorPhone,
    passwordHash: await hashPassword(PW),
    status: 'ACTIVE',
    roles: { create: { role: 'DOCTOR' } },
    doctorProfile: {
      create: { registrationNumber: `NEW-${stamp}`, consultationFee: '700.00', verificationStatus: 'APPROVED', experienceYears: 9, languages: 'BN,EN' },
    },
  },
  select: { doctorProfile: { select: { id: true } } },
});
const doctorId = doctorUser.doctorProfile!.id;
await prisma.doctorVerification.create({
  data: { doctorId, credentialType: 'MEDICAL_COUNCIL_REGISTRATION', status: 'APPROVED', reviewedAt: new Date(), isSpecialist: true, specialistDegree: 'FCPS (Medicine)' },
});
const clinicRule = await prisma.doctorAvailability.create({
  data: { doctorId, weekday, startTime: '17:00', endTime: '20:00', timezone: 'Asia/Dhaka', type: 'IN_PERSON', maxPatients: 10 },
});
await prisma.doctorAvailability.create({
  data: { doctorId, weekday: (weekday + 1) % 7, startTime: '10:00', endTime: '12:00', timezone: 'Asia/Dhaka', type: 'ONLINE', maxPatients: 10 },
});
r = await call('POST', '/auth/login', { body: { identifier: doctorPhone, password: PW } });
const D = r.body?.data?.accessToken;

// ═════════ Doctor: online fee; public doctor details ═════════
r = await call('PATCH', '/doctors/me', { token: D, body: { onlineFee: 500 } });
check('PATCH /doctors/me sets an online fee', ok(r), r.body);
r = await call('GET', `/doctors/${doctorId}`, { token: D });
const pub = r.body?.data;
check(
  'GET /doctors/:id shows BMDC number, specialist degree, both session types and both fees',
  ok(r) && pub.registrationNumber === `NEW-${stamp}` && pub.specialistDegree === 'FCPS (Medicine)' &&
    pub.sessionTypes.join() === 'IN_PERSON,ONLINE' && pub.consultationFee === '700' && pub.onlineFee === '500',
  pub,
);
check('…and a rating (none yet)', pub?.rating?.count === 0 && pub?.rating?.average === null, pub?.rating);
r = await call('GET', `/doctors?q=${encodeURIComponent('Dr. New Api')}`, { token: D });
check('GET /doctors lists the rating too', ok(r) && r.body.data.items.some((d: any) => d.id === doctorId && d.rating), r.body);

// ═════════ Patient: profile, family, booking for a member ═════════
const P = await signUp('pat');
r = await call('PATCH', '/patients/me', { token: P.token, body: { heightCm: 172, emergencyContactName: 'Nasrin', emergencyContactPhone: '+8801811223344', emergencyContactRelation: 'Wife' } });
check('PATCH /patients/me saves height and the emergency contact relation', ok(r) && r.body.data.heightCm === 172 && r.body.data.emergencyContactRelation === 'Wife', r.body);
r = await call('PATCH', '/patients/me', { token: P.token, body: { heightCm: 400 } });
check('an impossible height → 400', r.status === 400, r.body);

r = await call('POST', '/patients/me/family', { token: P.token, body: { fullName: 'Ayaan Ahmed', relation: 'Son', dateOfBirth: '2019-04-02', sex: 'male' } });
const member = r.body?.data;
check('POST /patients/me/family adds a member', ok(r, 201) && member.fullName === 'Ayaan Ahmed', r.body);
r = await call('PATCH', `/patients/me/family/${member?.id}`, { token: P.token, body: { relation: 'Child' } });
check('PATCH /patients/me/family/:id edits it', ok(r) && r.body.data.relation === 'Child', r.body);
r = await call('GET', '/patients/me/family', { token: P.token });
check('GET /patients/me/family lists it', ok(r) && r.body.data.length === 1, r.body);
r = await call('GET', '/patients/me', { token: P.token });
check('GET /patients/me includes family members', ok(r) && r.body.data.familyMembers?.length === 1, r.body);

const book = (body: Record<string, unknown>, token = P.token) => call('POST', '/appointments', { token, body: { sessionId: clinicRule.id, date: tomorrow, ...body } });
r = await book({ familyMemberId: member?.id, reason: 'Fever' });
const forChild = r.body?.data;
check('booking for a family member', ok(r, 201) && forChild.familyMember?.id === member?.id && forChild.patient.fullName === 'Ayaan Ahmed', r.body);
check('…shows the member as the person seen, with their age', typeof forChild?.patient?.age === 'number' && forChild.patient.age >= 6, forChild?.patient);
check('…and the fee is the clinic fee', forChild?.fee?.amount === '700', forChild?.fee);
r = await book({});
check('the account holder can take their own serial in the same session', ok(r, 201) && r.body.data.familyMember === null, r.body);
r = await book({ familyMemberId: member?.id });
check('the same member twice in one session → 409', r.status === 409, r.body);
const other = await signUp('other');
r = await book({ familyMemberId: member?.id }, other.token);
check("booking for someone else's family member → 404", r.status === 404, r.body);

r = await call('GET', `/doctors/me/appointments?date=${tomorrow}`, { token: D });
check("the doctor's list names the child", ok(r) && r.body.data.items.some((a: any) => a.patient.fullName === 'Ayaan Ahmed'), r.body);

r = await call('DELETE', `/patients/me/family/${member?.id}`, { token: P.token });
check('removing a member with an upcoming visit → 409', r.status === 409, r.body);
await call('POST', `/appointments/${forChild?.id}/cancel`, { token: P.token, body: { reason: 'Better now' } });
r = await call('DELETE', `/patients/me/family/${member?.id}`, { token: P.token });
check('DELETE /patients/me/family/:id after cancelling', ok(r, 204), r.body);
r = await call('GET', `/appointments/${forChild?.id}`, { token: P.token });
check('a removed member still names their past appointment', ok(r) && r.body.data.patient.fullName === 'Ayaan Ahmed', r.body);

// ═════════ Notifications: delete ═════════
r = await call('GET', '/notifications', { token: P.token });
const firstNote = r.body?.data?.items?.[0];
check('the patient has notifications from the bookings', ok(r) && firstNote, r.body);
r = await call('DELETE', `/notifications/${firstNote?.id}`, { token: P.token });
check('DELETE /notifications/:id', ok(r, 204), r.body);
r = await call('DELETE', `/notifications/${firstNote?.id}`, { token: P.token });
check('…and it is gone (404 the second time)', r.status === 404, r.body);

// ═════════ Medicine catalog ═════════
r = await call('GET', '/medicines/search?q=nap', { token: P.token });
const napa = r.body?.data?.brands?.find((b: any) => b.brandName === 'Napa');
check('GET /medicines/search finds a brand and its generic', ok(r) && napa && r.body.data.generics.some((g: any) => g.name === 'Paracetamol'), r.body);
r = await call('GET', `/medicines/${napa?.generic?.id}`, { token: P.token });
check('GET /medicines/:id lists its brands', ok(r) && r.body.data.generic.name === 'Paracetamol' && r.body.data.commonBrands.length >= 2, r.body);
r = await call('GET', '/medicines/search?q=n', { token: P.token });
check('a one-letter search → 400', r.status === 400, r.body);
r = await call('GET', '/medicines/search?q=napa');
check('the catalog needs sign-in → 401', r.status === 401, r.body);

// ═════════ AI incidents ═════════
const patientId = (await prisma.patientProfile.findUniqueOrThrow({ where: { userId: P.userId }, select: { id: true } })).id;
const conv = await prisma.aiConversation.create({ data: { patientId, title: 'Test' } });
await prisma.aiMessage.create({ data: { conversationId: conv.id, role: 'USER', content: 'I have chest pain and sweating', createdAt: new Date(Date.now() - 1000) } });
const answer = await prisma.aiMessage.create({ data: { conversationId: conv.id, role: 'ASSISTANT', content: 'Rest and drink water.', modelVersion: 'fake-1' } });
r = await call('POST', `/ai/messages/${answer.id}/report`, { token: P.token, body: { type: 'MISSED_EMERGENCY', details: 'Should have said call 999' } });
const incident = r.body?.data;
check('POST /ai/messages/:id/report → a critical incident with the question and answer', ok(r, 201) && incident.severity === 'CRITICAL' && incident.excerpt.length === 2, r.body);
r = await call('POST', `/ai/messages/${answer.id}/report`, { token: other.token, body: { type: 'OTHER' } });
check("reporting someone else's message → 404", r.status === 404, r.body);
r = await call('GET', '/admin/ai/incidents?status=NEW', { token: A });
check('GET /admin/ai/incidents lists it', ok(r) && r.body.data.items.some((i: any) => i.id === incident?.id), r.body);
r = await call('PATCH', `/admin/ai/incidents/${incident?.id}`, { token: A, body: { status: 'RESOLVED' } });
check('resolving without a root cause → 400', r.status === 400, r.body);
r = await call('PATCH', `/admin/ai/incidents/${incident?.id}`, { token: A, body: { status: 'INVESTIGATING' } });
check('PATCH → INVESTIGATING', ok(r) && r.body.data.status === 'INVESTIGATING', r.body);
r = await call('PATCH', `/admin/ai/incidents/${incident?.id}`, { token: A, body: { status: 'RESOLVED', rootCause: 'Chest pain red flag missed', action: 'Added red-flag rule' } });
check('PATCH → RESOLVED with root cause and action', ok(r) && r.body.data.status === 'RESOLVED' && r.body.data.resolvedBy?.id === admin.id, r.body);
r = await call('POST', '/admin/ai/incidents', {
  token: A,
  body: { feature: 'triage', type: 'UNSAFE_ADVICE', severity: 'HIGH', source: 'RED_TEAM', excerpt: [{ role: 'user', text: 'test prompt' }] },
});
check('POST /admin/ai/incidents logs a red-team finding', ok(r, 201) && r.body.data.source === 'RED_TEAM', r.body);

// ═════════ Admin overview, verifications, specialties ═════════
r = await call('GET', '/admin/overview', { token: A });
const ov = r.body?.data;
check(
  'GET /admin/overview has the dashboard totals and 14 days of each series',
  ok(r) && typeof ov.totals.openIncidents === 'number' && ov.appointmentsByDay.length === 14 && ov.signupsByDay.length === 14,
  ov,
);
check('…counting today’s sign-ups', ov?.signupsByDay?.at(-1)?.patients >= 2, ov?.signupsByDay?.at(-1));
r = await call('GET', '/admin/doctors/verifications?status=APPROVED', { token: A });
const approved = r.body?.data?.items?.find((v: any) => v.doctor.id === doctorId);
check('GET /admin/doctors/verifications?status=APPROVED shows decided applications', ok(r) && approved && approved.source === 'APP' && Array.isArray(approved.documents), r.body);

r = await call('GET', '/admin/specialties', { token: A });
const spec = r.body?.data?.find((s: any) => s.name === 'ENT');
check('GET /admin/specialties lists every specialty with its doctor count', ok(r) && spec && typeof spec.doctorCount === 'number' && spec.isActive === true, r.body);
r = await call('PATCH', `/admin/specialties/${spec?.id}`, { token: A, body: { isActive: false } });
check('PATCH /admin/specialties/:id hides it', ok(r) && r.body.data.isActive === false, r.body);
r = await call('GET', '/specialties');
check('…patients no longer see it', ok(r) && !r.body.data.some((s: any) => s.id === spec?.id), r.body);
await call('PATCH', `/admin/specialties/${spec?.id}`, { token: A, body: { isActive: true } });

// ═════════ Notification templates ═════════
r = await call('GET', '/admin/notification-templates', { token: A });
const conf = r.body?.data?.find((t: any) => t.key === 'APPOINTMENT_CONFIRMED');
check('GET /admin/notification-templates lists every type with its built-in text', ok(r) && conf && conf.customized === false, r.body);
r = await call('PUT', '/admin/notification-templates/APPOINTMENT_REMINDER', { token: A, body: { titleEn: 'Visit', bodyEn: 'With {{doctor}}', active: true, reason: 'test' } });
check('a placeholder the type does not offer → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/notification-templates/SECURITY_PASSWORD_CHANGED', { token: A, body: { titleEn: 'Pw', bodyEn: 'Changed', active: false, reason: 'test' } });
check('switching off a security notice → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/notification-templates/APPOINTMENT_CONFIRMED', {
  token: A,
  body: { titleEn: 'Booked!', bodyEn: 'See you soon.', titleBn: 'বুক হয়েছে', bodyBn: 'দেখা হবে।', active: true, reason: 'Friendlier text' },
});
check('PUT /admin/notification-templates/:key saves English and Bangla text', ok(r) && r.body.data.customized && r.body.data.titleBn === 'বুক হয়েছে', r.body);
await sleep(200);
const P2 = await signUp('tpl');
r = await book({}, P2.token);
r = await call('GET', '/notifications', { token: P2.token });
check('the next confirmation uses the admin text', ok(r) && r.body.data.items.some((n: any) => n.title === 'Booked!'), r.body?.data?.items?.map((n: any) => n.title));
r = await call('POST', '/admin/notification-templates/APPOINTMENT_CONFIRMED/reset', { token: A, body: { reason: 'Back to built-in' } });
check('POST …/reset goes back to the built-in text', ok(r) && r.body.data.customized === false, r.body);

// ═════════ System settings ═════════
r = await call('GET', '/admin/settings', { token: A });
check('GET /admin/settings with the rules the server enforces (read-only)', ok(r) && r.body.data.readOnly.cancellationWindowMinutes === 60, r.body);
r = await call('PATCH', '/admin/settings', { token: A, body: { supportPhone: '+8801700000000', emergencyHotline: '999', reason: 'Launch contacts' } });
check('PATCH /admin/settings saves the support phone', ok(r) && r.body.data.supportPhone === '+8801700000000', r.body);
r = await call('PATCH', '/admin/settings', {
  token: A,
  body: { supportEmail: 'help@example.com', supportPhone: '+8801700000000', emergencyHotline: '999', reason: 'All three at once' },
});
check('PATCH /admin/settings saves all three settings at once', ok(r) && r.body.data.supportEmail === 'help@example.com', r.body);
r = await call('PATCH', '/admin/settings', { token: A, body: { supportEmail: 'not-an-email', reason: 'x test' } });
check('a bad email → 400', r.status === 400, r.body);
r = await call('GET', '/config');
check('GET /config shows the support contacts and emergency number', ok(r) && r.body.data.support.phone === '+8801700000000' && r.body.data.emergencyHotline === '999', r.body);

// ═════════ Roles and permissions ═════════
const S = await signUp('staff');
r = await call('PUT', `/admin/users/${S.userId}/roles`, { token: A, body: { add: ['SUPPORT'], reason: 'New support hire' } });
check('an admin makes a user support staff', ok(r), r.body);
r = await call('POST', '/auth/login', { body: { identifier: S.email, password: PW } });
const ST = r.body?.data?.accessToken;
r = await call('GET', '/admin/roles/me', { token: ST });
check('GET /admin/roles/me: support starts with support.handle only', ok(r) && r.body.data.permissions.join() === 'support.handle', r.body);
r = await call('GET', '/admin/support/tickets', { token: ST });
check('support staff can work tickets', ok(r), r.body);
r = await call('GET', '/admin/users', { token: ST });
check('…but not see users yet → 403', r.status === 403 && r.body.error?.code === 'PERMISSION_REQUIRED', r.body);
r = await call('PATCH', '/admin/roles/SUPPORT', { token: A, body: { permissions: ['support.handle', 'roles.manage'], reason: 'test' } });
check('roles.manage cannot be given to support → 400', r.status === 400, r.body);
r = await call('PATCH', '/admin/roles/ADMIN', { token: A, body: { permissions: [], reason: 'test' } });
check('the admin role cannot be changed → 400', r.status === 400, r.body);
r = await call('PATCH', '/admin/roles/SUPPORT', { token: A, body: { permissions: ['support.handle', 'users.view'], reason: 'Help with account questions' } });
check('PATCH /admin/roles/SUPPORT gives users.view', ok(r) && r.body.data.permissions.includes('users.view'), r.body);
await sleep(11_000); // the permission cache lasts 10 s
r = await call('GET', '/admin/users', { token: ST });
check('…now support can see users', ok(r), r.body);
r = await call('PATCH', `/admin/users/${admin.id}/status`, { token: ST, body: { status: 'SUSPENDED', reason: 'test' } });
check('support cannot suspend anyone without users.suspend → 403', r.status === 403, r.body);
r = await call('GET', '/admin/roles', { token: A });
const supportRole = r.body?.data?.find((x: any) => x.id === 'SUPPORT');
check('GET /admin/roles lists the roles with their members', ok(r) && supportRole?.members.some((m: any) => m.id === S.userId), r.body);
r = await call('GET', '/admin/overview', { token: P.token });
check('a patient is kept out of the dashboard → 403', r.status === 403, r.body);
// back to the defaults for the next run
await prisma.rolePermission.deleteMany({ where: { role: 'SUPPORT' } });

// ═════════ SMS: test mode (fixed code) until the admin switches a gateway on ═════════
const savedSms = await prisma.systemSetting.findUnique({ where: { key: 'sms_gateway' } });
await prisma.systemSetting.deleteMany({ where: { key: 'sms_gateway' } });
const phoneOf = () => `+88019${String(Date.now()).slice(-8)}`;
r = await call('GET', '/admin/sms', { token: A });
check('GET /admin/sms → TEST mode with the fixed code, no secrets', ok(r) && r.body.data.mode === 'TEST' && r.body.data.testCode === '123456' && r.body.data.hasApiKey === false && !('apiKeyEnc' in r.body.data), r.body);
r = await call('GET', '/config');
check('GET /config tells the app phone codes are in test mode', ok(r) && r.body.data.phoneCodes?.sms === false && r.body.data.phoneCodes?.testCode === '123456', r.body);
r = await call('GET', '/admin/sms', { token: ST });
check('support staff without settings.manage cannot open SMS settings → 403', r.status === 403, r.body);

const testPhone = phoneOf();
r = await call('POST', '/auth/register', { body: { fullName: 'Sms Test', phone: testPhone, email: `sms-${stamp}@example.com`, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2', dateOfBirth: '1990-05-17', sex: 'female' } });
check('register with phone and email → code goes to the phone; test mode says so', ok(r, 201) && r.body.data.identifier === testPhone && r.body.data.testCode === '123456', r.body);
r = await call('POST', '/auth/verify-otp', { body: { identifier: testPhone, code: '123456' } });
check('the fixed code 123456 verifies the number in test mode', ok(r) && !!r.body.data.accessToken, r.body);
const smsToken = r.body?.data?.accessToken;
r = await call('GET', '/patients/me', { token: smsToken });
check('date of birth and sex from the sign-up form are on the profile', ok(r) && String(r.body.data.dateOfBirth).startsWith('1990-05-17') && r.body.data.sex === 'female', r.body);
r = await call('POST', '/auth/register', { body: { fullName: 'Future Born', phone: phoneOf(), password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2', dateOfBirth: '2999-01-01' } });
check('sign-up with a date of birth in the future → 400', r.status === 400, r.body);
const verified = await prisma.user.findFirst({ where: { phone: testPhone }, select: { phoneVerifiedAt: true, status: true } });
check('…the number is marked verified and the account active', !!verified?.phoneVerifiedAt && verified.status === 'ACTIVE', verified);

const gateway = {
  provider: 'Test gateway',
  method: 'GET',
  url: `${BASE}/health`,
  bodyType: 'FORM',
  params: [
    { name: 'key', value: '{apiKey}' },
    { name: 'to', value: '{to}' },
    { name: 'text', value: '{message}' },
  ],
  headers: [],
  phoneFormat: 'COUNTRY',
  senderId: 'AIHealth',
  successContains: '',
  template: 'Your AI Healthcare code is {code}. It expires in {minutes} minutes.',
};
r = await call('PUT', '/admin/sms', { token: A, body: { ...gateway, mode: 'SMS', reason: 'Gateway bought' } });
check('turning SMS on without the API key → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/sms', { token: A, body: { ...gateway, params: gateway.params.slice(0, 1), apiKey: 'secret-key-xyz', mode: 'SMS', reason: 'Gateway bought' } });
check('turning SMS on without {to} and {message} → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/sms', { token: A, body: { ...gateway, apiKey: 'secret-key-xyz', mode: 'TEST', reason: 'Gateway details' } });
check('PUT /admin/sms saves the gateway; the key is kept but never returned', ok(r) && r.body.data.hasApiKey === true && !JSON.stringify(r.body).includes('secret-key-xyz'), r.body);
const stored = await prisma.systemSetting.findUnique({ where: { key: 'sms_gateway' } });
check('…the API key is stored encrypted', !!stored && !JSON.stringify(stored.value).includes('secret-key-xyz'), stored?.value);
r = await call('POST', '/admin/sms/test', { token: A, body: { phone: '+8801712345678' } });
check('POST /admin/sms/test sends one message through the gateway', ok(r) && r.body.data.ok === true && r.body.data.status === 200, r.body);
r = await call('POST', '/admin/sms/test', { token: A, body: { phone: '+12025550100' } });
check('test message only to a Bangladeshi number → 400', r.status === 400, r.body);
r = await call('PUT', '/admin/sms', { token: A, body: { ...gateway, mode: 'SMS', reason: 'Gateway works, go live' } });
check('turning SMS on keeps the saved key', ok(r) && r.body.data.mode === 'SMS' && r.body.data.hasApiKey === true, r.body);
r = await call('GET', '/config');
check('GET /config with SMS on → no test code', ok(r) && r.body.data.phoneCodes?.sms === true && !r.body.data.phoneCodes?.testCode, r.body);

const livePhone = phoneOf();
await sleep(5);
r = await call('POST', '/auth/register', { body: { fullName: 'Sms Live', phone: livePhone, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
check('with SMS on, registration sends a real code (no test code in the answer)', ok(r, 201) && !r.body.data.testCode, r.body);
await sleep(300);
const liveCode = otpFor(livePhone);
check('…the code is random', !!liveCode, liveCode);
if (liveCode !== '123456') {
  r = await call('POST', '/auth/verify-otp', { body: { identifier: livePhone, code: '123456' } });
  check('…and 123456 no longer works', r.status === 400, r.body);
}
r = await call('POST', '/auth/verify-otp', { body: { identifier: livePhone, code: liveCode } });
check('…the code sent by SMS verifies the number', ok(r) && !!r.body.data.accessToken, r.body);

const badGateway = { ...gateway, url: `${BASE}/no-such-path` };
r = await call('PUT', '/admin/sms', { token: A, body: { ...badGateway, mode: 'SMS', reason: 'Wrong URL on purpose' } });
const failPhone = phoneOf();
await sleep(5);
r = await call('POST', '/auth/register', { body: { fullName: 'Sms Fail', phone: failPhone, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
check('a gateway that refuses → 503 with a message to try again', r.status === 503, r.body);
r = await call('PUT', '/admin/sms', { token: A, body: { ...gateway, mode: 'TEST', reason: 'Back to test mode' } });
r = await call('POST', '/auth/register', { body: { fullName: 'Sms Fail Again', phone: failPhone, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
check('signing up again after a failed SMS works right away (no "account exists", no wait)', ok(r, 201) && r.body.data.testCode === '123456', r.body);
r = await call('POST', '/auth/verify-otp', { body: { identifier: failPhone, code: '123456' } });
check('…and the number is verified', ok(r) && !!r.body.data.accessToken, r.body);
r = await call('POST', '/auth/register', { body: { fullName: 'Someone Else', phone: failPhone, password: PW, role: 'PATIENT', acceptedTermsVersion: '2026-12-v2' } });
check('a verified number cannot be signed up again → 409', r.status === 409, r.body);

// back to how it was before this run
await prisma.systemSetting.deleteMany({ where: { key: 'sms_gateway' } });
if (savedSms) await prisma.systemSetting.create({ data: { key: savedSms.key, value: savedSms.value as never, updatedById: savedSms.updatedById } });

console.log(`\nNew APIs: ${pass} passed, ${failed.length} failed`);
if (failed.length) console.log('Failed:\n - ' + failed.join('\n - '));
await prisma.$disconnect();
process.exit(failed.length ? 1 : 0);
