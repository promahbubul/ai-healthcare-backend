import { z } from 'zod';
import { toLatinDigits } from '../ai-tools/dosage.js';

/**
 * Pure comparison of what the AI read on a certificate with what the doctor
 * entered in their application. Kept free of I/O so it can be tested.
 */

export const extractionSchema = z.object({
  isMedicalRegistrationDocument: z.boolean(),
  /** Copied exactly as printed. Empty string = not found. */
  registrationNumber: z.string(),
  holderName: z.string(),
  qualifications: z.string(),
  issuingAuthority: z.string(),
  issueDate: z.string(),
  validUntil: z.string(),
  legibility: z.enum(['CLEAR', 'PARTIAL', 'UNREADABLE']),
  possibleTampering: z.boolean(),
  /** Anything the admin should look at, in one or two sentences. */
  notes: z.string(),
});
export type Extraction = z.infer<typeof extractionSchema>;

export type FieldCheck = 'MATCH' | 'LIKELY_MATCH' | 'PARTIAL' | 'MISMATCH' | 'NOT_FOUND' | 'CANNOT_COMPARE';

/** "BMDC Reg. No: A-12,345" → "A12345"; Bangla digits become Latin. */
export function normalizeRegistrationNumber(value: string): string {
  return toLatinDigits(value)
    .toUpperCase()
    .replace(/\b(BMDC|REGISTRATION|REG|NO|NUMBER)\b\.?/g, ' ')
    .replace(/[^A-Z0-9]/g, '');
}

export function compareRegistration(onProfile: string | null, extracted: string): FieldCheck {
  const read = normalizeRegistrationNumber(extracted);
  if (!read) return 'NOT_FOUND';
  const given = normalizeRegistrationNumber(onProfile ?? '');
  if (!given) return 'CANNOT_COMPARE';
  if (read === given) return 'MATCH';
  // "A-12345" on the certificate and "12345" typed in: same number, prefix left out.
  const digits = (s: string) => s.replace(/\D/g, '');
  if (digits(read) && digits(read) === digits(given)) return 'LIKELY_MATCH';
  return 'MISMATCH';
}

const TITLES = new Set(['dr', 'doctor', 'prof', 'professor', 'md', 'mohammad', 'mohammed', 'muhammad', 'mohd', 'mst', 'mrs', 'mr', 'ms', 'miss', 'ডা', 'ডাঃ', 'মোঃ', 'মোছাঃ']);

function nameTokens(name: string): string[] {
  return (name.normalize('NFC').toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).filter((t) => !TITLES.has(t) && t.length > 1);
}

const isBangla = (s: string) => /[\u0980-\u09FF]/.test(s);

export function compareNames(onProfile: string, extracted: string): FieldCheck {
  const read = nameTokens(extracted);
  if (!read.length) return 'NOT_FOUND';
  const given = nameTokens(onProfile);
  if (!given.length) return 'CANNOT_COMPARE';
  // A Bangla name on the certificate and an English one in the app cannot be compared by spelling.
  if (isBangla(read.join('')) !== isBangla(given.join(''))) return 'CANNOT_COMPARE';
  const shared = read.filter((t) => given.includes(t)).length;
  const overlap = shared / Math.min(read.length, given.length);
  return overlap >= 1 ? 'MATCH' : overlap >= 0.5 ? 'PARTIAL' : 'MISMATCH';
}

export function assessExtraction(extraction: Extraction, profile: { registrationNumber: string | null; fullName: string }) {
  const registration = compareRegistration(profile.registrationNumber, extraction.registrationNumber);
  const name = compareNames(profile.fullName, extraction.holderName);
  const concerns: string[] = [];
  if (!extraction.isMedicalRegistrationDocument) concerns.push('NOT_A_REGISTRATION_DOCUMENT');
  if (extraction.legibility !== 'CLEAR') concerns.push(extraction.legibility === 'UNREADABLE' ? 'UNREADABLE' : 'PARTLY_READABLE');
  if (extraction.possibleTampering) concerns.push('POSSIBLE_TAMPERING');
  if (registration === 'MISMATCH' || registration === 'NOT_FOUND') concerns.push(`REGISTRATION_${registration}`);
  if (name === 'MISMATCH' || name === 'NOT_FOUND') concerns.push(`NAME_${name}`);
  return {
    checks: { registrationNumber: registration, name },
    concerns,
    /** Advisory. The admin decides, after also checking the BMDC register. */
    outcome: concerns.length ? ('NEEDS_ATTENTION' as const) : ('CONSISTENT' as const),
  };
}
