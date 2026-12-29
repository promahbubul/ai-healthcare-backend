import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import * as service from './video.service.js';

/** A Google account email. */
export const videoEmail = z.string().trim().toLowerCase().max(254).pipe(z.email());

const patientEmailSchema = z.object({ email: videoEmail }).strict();
/** Checked further by parseMeetLink. */
const linkSchema = z.object({ joinUrl: z.string().trim().min(12).max(300) }).strict();

/** Mounted at /appointments: /appointments/:id/video… */
export const videoRouter = Router();

videoRouter.use(
  '/:id/video',
  (_req, res, next) => {
    // Join links are personal.
    res.setHeader('Cache-Control', 'no-store');
    next();
  },
  authenticate,
);

videoRouter.get('/:id/video', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.getVideo(requireAuth(req), id) });
});

videoRouter.put('/:id/video/link', authorize('DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(linkSchema, req.body);
  res.json({ success: true, data: await service.setLink(requireAuth(req), id, body.joinUrl, req.ip) });
});

videoRouter.post('/:id/video/join', authorize('PATIENT', 'DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await service.join(requireAuth(req), id, req.ip) });
});

videoRouter.put('/:id/video/email', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(patientEmailSchema, req.body);
  res.json({ success: true, data: await service.setPatientEmail(requireAuth(req), id, body.email, req.ip) });
});
