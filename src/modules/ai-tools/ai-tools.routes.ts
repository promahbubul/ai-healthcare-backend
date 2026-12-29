import { Router, type Request, type Response } from 'express';
import { parse } from '../../common/validation/parse.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { prisma } from '../../database/prisma.js';
import { AppError } from '../../common/errors/app-error.js';
import { matchDoctors } from '../doctors/doctor-match.service.js';
import { doctorMatchSchema, medicineCheckSchema, medicineExplainSchema, triageSchema } from './ai-tools.schema.js';
import { checkMedicines, explainMedicine } from './medicine.service.js';
import { runTriage } from './triage.service.js';

/**
 * Patient care tools. Mounted inside the /api/v1/ai router, which already
 * requires the PATIENT role and sets Cache-Control: no-store.
 */
export const aiToolsRouter = Router();

async function patientOf(userId: string) {
  const p = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true, preferredLanguage: true } });
  if (!p) throw AppError.forbidden('A patient profile is required', 'NOT_A_PATIENT');
  return p;
}

// 1. Which doctor, how soon.
aiToolsRouter.post('/triage', async (req: Request, res: Response) => {
  const body = parse(triageSchema, req.body);
  const userId = requireAuth(req).userId;
  const triage = await runTriage(userId, body);
  let doctors = null;
  if (body.includeDoctors && triage.kind === 'triage' && triage.specialties.length) {
    const patient = await patientOf(userId);
    doctors = await matchDoctors({
      specialtyIds: triage.specialties.map((s) => s.id),
      language: triage.language,
      urgent: triage.urgency === 'URGENT',
      limit: 3,
      viewerPatientId: patient.id,
    });
  }
  res.json({ success: true, data: { ...triage, suggestedDoctors: doctors } });
});

// 6. Find suitable doctors.
aiToolsRouter.post('/doctor-match', async (req: Request, res: Response) => {
  const body = parse(doctorMatchSchema, req.body);
  const userId = requireAuth(req).userId;
  const patient = await patientOf(userId);

  let triage = null;
  let specialtyIds = body.specialtyIds ?? [];
  if (body.symptoms) {
    triage = await runTriage(userId, { symptoms: body.symptoms });
    // An emergency is not a booking problem: show the guidance, no doctor list.
    if (triage.kind !== 'triage') {
      res.json({ success: true, data: { triage, doctors: [] } });
      return;
    }
    specialtyIds = triage.specialties.map((s) => s.id);
  }

  const doctors = await matchDoctors({
    specialtyIds,
    language: body.language ?? triage?.language ?? patient.preferredLanguage,
    maxFee: body.maxFee,
    city: body.city,
    urgent: triage?.urgency === 'URGENT',
    limit: body.limit,
    viewerPatientId: patient.id,
  });
  res.json({ success: true, data: { triage, doctors } });
});

// 2. Interactions, allergies, duplicates.
aiToolsRouter.post('/medicines/check', async (req: Request, res: Response) => {
  const body = parse(medicineCheckSchema, req.body);
  res.json({ success: true, data: await checkMedicines(requireAuth(req).userId, body) });
});

// 3. A medicine explained simply (Bangla by default).
aiToolsRouter.post('/medicines/explain', async (req: Request, res: Response) => {
  const body = parse(medicineExplainSchema, req.body);
  res.json({ success: true, data: await explainMedicine(requireAuth(req).userId, body) });
});
