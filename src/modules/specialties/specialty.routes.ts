import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { prisma } from '../../database/prisma.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';

const createSpecialtySchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    nameBn: z.string().trim().max(100).optional(),
    description: z.string().trim().max(1000).optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

const updateSpecialtySchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    nameBn: z.string().trim().max(100).nullable(),
    description: z.string().trim().max(1000).nullable(),
    /** false hides it from patients and new doctor applications; doctors who have it keep it */
    isActive: z.boolean(),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

export const specialtyRouter = Router();

/** Public: the specialties patients can choose from. */
specialtyRouter.get('/', async (_req: Request, res: Response) => {
  const items = await prisma.specialty.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
  res.json({ success: true, data: items });
});

/** Admin: every specialty, hidden ones too, with how many doctors use each. Mounted at /admin/specialties. */
export const specialtyAdminRouter = Router();

specialtyAdminRouter.get('/', async (_req: Request, res: Response) => {
  const rows = await prisma.specialty.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { doctors: true } } } });
  res.json({ success: true, data: rows.map(({ _count, ...s }) => ({ ...s, doctorCount: _count.doctors })) });
});

async function createSpecialty(req: Request, res: Response) {
  const body = parse(createSpecialtySchema, req.body);
  const specialty = await prisma.specialty.create({
    data: { name: body.name, nameBn: body.nameBn ?? null, description: body.description ?? null, isActive: body.isActive ?? true },
  });
  await recordAudit({
    actorId: requireAuth(req).userId,
    action: 'SPECIALTY_CREATED',
    resourceType: 'specialty',
    resourceId: specialty.id,
    ip: req.ip,
  });
  res.status(201).json({ success: true, data: specialty });
}

async function updateSpecialty(req: Request, res: Response) {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateSpecialtySchema, req.body);
  const exists = await prisma.specialty.findUnique({ where: { id }, select: { id: true } });
  if (!exists) throw AppError.notFound('Specialty');
  const specialty = await prisma.specialty.update({ where: { id }, data: body });
  await recordAudit({
    actorId: requireAuth(req).userId,
    action: 'SPECIALTY_UPDATED',
    resourceType: 'specialty',
    resourceId: id,
    ip: req.ip,
    metadata: { fields: Object.keys(body) },
  });
  res.json({ success: true, data: specialty });
}

/** Only an unused specialty can be deleted, so no doctor silently loses one. */
async function deleteSpecialty(req: Request, res: Response) {
  const { id } = parse(uuidParam, req.params);
  const specialty = await prisma.specialty.findUnique({ where: { id }, select: { name: true, _count: { select: { doctors: true } } } });
  if (!specialty) throw AppError.notFound('Specialty');
  if (specialty._count.doctors > 0) {
    throw AppError.conflict(
      `${specialty._count.doctors} doctor(s) use this specialty. Move them to another specialty first`,
      'SPECIALTY_IN_USE',
    );
  }
  await prisma.specialty.delete({ where: { id } });
  await recordAudit({
    actorId: requireAuth(req).userId,
    action: 'SPECIALTY_DELETED',
    resourceType: 'specialty',
    resourceId: id,
    ip: req.ip,
    metadata: { name: specialty.name },
  });
  res.status(204).end();
}

// Writes: under /admin/specialties (the admin router checks the role), and the older /specialties paths.
specialtyAdminRouter.post('/', createSpecialty);
specialtyAdminRouter.patch('/:id', updateSpecialty);
specialtyAdminRouter.delete('/:id', deleteSpecialty);
specialtyRouter.post('/', authenticate, authorize('ADMIN'), createSpecialty);
specialtyRouter.patch('/:id', authenticate, authorize('ADMIN'), updateSpecialty);
specialtyRouter.delete('/:id', authenticate, authorize('ADMIN'), deleteSpecialty);
