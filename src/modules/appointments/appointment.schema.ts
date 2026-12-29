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
 * Book a session (sessionId + date): the patient gets its next serial, and the
 * session decides whether the visit is at the clinic or online. This is how the
 * app books. Older clients can still book a held slot (slotId) or a time
 * (doctorId + startsAt) with a type.
 */
export const bookAppointmentSchema = z
  .object({
    sessionId: z.uuid().optional(),
    /** local date in the doctor's time zone, with sessionId */
    date: z.iso.date().optional(),
    slotId: z.uuid().optional(),
    doctorId: z.uuid().optional(),
    startsAt: instant.optional(),
    /** optional with sessionId (the session decides); if given it must match */
    type: z.enum(['IN_PERSON', 'ONLINE']).optional(),
    /**
     * Where an in-person visit happens: one of the doctor's active clinics.
     * Optional when the doctor works at one clinic (it is used) or at none.
     */
    clinicId: z.uuid().optional(),
    reason: z.string().trim().max(1000).optional(),
    /** Book for a family member in the patient's account (GET /patients/me/family); omit for yourself. */
    familyMemberId: z.uuid().optional(),
    /** Online visits only, and required there: the Google account the patient joins the Meet with. */
    videoEmail: z.string().trim().toLowerCase().max(254).pipe(z.email()).optional(),
  })
  .strict()
  .refine((d) => !!d.sessionId === !!d.date, {
    message: 'Give sessionId and date together',
    path: ['date'],
  })
  .refine((d) => d.sessionId || d.slotId || (d.doctorId && d.startsAt), {
    message: 'Provide sessionId and date (or slotId, or doctorId and startsAt)',
    path: ['sessionId'],
  })
  .refine((d) => !d.sessionId || (!d.slotId && !d.startsAt), {
    message: 'A session is booked by date, without a time or a held slot',
    path: ['sessionId'],
  })
  .refine((d) => d.sessionId || d.type, { message: 'Required', path: ['type'] })
  .refine((d) => d.type !== 'ONLINE' || !!d.videoEmail, {
    message: 'Give the Google account email you will join the video call with',
    path: ['videoEmail'],
  })
  .refine((d) => d.type !== 'IN_PERSON' || !d.videoEmail, {
    message: 'An email for the video call is only for online visits',
    path: ['videoEmail'],
  })
  .refine((d) => d.type !== 'ONLINE' || !d.clinicId, {
    message: 'A clinic can only be chosen for an in-person visit',
    path: ['clinicId'],
  });

/** A new time, or for a session booking, another session (sessionId + date): a new serial at the end of it. */
export const rescheduleSchema = z
  .object({ startsAt: instant.optional(), sessionId: z.uuid().optional(), date: z.iso.date().optional() })
  .strict()
  .refine((d) => !!d.sessionId === !!d.date, { message: 'Give sessionId and date together', path: ['date'] })
  .refine((d) => !!d.startsAt !== !!d.sessionId, { message: 'Give either startsAt, or sessionId and date', path: ['startsAt'] });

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
