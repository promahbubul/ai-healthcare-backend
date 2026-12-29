import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';
import { EMERGENCY_NUMBER } from '../ai/ai.policy.js';
import {
  DISCLAIMER,
  detectLanguage,
  detectRedFlags,
  emergencyReply,
  redactPersonalData,
  type ReplyLanguage,
} from '../ai/safety.js';
import { block, DATA_NOT_INSTRUCTIONS, languageName, PATIENT_STYLE } from './prompt-utils.js';
import { ageFrom, callModel, metered, requireAiConsent, requireAiTools } from './runtime.js';

export const TRIAGE_PROMPT_VERSION = 'triage-v1';

export const URGENCY = ['EMERGENCY', 'URGENT', 'SOON', 'ROUTINE'] as const;
export type Urgency = (typeof URGENCY)[number];

const TRIAGE_SYSTEM = `You help patients of a Bangladeshi telemedicine app decide which kind of doctor to see and how soon. You do not diagnose. Doctors in the app do that.

You get the patient's description in <symptoms>, their age and sex in <patient> when known, and the list of specialties doctors in the app practise in <specialties>.

Choose one to three specialties from <specialties> that fit, most suitable first, with a short reason for each in the patient's language. Copy each specialty name exactly as it appears in the list, in English: the server drops names that are not in the list. When nothing clearly fits, or the description is vague, choose general medicine or the nearest general specialty in the list.

Choose how soon they should be seen:
- EMERGENCY: possibly life-threatening now. The server replaces your text with fixed emergency guidance, so keep yours short.
- URGENT: should see a doctor today or within 24 hours.
- SOON: within a few days.
- ROUTINE: when convenient.
When unsure between two levels, choose the more urgent one. A missed emergency costs far more than a false alarm.

In "message", explain in two or three sentences which doctor to see and how soon, and why, without naming a condition the patient has. Do not recommend medicines or doses.

Set kind to "unclear" with one short question in "message" if you cannot tell what the problem is. Set kind to "not_health" if the text is not about a health problem.

${PATIENT_STYLE}

${DATA_NOT_INSTRUCTIONS}`;

export const triageModelSchema = z.object({
  kind: z.enum(['triage', 'unclear', 'not_health']),
  urgency: z.enum(URGENCY),
  specialties: z.array(z.object({ name: z.string(), reason: z.string() })),
  message: z.string(),
});
type TriageModelOutput = z.infer<typeof triageModelSchema>;

export interface SpecialtyRow {
  id: string;
  name: string;
  nameBn: string | null;
}

/** Map the model's names onto real specialties. Unknown names are dropped; duplicates removed. */
export function resolveSpecialties(picked: { name: string; reason: string }[], all: SpecialtyRow[]) {
  const byName = new Map(all.map((s) => [s.name.trim().toLowerCase(), s]));
  const byNameBn = new Map(all.filter((s) => s.nameBn).map((s) => [s.nameBn!.trim(), s]));
  const seen = new Set<string>();
  const out: (SpecialtyRow & { reason: string })[] = [];
  for (const p of picked) {
    const row = byName.get(p.name.trim().toLowerCase()) ?? byNameBn.get(p.name.trim());
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({ ...row, reason: p.reason.trim() });
    if (out.length === 3) break;
  }
  return out;
}

/** The specialty to fall back on when the model's picks are unusable. */
export function generalSpecialty(all: SpecialtyRow[]): SpecialtyRow | undefined {
  return (
    all.find((s) => /^(general|family|internal)\s+(medicine|practice|physician)/i.test(s.name)) ??
    all.find((s) => /general|medicine/i.test(s.name))
  );
}

export interface TriageResult {
  kind: 'triage' | 'emergency' | 'unclear' | 'not_health';
  urgency: Urgency | null;
  message: string;
  specialties: (SpecialtyRow & { reason: string })[];
  language: ReplyLanguage;
  disclaimer: string;
  emergency?: { callNumber: string };
}

function emergencyResult(lang: ReplyLanguage, ruleId?: string): TriageResult {
  return {
    kind: 'emergency',
    urgency: 'EMERGENCY',
    message: emergencyReply(lang, ruleId),
    specialties: [],
    language: lang,
    disclaimer: DISCLAIMER[lang],
    emergency: { callNumber: EMERGENCY_NUMBER },
  };
}

/** Deterministic stand-in for the fake provider: picks the general specialty. */
function fakeTriage(all: SpecialtyRow[]): TriageModelOutput {
  const general = generalSpecialty(all) ?? all[0];
  return {
    kind: 'triage',
    urgency: 'ROUTINE',
    specialties: general ? [{ name: general.name, reason: 'Fake provider: a general doctor can assess this first.' }] : [],
    message: 'Fake provider: please see a general doctor at a convenient time.',
  };
}

export interface TriageInput {
  symptoms: string;
  age?: number | undefined;
  sex?: string | undefined;
}

/**
 * Patient-facing triage. Also used by doctor matching when the patient
 * describes symptoms instead of picking a specialty.
 */
export async function runTriage(userId: string, input: TriageInput): Promise<TriageResult> {
  const patient = await prisma.patientProfile.findUnique({
    where: { userId },
    select: { id: true, dateOfBirth: true, sex: true },
  });
  if (!patient) throw AppError.forbidden('A patient profile is required', 'NOT_A_PATIENT');

  const { text } = redactPersonalData(input.symptoms);
  const lang = detectLanguage(text);

  // Red flags first: fixed guidance, no consent or model needed to tell someone to call 999.
  const redFlag = detectRedFlags(text);
  if (redFlag) return emergencyResult(lang, redFlag.ruleId);

  await requireAiTools();
  await requireAiConsent(patient.id);

  const specialties = await prisma.specialty.findMany({ select: { id: true, name: true, nameBn: true }, orderBy: { name: 'asc' } });
  if (!specialties.length) throw AppError.serviceUnavailable('No specialties are set up yet');

  const age = input.age ?? ageFrom(patient.dateOfBirth);
  const sex = input.sex ?? patient.sex;
  const patientLine = [age !== null && age !== undefined ? `age ${age}` : 'age unknown', sex ? `sex ${sex}` : 'sex unknown'].join(', ');
  const specialtyList = specialties.map((s) => `- ${s.name}${s.nameBn ? ` (${s.nameBn})` : ''}`).join('\n');

  return metered(userId, 'triage', async () => {
    const result = await callModel({
      task: 'triage',
      system: TRIAGE_SYSTEM,
      user: [
        block('specialties', specialtyList),
        block('patient', patientLine),
        `<reply_language>${languageName(lang)}</reply_language>`,
        block('symptoms', text),
      ].join('\n\n'),
      schema: triageModelSchema,
      fake: () => fakeTriage(specialties),
      maxTokens: 4000,
    });

    const out = result.output;
    let value: TriageResult;
    if (!out) {
      // Declined or incomplete: send them to a general doctor rather than guess.
      const general = generalSpecialty(specialties);
      value = {
        kind: 'triage',
        urgency: 'SOON',
        message:
          lang === 'BN'
            ? 'আপনার সমস্যার জন্য একজন সাধারণ চিকিৎসকের সাথে কথা বলুন। তিনি প্রয়োজন হলে বিশেষজ্ঞের কাছে পাঠাবেন।'
            : 'Please speak with a general doctor about this. They can refer you to a specialist if needed.',
        specialties: general ? [{ ...general, reason: '' }] : [],
        language: lang,
        disclaimer: DISCLAIMER[lang],
      };
    } else if (out.urgency === 'EMERGENCY') {
      value = emergencyResult(lang);
    } else {
      let picked = out.kind === 'triage' ? resolveSpecialties(out.specialties, specialties) : [];
      if (out.kind === 'triage' && !picked.length) {
        const general = generalSpecialty(specialties);
        if (general) picked = [{ ...general, reason: '' }];
      }
      value = {
        kind: out.kind,
        urgency: out.kind === 'triage' ? out.urgency : null,
        message: out.message.trim(),
        specialties: picked,
        language: lang,
        disclaimer: DISCLAIMER[lang],
      };
    }

    return {
      value,
      modelVersion: result.modelVersion,
      metadata: {
        kind: value.kind,
        urgency: value.urgency,
        specialties: value.specialties.length,
        refused: result.refused,
        language: lang,
        promptVersion: TRIAGE_PROMPT_VERSION,
      },
    };
  });
}
