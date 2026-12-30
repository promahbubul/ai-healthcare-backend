import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { emailSchema, paginationQuery, passwordSchema, phoneSchema, uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { actsAs } from '../../middlewares/authorize.js';
import { adminGate, roleAdminRouter } from '../roles/role.routes.js';
import { aiAdminRouter } from '../ai/ai.routes.js';
import { clinicAdminRouter } from '../clinics/clinic.routes.js';
import { listAuditLogs, recordAudit } from '../audit-logs/audit-log.service.js';
import { featureFlagAdminRouter } from '../feature-flags/feature-flag.routes.js';
import { deletionAdminRouter } from '../privacy/privacy.routes.js';
import { SERIES_METRICS, summary, timeSeries, toCsv } from '../reports/report.service.js';
import { supportStaffRouter } from '../support/support.routes.js';
import { paymentAdminRouter } from '../payments/payment.routes.js';
import { specialtyAdminRouter } from '../specialties/specialty.routes.js';
import { templateAdminRouter } from '../notification-templates/template.routes.js';
import { settingsAdminRouter } from '../settings/settings.routes.js';
import { smsAdminRouter } from '../sms/sms.routes.js';
import { isValidTimeZone } from '../../common/utils/time.js';
import * as service from './admin.service.js';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../common/errors/app-error.js';
import { checkCredential, credentialDownloadUrl } from '../doctors/credential.service.js';
import { credentialUploadSchema } from '../doctors/doctor.schema.js';
import { completeDocumentUpload, documentDownloadUrl, parseDocumentKind, startDocumentUpload } from '../doctors/verification-documents.service.js';
import { moderateSchema, moderationQuery } from '../reviews/review.schema.js';
import { listForModeration, moderateReview } from '../reviews/review.service.js';

const listUsersQuery = paginationQuery.extend({
  status: z.enum(['PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional(),
  role: z.enum(['PATIENT', 'DOCTOR', 'ADMIN', 'SUPPORT']).optional(),
  q: z.string().trim().min(1).max(100).optional(),
});

const setStatusSchema = z
  .object({
    status: z.enum(['ACTIVE', 'SUSPENDED', 'DEACTIVATED']),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

const createDoctorSchema = z
  .object({
    fullName: z.string().trim().min(2).max(150),
    phone: phoneSchema,
    email: emailSchema.optional(),
    /** Given to the doctor in person; they must change it on first login. */
    temporaryPassword: passwordSchema,
    registrationNumber: z.string().trim().min(3).max(100),
    isSpecialist: z.boolean().default(false),
    specialistDegree: z.string().trim().min(2).max(150).optional(),
    specialtyIds: z.array(z.uuid()).min(1).max(5),
    experienceYears: z.number().int().min(0).max(70),
    consultationFee: z.number().nonnegative().max(1_000_000),
    languages: z.array(z.string().trim().min(2).max(20)).min(1).max(10),
    bio: z.string().trim().max(3000).optional(),
  })
  .strict()
  .refine((d) => !d.isSpecialist || !!d.specialistDegree, { message: 'Name the specialist degree', path: ['specialistDegree'] });

const reviewDoctorSchema = z
  .object({
    decision: z.enum(['APPROVE', 'REJECT']),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict()
  .refine((d) => d.decision === 'APPROVE' || (d.notes && d.notes.length >= 3), {
    message: 'Notes are required when rejecting',
    path: ['notes'],
  });

const verificationsQuery = paginationQuery.extend({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
});

const auditQuery = paginationQuery.extend({
  actorId: z.uuid().optional(),
  action: z.string().trim().max(100).optional(),
  resourceType: z.string().trim().max(50).optional(),
});

const rolesSchema = z
  .object({
    add: z.array(z.enum(['ADMIN', 'SUPPORT'])).max(2).default([]),
    remove: z.array(z.enum(['ADMIN', 'SUPPORT'])).max(2).default([]),
    reason: z.string().trim().min(3).max(500),
  })
  .strict()
  .refine((v) => v.add.length + v.remove.length > 0, 'Nothing to change');

const appointmentsQuery = paginationQuery.extend({
  status: z.enum(['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW']).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  doctorId: z.uuid().optional(),
  patientId: z.uuid().optional(),
  clinicId: z.uuid().optional(),
});

const periodQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  timezone: z.string().default('Asia/Dhaka').refine(isValidTimeZone, 'Unknown time zone'),
});
const seriesQuery = periodQuery.extend({
  metric: z.enum(SERIES_METRICS),
  format: z.enum(['json', 'csv']).default('json'),
});

export const adminRouter = Router();

// Staff only (ADMIN or SUPPORT, with two-factor sign-in when required), then the permission
// each part needs: ADMIN has all of them, SUPPORT what an admin gave it (Admin → Roles).
adminRouter.use(authenticate, adminGate);
adminRouter.use('/support', supportStaffRouter);
adminRouter.use('/roles', roleAdminRouter);
adminRouter.use('/ai', aiAdminRouter);
adminRouter.use('/clinics', clinicAdminRouter);
adminRouter.use('/feature-flags', featureFlagAdminRouter);
adminRouter.use('/deletion-requests', deletionAdminRouter);
adminRouter.use('/payments', paymentAdminRouter);
adminRouter.use('/specialties', specialtyAdminRouter);
adminRouter.use('/notification-templates', templateAdminRouter);
adminRouter.use('/settings', settingsAdminRouter);
adminRouter.use('/sms', smsAdminRouter);

adminRouter.get('/overview', async (_req: Request, res: Response) => {
  res.json({ success: true, data: await service.overview() });
});

adminRouter.get('/users', async (req: Request, res: Response) => {
  const { page, pageSize, ...filters } = parse(listUsersQuery, req.query);
  res.json({ success: true, data: await service.listUsers(filters, { page, pageSize }) });
});

adminRouter.get('/users/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const data = await service.getUserDetail(id);
  // Not prefixed ADMIN_ so it stays out of the user's "recent admin actions".
  await recordAudit({ actorId: requireAuth(req).userId, action: 'USER_DETAIL_VIEWED', resourceType: 'user', resourceId: id, ip: req.ip });
  res.json({ success: true, data });
});

adminRouter.put('/users/:id/roles', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(rolesSchema, req.body);
  res.json({ success: true, data: await service.setStaffRoles(requireAuth(req).userId, id, body, req.ip) });
});

adminRouter.get('/appointments', async (req: Request, res: Response) => {
  const { page, pageSize, ...filters } = parse(appointmentsQuery, req.query);
  res.json({ success: true, data: await service.listAppointments(filters, { page, pageSize }) });
});

adminRouter.get('/appointments/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const data = await service.getAppointment(id);
  await recordAudit({ actorId: requireAuth(req).userId, action: 'APPOINTMENT_DETAIL_VIEWED', resourceType: 'appointment', resourceId: id, ip: req.ip });
  res.json({ success: true, data });
});

adminRouter.get('/reports/summary', async (req: Request, res: Response) => {
  res.json({ success: true, data: await summary(parse(periodQuery, req.query)) });
});

adminRouter.get('/reports/timeseries', async (req: Request, res: Response) => {
  const { metric, format, ...period } = parse(seriesQuery, req.query);
  const data = await timeSeries(metric, period);
  if (format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${metric}_${period.from}_${period.to}.csv"`);
    res.send(toCsv(data));
    return;
  }
  res.json({ success: true, data });
});

adminRouter.patch('/users/:id/status', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(setStatusSchema, req.body);
  // only an administrator may suspend another staff member
  if (!actsAs(requireAuth(req), 'ADMIN')) {
    const staff = await prisma.userRole.count({ where: { userId: id, role: { in: ['ADMIN', 'SUPPORT'] } } });
    if (staff) throw AppError.forbidden('Only an administrator can change a staff account', 'PERMISSION_REQUIRED');
  }
  await service.setUserStatus(requireAuth(req).userId, id, body.status, body.reason, req.ip);
  res.json({ success: true, message: 'User status updated' });
});

// A doctor who came in person: account with a temporary password, application pending review.
adminRouter.post('/doctors', async (req: Request, res: Response) => {
  const body = parse(createDoctorSchema, req.body);
  res.status(201).json({ success: true, data: await service.createDoctor(requireAuth(req).userId, body, req.ip) });
});

adminRouter.get('/doctors/pending', async (req: Request, res: Response) => {
  const pagination = parse(paginationQuery, req.query);
  res.json({ success: true, data: await service.listPendingDoctors(pagination) });
});

// Applications by status (PENDING, APPROVED, REJECTED; all when omitted), with papers and decisions.
adminRouter.get('/doctors/verifications', async (req: Request, res: Response) => {
  const { page, pageSize, status } = parse(verificationsQuery, req.query);
  res.json({ success: true, data: await service.listVerifications(status, { page, pageSize }) });
});

adminRouter.post('/doctors/:id/verify', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(reviewDoctorSchema, req.body);
  res.json({
    success: true,
    data: await service.reviewDoctor(requireAuth(req).userId, id, body.decision, body.notes, req.ip),
  });
});

// AI reading of the doctor's certificate, compared with the application. Advisory only.
adminRouter.post('/doctors/:id/credential-check', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await checkCredential(requireAuth(req).userId, id, req.ip) });
});

adminRouter.get('/doctors/:id/credential-document', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await credentialDownloadUrl(requireAuth(req).userId, id, req.ip) });
});

// The application's papers, uploaded by an admin for a doctor added in person, and opened for review.
// :kind is bmdc-certificate, nid-front, nid-back or specialist-degree.
adminRouter.post('/doctors/:id/documents/:kind', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, { id: req.params.id });
  const kind = parseDocumentKind(String(req.params.kind));
  const body = parse(credentialUploadSchema, req.body);
  res.status(201).json({ success: true, data: await startDocumentUpload(requireAuth(req).userId, id, kind, body, req.ip) });
});

adminRouter.post('/doctors/:id/documents/:kind/complete', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, { id: req.params.id });
  const kind = parseDocumentKind(String(req.params.kind));
  res.json({ success: true, data: await completeDocumentUpload(requireAuth(req).userId, id, kind, req.ip) });
});

adminRouter.get('/doctors/:id/documents/:kind', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, { id: req.params.id });
  const kind = parseDocumentKind(String(req.params.kind));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await documentDownloadUrl(requireAuth(req).userId, id, kind, req.ip) });
});

// Reviews held by the screening (or any status), riskiest first.
adminRouter.get('/reviews', async (req: Request, res: Response) => {
  const { page, pageSize, ...filters } = parse(moderationQuery, req.query);
  res.json({ success: true, data: await listForModeration(filters, { page, pageSize }) });
});

adminRouter.post('/reviews/:id/moderate', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(moderateSchema, req.body);
  res.json({ success: true, data: await moderateReview(requireAuth(req).userId, id, body.action, body.notes, req.ip) });
});

adminRouter.get('/audit-logs', async (req: Request, res: Response) => {
  const { page, pageSize, ...filters } = parse(auditQuery, req.query);
  res.json({ success: true, data: await listAuditLogs(filters, { page, pageSize }) });
});
