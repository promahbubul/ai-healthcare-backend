import { Router, type Request, type Response } from 'express';
import { parse } from '../../common/validation/parse.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { getSettings, updateSettings, updateSettingsSchema } from './settings.service.js';

/** Admin: mounted at /api/v1/admin/settings. */
export const settingsAdminRouter = Router();

settingsAdminRouter.get('/', async (_req: Request, res: Response) => {
  res.json({ success: true, data: await getSettings() });
});

settingsAdminRouter.patch('/', async (req: Request, res: Response) => {
  const body = parse(updateSettingsSchema, req.body);
  res.json({ success: true, data: await updateSettings(requireAuth(req).userId, body, req.ip) });
});
