/**
 * Staff permissions in the admin dashboard. ADMIN always has every permission;
 * SUPPORT starts with support.handle and an admin can give it more. A path that
 * is not listed here is for ADMIN only.
 */
export const PERMISSIONS = [
  'users.view',
  'users.suspend',
  'doctors.verify',
  'reviews.moderate',
  'appointments.view',
  'support.handle',
  'clinics.manage',
  'ai.sources.manage',
  'ai.incidents.manage',
  'notifications.manage',
  'roles.manage',
  'settings.manage',
  'audit.view',
  'payments.manage',
  'privacy.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** Never given to a role other than ADMIN: whoever holds it could give themselves everything. */
export const ADMIN_ONLY: readonly Permission[] = ['roles.manage'];

export const STAFF_ROLES = ['ADMIN', 'SUPPORT'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const ROLE_INFO: Record<StaffRole, { name: string; description: string; defaults: Permission[]; locked: boolean }> = {
  ADMIN: { name: 'Administrator', description: 'Full access to the dashboard. Cannot be changed.', defaults: [...PERMISSIONS], locked: true },
  SUPPORT: { name: 'Support staff', description: 'Answers help requests; an admin can give more access.', defaults: ['support.handle'], locked: false },
};

type Rule = { prefix: string; permission: Permission | null; method?: string };

/**
 * Which permission an admin API path needs (path relative to /api/v1/admin).
 * Longest prefix wins; `null` means any staff member. Methods narrow a rule.
 */
const RULES: Rule[] = [
  // platform-wide counts: not for support staff unless they may see appointments
  { prefix: '/overview', permission: 'appointments.view' },
  { prefix: '/users', permission: 'users.view', method: 'GET' },
  { prefix: '/users', permission: 'users.suspend', method: 'PATCH' },
  { prefix: '/users', permission: 'roles.manage', method: 'PUT' },
  { prefix: '/appointments', permission: 'appointments.view' },
  { prefix: '/reports', permission: 'appointments.view' },
  { prefix: '/doctors', permission: 'doctors.verify' },
  { prefix: '/reviews', permission: 'reviews.moderate' },
  { prefix: '/audit-logs', permission: 'audit.view' },
  { prefix: '/support', permission: 'support.handle' },
  { prefix: '/clinics', permission: 'clinics.manage' },
  { prefix: '/specialties', permission: 'clinics.manage' },
  { prefix: '/ai/incidents', permission: 'ai.incidents.manage' },
  { prefix: '/ai/review-queue', permission: 'ai.incidents.manage' },
  { prefix: '/ai/messages', permission: 'ai.incidents.manage' },
  { prefix: '/ai', permission: 'ai.sources.manage' },
  { prefix: '/notification-templates', permission: 'notifications.manage' },
  { prefix: '/roles', permission: 'roles.manage' },
  { prefix: '/roles/me', permission: null },
  { prefix: '/settings', permission: 'settings.manage' },
  { prefix: '/sms', permission: 'settings.manage' },
  { prefix: '/feature-flags', permission: 'settings.manage' },
  { prefix: '/payments', permission: 'payments.manage' },
  { prefix: '/deletion-requests', permission: 'privacy.manage' },
];

const matches = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** The permission a request needs; undefined when the path is ADMIN only, null when any staff may. */
export function permissionFor(method: string, path: string): Permission | null | undefined {
  const candidates = RULES.filter((r) => matches(path, r.prefix) && (!r.method || r.method === method.toUpperCase()));
  if (!candidates.length) return undefined;
  candidates.sort((a, b) => b.prefix.length - a.prefix.length || Number(!!b.method) - Number(!!a.method));
  return candidates[0]!.permission;
}
