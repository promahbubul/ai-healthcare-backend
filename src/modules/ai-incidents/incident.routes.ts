import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { paginationQuery, uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { INCIDENT_FEATURES, listIncidents, logIncident, reportMessage, updateIncident } from './incident.service.js';

const TYPES = ['UNSAFE_ADVICE', 'MISSED_EMERGENCY', 'FABRICATED_CITATION', 'PRIVACY', 'WRONG_LANGUAGE', 'OTHER'] as const;
const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;

export const reportSchema = z
  .object({
    type: z.enum(TYPES),
    /** what was wrong, in the patient's words */
    details: z.string().trim().max(1000).optional(),
  })
  .strict();

const listQuery = paginationQuery.extend({
  status: z.enum(['NEW', 'INVESTIGATING', 'RESOLVED']).optional(),
  severity: z.enum(SEVERITIES).optional(),
});

const logSchema = z
  .object({
    feature: z.enum(INCIDENT_FEATURES),
    type: z.enum(TYPES),
    severity: z.enum(SEVERITIES),
    source: z.enum(['SAFETY_FILTER', 'DOCTOR_REPORT', 'RED_TEAM']),
    /** de-identified: no names, phone numbers or record ids */
    excerpt: z
      .array(z.object({ role: z.enum(['user', 'assistant']), text: z.string().trim().min(1).max(2000) }).strict())
      .min(1)
      .max(10),
    details: z.string().trim().max(2000).optional(),
    modelVersion: z.string().trim().max(100).optional(),
    promptVersion: z.string().trim().max(50).optional(),
  })
  .strict();

const updateSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('INVESTIGATING'), severity: z.enum(SEVERITIES).optional() }).strict(),
  z
    .object({
      status: z.literal('RESOLVED'),
      rootCause: z.string().trim().min(3).max(2000),
      action: z.string().trim().min(3).max(2000),
      severity: z.enum(SEVERITIES).optional(),
    })
    .strict(),
]);

/** Patient: report an assistant answer. Mounted inside /api/v1/ai (patients only). */
export async function reportHandler(req: Request, res: Response) {
  const { id } = parse(uuidParam, req.params);
  const body = parse(reportSchema, req.body);
  res.status(201).json({ success: true, data: await reportMessage(requireAuth(req).userId, id, body) });
}

/** Admin: mounted at /api/v1/admin/ai/incidents. */
export const incidentAdminRouter = Router();

incidentAdminRouter.get('/', async (req: Request, res: Response) => {
  const { page, pageSize, ...filters } = parse(listQuery, req.query);
  res.json({ success: true, data: await listIncidents(filters, { page, pageSize }) });
});

incidentAdminRouter.post('/', async (req: Request, res: Response) => {
  const body = parse(logSchema, req.body);
  res.status(201).json({ success: true, data: await logIncident(requireAuth(req).userId, body, req.ip) });
});

incidentAdminRouter.patch('/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateSchema, req.body);
  res.json({ success: true, data: await updateIncident(requireAuth(req).userId, id, body, req.ip) });
});
