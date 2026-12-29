import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AuthContext } from '../../types/express.js';
import { DISCLAIMER, type ReplyLanguage } from '../ai/safety.js';
import { loadForActor } from '../appointments/appointment.service.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { notify } from '../notifications/notification.service.js';
import { explainDose, type DoseExplanation } from './dosage.js';
import { block, DATA_NOT_INSTRUCTIONS, languageName, PATIENT_STYLE } from './prompt-utils.js';
import { callModel, metered, requireAiConsent, requireAiTools } from './runtime.js';

/**
 * After-visit summary: the AI drafts a plain-language summary of the visit
 * from the doctor's own notes; the doctor reads, edits and publishes it; only
 * then does the patient see it. Medicines and doses are never written by the
 * AI: they are copied from the issued prescription and explained by fixed rules.
 */

export const VISIT_SUMMARY_PROMPT_VERSION = 'visit-summary-v1';

const SUMMARY_SYSTEM = `You turn a doctor's consultation notes into a plain-language summary for the patient, in a Bangladeshi telemedicine app. The doctor reads and edits your draft before the patient sees it.

You get the reason for the visit and the doctor's notes in <notes>, the follow-up plan in <data>, and the diagnosis the doctor wrote on the prescription, if any.

Use only what the doctor wrote. Do not add a diagnosis, advice, tests, warning signs or reassurance that is not in the notes, even if it would be usual: the patient will treat everything here as their doctor's words. If the notes do not cover a field, leave it empty. Explain medical terms and abbreviations in everyday words. Do not list medicines or doses; the app shows them from the prescription.

Fields:
- overview: two or three sentences on why the patient came and what the doctor found.
- diagnosis: the doctor's diagnosis or impression explained simply; empty if none was written.
- advice: what the doctor told the patient to do or avoid, one item each.
- followUp: when and why to come back or which tests to do, as the doctor wrote.
- warningSigns: signs the doctor said need urgent care; empty if the notes have none.

${PATIENT_STYLE}

${DATA_NOT_INSTRUCTIONS}`;

export const summaryModelSchema = z.object({
  overview: z.string(),
  diagnosis: z.string(),
  advice: z.array(z.string()),
  followUp: z.string(),
  warningSigns: z.array(z.string()),
});

interface MedicineLine {
  prescriptionItemId: string;
  name: string;
  strength: string | null;
  route: string | null;
  dose: DoseExplanation;
}

export interface SummaryContent extends z.infer<typeof summaryModelSchema> {
  medicines: MedicineLine[];
}

async function loadIssuedMedicines(consultationId: string, lang: ReplyLanguage): Promise<MedicineLine[]> {
  const items = await prisma.prescriptionItem.findMany({
    where: { prescription: { consultationId, status: 'ISSUED' } },
    select: { id: true, medicineName: true, strength: true, dosage: true, frequency: true, duration: true, instructions: true, route: true },
    orderBy: { medicineName: 'asc' },
  });
  return items.map((i) => ({ prescriptionItemId: i.id, name: i.medicineName, strength: i.strength, route: i.route, dose: explainDose(i, lang) }));
}

async function forDoctor(auth: AuthContext, appointmentId: string) {
  const { row, actor } = await loadForActor(auth, appointmentId);
  if (actor !== 'DOCTOR') throw AppError.forbidden('Only the doctor of this appointment can do this');
  return row;
}

type SummaryRow = Prisma.AfterVisitSummaryGetPayload<object>;

function present(s: SummaryRow, doctorName: string) {
  const content = s.content as unknown as SummaryContent;
  return {
    id: s.id,
    appointmentId: s.appointmentId,
    status: s.status,
    language: s.language,
    doctor: { fullName: doctorName },
    ...content,
    generatedByAi: true,
    editedByDoctor: s.editedByDoctor,
    reviewedByDoctor: s.status === 'PUBLISHED',
    publishedAt: s.publishedAt,
    updatedAt: s.updatedAt,
    disclaimer: DISCLAIMER[s.language],
  };
}

export async function generateSummary(auth: AuthContext, appointmentId: string, input: { language?: ReplyLanguage | undefined }, ip?: string) {
  const row = await forDoctor(auth, appointmentId);
  if (row.status !== 'IN_PROGRESS' && row.status !== 'COMPLETED') {
    throw AppError.conflict('A summary can be written once the consultation has started', 'CONSULTATION_NOT_STARTED');
  }
  const consultation = row.consultation;
  if (!consultation) throw AppError.conflict('Consultation has not started', 'NO_CONSULTATION');

  const [patient, prescriptions] = await Promise.all([
    prisma.patientProfile.findUniqueOrThrow({ where: { id: row.patient.id }, select: { preferredLanguage: true } }),
    prisma.prescription.findMany({ where: { consultationId: consultation.id }, select: { status: true, diagnosis: true } }),
  ]);
  const notes = consultation.notes.map((n) => n.note.trim()).filter(Boolean);
  if (!notes.length && !consultation.followUpPlans.length) {
    throw AppError.conflict('Add consultation notes or a follow-up plan first', 'NOTHING_TO_SUMMARIZE');
  }

  await requireAiTools();
  // The notes are the patient's health data: they go to the AI only with the patient's consent.
  await requireAiConsent(row.patient.id, true);

  const lang: ReplyLanguage = input.language ?? patient.preferredLanguage;
  const diagnoses = prescriptions.filter((p) => p.status === 'ISSUED' && p.diagnosis).map((p) => p.diagnosis!);
  const draftPrescriptions = prescriptions.filter((p) => p.status === 'DRAFT').length;

  const content = await metered(auth.userId, 'visit_summary', async () => {
    const result = await callModel({
      task: 'visit_summary',
      system: SUMMARY_SYSTEM,
      user: [
        `<reply_language>${languageName(lang)}</reply_language>`,
        block(
          'notes',
          [row.reason ? `Reason for visit: ${row.reason}` : null, diagnoses.length ? `Diagnosis on prescription: ${diagnoses.join('; ')}` : null, ...notes]
            .filter(Boolean)
            .join('\n\n'),
        ),
        block(
          'data',
          consultation.followUpPlans.map((f) => `Follow-up: ${f.instructions}${f.dueAt ? ` (due ${f.dueAt.toISOString().slice(0, 10)})` : ''}`).join('\n') ||
            '(no follow-up plan)',
        ),
      ].join('\n\n'),
      schema: summaryModelSchema,
      fake: () => ({
        overview: 'Fake provider draft. Please edit before publishing.',
        diagnosis: diagnoses[0] ?? '',
        advice: [],
        followUp: consultation.followUpPlans[0]?.instructions ?? '',
        warningSigns: [],
      }),
      maxTokens: 6000,
    });
    if (!result.output) {
      throw new AppError(502, 'AI_UNAVAILABLE', 'The AI could not draft this summary. Please write it yourself or try again.');
    }
    const clean = (s: string) => s.trim();
    const value: SummaryContent = {
      overview: clean(result.output.overview),
      diagnosis: clean(result.output.diagnosis),
      advice: result.output.advice.map(clean).filter(Boolean),
      followUp: clean(result.output.followUp),
      warningSigns: result.output.warningSigns.map(clean).filter(Boolean),
      medicines: await loadIssuedMedicines(consultation.id, lang),
    };
    return {
      value: { value, modelVersion: result.modelVersion },
      modelVersion: result.modelVersion,
      metadata: { notes: notes.length, medicines: value.medicines.length, language: lang, promptVersion: VISIT_SUMMARY_PROMPT_VERSION },
    };
  });

  const data = {
    status: 'DRAFT' as const,
    language: lang,
    content: content.value as unknown as Prisma.InputJsonValue,
    modelVersion: content.modelVersion,
    generatedById: auth.userId,
    editedByDoctor: false,
    publishedAt: null,
    publishedById: null,
  };
  const saved = await prisma.$transaction(async (tx) => {
    const s = await tx.afterVisitSummary.upsert({ where: { appointmentId }, create: { ...data, appointmentId }, update: data });
    await recordAudit({ actorId: auth.userId, action: 'VISIT_SUMMARY_GENERATED', resourceType: 'appointment', resourceId: appointmentId, ip }, tx);
    return s;
  });
  return {
    ...present(saved, row.doctor.user.fullName),
    // Draft prescriptions are left out until issued; publishing refreshes the medicine list.
    draftPrescriptionsLeftOut: draftPrescriptions,
  };
}

export async function updateSummary(auth: AuthContext, appointmentId: string, patch: Partial<Omit<SummaryContent, 'medicines'>>, ip?: string) {
  const row = await forDoctor(auth, appointmentId);
  const existing = await prisma.afterVisitSummary.findUnique({ where: { appointmentId } });
  if (!existing) throw AppError.notFound('Visit summary');
  const content = { ...(existing.content as unknown as SummaryContent), ...patch };
  const saved = await prisma.$transaction(async (tx) => {
    const s = await tx.afterVisitSummary.update({
      where: { id: existing.id },
      data: { content: content as unknown as Prisma.InputJsonValue, editedByDoctor: true },
    });
    await recordAudit(
      { actorId: auth.userId, action: 'VISIT_SUMMARY_EDITED', resourceType: 'appointment', resourceId: appointmentId, ip, metadata: { fields: Object.keys(patch) } },
      tx,
    );
    return s;
  });
  return present(saved, row.doctor.user.fullName);
}

export async function publishSummary(auth: AuthContext, appointmentId: string, ip?: string) {
  const row = await forDoctor(auth, appointmentId);
  const existing = await prisma.afterVisitSummary.findUnique({ where: { appointmentId } });
  if (!existing) throw AppError.notFound('Visit summary');
  if (!row.consultation) throw AppError.conflict('Consultation has not started', 'NO_CONSULTATION');

  // Medicines come from what is issued now, in case the prescription changed after the draft.
  const content: SummaryContent = {
    ...(existing.content as unknown as SummaryContent),
    medicines: await loadIssuedMedicines(row.consultation.id, existing.language),
  };
  const saved = await prisma.$transaction(async (tx) => {
    const s = await tx.afterVisitSummary.update({
      where: { id: existing.id },
      data: { status: 'PUBLISHED', content: content as unknown as Prisma.InputJsonValue, publishedAt: new Date(), publishedById: auth.userId },
    });
    await recordAudit({ actorId: auth.userId, action: 'VISIT_SUMMARY_PUBLISHED', resourceType: 'appointment', resourceId: appointmentId, ip }, tx);
    if (existing.status !== 'PUBLISHED') {
      await notify(tx, row.patient.userId, 'VISIT_SUMMARY_READY', 'Visit summary ready', 'Your doctor shared a summary of your visit. Open the app to read it.', {
        appointmentId,
      });
    }
    return s;
  });
  return present(saved, row.doctor.user.fullName);
}

export async function getSummary(auth: AuthContext, appointmentId: string) {
  const { row, actor } = await loadForActor(auth, appointmentId);
  if (actor === 'ADMIN') throw AppError.notFound('Visit summary');
  const summary = await prisma.afterVisitSummary.findUnique({ where: { appointmentId } });
  // Patients see it only once the doctor has published it.
  if (!summary || (actor === 'PATIENT' && summary.status !== 'PUBLISHED')) throw AppError.notFound('Visit summary');
  return present(summary, row.doctor.user.fullName);
}
