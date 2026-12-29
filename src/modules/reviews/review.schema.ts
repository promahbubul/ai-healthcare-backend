import { z } from 'zod';
import { paginationQuery } from '../../common/validation/common.schema.js';

export const createReviewSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().max(1000).optional(),
  })
  .strict();

export const moderationQuery = paginationQuery.extend({
  status: z.enum(['PENDING_MODERATION', 'PUBLISHED', 'HIDDEN', 'REMOVED']).optional(),
  minRisk: z.coerce.number().int().min(0).max(100).optional(),
  doctorId: z.uuid().optional(),
});

export const moderateSchema = z
  .object({
    action: z.enum(['PUBLISH', 'HIDE', 'REMOVE']),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((v) => v.action === 'PUBLISH' || (v.notes && v.notes.length >= 3), {
    message: 'Notes are required when hiding or removing a review',
    path: ['notes'],
  });
