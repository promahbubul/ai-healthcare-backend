import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { parse } from '../../common/validation/parse.js';
import { actsAs } from '../../middlewares/authorize.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { PERMISSIONS, STAFF_ROLES, permissionFor, type StaffRole } from './permissions.js';
import { listRoles, permissionsOf, setRolePermissions } from './role.service.js';

/** The staff roles this session may act with (MFA rules applied). */
export function staffRolesOf(req: Request): StaffRole[] {
  const auth = requireAuth(req);
  return STAFF_ROLES.filter((r) => actsAs(auth, r));
}

/**
 * Gate for /api/v1/admin: a staff role, then the permission the path needs.
 * ADMIN passes everywhere; paths with no rule are ADMIN only.
 */
export async function adminGate(req: Request, _res: Response, next: NextFunction) {
  const auth = requireAuth(req);
  const roles = staffRolesOf(req);
  if (!roles.length) {
    const staff = auth.roles.some((r) => (STAFF_ROLES as readonly string[]).includes(r));
    if (staff) {
      throw AppError.forbidden(
        'Two-factor sign-in is required for this area. Set it up at /api/v1/auth/mfa/setup, or sign in again with your code',
        'MFA_REQUIRED',
      );
    }
    throw AppError.forbidden();
  }
  if (roles.includes('ADMIN')) return next();
  const needed = permissionFor(req.method, req.path);
  if (needed === null) return next();
  if (needed === undefined || !(await permissionsOf(roles)).has(needed)) {
    throw AppError.forbidden('Your role does not have access to this part of the dashboard', 'PERMISSION_REQUIRED');
  }
  next();
}

const roleParam = z.object({ id: z.enum(['ADMIN', 'SUPPORT']) });
const setSchema = z
  .object({
    permissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

/** Mounted at /api/v1/admin/roles. */
export const roleAdminRouter = Router();

roleAdminRouter.get('/', async (_req: Request, res: Response) => {
  res.json({ success: true, data: await listRoles() });
});

roleAdminRouter.patch('/:id', async (req: Request, res: Response) => {
  const { id } = parse(roleParam, req.params);
  const body = parse(setSchema, req.body);
  res.json({ success: true, data: await setRolePermissions(requireAuth(req).userId, id, body.permissions, body.reason, req.ip) });
});

/** Who is asking: their staff roles and what they may do, so the dashboard shows only what works. */
roleAdminRouter.get('/me', async (req: Request, res: Response) => {
  const roles = staffRolesOf(req);
  res.json({ success: true, data: { roles, permissions: [...(await permissionsOf(roles))] } });
});
