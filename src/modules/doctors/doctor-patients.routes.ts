import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { paginationQuery } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import { getPatientChart, listMyPatients } from './doctor-patients.service.js';

const listQuery = paginationQuery.extend({ q: z.string().trim().min(1).max(100).optional() });
const patientParam = z.object({ patientId: z.uuid() });

/** The doctor's patients, mounted at /api/v1/doctors/me/patients. */
export const doctorPatientsRouter = Router();

doctorPatientsRouter.use(authenticate, authorize('DOCTOR'), (_req, res, next) => {
  // Patient charts are health data: never cache them.
  res.setHeader('Cache-Control', 'no-store');
  next();
});

doctorPatientsRouter.get('/', async (req: Request, res: Response) => {
  const query = parse(listQuery, req.query);
  res.json({ success: true, data: await listMyPatients(requireAuth(req).userId, query) });
});

doctorPatientsRouter.get('/:patientId', async (req: Request, res: Response) => {
  const { patientId } = parse(patientParam, req.params);
  res.json({ success: true, data: await getPatientChart(requireAuth(req).userId, patientId, req.ip) });
});
