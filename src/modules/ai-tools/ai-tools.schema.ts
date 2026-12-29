import { z } from 'zod';
import { MAX_MESSAGE_CHARS } from '../ai/ai.policy.js';

const language = z.enum(['EN', 'BN']);
const medicineName = z.string().trim().min(2).max(200);

export const triageSchema = z
  .object({
    /** What the patient feels, in their own words (Bangla or English). */
    symptoms: z.string().trim().min(5).max(MAX_MESSAGE_CHARS),
    /** Defaults to the age and sex on the patient's profile. */
    age: z.number().int().min(0).max(120).optional(),
    sex: z.enum(['male', 'female', 'other']).optional(),
    /** Also return matching doctors. */
    includeDoctors: z.boolean().default(true),
  })
  .strict();

export const doctorMatchSchema = z
  .object({
    /** Either describe symptoms (the AI picks specialties)... */
    symptoms: z.string().trim().min(5).max(MAX_MESSAGE_CHARS).optional(),
    /** ...or name specialties directly, most wanted first (no AI call). */
    specialtyIds: z.array(z.uuid()).min(1).max(3).optional(),
    /** Defaults to the patient's preferred language. */
    language: language.optional(),
    maxFee: z.number().nonnegative().max(1_000_000).optional(),
    city: z.string().trim().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(20).default(5),
  })
  .strict()
  .refine((v) => !!v.symptoms !== !!v.specialtyIds, {
    message: 'Send either symptoms or specialtyIds',
    path: ['symptoms'],
  });

export const medicineCheckSchema = z
  .object({
    /** Medicines to check, e.g. one the patient is thinking of buying. */
    medicines: z.array(medicineName).max(10).default([]),
    /** Also check against the patient's medicine list and recent prescriptions. */
    includeMyMedications: z.boolean().default(true),
    language: language.optional(),
  })
  .strict();

export const medicineExplainSchema = z
  .object({
    medicineName: medicineName.optional(),
    /** Explain an item of one of the patient's prescriptions, with the doctor's dose. */
    prescriptionItemId: z.uuid().optional(),
    /** Bangla by default. */
    language: language.default('BN'),
  })
  .strict()
  .refine((v) => !!v.medicineName !== !!v.prescriptionItemId, {
    message: 'Send either medicineName or prescriptionItemId',
    path: ['medicineName'],
  });

// ── Pre-visit intake ──

export const startIntakeSchema = z
  .object({
    /** The main reason for the visit, in the patient's words. */
    chiefComplaint: z.string().trim().min(3).max(1000),
    details: z.string().trim().max(MAX_MESSAGE_CHARS).optional(),
  })
  .strict();

export const submitIntakeSchema = z
  .object({
    answers: z
      .array(z.object({ questionId: z.string().min(1).max(10), answer: z.string().trim().max(1000) }).strict())
      .max(10),
  })
  .strict();

// ── After-visit summary ──

export const generateSummarySchema = z.object({ language: language.optional() }).strict();

const shortText = z.string().trim().max(3000);
export const updateSummarySchema = z
  .object({
    overview: shortText,
    diagnosis: shortText,
    advice: z.array(z.string().trim().min(1).max(500)).max(15),
    followUp: shortText,
    warningSigns: z.array(z.string().trim().min(1).max(500)).max(10),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');
