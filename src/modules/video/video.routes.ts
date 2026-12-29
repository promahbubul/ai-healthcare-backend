import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate, requireAuth } from '../../middlewares/authenticate.js';
import { authorize } from '../../middlewares/authorize.js';
import * as service from './video.service.js';

/** A Google account email. */
export const videoEmail = z.string().trim().toLowerCase().max(254).pipe(z.email());

const doctorJoinSchema = z.object({ email: videoEmail.optional() }).strict();
const patientEmailSchema = z.object({ email: videoEmail }).strict();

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

videoRouter.post('/:id/video/join', authorize('PATIENT', 'DOCTOR'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const { email } = parse(doctorJoinSchema, req.body ?? {});
  const data = await service.join(requireAuth(req), id, email, req.ip);
  res.json({ success: true, data });
});

videoRouter.put('/:id/video/email', authorize('PATIENT'), async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  const body = parse(patientEmailSchema, req.body);
  res.json({ success: true, data: await service.setPatientEmail(requireAuth(req), id, body.email, req.ip) });
});
