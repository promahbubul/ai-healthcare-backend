import { Router, type Request, type Response } from 'express';
import { parse } from '../../common/validation/parse.js';
import { requireAuth } from '../../middlewares/authenticate.js';
import { getSmsSettings, saveSmsSchema, saveSmsSettings, sendTestSms, testSmsSchema } from './sms.service.js';

/** Admin: mounted at /api/v1/admin/sms (needs settings.manage). */
export const smsAdminRouter = Router();

smsAdminRouter.get('/', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await getSmsSettings() });
});

smsAdminRouter.put('/', async (req: Request, res: Response) => {
  const body = parse(saveSmsSchema, req.body);
  res.json({ success: true, data: await saveSmsSettings(requireAuth(req).userId, body, req.ip) });
});

// Sends one message to the number given, with the saved settings, and shows the gateway's answer.
smsAdminRouter.post('/test', async (req: Request, res: Response) => {
  const { phone } = parse(testSmsSchema, req.body);
  res.json({ success: true, data: await sendTestSms(requireAuth(req).userId, phone, req.ip) });
});
