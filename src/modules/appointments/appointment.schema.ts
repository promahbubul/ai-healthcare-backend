import { z } from 'zod';
import { paginationQuery } from '../../common/validation/common.schema.js';

const instant = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

export const holdSlotSchema = z
  .object({
    doctorId: z.uuid(),
    startsAt: instant,
  })
  .strict();

/**
 * Book a slot held earlier (slotId) or book a time directly (doctorId + startsAt).
 * Online visits are booked by day instead (doctorId + date): the patient gets the
 * day's next serial and waits for the doctor to call them.
 */
export const bookAppointmentSchema = z
  .object({
    slotId: z.uuid().optional(),
    doctorId: z.uuid().optional(),
    startsAt: instant.optional(),
    /** ONLINE only: local date in the doctor's time zone. */
    date: z.iso.date().optional(),
    type: z.enum(['IN_PERSON', 'ONLINE']),
    /**
     * Where an in-person visit happens: one of the doctor's active clinics.
     * Optional when the doctor works at one clinic (it is used) or at none.
     */
    clinicId: z.uuid().optional(),
    reason: z.string().trim().max(1000).optional(),
    /** ONLINE only, and required there: the Google account invited to the Meet. */
    videoEmail: z.string().trim().toLowerCase().max(254).pipe(z.email()).optional(),
  })
  .strict()
  .refine((d) => d.type === 'IN_PERSON' || !!d.videoEmail, {
    message: 'Give the Google account email you will join the video call with',
    path: ['videoEmail'],
  })
  .refine((d) => d.type === 'ONLINE' || !d.videoEmail, {
    message: 'An email for the video call is only for online visits',
    path: ['videoEmail'],
  })
  .refine((d) => d.slotId || (d.doctorId && (d.startsAt || d.date)), {
    message: 'Provide slotId, or doctorId and startsAt (or date for an online visit)',
    path: ['slotId'],
  })
  .refine((d) => !d.date || (d.type === 'ONLINE' && !d.slotId && !d.startsAt), {
    message: 'Booking by date is for online visits, without a time',
    path: ['date'],
  })
  .refine((d) => d.type === 'IN_PERSON' || !d.clinicId, {
    message: 'A clinic can only be chosen for an in-person visit',
    path: ['clinicId'],
  });

/** A new time, or for an online visit booked by day, a new date (a new serial at the end of that day's queue). */
export const rescheduleSchema = z
  .object({ startsAt: instant.optional(), date: z.iso.date().optional() })
  .strict()
  .refine((d) => !!d.startsAt !== !!d.date, { message: 'Give either startsAt or date', path: ['startsAt'] });

export const cancelSchema = z
  .object({ reason: z.string().trim().min(3).max(500).optional() })
  .strict();

export const completeSchema = z
  .object({
    followUp: z
      .object({
        instructions: z.string().trim().min(3).max(2000),
        dueAt: instant.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const addNoteSchema = z.object({ note: z.string().trim().min(1).max(10_000) }).strict();

const statusEnum = z.enum(['REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW']);

export const patientListQuery = paginationQuery.extend({
  scope: z.enum(['upcoming', 'past', 'all']).default('upcoming'),
  status: statusEnum.optional(),
});

export const doctorListQuery = paginationQuery.extend({
  /** Local date in the doctor's time zone; shows that day only. */
  date: z.iso.date().optional(),
  scope: z.enum(['upcoming', 'past', 'all']).default('upcoming'),
  status: statusEnum.optional(),
});

export type BookAppointmentInput = z.infer<typeof bookAppointmentSchema>;
