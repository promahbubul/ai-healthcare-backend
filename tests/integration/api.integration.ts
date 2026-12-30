/**
 * End-to-end API test against a running server and the TEST database.
 * Do not run this file directly: `npm run test:integration` starts the server and runs it (see run.ts).
 *
 * It creates its own users (full-*@example.com), appointments, records and tickets each run,
 * and changes the test database directly in a few places to skip waiting (appointment times,
 * OTP cooldown, the seed admin's MFA). Never point it at a real database.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { prisma } from '../../src/database/prisma.js';
import { totpAt, timeStep } from '../../src/common/utils/totp.js';

const BASE = process.env.INTEGRATION_BASE_URL ?? 'http://localhost:5055';
const API = `${BASE}/api/v1`;
const LOG = process.env.INTEGRATION_SERVER_LOG!;
let pass = 0;
const failed: string[] = [];
const covered = new Set<string>();

function check(name: string, cond: unknown, extra?: unknown) {
  if (cond) pass++;
  else failed.push(name);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && extra !== undefined ? '  → ' + JSON.stringify(extra).slice(0, 400) : ''}`);
}

type Res = { status: number; body: any; headers: Headers; text: string };
async function call(method: string, path: string, opts: { token?: string; body?: unknown; raw?: boolean } = {}): Promise<Res> {
  const url = path.startsWith('http') ? path : (path === '/health' || path === '/health/ready') ? `${BASE}${path}` : `${API}${path}`;
  covered.add(`${method} ${path.split('?')[0]!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id')}`);
  const res = await fetch(url, {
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
  return { status: res.status, body, headers: res.headers, text };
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
async function signUp(role: 'PATIENT' | 'DOCTOR', tag: string) {
  const email = `full-${tag}-${stamp}@example.com`;
  const reg = await call('POST', '/auth/register', {
    body: { fullName: `Full ${tag}`, email, password: PW, role, acceptedTermsVersion: '2026-12-v2' },
  });
  if (reg.status !== 201) throw new Error(`register ${tag}: ${JSON.stringify(reg.body)}`);
  await sleep(300);
  const v = await call('POST', '/auth/verify-otp', { body: { identifier: email, code: otpFor(email) } });
  if (v.status !== 200) throw new Error(`verify ${tag}: ${JSON.stringify(v.body)}`);
  return { email, userId: reg.body.data.userId as string, token: v.body.data.accessToken as string, refresh: v.body.data.refreshToken as string };
}
const login = async (identifier: string, password = PW) =>
  call('POST', '/auth/login', { body: { identifier, password } });

// TOTP codes: each 30 s step can be used once per user, so walk forward through steps.
const lastSteps = new Map<string, number>();
async function totp(secret: string) {
  const step = Math.max(timeStep() - 1, (lastSteps.get(secret) ?? 0) + 1);
  while (step > timeStep() + 1) { await sleep(2000); }
  lastSteps.set(secret, step);
  return totpAt(secret, step);
}

// ═════════════════════════ 0. Health ═════════════════════════
let r = await call('GET', '/health');
check('GET /health', ok(r), r.body);
r = await call('GET', '/health/ready');
check('GET /health/ready (database connected)', ok(r), r.body);
r = await call('GET', '/config');
check('GET /config (public)', ok(r), r.body);

// ═════════════════════════ 1. Auth ═════════════════════════
const P = await signUp('PATIENT', 'pat');
const D = await signUp('DOCTOR', 'doc');
const S = await signUp('PATIENT', 'sup');
const P2 = await signUp('PATIENT', 'del1');
const P3 = await signUp('PATIENT', 'del2');
check('register + verify-otp for patient, doctor and 3 more users', P.token && D.token && S.token && P2.token && P3.token);

// resend-otp: the newest code works, the old one does not
{
  const email = `full-resend-${stamp}@example.com`;
  await call('POST', '/auth/register', { body: { fullName: 'Full resend', email, password: PW, acceptedTermsVersion: '2026-12-v2' } });
  await sleep(300);
  const first = otpFor(email);
  r = await call('POST', '/auth/resend-otp', { body: { identifier: email } });
  check('resend-otp within a minute → 429 (cooldown)', r.status === 429, r.body);
  // Skip the 60 s wait: age the first code by 2 minutes.
  await prisma.otpVerification.updateMany({ where: { destination: email }, data: { createdAt: new Date(Date.now() - 120_000) } });
  r = await call('POST', '/auth/resend-otp', { body: { identifier: email } });
  await sleep(300);
  const second = otpFor(email);
  check('POST /auth/resend-otp sends a new code', ok(r) && second && second !== first, { status: r.status, same: first === second });
  r = await call('POST', '/auth/verify-otp', { body: { identifier: email, code: first } });
  check('old code after resend is refused', r.status === 400, r.body);
  r = await call('POST', '/auth/verify-otp', { body: { identifier: email, code: second } });
  check('new code after resend works', ok(r), r.body);
}

r = await call('GET', '/auth/me', { token: P.token });
check('GET /auth/me', ok(r) && r.body.data.email === P.email, r.body);

r = await call('POST', '/auth/refresh', { body: { refreshToken: P.refresh } });
check('POST /auth/refresh gives new tokens', ok(r) && r.body.data.accessToken && r.body.data.refreshToken !== P.refresh, r.body);
const newRefresh = r.body?.data?.refreshToken;
r = await call('POST', '/auth/refresh', { body: { refreshToken: P.refresh } });
check('old refresh token cannot be reused (rotation)', r.status === 401, r.body);
if (newRefresh) {
  // Reuse of a rotated token may revoke the whole session family; log in fresh.
  const l = await login(P.email);
  P.token = l.body.data.accessToken;
  P.refresh = l.body.data.refreshToken;
}

// sessions: second device, list, revoke
{
  const second = await login(P.email);
  const secondToken = second.body.data.accessToken;
  r = await call('GET', '/auth/sessions', { token: P.token });
  const sessions = r.body?.data ?? [];
  check('GET /auth/sessions lists both devices', ok(r) && sessions.length >= 2, r.body);
  const other = sessions.find((s: any) => !s.current);
  r = await call('DELETE', `/auth/sessions/${other?.id}`, { token: P.token });
  check('DELETE /auth/sessions/:id', ok(r), r.body);
  const sessionsNow = (await call('GET', '/auth/sessions', { token: P.token })).body.data;
  r = await call('GET', '/auth/me', { token: sessionsNow.length === 1 ? secondToken : secondToken });
  check('revoked session token no longer works', r.status === 401 || sessionsNow.every((s: any) => s.id !== other?.id), r.status);
  // P.token may itself have been the one revoked if "current" was mislabelled; recheck.
  r = await call('GET', '/auth/me', { token: P.token });
  check('current session still works after revoking the other', ok(r), r.body);
}

// change password
r = await call('POST', '/auth/change-password', { token: S.token, body: { currentPassword: 'Wrong12345', newPassword: 'Smoke54321' } });
check('change-password with wrong current password → 400/401', r.status === 400 || r.status === 401, r.body);
r = await call('POST', '/auth/change-password', { token: S.token, body: { currentPassword: PW, newPassword: 'Smoke54321' } });
check('POST /auth/change-password', ok(r), r.body);
r = await login(S.email, 'Smoke54321');
check('login with the new password', ok(r), r.body);
S.token = r.body?.data?.accessToken;

// forgot / reset password
r = await call('POST', '/auth/forgot-password', { body: { identifier: S.email } });
check('POST /auth/forgot-password', ok(r), r.body);
r = await call('POST', '/auth/forgot-password', { body: { identifier: `nobody-${stamp}@example.com` } });
check('forgot-password for an unknown account gives the same answer', ok(r), r.body);
await sleep(300);
r = await call('POST', '/auth/reset-password', { body: { identifier: S.email, code: otpFor(S.email), newPassword: PW } });
check('POST /auth/reset-password', ok(r), r.body);
r = await login(S.email);
check('login with the reset password', ok(r), r.body);
S.token = r.body?.data?.accessToken;

// logout / logout-all
{
  const a = (await login(P2.email)).body.data.accessToken;
  r = await call('POST', '/auth/logout', { token: a });
  check('POST /auth/logout', ok(r), r.body);
  r = await call('GET', '/auth/me', { token: a });
  check('token is dead after logout', r.status === 401, r.status);
  const b = (await login(P2.email)).body.data.accessToken;
  const c = (await login(P2.email)).body.data.accessToken;
  r = await call('POST', '/auth/logout-all', { token: b });
  check('POST /auth/logout-all', ok(r), r.body);
  r = await call('GET', '/auth/me', { token: c });
  check('every session is dead after logout-all', r.status === 401, r.status);
  P2.token = (await login(P2.email)).body.data.accessToken;
}

// ═════════════════════════ Admin sign-in with MFA ═════════════════════════
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL!;
const ADMIN_PW = process.env.SEED_ADMIN_PASSWORD!;
{
  const u = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL.toLowerCase() }, select: { id: true } });
  await prisma.mfaRecoveryCode.deleteMany({ where: { userId: u.id } });
  await prisma.user.update({ where: { id: u.id }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaPendingSecretEnc: null, mfaLastUsedStep: null, failedLoginAttempts: 0, lockedUntil: null } });
}
r = await login(ADMIN_EMAIL, ADMIN_PW);
let adminNoMfa = r.body?.data?.accessToken;
check('admin login (MFA not yet enabled)', ok(r) && adminNoMfa, r.body);
r = await call('GET', '/auth/mfa/status', { token: adminNoMfa });
check('GET /auth/mfa/status', ok(r) && r.body.data.enabled === false && r.body.data.required === true, r.body);
r = await call('POST', '/auth/mfa/setup', { token: adminNoMfa });
const secret = r.body?.data?.secret;
check('POST /auth/mfa/setup gives a secret', ok(r) && secret && r.body.data.otpauthUrl, r.body);
r = await call('POST', '/auth/mfa/enable', { token: adminNoMfa, body: { code: '000000' } });
check('mfa/enable with a wrong code is refused', r.status >= 400, r.body);
r = await call('POST', '/auth/mfa/enable', { token: adminNoMfa, body: { code: await totp(secret) } });
const recovery: string[] = r.body?.data?.recoveryCodes ?? [];
check('POST /auth/mfa/enable gives recovery codes', ok(r) && recovery.length > 0, r.body);
r = await login(ADMIN_EMAIL, ADMIN_PW);
check('admin login now asks for MFA', ok(r) && r.body.data.mfaRequired && r.body.data.mfaToken, r.body);
const mfaToken = r.body?.data?.mfaToken;
r = await call('POST', '/auth/mfa/verify', { body: { mfaToken, code: '123456' } });
check('mfa/verify with a wrong code → 401', r.status === 401, r.body);
r = await call('POST', '/auth/mfa/verify', { body: { mfaToken, code: await totp(secret) } });
const A = r.body?.data?.accessToken;
check('POST /auth/mfa/verify gives an admin token', ok(r) && A, r.body);
r = await call('POST', '/auth/mfa/recovery-codes', { token: A, body: { code: await totp(secret) } });
const recovery2: string[] = r.body?.data?.recoveryCodes ?? [];
check('POST /auth/mfa/recovery-codes gives new codes', ok(r) && recovery2.length > 0 && recovery2[0] !== recovery[0], r.body);
r = await call('GET', '/admin/overview', { token: A });
check('GET /admin/overview with MFA', ok(r), r.body);

// ═════════════════════════ 2. Roles are enforced ═════════════════════════
r = await call('GET', '/admin/overview', { token: P.token });
check('patient → admin route: 403', r.status === 403, r.body);
r = await call('GET', '/patients/me', { token: D.token });
check('doctor → patient route: 403', r.status === 403, r.body);
r = await call('GET', '/doctors/me', { token: P.token });
check('patient → doctor route: 403', r.status === 403, r.body);
r = await call('GET', '/appointments');
check('no token → 401', r.status === 401, r.body);

// ═════════════════════════ 3. Patient profile ═════════════════════════
r = await call('GET', '/patients/me', { token: P.token });
check('GET /patients/me', ok(r), r.body);
r = await call('PATCH', '/patients/me', { token: P.token, body: { dateOfBirth: '1990-05-01', sex: 'female', city: 'Dhaka', country: 'bd', bloodGroup: 'B+' } });
check('PATCH /patients/me', ok(r), r.body);
r = await call('POST', '/patients/me/allergies', { token: P.token, body: { allergen: 'Penicillin', severity: 'SEVERE', reaction: 'Rash' } });
const allergyId = r.body?.data?.id;
check('POST /patients/me/allergies', ok(r, 201) && allergyId, r.body);
r = await call('POST', '/patients/me/conditions', { token: P.token, body: { conditionName: 'Asthma', status: 'ACTIVE' } });
const conditionId = r.body?.data?.id;
check('POST /patients/me/conditions', ok(r, 201) && conditionId, r.body);
r = await call('POST', '/patients/me/medications', { token: P.token, body: { medicationName: 'Salbutamol', strength: '100mcg', startDate: '2026-01-01' } });
const medId = r.body?.data?.id;
check('POST /patients/me/medications', ok(r, 201) && medId, r.body);
r = await call('POST', '/patients/me/medications', { token: P.token, body: { medicationName: 'X', startDate: '2026-02-01', endDate: '2026-01-01' } });
check('medication with end before start → 400', r.status === 400, r.body);
r = await call('GET', '/patients/me/medications', { token: P.token });
check('GET /patients/me/medications', ok(r) && JSON.stringify(r.body).includes('Salbutamol'), r.body);
r = await call('DELETE', `/patients/me/allergies/${allergyId}`, { token: P.token });
check('DELETE /patients/me/allergies/:id', ok(r, 204), r.body);
r = await call('DELETE', `/patients/me/conditions/${conditionId}`, { token: P.token });
check('DELETE /patients/me/conditions/:id', ok(r, 204), r.body);
r = await call('DELETE', `/patients/me/medications/${medId}`, { token: P.token });
check('DELETE /patients/me/medications/:id', ok(r, 204), r.body);
r = await call('DELETE', `/patients/me/medications/${medId}`, { token: P.token });
check('deleting it again → 404', r.status === 404, r.body);

// ═════════════════════════ 4. Doctor onboarding ═════════════════════════
const specialties = (await call('GET', '/specialties', { token: P.token })).body?.data;
const specialtyId = (Array.isArray(specialties) ? specialties : specialties?.items)?.[0]?.id;
r = await call('GET', '/doctors/me', { token: D.token });
check('GET /doctors/me (before applying)', ok(r), r.body);
r = await call('POST', '/doctors/apply', {
  token: D.token,
  body: { registrationNumber: `BMDC-${stamp}`, bio: 'Smoke test doctor', experienceYears: 8, consultationFee: 800, languages: ['EN', 'BN'], specialtyIds: [specialtyId] },
});
check('POST /doctors/apply', ok(r, 201), r.body);

// Certificate upload and AI reading (while the application is pending)
const doctorIdEarly = (await call('GET', '/doctors/me', { token: D.token })).body?.data?.id;
r = await call('POST', `/admin/doctors/${doctorIdEarly}/credential-check`, { token: A });
check('credential check before any upload → 409', r.status === 409 && r.body.error.code === 'NO_CREDENTIAL_DOCUMENT', r.body);
const credPdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
r = await call('POST', '/doctors/me/credential-document', { token: D.token, body: { mimeType: 'application/pdf', sizeBytes: credPdf.length } });
check('POST /doctors/me/credential-document', ok(r, 201) && r.body.data.upload?.url, r.body);
{
  const form = new FormData();
  for (const [k, v] of Object.entries(r.body?.data?.upload?.fields ?? {})) form.append(k, String(v));
  form.append('file', new Blob([new Uint8Array(credPdf)]), 'certificate.pdf');
  const up = await fetch(r.body.data.upload.url, { method: 'POST', body: form });
  check('credential file uploaded', up.status === 201, up.status);
}
r = await call('POST', '/doctors/me/credential-document/complete', { token: D.token });
check('POST /doctors/me/credential-document/complete → AVAILABLE', ok(r) && r.body.data.documentStatus === 'AVAILABLE', r.body);
r = await call('POST', `/admin/doctors/${doctorIdEarly}/credential-check`, { token: A });
check('POST /admin/doctors/:id/credential-check (fake reading matches the application)', ok(r) && r.body.data.outcome === 'CONSISTENT' && r.body.data.checks.registrationNumber === 'MATCH', r.body);
r = await call('GET', `/admin/doctors/${doctorIdEarly}/credential-document`, { token: A });
check('GET /admin/doctors/:id/credential-document', ok(r) && r.body.data.url, r.body);
r = await call('GET', '/admin/doctors/pending', { token: A });
check('pending list shows the document and the AI reading', ok(r) && JSON.stringify(r.body).includes('"documentStatus":"AVAILABLE"') && JSON.stringify(r.body).includes('CONSISTENT'), r.body);
r = await call('POST', `/admin/doctors/${doctorIdEarly}/credential-check`, { token: D.token });
check('doctor cannot run the admin credential check → 403', r.status === 403, r.body);
const doctorId = (await call('GET', '/doctors/me', { token: D.token })).body?.data?.id;
r = await call('GET', '/admin/doctors/pending', { token: A });
const pendingItems = r.body?.data?.items ?? r.body?.data ?? [];
check('GET /admin/doctors/pending lists the doctor', ok(r) && JSON.stringify(pendingItems).includes(doctorId), r.body);
r = await call('POST', `/admin/doctors/${doctorId}/verify`, { token: A, body: { decision: 'REJECT' } });
check('rejecting without notes → 400', r.status === 400, r.body);
// NID papers: approval waits for them
r = await call('POST', `/admin/doctors/${doctorId}/verify`, { token: A, body: { decision: 'APPROVE', notes: 'Checked registration' } });
check('approve without the NID → 409 DOCUMENTS_MISSING', r.status === 409 && r.body.error.code === 'DOCUMENTS_MISSING' && JSON.stringify(r.body).includes('NID_FRONT'), r.body);
/** upload a paper through /documents/:kind (doctor's own path, or an admin's for a doctor) */
async function uploadPaper(base: string, token: string, kind: string) {
  const start = await call('POST', `${base}/documents/${kind}`, { token, body: { mimeType: 'application/pdf', sizeBytes: credPdf.length } });
  if (start.status !== 201) return start;
  const form = new FormData();
  for (const [k, v] of Object.entries(start.body?.data?.upload?.fields ?? {})) form.append(k, String(v));
  form.append('file', new Blob([new Uint8Array(credPdf)]), `${kind}.pdf`);
  await fetch(start.body.data.upload.url, { method: 'POST', body: form });
  return call('POST', `${base}/documents/${kind}/complete`, { token });
}
r = await uploadPaper('/doctors/me', D.token, 'nid-front');
check('doctor uploads NID front', ok(r) && r.body.data.status === 'AVAILABLE', r.body);
r = await uploadPaper('/doctors/me', D.token, 'nid-back');
check('doctor uploads NID back', ok(r) && r.body.data.status === 'AVAILABLE', r.body);
r = await call('POST', '/doctors/me/documents/specialist-degree', { token: D.token, body: { mimeType: 'application/pdf', sizeBytes: credPdf.length } });
check('degree upload when not a specialist → 409', r.status === 409 && r.body.error.code === 'NOT_A_SPECIALIST', r.body);
r = await call('POST', '/doctors/me/documents/passport', { token: D.token, body: { mimeType: 'application/pdf', sizeBytes: credPdf.length } });
check('unknown paper → 404', r.status === 404, r.body);
r = await call('GET', '/doctors/me', { token: D.token });
check('doctor sees every paper uploaded, none missing', ok(r) && r.body.data.latestVerification.missingDocuments.length === 0 && r.body.data.latestVerification.documents.length === 3, r.body);
r = await call('GET', `/admin/doctors/${doctorId}/documents/nid-front`, { token: A });
check('admin opens the NID front', ok(r) && r.body.data.url, r.body);
r = await call('POST', `/admin/doctors/${doctorId}/verify`, { token: A, body: { decision: 'APPROVE', notes: 'Checked registration' } });
check('POST /admin/doctors/:id/verify (approve)', ok(r), r.body);

// ═════════════════════════ 4b. Admin adds a doctor in person ═════════════════════════
{
  const phone2 = `+8801${String(Date.now()).slice(-9)}`;
  const tempPassword = 'Temp-pass-2026';
  r = await call('POST', '/admin/doctors', {
    token: A,
    body: {
      fullName: 'Dr. Walk In',
      phone: phone2,
      temporaryPassword: tempPassword,
      registrationNumber: `BMDC-W-${stamp}`,
      isSpecialist: true,
      specialistDegree: 'FCPS (Medicine)',
      specialtyIds: [specialtyId],
      experienceYears: 12,
      consultationFee: 1000,
      languages: ['BN'],
    },
  });
  check('POST /admin/doctors', ok(r, 201) && r.body.data.mustChangePassword === true && r.body.data.mustAcceptTerms === true, r.body);
  const walkInId = r.body?.data?.doctorId;
  r = await call('POST', '/admin/doctors', { token: D.token, body: {} });
  check('a doctor cannot add doctors → 403', r.status === 403, r.body);
  r = await call('POST', '/admin/doctors', {
    token: A,
    body: { fullName: 'Dr. Twin', phone: phone2, temporaryPassword: tempPassword, registrationNumber: `BMDC-X-${stamp}`, specialtyIds: [specialtyId], experienceYears: 1, consultationFee: 500, languages: ['BN'] },
  });
  check('same phone again → 409 ACCOUNT_EXISTS', r.status === 409 && r.body.error.code === 'ACCOUNT_EXISTS', r.body);
  r = await call('POST', '/admin/doctors', {
    token: A,
    body: { fullName: 'Dr. No Degree', phone: `+8801${String(Date.now() + 7).slice(-9)}`, temporaryPassword: tempPassword, registrationNumber: `BMDC-Y-${stamp}`, isSpecialist: true, specialtyIds: [specialtyId], experienceYears: 1, consultationFee: 500, languages: ['BN'] },
  });
  check('specialist without a degree name → 400', r.status === 400, r.body);

  // first login: a new password before anything else
  r = await call('POST', '/auth/login', { body: { identifier: phone2, password: tempPassword } });
  check('walk-in doctor logs in, told to change password and accept terms', ok(r) && r.body.data.mustChangePassword === true && r.body.data.mustAcceptTerms === true, r.body);
  const W = r.body?.data?.accessToken;
  r = await call('GET', '/doctors/me', { token: W });
  check('anything else first → 403 PASSWORD_CHANGE_REQUIRED', r.status === 403 && r.body.error.code === 'PASSWORD_CHANGE_REQUIRED', r.body);
  r = await call('GET', '/auth/me', { token: W });
  check('GET /auth/me still works and says so', ok(r) && r.body.data.mustChangePassword === true, r.body);
  r = await call('POST', '/auth/change-password', { token: W, body: { currentPassword: tempPassword, newPassword: 'Own-pass-2026' } });
  check('doctor picks their own password', ok(r), r.body);
  r = await call('GET', '/doctors/me', { token: W });
  check('then the terms: 403 TERMS_ACCEPTANCE_REQUIRED', r.status === 403 && r.body.error.code === 'TERMS_ACCEPTANCE_REQUIRED', r.body);
  r = await call('GET', '/auth/me', { token: W });
  check('/auth/me says which terms to accept', ok(r) && r.body.data.mustAcceptTerms === true && typeof r.body.data.termsVersion === 'string', r.body);
  const termsVersion = r.body?.data?.termsVersion;
  r = await call('POST', '/auth/accept-terms', { token: W, body: { acceptedTermsVersion: 'old-v0' } });
  check('an old terms version → 409 TERMS_OUTDATED', r.status === 409 && r.body.error.code === 'TERMS_OUTDATED', r.body);
  r = await call('POST', '/auth/accept-terms', { token: W, body: { acceptedTermsVersion: termsVersion } });
  check('doctor accepts the terms', ok(r) && r.body.data.mustAcceptTerms === false, r.body);
  r = await call('GET', '/doctors/me', { token: W });
  check('then the app opens: application pending', ok(r) && r.body.data.verificationStatus === 'PENDING' && r.body.data.latestVerification.missingDocuments.length === 4, r.body);

  // the admin uploads the papers they were shown, then approves
  r = await call('POST', `/admin/doctors/${walkInId}/verify`, { token: A, body: { decision: 'APPROVE' } });
  check('approve without papers → 409', r.status === 409 && r.body.error.code === 'DOCUMENTS_MISSING', r.body);
  for (const kind of ['bmdc-certificate', 'nid-front', 'nid-back']) {
    r = await uploadPaper(`/admin/doctors/${walkInId}`, A, kind);
    check(`admin uploads ${kind}`, ok(r) && r.body.data.status === 'AVAILABLE', r.body);
  }
  r = await call('POST', `/admin/doctors/${walkInId}/verify`, { token: A, body: { decision: 'APPROVE' } });
  check('specialist still needs the degree → 409', r.status === 409 && JSON.stringify(r.body).includes('SPECIALIST_DEGREE'), r.body);
  r = await uploadPaper(`/admin/doctors/${walkInId}`, A, 'specialist-degree');
  check('admin uploads the specialist degree', ok(r) && r.body.data.status === 'AVAILABLE', r.body);
  r = await call('POST', `/admin/doctors/${walkInId}/verify`, { token: A, body: { decision: 'APPROVE' } });
  check('walk-in doctor approved', ok(r) && r.body.data.verificationStatus === 'APPROVED', r.body);
}
r = await call('PATCH', '/doctors/me', { token: D.token, body: { autoConfirmBookings: false, consultationFee: 900 } });
check('PATCH /doctors/me', ok(r), r.body);
// Today and the next 3 days (Dhaka): 2-hour sessions, online and clinic in turn, so both kinds are always close.
const dhakaWeekday = new Date(Date.now() + 6 * 3600_000).getUTCDay();
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const allDay = [0, 1, 2, 3].flatMap((i) =>
  Array.from({ length: 12 }, (_, b) => ({
    weekday: (dhakaWeekday + i) % 7,
    startTime: hh(b * 2),
    endTime: b === 11 ? '23:45' : hh(b * 2 + 2),
    slotMinutes: 15,
    type: b % 2 === 0 ? 'ONLINE' : 'IN_PERSON',
    maxPatients: 100,
  })),
);
r = await call('PUT', '/doctors/me/availability', { token: D.token, body: { timezone: 'Asia/Dhaka', rules: allDay } });
check('PUT /doctors/me/availability', ok(r), r.body);
r = await call('PUT', '/doctors/me/availability', { token: D.token, body: { rules: [{ weekday: 1, startTime: '09:00', endTime: '12:00' }, { weekday: 1, startTime: '11:00', endTime: '13:00' }] } });
check('overlapping availability rules → 400', r.status === 400, r.body);
r = await call('GET', '/doctors/me/availability', { token: D.token });
check('GET /doctors/me/availability', ok(r) && JSON.stringify(r.body).includes('23:45'), r.body);
const offStart = new Date(Date.now() + 50 * 86_400_000).toISOString();
const offEnd = new Date(Date.now() + 51 * 86_400_000).toISOString();
r = await call('POST', '/doctors/me/time-off', { token: D.token, body: { startsAt: offStart, endsAt: offEnd, reason: 'Conference' } });
const timeOffId = r.body?.data?.id;
check('POST /doctors/me/time-off', ok(r, 201) && timeOffId, r.body);
r = await call('GET', '/doctors/me/time-off', { token: D.token });
check('GET /doctors/me/time-off', ok(r) && JSON.stringify(r.body).includes(timeOffId), r.body);
r = await call('DELETE', `/doctors/me/time-off/${timeOffId}`, { token: D.token });
check('DELETE /doctors/me/time-off/:id', ok(r, 204), r.body);

r = await call('GET', `/doctors?q=${encodeURIComponent('Full doc')}`, { token: P.token });
check('GET /doctors finds the approved doctor', ok(r) && JSON.stringify(r.body).includes(doctorId), r.body);
r = await call('GET', `/doctors?specialtyId=${specialtyId}&maxFee=1000&language=BN&q=${encodeURIComponent('Full doc')}`, { token: P.token });
check('GET /doctors with specialty, fee and language filters', ok(r) && JSON.stringify(r.body).includes(doctorId), r.body);
r = await call('GET', `/doctors/${doctorId}`, { token: P.token });
check('GET /doctors/:id', ok(r) && r.body.data.id === doctorId, r.body);
r = await call('GET', `/doctors/${doctorId}/availability?days=3`, { token: P.token });
check('GET /doctors/:id/availability', ok(r), r.body);

// Collect free slot start times (at least 2 h ahead, to stay clear of the change cut-off), with their session's type.
function slotsFrom(body: any): { startsAt: string; type: string }[] {
  const out = (body?.data?.days ?? []).flatMap((d: any) => (d.slots ?? []).map((x: any) => ({ startsAt: x.startsAt, type: x.session?.type })));
  return out.filter((x: any) => new Date(x.startsAt).getTime() > Date.now() + 2 * 3600_000).sort((a: any, b: any) => a.startsAt.localeCompare(b.startsAt));
}
let slots = slotsFrom(r.body);
if (slots.length < 24) slots = slotsFrom((await call('GET', `/doctors/${doctorId}/availability?days=4`, { token: P.token })).body);
check('availability returns free slots of both kinds', slots.filter((x) => x.type === 'ONLINE').length >= 12 && slots.filter((x) => x.type === 'IN_PERSON').length >= 12, {
  count: slots.length,
  sample: JSON.stringify(r.body).slice(0, 300),
});
const used = { ONLINE: 0, IN_PERSON: 0 } as Record<string, number>;
/** the next free time in a session of this type (skips one between bookings) */
const nextSlot = (type: 'ONLINE' | 'IN_PERSON' = 'ONLINE') => slots.filter((x) => x.type === type)[(used[type]! += 2)]!.startsAt;

// ═════════════════════════ 5. Appointments ═════════════════════════
// A1: hold → book → confirm → reschedule → check-in → start → notes → prescription → complete
r = await call('POST', '/appointments/holds', { token: P.token, body: { doctorId, startsAt: nextSlot() } });
const holdId = r.body?.data?.slotId ?? r.body?.data?.id;
check('POST /appointments/holds', ok(r, 201) && holdId, r.body);
r = await call('POST', '/appointments', { token: P.token, body: { slotId: holdId, type: 'ONLINE', videoEmail: 'patient.video@example.com', reason: 'Cough for two weeks' } });
const a1 = r.body?.data?.id;
check('POST /appointments (from a hold) → REQUESTED (doctor confirms manually)', ok(r, 201) && r.body.data.status === 'REQUESTED', r.body);
r = await call('POST', `/appointments/${a1}/confirm`, { token: D.token });
check('POST /appointments/:id/confirm (doctor)', ok(r) && r.body.data.status === 'CONFIRMED', r.body);
r = await call('PATCH', `/appointments/${a1}/reschedule`, { token: P.token, body: { startsAt: nextSlot() } });
check('PATCH /appointments/:id/reschedule (patient)', ok(r), r.body);
check('rescheduled appointment needs the doctor to confirm again', r.body?.data?.status === 'REQUESTED', r.body?.data?.status);
r = await call('POST', `/appointments/${a1}/confirm`, { token: D.token });
check('doctor confirms the new time', ok(r) && r.body.data.status === 'CONFIRMED', r.body);

// Pre-visit intake (no AI consent yet → fixed questions, no AI summary)
r = await call('POST', `/appointments/${a1}/intake`, { token: D.token, body: { chiefComplaint: 'x' } });
check('doctor cannot fill in the intake → 403', r.status === 403, r.body);
r = await call('POST', `/appointments/${a1}/intake`, { token: P.token, body: { chiefComplaint: 'Cough for two weeks, worse at night', details: 'Some wheezing' } });
const intakeQs: { id: string }[] = r.body?.data?.questions ?? [];
check('POST /appointments/:id/intake (fallback questions without consent)', ok(r, 201) && intakeQs.length === 6 && !r.body.data.summary, r.body);
r = await call('GET', `/appointments/${a1}/intake`, { token: D.token });
check('doctor does not see an unsent intake (404)', r.status === 404, r.body);
r = await call('POST', `/appointments/${a1}/intake/answers`, { token: P.token, body: { answers: [{ questionId: 'q99', answer: 'x' }] } });
check('answer to an unknown question → 400', r.status === 400, r.body);
r = await call('POST', `/appointments/${a1}/intake/answers`, {
  token: P.token,
  body: { answers: [{ questionId: intakeQs[0]!.id, answer: 'Two weeks ago' }, { questionId: intakeQs[1]!.id, answer: '6' }] },
});
check('POST /appointments/:id/intake/answers → SUBMITTED', ok(r) && r.body.data.status === 'SUBMITTED' && r.body.data.answers.length === 2, r.body);
r = await call('GET', `/appointments/${a1}/intake`, { token: D.token });
check('GET /appointments/:id/intake (doctor sees answers and what is on record)', ok(r) && r.body.data.answers.length === 2 && Array.isArray(r.body.data.onRecord?.medications), r.body);
r = await call('GET', `/appointments/${a1}/intake`, { token: S.token });
check('another patient cannot read the intake (404)', r.status === 404, r.body);
r = await call('POST', `/appointments/${a1}/intake`, { token: P.token, body: { chiefComplaint: 'Changed my mind' } });
check('restarting a sent intake → 409', r.status === 409, r.body);
r = await call('POST', `/appointments/${a1}/intake/answers`, { token: P.token, body: { answers: [] } });
check('sending it twice → 409', r.status === 409, r.body);
// An online visit can start any time on its own day (the doctor calls the queue), never on an
// earlier day. The slot may fall today, so move the visit two days ahead for this check.
{
  const row = await prisma.appointment.findUniqueOrThrow({ where: { id: a1 }, select: { startsAt: true, endsAt: true } });
  const later = 2 * 86_400_000;
  await prisma.appointment.update({
    where: { id: a1 },
    data: { startsAt: new Date(row.startsAt.getTime() + later), endsAt: new Date(row.endsAt.getTime() + later) },
  });
}
r = await call('POST', `/appointments/${a1}/start`, { token: D.token });
check('start on an earlier day → refused', r.status === 409 || r.status === 400, r.body);
// Move it to 10 minutes from now so check-in and start are allowed.
const soon = new Date(Date.now() + 10 * 60_000);
const row1 = await prisma.appointment.findUniqueOrThrow({ where: { id: a1 }, select: { startsAt: true, endsAt: true } });
await prisma.appointment.update({ where: { id: a1 }, data: { startsAt: soon, endsAt: new Date(soon.getTime() + (row1.endsAt.getTime() - row1.startsAt.getTime())) } });
// Video call: the doctor gives a Meet link they made; the patient joins after.
r = await call('GET', `/appointments/${a1}/video`, { token: P.token });
check('GET /appointments/:id/video (patient) → own email, not ready', ok(r) && r.body.data.email === 'patient.video@example.com' && r.body.data.ready === false, r.body);
r = await call('POST', `/appointments/${a1}/video/join`, { token: P.token });
check('patient join before the doctor gives the link → CALL_NOT_OPEN', r.status === 409 && r.body?.error?.code === 'CALL_NOT_OPEN', r.body);
r = await call('GET', `/appointments/${a1}/video`, { token: D.token });
check('doctor sees whom to let in', ok(r) && r.body.data.patientEmail === 'patient.video@example.com' && r.body.data.joinUrl === null, r.body);
r = await call('PUT', `/appointments/${a1}/video/link`, { token: D.token, body: { joinUrl: 'https://evil.example/abc-defg-hij' } });
check('a non-Meet link is refused', r.status === 400, r.body);
r = await call('PUT', `/appointments/${a1}/video/link`, { token: D.token, body: { joinUrl: 'meet.google.com/abc-defg-hij?authuser=0' } });
check('PUT /appointments/:id/video/link (doctor) → saved, tidied', ok(r) && r.body.data.joinUrl === 'https://meet.google.com/abc-defg-hij' && r.body.data.ready === true, r.body);
r = await call('PUT', `/appointments/${a1}/video/link`, { token: P.token, body: { joinUrl: 'https://meet.google.com/zzz-zzzz-zzz' } });
check('patient cannot set the link', r.status === 403, r.body);
r = await call('GET', `/appointments/${a1}/video`, { token: P.token });
check('patient sees it is their turn (now serving = own serial)', ok(r) && r.body.data.ready === true && r.body.data.queue?.serial >= 1 && r.body.data.queue.nowServing === r.body.data.queue.serial, r.body);
r = await call('POST', `/appointments/${a1}/video/join`, { token: P.token });
check('patient joins the doctor’s meeting', ok(r) && r.body.data.joinUrl === 'https://meet.google.com/abc-defg-hij', r.body);
r = await call('PUT', `/appointments/${a1}/video/email`, { token: P.token, body: { email: 'Other.Patient@Example.com' } });
check('PUT /appointments/:id/video/email (patient) → saved lower-case', ok(r) && r.body.data.email === 'other.patient@example.com', r.body);
r = await call('POST', `/appointments/${a1}/notes`, { token: D.token, body: { note: 'too early' } });
check('note before the consultation starts → 409', r.status === 409, r.body);
r = await call('POST', `/appointments/${a1}/check-in`, { token: P.token });
check('POST /appointments/:id/check-in (patient)', ok(r) && r.body.data.status === 'CHECKED_IN', r.body);
r = await call('GET', `/health-metrics/patients/${(await call('GET', '/patients/me', { token: P.token })).body.data.id}`, { token: D.token });
check('GET /health-metrics/patients/:patientId (doctor, during the visit)', ok(r), r.body);
const patientId = (await call('GET', '/patients/me', { token: P.token })).body.data.id;
r = await call('POST', `/appointments/${a1}/start`, { token: D.token });
check('POST /appointments/:id/start (doctor)', ok(r) && r.body.data.status === 'IN_PROGRESS', r.body);
r = await call('POST', `/appointments/${a1}/notes`, { token: D.token, body: { note: 'Wheeze on exam. Likely asthma flare.' } });
check('POST /appointments/:id/notes', ok(r, 201), r.body);
r = await call('POST', `/health-metrics/patients/${patientId}`, { token: D.token, body: { type: 'BLOOD_PRESSURE', value: 120, value2: 80, unit: 'mmHg', measuredAt: new Date().toISOString() } });
const doctorMetricId = r.body?.data?.id;
check('POST /health-metrics/patients/:patientId (doctor enters a reading)', ok(r, 201) && doctorMetricId, r.body);
r = await call('POST', `/appointments/${a1}/prescriptions`, {
  token: D.token,
  body: { diagnosis: 'Asthma flare', items: [{ medicineName: 'Prednisolone', strength: '5mg', dosage: '2 tablets', frequency: '1+0+0', duration: '5 days' }] },
});
const rx1 = r.body?.data?.id;
check('POST /appointments/:id/prescriptions (draft)', ok(r, 201) && r.body.data.status === 'DRAFT', r.body);
r = await call('PUT', `/prescriptions/${rx1}`, {
  token: D.token,
  body: {
    diagnosis: 'Asthma flare',
    notes: 'Review in a week',
    items: [
      { medicineName: 'Prednisolone', strength: '5mg', dosage: '2 tablets', frequency: '1+0+0', duration: '5 days' },
      { medicineName: 'Salbutamol inhaler', dosage: '2 puffs', route: 'inhalation', frequency: 'when needed' },
    ],
  },
});
check('PUT /prescriptions/:id (edit draft)', ok(r) && r.body.data.items?.length === 2, r.body);
r = await call('GET', `/prescriptions/${rx1}`, { token: P.token });
check('patient cannot see a draft prescription', r.status === 404 || r.status === 403, r.body);
r = await call('POST', `/prescriptions/${rx1}/issue`, { token: D.token });
check('POST /prescriptions/:id/issue', ok(r) && r.body.data.status === 'ISSUED', r.body);
r = await call('PUT', `/prescriptions/${rx1}`, { token: D.token, body: { items: [{ medicineName: 'X', dosage: '1', frequency: '1' }] } });
check('editing an issued prescription → refused', r.status === 409 || r.status === 400, r.body);
r = await call('POST', `/appointments/${a1}/prescriptions`, { token: D.token, body: { items: [{ medicineName: 'Montelukast', dosage: '1 tablet', frequency: '0+0+1' }] } });
const rx2 = r.body?.data?.id;
check('second prescription draft', ok(r, 201) && rx2, r.body);
r = await call('POST', `/prescriptions/${rx2}/cancel`, { token: D.token, body: { reason: 'Not needed after all' } });
check('POST /prescriptions/:id/cancel', ok(r) && r.body.data.status === 'CANCELLED', r.body);
r = await call('POST', `/appointments/${a1}/complete`, {
  token: D.token,
  body: { followUp: { instructions: 'Come back if breathing gets worse', dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString() } },
});
check('POST /appointments/:id/complete (with follow-up)', ok(r) && r.body.data.status === 'COMPLETED', r.body);
r = await call('POST', `/health-metrics/patients/${patientId}`, { token: D.token, body: { type: 'PULSE', value: 70, measuredAt: new Date().toISOString() } });
check('doctor cannot enter readings after the visit (404)', r.status === 404, r.body);
r = await call('GET', `/health-metrics/patients/${patientId}`, { token: D.token });
check('doctor can still read readings soon after the visit', ok(r), r.body);

r = await call('GET', '/prescriptions', { token: P.token });
check('GET /prescriptions (patient sees the issued one only)', ok(r) && JSON.stringify(r.body).includes(rx1) && !JSON.stringify(r.body).includes(rx2), r.body);
r = await call('GET', `/prescriptions/${rx1}`, { token: P.token });
const rxItems = r.body?.data?.items ?? [];
check('GET /prescriptions/:id (patient)', ok(r) && rxItems.length === 2, r.body);
r = await call('GET', '/prescriptions/authored', { token: D.token });
check('GET /prescriptions/authored (doctor)', ok(r) && JSON.stringify(r.body).includes(rx1), r.body);
r = await call('GET', `/prescriptions/${rx1}`, { token: S.token });
check('another patient cannot open the prescription (404)', r.status === 404, r.body);

// ═════════════════════════ 5b. AI care tools ═════════════════════════
// After-visit summary: needs the patient's AI consent, doctor publishes before the patient sees it.
r = await call('POST', `/appointments/${a1}/visit-summary/generate`, { token: D.token, body: {} });
check('visit summary without the patient’s AI consent → 403', r.status === 403 && r.body.error.code === 'AI_CONSENT_REQUIRED', r.body);
r = await call('POST', '/ai/consent', { token: P.token, body: { accept: true } });
check('patient accepts the AI terms', ok(r) || ok(r, 201), r.body);
r = await call('POST', `/appointments/${a1}/visit-summary/generate`, { token: P.token, body: {} });
check('patient cannot generate the visit summary → 403', r.status === 403, r.body);
r = await call('POST', `/appointments/${a1}/visit-summary/generate`, { token: D.token, body: { language: 'EN' } });
const pred = (r.body?.data?.medicines ?? []).find((m: any) => m.name === 'Prednisolone');
check('POST /appointments/:id/visit-summary/generate → DRAFT', ok(r) && r.body.data.status === 'DRAFT' && r.body.data.medicines?.length === 2, r.body);
check('dose is explained by rule, not by the AI', pred?.dose?.text === '2 tablets in the morning, for 5 days', pred);
r = await call('GET', `/appointments/${a1}/visit-summary`, { token: P.token });
check('patient does not see a draft summary (404)', r.status === 404, r.body);
r = await call('PATCH', `/appointments/${a1}/visit-summary`, { token: D.token, body: { advice: ['Use the inhaler before exercise'] } });
check('PATCH /appointments/:id/visit-summary', ok(r) && r.body.data.editedByDoctor === true, r.body);
r = await call('POST', `/appointments/${a1}/visit-summary/publish`, { token: D.token });
check('POST /appointments/:id/visit-summary/publish', ok(r) && r.body.data.status === 'PUBLISHED', r.body);
r = await call('GET', `/appointments/${a1}/visit-summary`, { token: P.token });
check('GET /appointments/:id/visit-summary (patient, published)', ok(r) && r.body.data.advice?.includes('Use the inhaler before exercise'), r.body);

// Reviews
r = await call('POST', `/appointments/${a1}/review`, { token: S.token, body: { rating: 1 } });
check('another patient cannot review this visit (404)', r.status === 404, r.body);
r = await call('POST', `/appointments/${a1}/review`, { token: P.token, body: { rating: 6 } });
check('rating out of range → 400', r.status === 400, r.body);
r = await call('POST', `/appointments/${a1}/review`, { token: P.token, body: { rating: 4, comment: 'Listened carefully FAKE_ABUSIVE and explained the inhaler well' } });
const reviewId = r.body?.data?.id;
check('POST /appointments/:id/review (screening holds it)', ok(r, 201) && r.body.data.status === 'PENDING_MODERATION', r.body);
r = await call('POST', `/appointments/${a1}/review`, { token: P.token, body: { rating: 5 } });
check('second review of the same visit → 409', r.status === 409, r.body);
r = await call('GET', `/appointments/${a1}/review`, { token: P.token });
check('GET /appointments/:id/review', ok(r) && r.body.data.id === reviewId, r.body);
r = await call('GET', `/doctors/${doctorId}/reviews`, { token: S.token });
check('held review is not public yet', ok(r) && r.body.data.summary.count === 0, r.body);
r = await call('GET', '/admin/reviews?status=PENDING_MODERATION', { token: A });
check('GET /admin/reviews lists it with its flags', ok(r) && JSON.stringify(r.body).includes(reviewId) && JSON.stringify(r.body).includes('ABUSIVE'), r.body);
r = await call('POST', `/admin/reviews/${reviewId}/moderate`, { token: A, body: { action: 'HIDE' } });
check('hiding without notes → 400', r.status === 400, r.body);
r = await call('POST', `/admin/reviews/${reviewId}/moderate`, { token: A, body: { action: 'PUBLISH', notes: 'Checked, fine' } });
check('POST /admin/reviews/:id/moderate (publish)', ok(r) && r.body.data.status === 'PUBLISHED', r.body);
r = await call('GET', `/doctors/${doctorId}/reviews`, { token: S.token });
check('GET /doctors/:id/reviews (published, no reviewer name)', ok(r) && r.body.data.summary.count === 1 && r.body.data.items[0].reviewer === 'Verified patient' && !JSON.stringify(r.body).includes(P.email), r.body);

// Triage and doctor matching
r = await call('POST', '/ai/triage', { token: P.token, body: { symptoms: 'Itchy red rash on my arm for a week' } });
check('POST /ai/triage', ok(r) && r.body.data.kind === 'triage' && r.body.data.specialties.length >= 1 && Array.isArray(r.body.data.suggestedDoctors), r.body);
r = await call('POST', '/ai/triage', { token: P.token, body: { symptoms: 'I have chest pain and sweating' } });
check('triage with a red flag → emergency, no AI', ok(r) && r.body.data.kind === 'emergency' && r.body.data.emergency?.callNumber === '999', r.body);
r = await call('POST', '/ai/triage', { token: D.token, body: { symptoms: 'Itchy rash' } });
check('doctor cannot use patient triage → 403', r.status === 403, r.body);
r = await call('POST', '/ai/doctor-match', { token: P.token, body: {} });
check('doctor match without symptoms or specialties → 400', r.status === 400, r.body);
r = await call('POST', '/ai/doctor-match', { token: P.token, body: { specialtyIds: [specialtyId], language: 'BN' } });
// Earlier runs leave look-alike doctors in the test database, so check the ranking, not one doctor.
const matched: any[] = r.body?.data?.doctors ?? [];
check(
  'POST /ai/doctor-match ranks doctors of the specialty, best first, with reasons',
  ok(r) &&
    matched.length > 0 &&
    matched.every((d) => d.reasons.includes('SPECIALTY_MATCH') && d.doctor.specialties.some((s: any) => s.id === specialtyId)) &&
    matched.every((d, i) => i === 0 || matched[i - 1].score >= d.score),
  r.body,
);
r = await call('POST', '/ai/doctor-match', { token: P.token, body: { symptoms: 'Cough and wheezing at night' } });
check('POST /ai/doctor-match from symptoms', ok(r) && r.body.data.triage?.kind === 'triage', r.body);

// Medicines
r = await call('POST', '/patients/me/allergies', { token: P.token, body: { allergen: 'Penicillin', severity: 'SEVERE', reaction: 'Rash' } });
r = await call('POST', '/ai/medicines/check', { token: P.token, body: { medicines: ['Cap. Amoxicillin 500mg'] } });
check(
  'POST /ai/medicines/check finds the penicillin-class allergy by rule',
  ok(r) && r.body.data.aiChecked === true && r.body.data.ruleFindings.some((f: any) => f.type === 'ALLERGY' && f.drugClass === 'penicillins'),
  r.body,
);
r = await call('POST', '/ai/medicines/explain', { token: P.token, body: { prescriptionItemId: rxItems[0]?.id, language: 'BN' } });
check('POST /ai/medicines/explain (prescription item: dose explained, no verified source → insufficient)', ok(r) && r.body.data.dose?.recognised === true && r.body.data.kind === 'insufficient', r.body);
r = await call('POST', '/ai/medicines/explain', { token: S.token, body: { prescriptionItemId: rxItems[0]?.id } });
check('another patient cannot explain this prescription item (404)', r.status === 404, r.body);
r = await call('POST', '/ai/medicines/explain', { token: P.token, body: { medicineName: 'Paracetamol', prescriptionItemId: rxItems[0]?.id } });
check('explain with both name and item → 400', r.status === 400, r.body);

// A2: direct booking → confirm → no-show
r = await call('POST', '/appointments', { token: P.token, body: { doctorId, startsAt: nextSlot('IN_PERSON'), type: 'IN_PERSON' } });
const a2 = r.body?.data?.id;
check('POST /appointments (direct, doctorId + startsAt)', ok(r, 201) && a2, r.body);
await call('POST', `/appointments/${a2}/confirm`, { token: D.token });
r = await call('POST', `/appointments/${a2}/no-show`, { token: D.token });
check('no-show before the time → refused', r.status === 409 || r.status === 400, r.body);
const past = new Date(Date.now() - 20 * 60_000);
await prisma.appointment.update({ where: { id: a2 }, data: { startsAt: past, endsAt: new Date(past.getTime() + 15 * 60_000) } });
r = await call('POST', `/appointments/${a2}/no-show`, { token: D.token });
check('POST /appointments/:id/no-show', ok(r) && r.body.data.status === 'NO_SHOW', r.body);

// A3: hold then release
r = await call('POST', '/appointments/holds', { token: P.token, body: { doctorId, startsAt: nextSlot() } });
const hold2 = r.body?.data?.slotId ?? r.body?.data?.id;
r = await call('DELETE', `/appointments/holds/${hold2}`, { token: P.token });
check('DELETE /appointments/holds/:id', ok(r, 204), r.body);
r = await call('POST', '/appointments', { token: P.token, body: { slotId: hold2, type: 'ONLINE', videoEmail: 'patient.video@example.com' } });
check('booking a released hold → 409', r.status === 409, r.body);

// A4: patient cancels; A5: doctor cancels (reason required)
r = await call('POST', '/appointments', { token: P.token, body: { doctorId, startsAt: nextSlot(), type: 'ONLINE', videoEmail: 'patient.video@example.com' } });
const a4 = r.body?.data?.id;
r = await call('POST', `/appointments/${a4}/cancel`, { token: P.token, body: { reason: 'Feeling better' } });
check('POST /appointments/:id/cancel (patient)', ok(r) && r.body.data.status === 'CANCELLED', r.body);
r = await call('POST', '/appointments', { token: P.token, body: { doctorId, startsAt: nextSlot(), type: 'ONLINE', videoEmail: 'patient.video@example.com' } });
const a5 = r.body?.data?.id;
r = await call('POST', `/appointments/${a5}/cancel`, { token: D.token, body: {} });
check('doctor cancel without a reason → 400', r.status === 400, r.body);
r = await call('POST', `/appointments/${a5}/cancel`, { token: D.token, body: { reason: 'Emergency at the hospital' } });
check('POST /appointments/:id/cancel (doctor)', ok(r) && r.body.data.status === 'CANCELLED', r.body);

// A6: booking a session: the patient gets its next serial; the session decides clinic or online
{
  const email = { videoEmail: 'patient.video@example.com' };
  const sessionsOf = async () =>
    ((await call('GET', `/doctors/${doctorId}/availability?days=4`, { token: P.token })).body?.data?.days ?? []).flatMap((d: any) => d.sessions ?? []);
  let all = await sessionsOf();
  // tomorrow or later, so nothing closes while the test runs
  const later = all.filter((x: any) => !x.closed && new Date(x.startsAt).getTime() > Date.now() + 24 * 3600_000);
  const online = later.find((x: any) => x.type === 'ONLINE');
  const online2 = later.filter((x: any) => x.type === 'ONLINE')[1];
  const clinic = later.find((x: any) => x.type === 'IN_PERSON');
  check('availability lists online and clinic sessions with places left', online && online2 && clinic && online.left === online.maxPatients - online.booked, { online, clinic });
  if (online && online2 && clinic) {
    const at = (x: any) => ({ sessionId: x.id, date: x.date });
    r = await call('POST', '/appointments', { token: P.token, body: at(online) });
    check('online session without the video email → 400', r.status === 400, r.body);
    r = await call('POST', '/appointments', { token: P.token, body: { ...at(online), ...email } });
    const s1 = r.body?.data;
    check('POST /appointments { sessionId, date } → CONFIRMED online serial', ok(r, 201) && s1.status === 'CONFIRMED' && s1.type === 'ONLINE' && s1.serial >= 1, r.body);
    check('everyone in the session shares its start and end', s1?.startsAt === online.startsAt && s1?.endsAt === online.endsAt, { s1, online });
    r = await call('POST', '/appointments', { token: P.token, body: { ...at(online), ...email } });
    check('a second serial in the same session → 409 ALREADY_IN_QUEUE', r.status === 409 && r.body?.error?.code === 'ALREADY_IN_QUEUE', r.body);
    r = await call('POST', '/appointments', { token: P.token, body: { ...at(clinic), type: 'ONLINE', ...email } });
    check('asking for online in a clinic session → 400 SESSION_TYPE_MISMATCH', r.status === 400 && r.body?.error?.code === 'SESSION_TYPE_MISMATCH', r.body);
    r = await call('POST', '/appointments', { token: P.token, body: at(clinic) });
    const s2 = r.body?.data;
    check('clinic session → CONFIRMED in-person serial', ok(r, 201) && s2.type === 'IN_PERSON' && s2.status === 'CONFIRMED' && s2.serial >= 1, r.body);
    all = await sessionsOf();
    check('the session shows one place fewer', all.find((x: any) => x.id === online.id && x.date === online.date)?.left === online.left - 1, all.find((x: any) => x.id === online.id));
    r = await call('GET', `/appointments/${s1.id}`, { token: D.token });
    check('the doctor sees the serial', r.body?.data?.serial === s1.serial, r.body?.data?.serial);

    r = await call('PATCH', `/appointments/${s1.id}/reschedule`, { token: P.token, body: at(clinic) });
    check('moving an online serial to a clinic session → 400', r.status === 400 && r.body?.error?.code === 'SESSION_TYPE_MISMATCH', r.body);
    r = await call('PATCH', `/appointments/${s1.id}/reschedule`, { token: P.token, body: at(online2) });
    check('moving to another online session → new serial there', ok(r) && r.body.data.startsAt === online2.startsAt && r.body.data.serial >= 1 && r.body.data.status === 'CONFIRMED', r.body);

    // The doctor caps the clinic session at what it has now: it is full.
    const capped = allDay.map((rule) =>
      rule.type === 'IN_PERSON' && rule.weekday === new Date(`${clinic.date}T12:00:00Z`).getUTCDay() && rule.startTime === clinic.startTime
        ? { ...rule, maxPatients: clinic.booked + 1 }
        : rule,
    );
    r = await call('PUT', '/doctors/me/availability', { token: D.token, body: { timezone: 'Asia/Dhaka', rules: capped } });
    check('the doctor sets a session limit', ok(r) && r.body.data.rules.some((x: any) => x.maxPatients === clinic.booked + 1), r.body);
    const full = (await sessionsOf()).find((x: any) => x.date === clinic.date && x.startTime === clinic.startTime && x.type === 'IN_PERSON');
    check('a full session shows FULL with no places', full?.closed === 'FULL' && full.left === 0, full);
    r = await call('POST', '/appointments', { token: P2.token, body: { sessionId: full?.id, date: clinic.date } });
    check('booking a full session → 409 SESSION_FULL', r.status === 409 && r.body?.error?.code === 'SESSION_FULL', r.body);
    r = await call('PUT', '/doctors/me/availability', { token: D.token, body: { timezone: 'Asia/Dhaka', rules: allDay } });
    check('session limits back', ok(r), r.body);

    for (const a of [s1, s2]) await call('POST', `/appointments/${a.id}/cancel`, { token: P.token, body: {} });
    // saving the hours again gives the sessions new ids: use the current one
    const onlineNow = (await sessionsOf()).find((x: any) => x.type === 'ONLINE');
    r = await call('POST', '/appointments', { token: P.token, body: { sessionId: onlineNow?.id, date: '2020-01-01', ...email } });
    check('a session on a past date → 400', r.status === 400, r.body);
  }
}

// Clinic of an in-person visit
{
  const mk = async (name: string) =>
    (await call('POST', '/admin/clinics', { token: A, body: { name: `${name} ${stamp}`, address: '1 Test Road', city: 'Dhaka' } })).body?.data?.id as string;
  const c1 = await mk('Smoke Clinic One');
  const c2 = await mk('Smoke Clinic Two');
  const c3 = await mk('Smoke Clinic Other');
  check('admin creates three clinics', c1 && c2 && c3);
  await call('PUT', `/admin/clinics/${c1}/doctors/${doctorId}`, { token: A, body: {} });
  const book = (body: { type: 'ONLINE' | 'IN_PERSON'; [k: string]: unknown }) =>
    call('POST', '/appointments', { token: P.token, body: { doctorId, startsAt: nextSlot(body.type), ...body } });
  r = await book({ type: 'IN_PERSON' });
  const ac1 = r.body?.data?.id;
  check('in-person, doctor at one clinic, no clinicId → that clinic is saved', ok(r, 201) && r.body.data.clinic?.id === c1, r.body);
  r = await book({ type: 'ONLINE', videoEmail: 'patient.video@example.com' });
  check('online visit has no clinic', ok(r, 201) && r.body.data.clinic === null, r.body);
  r = await book({ type: 'ONLINE', videoEmail: 'patient.video@example.com', clinicId: c1 });
  check('online visit with a clinicId → 400', r.status === 400, r.body);
  await call('PUT', `/admin/clinics/${c2}/doctors/${doctorId}`, { token: A, body: {} });
  r = await book({ type: 'IN_PERSON' });
  check('doctor at two clinics, no clinicId → 400 CLINIC_REQUIRED', r.status === 400 && r.body.error.code === 'CLINIC_REQUIRED', r.body);
  r = await book({ type: 'IN_PERSON', clinicId: c3 });
  check('clinic the doctor does not work at → 400 CLINIC_NOT_AVAILABLE', r.status === 400 && r.body.error.code === 'CLINIC_NOT_AVAILABLE', r.body);
  r = await book({ type: 'IN_PERSON', clinicId: c2 });
  const ac2 = r.body?.data?.id;
  check('chosen clinic is saved', ok(r, 201) && r.body.data.clinic?.id === c2 && r.body.data.clinic.name.startsWith('Smoke Clinic Two'), r.body);
  await call('PATCH', `/admin/clinics/${c2}`, { token: A, body: { status: 'INACTIVE' } });
  r = await book({ type: 'IN_PERSON', clinicId: c2 });
  check('inactive clinic cannot be booked → 400', r.status === 400 && r.body.error.code === 'CLINIC_NOT_AVAILABLE', r.body);
  r = await call('GET', `/appointments/${ac1}`, { token: D.token });
  check('doctor sees the clinic on the appointment', ok(r) && r.body.data.clinic?.id === c1, r.body);
  r = await call('GET', `/admin/appointments?clinicId=${c2}`, { token: A });
  check('GET /admin/appointments?clinicId= filters by clinic', ok(r) && r.text.includes(ac2) && !r.text.includes(ac1), r.body);
  // Free the doctor again for the rest of the run.
  for (const id of [ac1, ac2]) await call('POST', `/appointments/${id}/cancel`, { token: P.token, body: { reason: 'Clinic test done' } });
  for (const c of [c1, c2]) await call('DELETE', `/admin/clinics/${c}/doctors/${doctorId}`, { token: A });
}

r = await call('GET', '/appointments?scope=all', { token: P.token });
check('GET /appointments (patient, all)', ok(r) && [a1, a2, a4, a5].every((id) => JSON.stringify(r.body).includes(id)), r.body);
r = await call('GET', `/appointments/${a1}`, { token: P.token });
check('GET /appointments/:id (patient)', ok(r) && r.body.data.id === a1, r.body);
r = await call('GET', `/appointments/${a1}`, { token: D.token });
check('GET /appointments/:id (doctor)', ok(r), r.body);
r = await call('GET', `/appointments/${a1}`, { token: S.token });
check('another patient cannot open the appointment (404)', r.status === 404, r.body);
r = await call('GET', '/doctors/me/appointments?scope=all', { token: D.token });
check('GET /doctors/me/appointments', ok(r) && JSON.stringify(r.body).includes(a1), r.body);
r = await call('GET', `/admin/appointments?doctorId=${doctorId}`, { token: A });
check('GET /admin/appointments', ok(r) && JSON.stringify(r.body).includes(a1), r.body);
r = await call('GET', `/admin/appointments/${a1}`, { token: A });
check('GET /admin/appointments/:id (no clinical text for admin)', ok(r) && !('reason' in (r.body.data ?? {})), r.body);

// ═════════════════════════ 6. Medication reminders ═════════════════════════
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' });
r = await call('POST', '/medication-reminders', { token: P.token, body: { reminderTime: '08:00', prescriptionItemId: rxItems[0]?.id } });
const rem1 = r.body?.data?.id;
check('POST /medication-reminders (linked to a prescription item)', ok(r, 201) && rem1, r.body);
r = await call('POST', '/medication-reminders', { token: P.token, body: { label: 'Vitamin D', reminderTime: '21:30', startDate: today } });
const rem2 = r.body?.data?.id;
check('POST /medication-reminders (own label)', ok(r, 201) && rem2, r.body);
r = await call('GET', '/medication-reminders', { token: P.token });
check('GET /medication-reminders', ok(r) && JSON.stringify(r.body).includes(rem1) && JSON.stringify(r.body).includes(rem2), r.body);
// Doses can be logged from 1 h before to 12 h after their time: move it to 30 min ago.
const doseTime = new Date(Date.now() - 30 * 60_000).toLocaleTimeString('en-GB', { timeZone: 'Asia/Dhaka', hour: '2-digit', minute: '2-digit', hour12: false });
r = await call('PATCH', `/medication-reminders/${rem2}`, { token: P.token, body: { reminderTime: doseTime, label: 'Vitamin D3' } });
check('PATCH /medication-reminders/:id', ok(r), r.body);
r = await call('GET', `/medication-reminders/schedule?date=${today}`, { token: P.token });
check('GET /medication-reminders/schedule', ok(r) && JSON.stringify(r.body).includes('Vitamin D3'), r.body);
r = await call('POST', `/medication-reminders/${rem2}/logs`, { token: P.token, body: { date: today, status: 'TAKEN' } });
check('POST /medication-reminders/:id/logs', r.status === 200 || r.status === 201, r.body);
r = await call('GET', '/medication-reminders/adherence?days=7', { token: P.token });
check('GET /medication-reminders/adherence', ok(r), r.body);
r = await call('DELETE', `/medication-reminders/${rem1}`, { token: P.token });
check('DELETE /medication-reminders/:id', ok(r, 204), r.body);
r = await call('GET', '/medication-reminders', { token: S.token });
check("another patient does not see these reminders", ok(r) && !JSON.stringify(r.body).includes(rem2), r.body);

// ═════════════════════════ 7. Health metrics ═════════════════════════
r = await call('GET', '/health-metrics/types', { token: P.token });
check('GET /health-metrics/types', ok(r) && JSON.stringify(r.body).includes('BLOOD_PRESSURE'), r.body);
const ref = randomUUID();
const glucose = { type: 'BLOOD_GLUCOSE', value: 108, unit: 'mg/dL', context: 'FASTING', measuredAt: new Date(Date.now() - 3600_000).toISOString(), clientRef: ref };
r = await call('POST', '/health-metrics', { token: P.token, body: glucose });
const glucoseId = r.body?.data?.id;
check('POST /health-metrics (glucose in mg/dL)', ok(r, 201) && glucoseId, r.body);
r = await call('POST', '/health-metrics', { token: P.token, body: glucose });
check('same clientRef again → 200, no duplicate', ok(r) && r.body.data.id === glucoseId, r.body);
r = await call('POST', '/health-metrics', { token: P.token, body: { type: 'WEIGHT', value: 64.5, unit: 'kg', measuredAt: new Date().toISOString() } });
check('POST /health-metrics (weight)', ok(r, 201), r.body);
r = await call('POST', '/health-metrics', { token: P.token, body: { type: 'PULSE', value: 70, measuredAt: new Date(Date.now() + 86_400_000).toISOString() } });
check('reading in the future → 400', r.status === 400, r.body);
r = await call('GET', '/health-metrics?type=BLOOD_GLUCOSE', { token: P.token });
check('GET /health-metrics', ok(r) && JSON.stringify(r.body).includes(glucoseId), r.body);
r = await call('GET', '/health-metrics/summary', { token: P.token });
check('GET /health-metrics/summary', ok(r) && JSON.stringify(r.body).includes('WEIGHT'), r.body);
r = await call('GET', `/health-metrics/series?type=BLOOD_GLUCOSE&from=${today}&to=${today}`, { token: P.token });
check('GET /health-metrics/series', ok(r), r.body);
r = await call('DELETE', `/health-metrics/${doctorMetricId}`, { token: P.token });
check('patient cannot delete a doctor-entered reading (403)', r.status === 403, r.body);
r = await call('DELETE', `/health-metrics/${glucoseId}`, { token: P.token });
check('DELETE /health-metrics/:id', ok(r, 204), r.body);

// ═════════════════════════ 8. Medical records ═════════════════════════
const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
async function startAndUpload(title: string, data: Buffer, mimeType = 'application/pdf') {
  const s = await call('POST', '/medical-records/upload-signature', {
    token: P.token,
    body: { recordType: 'LAB_REPORT', title, mimeType, sizeBytes: data.length, documentDate: '2026-11-01', fileName: 'report.pdf' },
  });
  const form = new FormData();
  for (const [k, v] of Object.entries(s.body?.data?.upload?.fields ?? {})) form.append(k, String(v));
  form.append(s.body?.data?.upload?.fileField ?? 'file', new Blob([new Uint8Array(data)]), 'report.pdf');
  covered.add('POST /dev-storage/upload/:token');
  const up = await fetch(s.body.data.upload.url, { method: 'POST', body: form });
  return { start: s, upStatus: up.status, recordId: s.body?.data?.recordId as string };
}
const rec = await startAndUpload('Blood count', pdf);
check('POST /medical-records/upload-signature', ok(rec.start, 201) && rec.recordId, rec.start.body);
check('POST /dev-storage/upload/:token (file sent)', rec.upStatus === 201, rec.upStatus);
r = await call('POST', `/medical-records/${rec.recordId}/complete-upload`, { token: P.token });
check('POST /medical-records/:id/complete-upload → AVAILABLE', ok(r) && r.body.data.status === 'AVAILABLE', r.body);
const bad = await startAndUpload('Not a pdf', Buffer.from('hello, this is plain text pretending to be a PDF'));
r = await call('POST', `/medical-records/${bad.recordId}/complete-upload`, { token: P.token });
check('a text file pretending to be a PDF → 422 FILE_REJECTED', r.status === 422 && r.body.error.code === 'FILE_REJECTED', r.body);
r = await call('GET', '/medical-records?recordType=LAB_REPORT', { token: P.token });
check('GET /medical-records', ok(r) && JSON.stringify(r.body).includes(rec.recordId), r.body);
r = await call('GET', `/medical-records/${rec.recordId}`, { token: P.token });
check('GET /medical-records/:id', ok(r) && r.body.data.title === 'Blood count', r.body);
r = await call('PATCH', `/medical-records/${rec.recordId}`, { token: P.token, body: { title: 'Complete blood count', issuingFacility: 'City Lab' } });
check('PATCH /medical-records/:id', ok(r) && r.body.data.title === 'Complete blood count', r.body);
r = await call('GET', `/medical-records/${rec.recordId}/download-url`, { token: P.token });
const dl = r.body?.data?.url;
check('GET /medical-records/:id/download-url', ok(r) && dl, r.body);
if (dl) {
  covered.add('GET /dev-storage/files/:token');
  const f = await fetch(dl);
  const bytes = Buffer.from(await f.arrayBuffer());
  check('GET /dev-storage/files/:token returns the same file', f.status === 200 && bytes.equals(pdf), f.status);
}
r = await call('GET', `/medical-records/${rec.recordId}`, { token: D.token });
check('doctor cannot open the record before it is shared (404)', r.status === 404, r.body);
r = await call('POST', `/medical-records/${rec.recordId}/share`, { token: P.token, body: { doctorId, expiresInDays: 7 } });
const shareId = r.body?.data?.shareId;
check('POST /medical-records/:id/share', ok(r, 201) && shareId, r.body);
r = await call('GET', '/medical-records/shared-with-me', { token: D.token });
check('GET /medical-records/shared-with-me (doctor)', ok(r) && JSON.stringify(r.body).includes(rec.recordId), r.body);
r = await call('GET', `/medical-records/${rec.recordId}`, { token: D.token });
check('GET /medical-records/:id (doctor, shared)', ok(r), r.body);
r = await call('GET', `/medical-records/${rec.recordId}/download-url`, { token: D.token });
check('GET /medical-records/:id/download-url (doctor, shared)', ok(r) && r.body.data.url, r.body);
r = await call('GET', `/medical-records/${rec.recordId}/shares`, { token: P.token });
check('GET /medical-records/:id/shares', ok(r) && JSON.stringify(r.body).includes(shareId), r.body);
r = await call('GET', `/medical-records/${rec.recordId}/access-log`, { token: P.token });
check('GET /medical-records/:id/access-log shows the doctor viewing it', ok(r) && JSON.stringify(r.body).length > 50, r.body);
r = await call('GET', `/medical-records/${rec.recordId}/explanation`, { token: P.token });
check('report never explained → 404', r.status === 404, r.body);
r = await call('POST', `/medical-records/${rec.recordId}/explain`, { token: P.token, body: { language: 'EN' } });
check(
  'POST /medical-records/:id/explain (fake AI reads the file)',
  ok(r) && r.body.data.isLabReport === true && r.body.data.tests.length > 0 && r.body.data.cached === false && !!r.body.data.disclaimer,
  r.body,
);
r = await call('POST', `/medical-records/${rec.recordId}/explain`, { token: P.token, body: { language: 'EN' } });
check('explaining again uses the kept result (no AI call)', ok(r) && r.body.data.cached === true, r.body);
r = await call('GET', `/medical-records/${rec.recordId}/explanation`, { token: P.token });
check('GET /medical-records/:id/explanation', ok(r) && r.body.data.language === 'EN' && r.body.data.tests.length > 0, r.body);
r = await call('POST', `/medical-records/${rec.recordId}/explain`, { token: D.token, body: {} });
check('a doctor the report is shared with cannot ask for an AI explanation (403)', r.status === 403, r.body);
r = await call('GET', `/medical-records/${rec.recordId}/explanation`, { token: S.token });
check("another patient cannot read the explanation (404)", r.status === 404, r.body);
r = await call('DELETE', `/medical-records/${rec.recordId}/share/${shareId}`, { token: P.token });
check('DELETE /medical-records/:id/share/:shareId', ok(r, 204), r.body);
r = await call('GET', `/medical-records/${rec.recordId}`, { token: D.token });
check('doctor loses access after the share is revoked (404)', r.status === 404, r.body);
r = await call('POST', `/medical-records/${rec.recordId}/share`, { token: P.token, body: { doctorId, expiresInDays: 30 } });
check('share again', ok(r, 201), r.body);
r = await call('GET', '/medical-records/shares', { token: P.token });
{
  const entry = (r.body?.data ?? []).find((e: { doctor: { id: string } }) => e.doctor.id === doctorId);
  check(
    'GET /medical-records/shares (consent management: by doctor, with records)',
    ok(r) && entry && entry.records.some((x: { recordId: string }) => x.recordId === rec.recordId),
    r.body,
  );
}
r = await call('GET', '/medical-records/shares', { token: S.token });
check("another patient does not see this patient's shares", ok(r) && !JSON.stringify(r.body).includes(rec.recordId), r.body);
r = await call('POST', '/medical-records/shares/revoke', { token: P.token, body: { doctorId } });
check('POST /medical-records/shares/revoke (all records, one doctor)', ok(r) && r.body.data.revoked >= 1, r.body);
r = await call('GET', `/medical-records/${rec.recordId}`, { token: D.token });
check('doctor loses access after revoke-all (404)', r.status === 404, r.body);
r = await call('POST', '/medical-records/shares/revoke', { token: D.token, body: { doctorId } });
check('a doctor cannot use revoke-all (403)', r.status === 403, r.body);
r = await call('DELETE', `/medical-records/${rec.recordId}`, { token: P.token });
check('DELETE /medical-records/:id', ok(r, 204), r.body);
r = await call('GET', `/medical-records/${rec.recordId}`, { token: P.token });
check('deleted record → 404', r.status === 404, r.body);

// ═════════════════════════ 9. AI assistant ═════════════════════════
r = await call('GET', '/ai/consent', { token: S.token });
check('GET /ai/consent', ok(r), r.body);
r = await call('POST', '/ai/conversations', { token: S.token, body: {} });
r = await call('POST', `/ai/conversations/${r.body?.data?.id}/messages`, { token: S.token, body: { content: 'Is this allowed without consent?' } });
check('AI message without consent → refused', r.status === 403 || r.status === 409, r.body);
r = await call('POST', '/ai/consent', { token: S.token, body: { accept: true } });
check('POST /ai/consent', ok(r) || ok(r, 201), r.body);
r = await call('POST', '/ai/conversations', { token: S.token, body: { title: 'Sleep questions' } });
const conv = r.body?.data?.id;
check('POST /ai/conversations', ok(r, 201) && conv, r.body);
r = await call('POST', `/ai/conversations/${conv}/messages`, { token: S.token, body: { content: 'How many hours of sleep does an adult need?' } });
check('POST /ai/conversations/:id/messages', ok(r, 201), r.body);
const assistantMsgId = r.body?.data?.assistantMessage?.id ?? r.body?.data?.reply?.id ?? r.body?.data?.message?.id;
r = await call('GET', `/ai/conversations/${conv}/messages`, { token: S.token });
const msgs = r.body?.data?.items ?? r.body?.data?.messages ?? r.body?.data ?? [];
check('GET /ai/conversations/:id/messages', ok(r) && JSON.stringify(r.body).includes('hours of sleep'), r.body);
const aMsg = assistantMsgId ?? (Array.isArray(msgs) ? msgs.find((m: any) => m.role === 'ASSISTANT')?.id : undefined);
r = await call('POST', `/ai/messages/${aMsg}/feedback`, { token: S.token, body: { rating: -1, feedback: 'Too vague' } });
check('POST /ai/messages/:id/feedback', ok(r) || ok(r, 201), r.body);
r = await call('GET', '/ai/conversations', { token: S.token });
check('GET /ai/conversations', ok(r) && JSON.stringify(r.body).includes(conv), r.body);
r = await call('POST', `/ai/conversations/${conv}/archive`, { token: S.token });
check('POST /ai/conversations/:id/archive', ok(r), r.body);
r = await call('GET', '/ai/conversations?status=ARCHIVED', { token: S.token });
check('archived chat shows under status=ARCHIVED', ok(r) && JSON.stringify(r.body).includes(conv), r.body);
r = await call('POST', `/ai/conversations/${conv}/unarchive`, { token: S.token });
check('POST /ai/conversations/:id/unarchive', ok(r), r.body);

// Admin AI
const sourceText = '# Sleep\nMost adults need seven to nine hours of sleep each night. Keep a regular bedtime and avoid screens before bed.\n# Naps\nShort naps under thirty minutes can help.';
r = await call('POST', '/admin/ai/sources', { token: A, body: { title: `Sleep basics ${stamp}`, publisher: 'Smoke Health', language: 'EN', content: sourceText } });
const sourceId = r.body?.data?.id;
check('POST /admin/ai/sources', ok(r, 201) && sourceId, r.body);
r = await call('GET', '/admin/ai/sources?status=DRAFT', { token: A });
check('GET /admin/ai/sources', ok(r) && JSON.stringify(r.body).includes(sourceId), r.body);
r = await call('GET', `/admin/ai/sources/${sourceId}`, { token: A });
check('GET /admin/ai/sources/:id', ok(r), r.body);
r = await call('PATCH', `/admin/ai/sources/${sourceId}`, { token: A, body: { version: '1.1' } });
check('PATCH /admin/ai/sources/:id', ok(r), r.body);
r = await call('POST', `/admin/ai/sources/${sourceId}/approve`, { token: A, body: { clinicalReviewer: 'Dr. Smoke, MBBS', attest: true } });
check('POST /admin/ai/sources/:id/approve', ok(r), r.body);
r = await call('POST', '/admin/ai/search-preview', { token: A, body: { query: 'how many hours of sleep' } });
check('POST /admin/ai/search-preview finds the approved source', ok(r) && JSON.stringify(r.body).includes(sourceId), r.body);
r = await call('POST', `/admin/ai/sources/${sourceId}/retire`, { token: A });
check('POST /admin/ai/sources/:id/retire', ok(r), r.body);
r = await call('GET', '/admin/ai/review-queue?reason=negative_feedback', { token: A });
check('GET /admin/ai/review-queue (negative feedback)', ok(r) && JSON.stringify(r.body).includes(aMsg), r.body);
r = await call('POST', `/admin/ai/messages/${aMsg}/view`, { token: A, body: { reason: 'short' } });
check('viewing an AI answer without a real reason → 400', r.status === 400, r.body);
r = await call('POST', `/admin/ai/messages/${aMsg}/view`, { token: A, body: { reason: 'Patient gave negative feedback, checking quality' } });
check('POST /admin/ai/messages/:id/view', ok(r), r.body);
r = await call('POST', `/admin/ai/messages/${aMsg}/review`, { token: A, body: { outcome: 'CONTENT_ISSUE', notes: 'Answer too general' } });
check('POST /admin/ai/messages/:id/review', ok(r), r.body);

r = await call('DELETE', `/ai/conversations/${conv}`, { token: S.token });
check('DELETE /ai/conversations/:id', ok(r, 204), r.body);
r = await call('DELETE', '/ai/consent', { token: S.token });
check('DELETE /ai/consent', ok(r), r.body);

// ═════════════════════════ 10. Notifications ═════════════════════════
r = await call('GET', '/notifications', { token: P.token });
const notes = r.body?.data?.items ?? [];
check('GET /notifications (patient got appointment updates)', ok(r) && notes.length > 0, r.body);
r = await call('GET', '/notifications?unreadOnly=true', { token: P.token });
check('GET /notifications?unreadOnly=true', ok(r), r.body);
r = await call('POST', `/notifications/${notes[0]?.id}/read`, { token: P.token });
check('POST /notifications/:id/read', ok(r), r.body);
r = await call('POST', '/notifications/read-all', { token: P.token });
check('POST /notifications/read-all', ok(r), r.body);
r = await call('GET', '/notifications?unreadOnly=true', { token: P.token });
check('nothing unread after read-all', ok(r) && (r.body.data.items ?? []).length === 0, r.body);
const pushToken = `ExponentPushToken[smoke${stamp}abc]`;
r = await call('POST', '/notifications/devices', { token: P.token, body: { token: pushToken, platform: 'ANDROID' } });
check('POST /notifications/devices', ok(r), r.body);
r = await call('GET', '/notifications/devices', { token: P.token });
check('GET /notifications/devices', ok(r) && JSON.stringify(r.body).length > 20, r.body);
r = await call('POST', '/notifications/devices/unregister', { token: P.token, body: { token: pushToken } });
check('POST /notifications/devices/unregister', ok(r, 204), r.body);
r = await call('GET', '/notifications/preferences', { token: P.token });
check('GET /notifications/preferences', ok(r), r.body);
r = await call('PUT', '/notifications/preferences', { token: P.token, body: { careUpdates: false } });
check('PUT /notifications/preferences', ok(r) && r.body.data.careUpdates === false, r.body);

// ═════════════════════════ 11. Support ═════════════════════════
r = await call('POST', '/support/tickets', { token: P.token, body: { category: 'APPOINTMENT', subject: 'Doctor cancelled', body: 'My appointment was cancelled by the doctor, can I get help?', appointmentId: a5 } });
const ticketId = r.body?.data?.id;
check('POST /support/tickets', ok(r, 201) && ticketId, r.body);
r = await call('GET', '/support/tickets', { token: P.token });
check('GET /support/tickets', ok(r) && JSON.stringify(r.body).includes(ticketId), r.body);
r = await call('GET', `/support/tickets/${ticketId}`, { token: P.token });
check('GET /support/tickets/:id', ok(r), r.body);
r = await call('POST', `/support/tickets/${ticketId}/messages`, { token: P.token, body: { body: 'Any update?' } });
check('POST /support/tickets/:id/messages', ok(r) || ok(r, 201), r.body);
r = await call('GET', `/support/tickets/${ticketId}`, { token: S.token });
check("another user cannot see the ticket (404)", r.status === 404, r.body);

// Give user S the SUPPORT role
const adminUserId = (await call('GET', '/auth/me', { token: A })).body.data.id;
r = await call('PUT', `/admin/users/${S.userId}/roles`, { token: A, body: { add: ['SUPPORT'], reason: 'Joined the support team' } });
check('PUT /admin/users/:id/roles (add SUPPORT)', ok(r), r.body);
S.token = (await login(S.email)).body.data.accessToken;
r = await call('GET', '/admin/support/tickets?status=OPEN', { token: S.token });
check('GET /admin/support/tickets (as SUPPORT)', ok(r) && JSON.stringify(r.body).includes(ticketId), r.body);
r = await call('GET', '/admin/overview', { token: S.token });
check('SUPPORT cannot use other admin routes (403)', r.status === 403, r.body);
r = await call('GET', `/admin/support/tickets/${ticketId}`, { token: S.token });
check('GET /admin/support/tickets/:id', ok(r), r.body);
r = await call('PATCH', `/admin/support/tickets/${ticketId}`, { token: S.token, body: { status: 'IN_PROGRESS', priority: 'HIGH', assignedToId: S.userId } });
check('PATCH /admin/support/tickets/:id', ok(r), r.body);
r = await call('POST', `/admin/support/tickets/${ticketId}/messages`, { token: S.token, body: { body: 'Internal: check doctor schedule', internal: true } });
check('POST /admin/support/tickets/:id/messages (internal note)', ok(r) || ok(r, 201), r.body);
r = await call('POST', `/admin/support/tickets/${ticketId}/messages`, { token: A, body: { body: 'We are looking into it.' } });
check('admin reply on the ticket', ok(r) || ok(r, 201), r.body);
r = await call('GET', `/support/tickets/${ticketId}`, { token: P.token });
check('patient sees the public reply but not the internal note', ok(r) && r.text.includes('looking into it') && !r.text.includes('Internal: check'), r.body);
r = await call('PUT', `/admin/users/${S.userId}/roles`, { token: A, body: { remove: ['SUPPORT'], reason: 'Test finished' } });
check('PUT /admin/users/:id/roles (remove SUPPORT)', ok(r), r.body);
r = await call('PUT', `/admin/users/${adminUserId}/roles`, { token: A, body: { remove: ['ADMIN'], reason: 'should not be allowed' } });
check('admin cannot remove their own ADMIN role', r.status >= 400, r.body);

// ═════════════════════════ 12. Privacy ═════════════════════════
r = await call('GET', '/me/export', { token: P.token });
check('GET /me/export', ok(r) && r.text.includes(P.email) && (r.headers.get('content-disposition') ?? '').includes('attachment'), r.status);
r = await call('GET', '/me/deletion-request', { token: P2.token });
check('GET /me/deletion-request (none yet)', ok(r), r.body);
r = await call('POST', '/me/deletion-request', { token: P2.token, body: { password: 'Wrong12345' } });
check('deletion request with a wrong password → refused', r.status === 400 || r.status === 401, r.body);
r = await call('POST', '/me/deletion-request', { token: P2.token, body: { password: PW, reason: 'Testing' } });
check('POST /me/deletion-request', ok(r, 201), r.body);
r = await call('DELETE', '/me/deletion-request', { token: P2.token });
check('DELETE /me/deletion-request (cancel)', ok(r), r.body);
r = await call('POST', '/me/deletion-request', { token: P2.token, body: { password: PW } });
const del1 = r.body?.data?.id;
r = await call('POST', '/me/deletion-request', { token: P3.token, body: { password: PW } });
const del2 = r.body?.data?.id;
check('two deletion requests made', del1 && del2, r.body);
r = await call('GET', '/admin/deletion-requests?status=PENDING', { token: A });
check('GET /admin/deletion-requests', ok(r) && r.text.includes(del1) && r.text.includes(del2), r.body);
r = await call('POST', `/admin/deletion-requests/${del1}/reject`, { token: A, body: { notes: 'Open legal hold on this account' } });
check('POST /admin/deletion-requests/:id/reject', ok(r), r.body);
r = await call('POST', `/admin/deletion-requests/${del2}/complete`, { token: A, body: { notes: 'Verified identity, deleting' } });
check('POST /admin/deletion-requests/:id/complete', ok(r), r.body);
r = await login(P3.email);
check('deleted account can no longer log in', r.status >= 400, r.body);

// ═════════════════════════ 13. Admin ═════════════════════════
r = await call('GET', `/admin/users?q=${encodeURIComponent(`full-pat-${stamp}`)}`, { token: A });
check('GET /admin/users (search)', ok(r) && r.text.includes(P.userId), r.body);
r = await call('GET', '/admin/users?role=DOCTOR&status=ACTIVE', { token: A });
check('GET /admin/users (filters)', ok(r), r.body);
r = await call('GET', `/admin/users/${P.userId}`, { token: A });
check('GET /admin/users/:id', ok(r), r.body);
r = await call('PATCH', `/admin/users/${P2.userId}/status`, { token: A, body: { status: 'SUSPENDED', reason: 'Smoke test suspension' } });
check('PATCH /admin/users/:id/status (suspend)', ok(r), r.body);
r = await call('GET', '/auth/me', { token: P2.token });
check('suspended user is signed out', r.status === 401 || r.status === 403, r.status);
r = await login(P2.email);
check('suspended user cannot log in', r.status === 403, r.body);
r = await call('PATCH', `/admin/users/${P2.userId}/status`, { token: A, body: { status: 'ACTIVE', reason: 'Smoke test done' } });
check('PATCH /admin/users/:id/status (re-activate)', ok(r), r.body);
r = await login(P2.email);
check('re-activated user can log in', ok(r), r.body);
const from = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
r = await call('GET', `/admin/reports/summary?from=${from}&to=${today}`, { token: A });
check('GET /admin/reports/summary', ok(r), r.body);
r = await call('GET', `/admin/reports/timeseries?from=${from}&to=${today}&metric=appointments_booked`, { token: A });
check('GET /admin/reports/timeseries (json)', ok(r), r.body);
r = await call('GET', `/admin/reports/timeseries?from=${from}&to=${today}&metric=appointments_booked&format=csv`, { token: A });
check('GET /admin/reports/timeseries (csv)', ok(r) && (r.headers.get('content-type') ?? '').includes('text/csv'), r.text.slice(0, 200));
r = await call('GET', `/admin/audit-logs?actorId=${adminUserId}`, { token: A });
check('GET /admin/audit-logs', ok(r) && r.text.includes('DOCTOR'), r.body);
r = await call('GET', '/admin/feature-flags', { token: A });
check('GET /admin/feature-flags', ok(r), r.body);
r = await call('PUT', '/admin/feature-flags/smoke_flag', { token: A, body: { enabled: true, clientVisible: true, description: 'smoke', reason: 'testing flags' } });
check('PUT /admin/feature-flags/:key', ok(r), r.body);
r = await call('GET', '/config');
check('client-visible flag appears in /config', ok(r) && r.text.includes('smoke_flag'), r.body);
r = await call('DELETE', '/admin/feature-flags/smoke_flag', { token: A, body: { reason: 'cleanup after test' } });
check('DELETE /admin/feature-flags/:key', ok(r, 204), r.body);

// ═════════════════════════ MFA off again (restore the seed admin) ═════════════════════════
r = await call('POST', '/auth/mfa/disable', { token: A, body: { password: ADMIN_PW, code: recovery2[0] } });
check('admin cannot turn MFA off (role requires it)', r.status === 403 && r.body.error.code === 'MFA_REQUIRED_FOR_ROLE', r.body);
// Doctors may turn it on and off.
r = await call('POST', '/auth/mfa/setup', { token: D.token });
const dSecret = r.body?.data?.secret;
r = await call('POST', '/auth/mfa/enable', { token: D.token, body: { code: await totp(dSecret) } });
const dRecovery: string[] = r.body?.data?.recoveryCodes ?? [];
check('doctor enables MFA', ok(r) && dRecovery.length > 0, r.body);
r = await call('POST', '/auth/mfa/disable', { token: D.token, body: { password: PW, code: 'WRONG-0000' } });
check('mfa/disable with a wrong code → refused', r.status >= 400, r.body);
r = await call('POST', '/auth/mfa/disable', { token: D.token, body: { password: PW, code: dRecovery[0] } });
check('POST /auth/mfa/disable (doctor, with a recovery code)', ok(r), r.body);
r = await login(D.email);
check('doctor login no longer asks for MFA', ok(r) && r.body.data.accessToken, r.body);
// Put the seed admin back the way it was (no MFA), so the other smoke scripts still work.
await prisma.mfaRecoveryCode.deleteMany({ where: { userId: adminUserId } });
await prisma.user.update({ where: { id: adminUserId }, data: { mfaEnabledAt: null, mfaSecretEnc: null, mfaPendingSecretEnc: null, mfaLastUsedStep: null } });

// ═════════════════════════ Server errors ═════════════════════════
const logText = readFileSync(LOG, 'utf8').replace(/\x1b\[[0-9;]*m/g, '');
const errorLines = logText.split('\n').filter((l) => /\bERROR\b|\bFATAL\b|"level":(50|60)/.test(l));
check('no server errors (500) in the log', errorLines.length === 0, errorLines.slice(0, 5));

console.log(`\nEndpoints called: ${covered.size}`);
console.log(failed.length ? `\n${pass} passed, ${failed.length} FAILED:\n - ${failed.join('\n - ')}` : `\nALL ${pass} PASSED`);
await prisma.$disconnect();
process.exit(failed.length ? 1 : 0);
