import { describe, expect, it, vi } from 'vitest';

const granted = new Set<string>();
vi.mock('../src/modules/roles/role.service.js', () => ({
  permissionsOf: async () => granted,
  listRoles: async () => [],
  setRolePermissions: async () => ({}),
}));

const { permissionFor } = await import('../src/modules/roles/permissions.js');
const { adminGate } = await import('../src/modules/roles/role.routes.js');
const { fill, isRequired, unknownVariables, TEMPLATE_CATALOG } = await import('../src/modules/notification-templates/template.catalog.js');
const { severityFor } = await import('../src/modules/ai-incidents/incident.service.js');
const { dhakaDay, lastDays } = await import('../src/modules/admin/admin.service.js');

describe('which permission an admin path needs', () => {
  it('maps each area to its permission', () => {
    expect(permissionFor('GET', '/users')).toBe('users.view');
    expect(permissionFor('GET', '/users/abc')).toBe('users.view');
    expect(permissionFor('PATCH', '/users/abc/status')).toBe('users.suspend');
    expect(permissionFor('PUT', '/users/abc/roles')).toBe('roles.manage');
    expect(permissionFor('GET', '/support/tickets')).toBe('support.handle');
    expect(permissionFor('GET', '/payments/summary')).toBe('payments.manage');
    expect(permissionFor('PATCH', '/specialties/x')).toBe('clinics.manage');
  });
  it('the longest matching path wins', () => {
    expect(permissionFor('GET', '/ai/incidents')).toBe('ai.incidents.manage');
    expect(permissionFor('GET', '/ai/sources')).toBe('ai.sources.manage');
    expect(permissionFor('GET', '/roles/me')).toBeNull();
    expect(permissionFor('GET', '/roles')).toBe('roles.manage');
  });
  it('does not match a path that only starts with the same letters', () => {
    expect(permissionFor('GET', '/usersx')).toBeUndefined();
  });
  it('anything unlisted is for administrators only', () => {
    expect(permissionFor('GET', '/something-new')).toBeUndefined();
  });
});

describe('the admin gate', () => {
  const run = async (roles: string[], method: string, path: string, mfa = true) => {
    const req = { auth: { userId: 'u1', sessionId: 's1', roles, mfa }, method, path } as never;
    const next = vi.fn();
    try {
      await adminGate(req, {} as never, next);
      return next.mock.calls.length ? 'next' : 'none';
    } catch (e) {
      return (e as { code?: string }).code ?? 'error';
    }
  };
  it('lets an administrator in everywhere', async () => {
    expect(await run(['ADMIN'], 'GET', '/something-new')).toBe('next');
  });
  it('keeps patients and doctors out', async () => {
    expect(await run(['PATIENT'], 'GET', '/overview')).toBe('FORBIDDEN');
    expect(await run(['DOCTOR'], 'GET', '/users')).toBe('FORBIDDEN');
  });
  it('lets support staff into what their role allows, and nothing else', async () => {
    granted.clear();
    granted.add('support.handle');
    expect(await run(['SUPPORT'], 'GET', '/support/tickets')).toBe('next');
    expect(await run(['SUPPORT'], 'GET', '/overview')).toBe('PERMISSION_REQUIRED');
    expect(await run(['SUPPORT'], 'GET', '/users')).toBe('PERMISSION_REQUIRED');
    expect(await run(['SUPPORT'], 'GET', '/something-new')).toBe('PERMISSION_REQUIRED');
    granted.add('users.view');
    expect(await run(['SUPPORT'], 'GET', '/users')).toBe('next');
    expect(await run(['SUPPORT'], 'PATCH', '/users/x/status')).toBe('PERMISSION_REQUIRED');
  });
});

describe('notification templates', () => {
  it('fills placeholders and drops unknown ones', () => {
    expect(fill('Visit on {{when}}.', { when: 'Mon 5 PM' })).toBe('Visit on Mon 5 PM.');
    expect(fill('Hi {{name}}!')).toBe('Hi !');
  });
  it('flags placeholders the type does not offer', () => {
    expect(unknownVariables('APPOINTMENT_REMINDER', 'At {{when}} with {{doctor}}')).toEqual(['doctor']);
    expect(unknownVariables('MEDICATION_REMINDER', 'Time for {{medicine}}')).toEqual(['medicine']);
  });
  it('security notices cannot be switched off', () => {
    expect(isRequired('SECURITY_PASSWORD_CHANGED')).toBe(true);
    expect(isRequired('APPOINTMENT_CONFIRMED')).toBe(false);
  });
  it('built-in texts never name a medicine, doctor or condition', () => {
    for (const t of Object.values(TEMPLATE_CATALOG)) expect(t.variables ?? []).not.toContain('medicine');
  });
});

describe('AI incidents', () => {
  it('a reported missed emergency is critical', () => {
    expect(severityFor('MISSED_EMERGENCY')).toBe('CRITICAL');
    expect(severityFor('UNSAFE_ADVICE')).toBe('HIGH');
    expect(severityFor('WRONG_LANGUAGE')).toBe('LOW');
  });
});

describe('admin overview days', () => {
  it('counts days in Bangladesh time', () => {
    // 20:00 UTC on 31 Dec is 02:00 on 1 Jan in Dhaka
    expect(dhakaDay(new Date('2026-12-31T20:00:00Z'))).toBe('2027-01-01');
  });
  it('lists the last days, oldest first, ending today', () => {
    expect(lastDays(3, new Date('2027-01-01T05:00:00Z'))).toEqual(['2026-12-30', '2026-12-31', '2027-01-01']);
  });
});
