import { Router, type Request, type Response } from 'express';
import { uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import {
  addNoteSchema,
  bookAppointmentSchema,
  cancelSchema,
  completeSchema,
  holdSlotSchema,
  patientListQuery,
  rescheduleSchema,
} from './appointment.schema.js';
import { prescriptionBodySchema } from '../prescriptions/prescription.schema.js';
import * as prescriptionService from '../prescriptions/prescription.service.js';
import * as service from './appointment.service.js';
import { generateSummarySchema, startIntakeSchema, submitIntakeSchema, updateSummarySchema } from '../ai-tools/ai-tools.schema.js';
import * as intake from '../ai-tools/intake.service.js';
import * as visitSummary from '../ai-tools/visit-summary.service.js';
import { createReviewSchema } from '../reviews/review.schema.js';
import * as reviews from '../reviews/review.service.js';

export const appointmentRouter = Router();

appointmentRouter.use(authenticate);

// ── Patient: hold → book ──

appointmentRouter.post('/holds', authorize('PATIENT'), async (req: Request, res: Response) => {
  const body = parse(holdSlotSchema, req.body);
  res.status(201).json({ success: true, data: await service.holdSlot(requireAuth(req).userId, body.doctorId, body.startsAt) });
});

appointmentRouter.delete('/holds/:id', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  await service.releaseHold(requireAuth(req).userId, id);
  res.status(204).end();
});

appointmentRouter.post('/', authorize('PATIENT'), async (req: Request, res: Response) => {
  const body = parse(bookAppointmentSchema, req.body);
  res.status(201).json({ success: true, data: await service.book(requireAuth(req).userId, body, req.ip) });
});

appointmentRouter.get('/', authorize('PATIENT'), async (req: Request, res: Response) => {
  const query = parse(patientListQuery, req.query);
  res.json({ success: true, data: await service.listForPatient(requireAuth(req).userId, query) });
});

// ── Any participant (patient, doctor of the appointment, or admin) ──
// Access to a specific appointment is decided in the service, per record.

appointmentRouter.get('/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.getAppointment(requireAuth(req), id, req.ip) });
});

appointmentRouter.patch('/:id/reschedule', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(rescheduleSchema, req.body);
  res.json({ success: true, data: await service.reschedule(requireAuth(req), id, body, req.ip) });
});

appointmentRouter.post('/:id/cancel', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(cancelSchema, req.body ?? {});
  res.json({ success: true, data: await service.cancel(requireAuth(req), id, body.reason, req.ip) });
});

// Patient: pay again for an unpaid online booking (the first payment page was closed or failed).
appointmentRouter.post('/:id/payment', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.retryPayment(requireAuth(req), id) });
});

appointmentRouter.post('/:id/check-in', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.checkIn(requireAuth(req), id, req.ip) });
});

// ── Doctor workflow ──

appointmentRouter.post('/:id/confirm', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.confirm(requireAuth(req), id, req.ip) });
});

appointmentRouter.post('/:id/start', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.start(requireAuth(req), id, req.ip) });
});

appointmentRouter.post('/:id/complete', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(completeSchema, req.body ?? {});
  res.json({ success: true, data: await service.complete(requireAuth(req), id, body.followUp, req.ip) });
});

appointmentRouter.post('/:id/no-show', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.markNoShow(requireAuth(req), id, req.ip) });
});

appointmentRouter.post('/:id/prescriptions', authorize('DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(prescriptionBodySchema, req.body);
  res.status(201).json({ success: true, data: await prescriptionService.createForAppointment(requireAuth(req), id, body, req.ip) });
});

appointmentRouter.post('/:id/notes', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(addNoteSchema, req.body);
  res.status(201).json({ success: true, data: await service.addNote(requireAuth(req), id, body.note, req.ip) });
});

// ── AI care tools on an appointment ──
// Health content: never cached. Access per record is decided in the services.

const noStore = (_req: Request, res: Response, next: () => void) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};

// Pre-visit intake: the patient fills it in, the appointment's doctor reads it.
appointmentRouter.get('/:id/intake', noStore, async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await intake.getIntake(requireAuth(req), id) });
});

appointmentRouter.post('/:id/intake', noStore, authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(startIntakeSchema, req.body);
  res.status(201).json({ success: true, data: await intake.startIntake(requireAuth(req), id, body) });
});

appointmentRouter.post('/:id/intake/answers', noStore, authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(submitIntakeSchema, req.body);
  res.json({ success: true, data: await intake.submitIntake(requireAuth(req), id, body, req.ip) });
});

// After-visit summary: the doctor generates, edits and publishes; the patient reads it once published.
appointmentRouter.get('/:id/visit-summary', noStore, async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await visitSummary.getSummary(requireAuth(req), id) });
});

appointmentRouter.post('/:id/visit-summary/generate', noStore, authorize('DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(generateSummarySchema, req.body ?? {});
  res.json({ success: true, data: await visitSummary.generateSummary(requireAuth(req), id, body, req.ip) });
});

appointmentRouter.patch('/:id/visit-summary', noStore, authorize('DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateSummarySchema, req.body);
  res.json({ success: true, data: await visitSummary.updateSummary(requireAuth(req), id, body, req.ip) });
});

appointmentRouter.post('/:id/visit-summary/publish', noStore, authorize('DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await visitSummary.publishSummary(requireAuth(req), id, req.ip) });
});

// Review of the doctor, after a completed visit.
appointmentRouter.get('/:id/review', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await reviews.getOwnReview(requireAuth(req), id) });
});

appointmentRouter.post('/:id/review', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(createReviewSchema, req.body);
  res.status(201).json({ success: true, data: await reviews.createReview(requireAuth(req), id, body, req.ip) });
});
