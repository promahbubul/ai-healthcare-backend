import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { uuidParam } from '../../common/validation/common.schema.js';
import { parse } from '../../common/validation/parse.js';
import { authenticate } from '../../middlewares/authenticate.js';
import { getGeneric, searchMedicines } from './medicine.service.js';

const searchQuery = z.object({ q: z.string().trim().min(2).max(100) });

/** Medicine catalog, for any signed-in user. Mounted at /api/v1/medicines. */
export const medicineRouter = Router();

medicineRouter.use(authenticate);

medicineRouter.get('/search', async (req: Request, res: Response) => {
  const { q } = parse(searchQuery, req.query);
  res.json({ success: true, data: await searchMedicines(q) });
});

medicineRouter.get('/:id', async (req: Request, res: Response) => {
  const { id } = parse(uuidParam, req.params);
  res.json({ success: true, data: await getGeneric(id) });
});
