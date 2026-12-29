import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { parse } from '../../common/validation/parse.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { listTemplates, resetTemplate, saveTemplate } from './template.service.js';

const keyParam = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/) });
const reason = z.string().trim().min(3).max(500);
const saveSchema = z
  .object({
    titleEn: z.string().trim().min(2).max(150),
    bodyEn: z.string().trim().min(2).max(500),
    titleBn: z.string().trim().min(2).max(150).nullable().optional(),
    bodyBn: z.string().trim().min(2).max(500).nullable().optional(),
    active: z.boolean(),
    reason,
  })
  .strict();

/** Admin: mounted at /api/v1/admin/notification-templates. */
export const templateAdminRouter = Router();

templateAdminRouter.get('/', async (_req: Request, res: Response) => {
  res.json({ success: true, data: await listTemplates() });
});

templateAdminRouter.put('/:key', async (req: Request, res: Response) => {
  const { key } = parse(keyParam, req.params);
  const body = parse(saveSchema, req.body);
  res.json({ success: true, data: await saveTemplate(requireAuth(req).userId, key, body, req.ip) });
});

templateAdminRouter.post('/:key/reset', async (req: Request, res: Response) => {
  const { key } = parse(keyParam, req.params);
  const body = parse(z.object({ reason }).strict(), req.body ?? {});
  res.json({ success: true, data: await resetTemplate(requireAuth(req).userId, key, body.reason, req.ip) });
});
