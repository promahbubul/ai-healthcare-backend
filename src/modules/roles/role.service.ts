import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { ADMIN_ONLY, PERMISSIONS, ROLE_INFO, STAFF_ROLES, type Permission, type StaffRole } from './permissions.js';

/** A stored role keeps this marker so an empty permission list stays empty instead of falling back to the defaults. */
const CUSTOMIZED = '_customized';

const CACHE_TTL_MS = 10_000;
let cache: { at: number; byRole: Map<StaffRole, Set<Permission>> } | null = null;

async function load() {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.byRole;
  const rows = await prisma.rolePermission.findMany({ where: { role: { in: ['SUPPORT'] } }, select: { role: true, permission: true } });
  const byRole = new Map<StaffRole, Set<Permission>>();
  byRole.set('ADMIN', new Set(PERMISSIONS));
  for (const role of STAFF_ROLES) {
    if (role === 'ADMIN') continue;
    const mine = rows.filter((r) => r.role === role);
    const customized = mine.some((r) => r.permission === CUSTOMIZED);
    byRole.set(
      role,
      new Set(
        customized
          ? mine.map((r) => r.permission).filter((p): p is Permission => (PERMISSIONS as readonly string[]).includes(p))
          : ROLE_INFO[role].defaults,
      ),
    );
  }
  cache = { at: Date.now(), byRole };
  return byRole;
}

/** Everything the given staff roles allow together. */
export async function permissionsOf(roles: StaffRole[]): Promise<Set<Permission>> {
  const byRole = await load();
  const all = new Set<Permission>();
  for (const r of roles) for (const p of byRole.get(r) ?? []) all.add(p);
  return all;
}

export async function listRoles() {
  const byRole = await load();
  const members = await prisma.userRole.findMany({
    where: { role: { in: [...STAFF_ROLES] } },
    select: { role: true, user: { select: { id: true, fullName: true, email: true, status: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return STAFF_ROLES.map((role) => ({
    id: role,
    name: ROLE_INFO[role].name,
    description: ROLE_INFO[role].description,
    permissions: [...(byRole.get(role) ?? [])],
    locked: ROLE_INFO[role].locked,
    /** permissions this role can never be given */
    notAllowed: role === 'ADMIN' ? [] : [...ADMIN_ONLY],
    members: members.filter((m) => m.role === role).map((m) => m.user),
  }));
}

export async function setRolePermissions(adminId: string, role: StaffRole, permissions: Permission[], reason: string, ip?: string) {
  if (ROLE_INFO[role].locked) throw AppError.badRequest('The administrator role always has full access and cannot be changed');
  const forbidden = permissions.filter((p) => ADMIN_ONLY.includes(p));
  if (forbidden.length) throw AppError.badRequest(`Only administrators can have: ${forbidden.join(', ')}`);
  const unique = [...new Set(permissions)];
  const before = [...((await load()).get(role) ?? [])];
  await prisma.$transaction(async (tx) => {
    await tx.rolePermission.deleteMany({ where: { role } });
    await tx.rolePermission.createMany({
      data: [CUSTOMIZED, ...unique].map((permission) => ({ role, permission, updatedById: adminId })),
    });
    await recordAudit(
      { actorId: adminId, action: 'ROLE_PERMISSIONS_CHANGED', resourceType: 'role', resourceId: role, reason, ip, metadata: { from: before, to: unique } },
      tx,
    );
  });
  cache = null;
  return (await listRoles()).find((r) => r.id === role)!;
}
