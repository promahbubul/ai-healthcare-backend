import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { paginationQuery, uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import {
  listRecordsQuery,
  shareSchema,
  sharedWithMeQuery,
  startUploadSchema,
  updateRecordSchema,
} from './medical-record.schema.js';
import * as service from './medical-record.service.js';
import { explainReport, getExplanation } from '../ai-tools/report-explain.service.js';

const explainSchema = z
  .object({
    /** Defaults to the patient's preferred language. */
    language: z.enum(['EN', 'BN']).optional(),
    /** Read the file again even if an explanation is kept. */
    refresh: z.boolean().optional(),
  })
  .strict();

export const medicalRecordRouter = Router();

medicalRecordRouter.use(authenticate);

// Medical file URLs must never be cached by browsers or proxies.
medicalRecordRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});

medicalRecordRouter.post('/upload-signature', authorize('PATIENT'), async (req: Request, res: Response) => {
  const body = parse(startUploadSchema, req.body);
  res.status(201).json({ success: true, data: await service.startUpload(requireAuth(req).userId, body, req.ip) });
});

// Consent management: who can see the patient's records, across all records (before the /:id routes).
medicalRecordRouter.get('/shares', authorize('PATIENT'), async (req: Request, res: Response) => {
  res.json({ success: true, data: await service.listMyShares(requireAuth(req)) });
});

medicalRecordRouter.post('/shares/revoke', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { doctorId } = parse(z.object({ doctorId: z.uuid() }).strict(), req.body);
  res.json({ success: true, data: await service.revokeDoctorShares(requireAuth(req), doctorId, req.ip) });
});

medicalRecordRouter.get('/', authorize('PATIENT'), async (req: Request, res: Response) => {
  const query = parse(listRecordsQuery, req.query);
  res.json({ success: true, data: await service.listMine(requireAuth(req).userId, query) });
});

medicalRecordRouter.get('/shared-with-me', authorize('DOCTOR'), async (req: Request, res: Response) => {
  const query = parse(sharedWithMeQuery, req.query);
  res.json({ success: true, data: await service.listSharedWithMe(requireAuth(req), query) });
});

medicalRecordRouter.post('/:id/complete-upload', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.completeUpload(requireAuth(req).userId, id, req.ip) });
});

medicalRecordRouter.get('/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.getRecord(requireAuth(req), id, req.ip) });
});

medicalRecordRouter.get('/:id/download-url', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.createDownloadUrl(requireAuth(req), id, req.ip) });
});

medicalRecordRouter.patch('/:id', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(updateRecordSchema, req.body);
  res.json({ success: true, data: await service.updateRecord(requireAuth(req), id, body, req.ip) });
});

medicalRecordRouter.delete('/:id', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  await service.deleteRecord(requireAuth(req), id, req.ip);
  res.status(204).end();
});

medicalRecordRouter.post('/:id/share', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(shareSchema, req.body);
  res.status(201).json({
    success: true,
    data: await service.share(requireAuth(req), id, body.doctorId, body.expiresInDays, req.ip),
  });
});

medicalRecordRouter.get('/:id/shares', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.listShares(requireAuth(req), id) });
});

medicalRecordRouter.delete('/:id/share/:shareId', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id, shareId } = parse(z.object({ id: z.uuid(), shareId: z.uuid() }), req.params);
  await service.revokeShare(requireAuth(req), id, shareId, req.ip);
  res.status(204).end();
});

// A lab report explained in plain words by AI (patient's own records; needs AI consent).
medicalRecordRouter.get('/:id/explanation', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await getExplanation(requireAuth(req), id) });
});

medicalRecordRouter.post('/:id/explain', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(explainSchema, req.body ?? {});
  res.json({ success: true, data: await explainReport(requireAuth(req), id, body, req.ip) });
});

medicalRecordRouter.get('/:id/access-log', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const pagination = parse(paginationQuery, req.query);
  res.json({ success: true, data: await service.accessLog(requireAuth(req), id, pagination) });
});
