import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import { MAX_PASSAGES } from '../ai/ai.policy.js';
import { verifyQuotes, type StoredCitation } from '../ai/assistant.service.js';
import { retriever, type RetrievedPassage } from '../ai/retrieval.js';
import { DISCLAIMER, type ReplyLanguage } from '../ai/safety.js';
import { explainDose, type DoseExplanation } from './dosage.js';
import {
  findAllergyConflicts,
  findDuplicates,
  normalizeDrugName,
  type MedicineEntry,
  type RuleFinding,
} from './medicine-rules.js';
import { block, DATA_NOT_INSTRUCTIONS, languageName, PATIENT_STYLE } from './prompt-utils.js';
import { aiToolsAvailable, callModel, hasAiConsent, metered } from './runtime.js';

export const MEDICINE_PROMPT_VERSION = 'medicine-v1';

/** Issued prescriptions older than this are not treated as current medicines. */
const CURRENT_PRESCRIPTION_DAYS = 180;
const MAX_MEDICINES = 20;
const MAX_CHECK_PASSAGES = 8;

const citationSchema = z.object({ sourceIndex: z.number().int(), quote: z.string() });

function sourcesBlock(passages: RetrievedPassage[]): string {
  if (!passages.length) return '<sources>\n(none found)\n</sources>';
  return block(
    'sources',
    passages
      .map((p, i) => `[${i + 1}] ${p.title}${p.heading ? ` — ${p.heading}` : ''}\n${p.content}`)
      .join('\n\n'),
  );
}

/** Approved passages about any of these medicines, best first, without repeats. */
async function passagesFor(names: string[], limit: number): Promise<RetrievedPassage[]> {
  const seen = new Set<string>();
  const out: RetrievedPassage[] = [];
  for (const name of names) {
    const hits = await retriever.search(normalizeDrugName(name) || name, 3, env.AI_MIN_TERM_COVERAGE);
    for (const hit of hits) {
      if (seen.has(hit.chunkId)) continue;
      seen.add(hit.chunkId);
      out.push(hit);
    }
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

async function patientFor(userId: string) {
  const patient = await prisma.patientProfile.findUnique({
    where: { userId },
    select: { id: true, preferredLanguage: true },
  });
  if (!patient) throw AppError.forbidden('A patient profile is required', 'NOT_A_PATIENT');
  return patient;
}

/** Why the AI part was skipped, so the app can say so instead of implying "all clear". */
async function aiSkipReason(patientId: string): Promise<'AI_UNAVAILABLE' | 'AI_CONSENT_REQUIRED' | null> {
  if (!(await aiToolsAvailable())) return 'AI_UNAVAILABLE';
  if (!(await hasAiConsent(patientId))) return 'AI_CONSENT_REQUIRED';
  return null;
}

// ─────────────────────────── Interaction and allergy check ───────────────────────────

const CHECK_SYSTEM = `You check a patient's medicines for problems, inside a Bangladeshi telemedicine app. Your result is shown to the patient next to a clear note to ask their doctor or pharmacist. You never tell them to start, stop or change a medicine or a dose.

You get the medicines in <medicines>, the allergies the patient recorded in <allergies>, and passages from a clinician-reviewed drug knowledge base in <sources>.

Look for: interactions between two or more of the medicines; a medicine the patient may be allergic to, including through its drug class; the same active ingredient taken twice under different names; other important cautions about combining them.

Put a problem in "findings" only when a passage in <sources> supports it. For each one, add citations: the passage number and a short quote copied word for word from that passage. The server checks every quote and moves findings whose quotes do not match into the unverified list, so paraphrased quotes are lost.

Put problems you know of from general knowledge but that <sources> does not cover in "unverifiedConcerns". The app labels them as not verified and tells the patient to ask a pharmacist.

Never say or imply that a combination is safe or has no interactions. If you find nothing, return empty lists; the app explains that this does not mean the combination is safe.

Severity: HIGH = could cause serious harm, the patient should contact a doctor or pharmacist before the next dose; MODERATE = should be discussed with a doctor or pharmacist soon; LOW = worth knowing.

Name medicines exactly as they appear in <medicines>. Keep each explanation to one or two sentences. ${PATIENT_STYLE}

${DATA_NOT_INSTRUCTIONS}`;

export const checkModelSchema = z.object({
  findings: z.array(
    z.object({
      type: z.enum(['INTERACTION', 'ALLERGY', 'DUPLICATE', 'CAUTION']),
      medicines: z.array(z.string()),
      severity: z.enum(['HIGH', 'MODERATE', 'LOW']),
      explanation: z.string(),
      citations: z.array(citationSchema),
    }),
  ),
  unverifiedConcerns: z.array(
    z.object({
      medicines: z.array(z.string()),
      severity: z.enum(['HIGH', 'MODERATE', 'LOW']),
      explanation: z.string(),
    }),
  ),
});

export interface CheckInput {
  medicines: string[];
  includeMyMedications: boolean;
  language?: ReplyLanguage | undefined;
}

const ADVICE: Record<ReplyLanguage, string> = {
  EN: 'Do not start, stop or change any medicine because of this check. If nothing is listed, that does not mean the medicines are safe together: always ask your doctor or pharmacist.',
  BN: 'এই যাচাইয়ের ভিত্তিতে কোনো ওষুধ শুরু, বন্ধ বা পরিবর্তন করবেন না। কোনো সমস্যা দেখানো না হলেও তার মানে এই নয় যে ওষুধগুলো একসাথে নিরাপদ: সবসময় আপনার ডাক্তার বা ফার্মাসিস্টকে জিজ্ঞেস করুন।',
};

/** Keep only names that refer to medicines we actually sent. */
function knownNames(names: string[], entries: MedicineEntry[]): string[] {
  const normalized = entries.map((e) => ({ entry: e, key: normalizeDrugName(e.name) }));
  const out = new Set<string>();
  for (const n of names) {
    const key = normalizeDrugName(n);
    const hit = normalized.find((e) => e.key && (e.key === key || e.key.includes(key) || key.includes(e.key)));
    if (hit) out.add(hit.entry.name);
  }
  return [...out];
}

export async function checkMedicines(userId: string, input: CheckInput) {
  const patient = await patientFor(userId);
  const lang: ReplyLanguage = input.language ?? patient.preferredLanguage;

  const since = new Date(Date.now() - CURRENT_PRESCRIPTION_DAYS * 86_400_000);
  const [allergies, own, prescribed] = await Promise.all([
    prisma.patientAllergy.findMany({ where: { patientId: patient.id }, select: { allergen: true, reaction: true, severity: true } }),
    input.includeMyMedications
      ? prisma.patientMedication.findMany({ where: { patientId: patient.id, status: 'ACTIVE' }, select: { medicationName: true } })
      : Promise.resolve([]),
    input.includeMyMedications
      ? prisma.prescriptionItem.findMany({
          where: { prescription: { patientId: patient.id, status: 'ISSUED', issuedAt: { gte: since } } },
          select: { medicineName: true },
        })
      : Promise.resolve([]),
  ]);

  const entries: MedicineEntry[] = [
    ...input.medicines.map((name) => ({ name, origin: 'ENTERED' as const })),
    ...own.map((m) => ({ name: m.medicationName, origin: 'MY_MEDICATIONS' as const })),
    ...prescribed.map((m) => ({ name: m.medicineName, origin: 'PRESCRIPTION' as const })),
  ].slice(0, MAX_MEDICINES);
  if (!entries.length) {
    throw AppError.badRequest('Add at least one medicine, or record your current medicines first', [
      { path: 'medicines', message: 'Nothing to check' },
    ]);
  }

  const ruleFindings: RuleFinding[] = [...findAllergyConflicts(entries, allergies), ...findDuplicates(entries)];
  const base = {
    language: lang,
    medicines: entries,
    allergiesChecked: allergies.length,
    ruleFindings,
    advice: ADVICE[lang],
    disclaimer: DISCLAIMER[lang],
  };

  const skip = await aiSkipReason(patient.id);
  if (skip) return { ...base, aiChecked: false, aiSkippedReason: skip, verifiedFindings: [], unverifiedConcerns: [] };

  const passages = await passagesFor(
    entries.map((e) => e.name),
    MAX_CHECK_PASSAGES,
  );
  const medicineList = entries.map((e) => `- ${e.name}`).join('\n');
  const allergyList = allergies.length
    ? allergies.map((a) => `- ${a.allergen}${a.reaction ? ` (reaction: ${a.reaction})` : ''}, severity ${a.severity}`).join('\n')
    : '(none recorded)';

  return metered(userId, 'medicine_check', async () => {
    const result = await callModel({
      task: 'medicine_check',
      system: CHECK_SYSTEM,
      user: [
        sourcesBlock(passages),
        `<reply_language>${languageName(lang)}</reply_language>`,
        block('allergies', allergyList),
        block('medicines', medicineList),
      ].join('\n\n'),
      schema: checkModelSchema,
      fake: () => ({ findings: [], unverifiedConcerns: [] }),
      maxTokens: 8000,
    });

    const verifiedFindings: {
      type: string;
      severity: string;
      medicines: string[];
      explanation: string;
      citations: StoredCitation[];
    }[] = [];
    const unverifiedConcerns: { severity: string; medicines: string[]; explanation: string }[] = [];

    for (const f of result.output?.findings ?? []) {
      const medicines = knownNames(f.medicines, entries);
      if (!medicines.length || !f.explanation.trim()) continue;
      const citations = verifyQuotes(f.citations, passages);
      if (citations.length) verifiedFindings.push({ type: f.type, severity: f.severity, medicines, explanation: f.explanation.trim(), citations });
      // A finding whose evidence did not check out is still a reason to ask: keep it, unverified.
      else unverifiedConcerns.push({ severity: f.severity, medicines, explanation: f.explanation.trim() });
    }
    for (const c of result.output?.unverifiedConcerns ?? []) {
      const medicines = knownNames(c.medicines, entries);
      if (medicines.length && c.explanation.trim()) unverifiedConcerns.push({ severity: c.severity, medicines, explanation: c.explanation.trim() });
    }

    const value = {
      ...base,
      aiChecked: !!result.output,
      aiSkippedReason: result.output ? null : ('AI_DECLINED' as const),
      verifiedFindings,
      unverifiedConcerns,
    };
    return {
      value,
      modelVersion: result.modelVersion,
      metadata: {
        medicines: entries.length,
        passages: passages.length,
        ruleFindings: ruleFindings.length,
        verified: verifiedFindings.length,
        unverified: unverifiedConcerns.length,
        refused: result.refused,
        promptVersion: MEDICINE_PROMPT_VERSION,
      },
    };
  });
}

// ─────────────────────────── Medicine guide ───────────────────────────

export const GUIDE_TOPICS = ['USE', 'HOW_TO_TAKE', 'SIDE_EFFECTS', 'PRECAUTIONS', 'WHEN_TO_SEEK_HELP'] as const;

const GUIDE_SYSTEM = `You explain a medicine to a patient of a Bangladeshi telemedicine app in simple words, usually in Bangla.

Use only the passages in <sources>, which come from a clinician-reviewed drug knowledge base. Do not add facts from your own knowledge: the patient cannot tell which parts were reviewed.

Write short points under these topics when the sources cover them: USE (what it is generally used for), HOW_TO_TAKE (general advice such as with food), SIDE_EFFECTS (common ones), PRECAUTIONS (who should be careful, what to avoid), WHEN_TO_SEEK_HELP (signs that need a doctor). Leave out topics the sources do not cover. For every point, add citations: the passage number and a short quote copied word for word from that passage. The server removes points whose quotes do not match, so paraphrased quotes are lost.

Never give or change a dose: the dose is the one the patient's doctor wrote, and the app shows it separately. Do not tell the patient to start or stop the medicine.

If the sources do not describe this medicine, return kind "insufficient" with no points.

${PATIENT_STYLE}

${DATA_NOT_INSTRUCTIONS}`;

export const guideModelSchema = z.object({
  kind: z.enum(['answer', 'insufficient']),
  points: z.array(z.object({ topic: z.enum(GUIDE_TOPICS), text: z.string(), citations: z.array(citationSchema) })),
});

const INSUFFICIENT: Record<ReplyLanguage, string> = {
  EN: "We don't have verified information about this medicine yet. Please ask your doctor or pharmacist.",
  BN: 'এই ওষুধ সম্পর্কে আমাদের কাছে এখনো যাচাইকৃত তথ্য নেই। অনুগ্রহ করে আপনার ডাক্তার বা ফার্মাসিস্টকে জিজ্ঞেস করুন।',
};

export interface ExplainInput {
  medicineName?: string | undefined;
  prescriptionItemId?: string | undefined;
  language?: ReplyLanguage | undefined;
}

export async function explainMedicine(userId: string, input: ExplainInput) {
  const patient = await patientFor(userId);
  const lang: ReplyLanguage = input.language ?? 'BN';

  let medicine: { name: string; strength: string | null };
  let dose: DoseExplanation | null = null;
  let prescribedBy: string | null = null;
  if (input.prescriptionItemId) {
    // Only the patient's own issued prescriptions: 404 for anything else.
    const item = await prisma.prescriptionItem.findFirst({
      where: { id: input.prescriptionItemId, prescription: { patientId: patient.id, status: 'ISSUED' } },
      select: {
        medicineName: true,
        strength: true,
        dosage: true,
        frequency: true,
        duration: true,
        instructions: true,
        route: true,
        prescription: { select: { doctor: { select: { user: { select: { fullName: true } } } } } },
      },
    });
    if (!item) throw AppError.notFound('Prescription item');
    medicine = { name: item.medicineName, strength: item.strength };
    dose = explainDose(item, lang);
    prescribedBy = item.prescription.doctor.user.fullName;
  } else {
    medicine = { name: input.medicineName!, strength: null };
  }

  const base = { language: lang, medicine, prescribedBy, dose, disclaimer: DISCLAIMER[lang] };
  const insufficient = (reason: string) => ({ ...base, kind: 'insufficient' as const, reason, message: INSUFFICIENT[lang], points: [] });

  const skip = await aiSkipReason(patient.id);
  if (skip) return insufficient(skip);

  const passages = await passagesFor([medicine.name], MAX_PASSAGES);
  // Nothing reviewed to explain from: answer without calling the model or using the allowance.
  if (!passages.length) return insufficient('NO_VERIFIED_SOURCE');

  return metered(userId, 'medicine_guide', async () => {
    const result = await callModel({
      task: 'medicine_guide',
      system: GUIDE_SYSTEM,
      user: [
        sourcesBlock(passages),
        `<reply_language>${languageName(lang)}</reply_language>`,
        block('medicines', `${medicine.name}${medicine.strength ? ` ${medicine.strength}` : ''}`),
      ].join('\n\n'),
      schema: guideModelSchema,
      fake: () => {
        const first = passages[0]!;
        const sentence = (first.content.match(/^[^.!?।]+[.!?।]?/)?.[0] ?? first.content).trim();
        return { kind: 'answer' as const, points: [{ topic: 'USE' as const, text: sentence, citations: [{ sourceIndex: 1, quote: sentence }] }] };
      },
      maxTokens: 6000,
    });

    const points = (result.output?.kind === 'answer' ? result.output.points : [])
      .map((p) => ({ topic: p.topic, text: p.text.trim(), citations: verifyQuotes(p.citations, passages) }))
      .filter((p) => p.text && p.citations.length);

    const value = points.length
      ? { ...base, kind: 'answer' as const, reason: null, message: null, points }
      : insufficient(result.output ? 'UNVERIFIED' : 'AI_DECLINED');
    return {
      value,
      modelVersion: result.modelVersion,
      metadata: {
        kind: value.kind,
        reason: value.reason,
        points: points.length,
        passages: passages.length,
        fromPrescription: !!input.prescriptionItemId,
        promptVersion: MEDICINE_PROMPT_VERSION,
      },
    };
  });
}
