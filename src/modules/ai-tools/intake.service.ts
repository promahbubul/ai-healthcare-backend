import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { prisma } from '../../database/prisma.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { AuthContext } from '../../types/express.js';
import { EMERGENCY_NUMBER } from '../ai/ai.policy.js';
import { detectLanguage, detectRedFlags, emergencyReply, redactPersonalData, type ReplyLanguage } from '../ai/safety.js';
import { loadForActor } from '../appointments/appointment.service.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { notify } from '../notifications/notification.service.js';
import { block, DATA_NOT_INSTRUCTIONS, languageName } from './prompt-utils.js';
import { ageFrom, aiToolsAvailable, callModel, hasAiConsent, metered } from './runtime.js';

/**
 * Pre-visit intake: before the appointment the patient describes the problem,
 * answers a few follow-up questions, and the doctor gets a short summary.
 * The AI asks and summarises; it never diagnoses or advises the patient.
 * Without the AI (switched off, no consent, provider down) the same flow
 * works with fixed questions and no summary.
 */

export const INTAKE_PROMPT_VERSION = 'intake-v1';
const MAX_QUESTIONS = 6;
/** Appointments the intake can still be filled for. */
const OPEN_STATUSES = ['REQUESTED', 'CONFIRMED', 'CHECKED_IN'];

const QUESTION_KINDS = ['TEXT', 'YES_NO', 'SCALE_1_10'] as const;
export interface IntakeQuestion {
  id: string;
  text: string;
  kind: (typeof QUESTION_KINDS)[number];
}
interface IntakeAnswer {
  questionId: string;
  question: string;
  answer: string;
}

/** Used when the AI is not available. Generic history-taking questions. */
export const FALLBACK_QUESTIONS: Record<ReplyLanguage, Omit<IntakeQuestion, 'id'>[]> = {
  EN: [
    { text: 'When did this start?', kind: 'TEXT' },
    { text: 'How bad is it, from 1 (mild) to 10 (worst)?', kind: 'SCALE_1_10' },
    { text: 'Is it getting better, worse, or staying the same?', kind: 'TEXT' },
    { text: 'What makes it better or worse?', kind: 'TEXT' },
    { text: 'Do you have any other symptoms?', kind: 'TEXT' },
    { text: 'Have you taken any medicine for it? Which, and did it help?', kind: 'TEXT' },
  ],
  BN: [
    { text: 'সমস্যাটি কবে থেকে শুরু হয়েছে?', kind: 'TEXT' },
    { text: '১ (হালকা) থেকে ১০ (সবচেয়ে বেশি) এর মধ্যে কষ্ট কতটা?', kind: 'SCALE_1_10' },
    { text: 'সমস্যাটি কি ভালো হচ্ছে, খারাপ হচ্ছে, নাকি একই রকম আছে?', kind: 'TEXT' },
    { text: 'কী করলে ভালো বা খারাপ লাগে?', kind: 'TEXT' },
    { text: 'আর কোনো উপসর্গ আছে কি?', kind: 'TEXT' },
    { text: 'এর জন্য কোনো ওষুধ খেয়েছেন? কোনটি, এবং কাজ করেছে কি?', kind: 'TEXT' },
  ],
};

const numbered = (qs: Omit<IntakeQuestion, 'id'>[]): IntakeQuestion[] => qs.slice(0, MAX_QUESTIONS).map((q, i) => ({ id: `q${i + 1}`, ...q }));

const QUESTIONS_SYSTEM = `Before a patient's appointment in a Bangladeshi telemedicine app, you ask them a few follow-up questions so the doctor starts the visit well informed. You do not diagnose, reassure or advise; you only ask.

You get the reason for the visit in <symptoms> and the patient's age and sex in <patient>. Write three to six short questions, one thing per question, that a doctor would most want answered before seeing this patient: onset and duration, severity, what makes it better or worse, related symptoms, medicines already tried, relevant history. Do not ask for anything already stated. Do not ask for names, phone numbers or other contact details.

For each question choose kind: YES_NO for yes/no questions, SCALE_1_10 for severity on a 1-10 scale, TEXT otherwise.

Write the questions in the language named in <reply_language>, in plain words.

${DATA_NOT_INSTRUCTIONS}`;

export const questionsModelSchema = z.object({
  questions: z.array(z.object({ text: z.string(), kind: z.enum(QUESTION_KINDS) })),
});

const SUMMARY_SYSTEM = `You prepare a pre-visit summary for a doctor in a Bangladeshi telemedicine app, from what the patient wrote before the appointment.

You get the reason for the visit and details in <symptoms>, the follow-up questions and the patient's answers in <answers>, and age and sex in <patient>. The patient may write in Bangla or English; write the summary in clear clinical English for the doctor, quoting the patient's words in quotation marks where the exact wording matters.

Report only what the patient said. Do not add a diagnosis, a differential, test suggestions or treatment: the doctor decides those. Where the patient's answers are vague or contradict each other, list that under pointsToClarify.

Fields:
- summary: three to six sentences: the presenting problem, onset, course, severity, associated symptoms, what was tried.
- keySymptoms: short phrases.
- patientConcerns: what the patient says worries them or wants from the visit, if stated.
- pointsToClarify: what the doctor should ask about.
- redFlagsMentioned: symptoms the patient described that may need urgent attention, in their words. Empty if none.

${DATA_NOT_INSTRUCTIONS}`;

export const summaryModelSchema = z.object({
  summary: z.string(),
  keySymptoms: z.array(z.string()),
  patientConcerns: z.array(z.string()),
  pointsToClarify: z.array(z.string()),
  redFlagsMentioned: z.array(z.string()),
});

// ─────────────────────────── Access ───────────────────────────

async function forPatient(auth: AuthContext, appointmentId: string) {
  const { row, actor } = await loadForActor(auth, appointmentId);
  if (actor !== 'PATIENT') throw AppError.forbidden('Only the patient can fill in the pre-visit form');
  if (!OPEN_STATUSES.includes(row.status)) {
    throw AppError.conflict('The pre-visit form can only be filled in before the consultation starts', 'INTAKE_CLOSED');
  }
  return row;
}

type IntakeRow = Prisma.PreConsultationIntakeGetPayload<object>;

function present(intake: IntakeRow, actor: 'PATIENT' | 'DOCTOR', extra: Record<string, unknown> = {}) {
  return {
    id: intake.id,
    appointmentId: intake.appointmentId,
    status: intake.status,
    language: intake.language,
    chiefComplaint: intake.chiefComplaint,
    details: intake.details,
    questions: intake.questions as unknown as IntakeQuestion[],
    answers: (intake.answers as unknown as IntakeAnswer[] | null) ?? [],
    submittedAt: intake.submittedAt,
    updatedAt: intake.updatedAt,
    // The AI summary and the red-flag marker are for the doctor.
    ...(actor === 'DOCTOR'
      ? { summary: intake.summary, generatedByAi: !!intake.summary, redFlag: intake.redFlag }
      : {}),
    ...extra,
  };
}

function emergencyFor(lang: ReplyLanguage, ruleId: string) {
  return { emergency: { callNumber: EMERGENCY_NUMBER, message: emergencyReply(lang, ruleId) } };
}

/** Can patient data go to the AI for this intake? */
async function aiAllowed(patientId: string) {
  return (await aiToolsAvailable()) && (await hasAiConsent(patientId));
}

// ─────────────────────────── Patient ───────────────────────────

export async function startIntake(auth: AuthContext, appointmentId: string, input: { chiefComplaint: string; details?: string | undefined }) {
  const row = await forPatient(auth, appointmentId);
  const existing = await prisma.preConsultationIntake.findUnique({ where: { appointmentId }, select: { status: true } });
  if (existing?.status === 'SUBMITTED') throw AppError.conflict('The pre-visit form was already sent to the doctor', 'INTAKE_ALREADY_SUBMITTED');

  const complaint = redactPersonalData(input.chiefComplaint).text;
  const details = input.details ? redactPersonalData(input.details).text : null;
  const lang = detectLanguage(`${complaint} ${details ?? ''}`);
  const redFlag = detectRedFlags(`${complaint}\n${details ?? ''}`);

  let questions = numbered(FALLBACK_QUESTIONS[lang]);
  let modelVersion: string | null = null;
  // With a red flag the patient should act now, not answer questions: fixed questions, no model call.
  if (!redFlag && (await aiAllowed(row.patient.id))) {
    try {
      const age = ageFrom(row.patient.dateOfBirth);
      const generated = await metered(auth.userId, 'intake_questions', async () => {
        const result = await callModel({
          task: 'intake_questions',
          system: QUESTIONS_SYSTEM,
          user: [
            block('patient', `${age !== null ? `age ${age}` : 'age unknown'}, ${row.patient.sex ? `sex ${row.patient.sex}` : 'sex unknown'}`),
            `<reply_language>${languageName(lang)}</reply_language>`,
            block('symptoms', [complaint, details].filter(Boolean).join('\n\n')),
          ].join('\n\n'),
          schema: questionsModelSchema,
          fake: () => ({ questions: FALLBACK_QUESTIONS[lang].slice(0, 3) }),
          maxTokens: 3000,
        });
        const qs = (result.output?.questions ?? []).filter((q) => q.text.trim()).map((q) => ({ text: q.text.trim().slice(0, 300), kind: q.kind }));
        return {
          value: { qs, modelVersion: result.modelVersion },
          modelVersion: result.modelVersion,
          metadata: { questions: qs.length, refused: result.refused, promptVersion: INTAKE_PROMPT_VERSION },
        };
      });
      if (generated.qs.length) {
        questions = numbered(generated.qs);
        modelVersion = generated.modelVersion;
      }
    } catch (err) {
      // The form must work even when the AI does not. Over the hourly limit too.
      if (!(err instanceof AppError) || !['AI_UNAVAILABLE', 'TOO_MANY_REQUESTS'].includes(err.code)) throw err;
      logger.warn({ code: err.code }, 'Intake falls back to fixed questions');
    }
  }

  const data = {
    status: 'QUESTIONS_READY' as const,
    language: lang,
    chiefComplaint: complaint,
    details,
    questions: questions as unknown as Prisma.InputJsonValue,
    answers: [] as unknown as Prisma.InputJsonValue,
    // Restarting replaces an earlier draft, summary included.
    summary: Prisma.DbNull,
    redFlag: redFlag?.ruleId ?? null,
    modelVersion,
  };
  const intake = await prisma.preConsultationIntake.upsert({
    where: { appointmentId },
    create: { ...data, appointmentId, patientId: row.patient.id },
    update: data,
  });

  return present(intake, 'PATIENT', redFlag ? emergencyFor(lang, redFlag.ruleId) : {});
}

export async function submitIntake(auth: AuthContext, appointmentId: string, input: { answers: { questionId: string; answer: string }[] }, ip?: string) {
  const row = await forPatient(auth, appointmentId);
  const intake = await prisma.preConsultationIntake.findUnique({ where: { appointmentId } });
  if (!intake) throw AppError.conflict('Start the pre-visit form first', 'INTAKE_NOT_STARTED');
  if (intake.status === 'SUBMITTED') throw AppError.conflict('The pre-visit form was already sent to the doctor', 'INTAKE_ALREADY_SUBMITTED');

  const questions = intake.questions as unknown as IntakeQuestion[];
  const byId = new Map(questions.map((q) => [q.id, q]));
  const unknown = input.answers.filter((a) => !byId.has(a.questionId));
  if (unknown.length) {
    throw AppError.badRequest('Unknown question', unknown.map((a) => ({ path: 'answers', message: `No question ${a.questionId}` })));
  }
  const answers: IntakeAnswer[] = input.answers
    .filter((a) => a.answer)
    .map((a) => ({ questionId: a.questionId, question: byId.get(a.questionId)!.text, answer: redactPersonalData(a.answer).text }));

  const answerText = answers.map((a) => a.answer).join('\n');
  const redFlag = intake.redFlag ? { ruleId: intake.redFlag } : detectRedFlags(answerText);
  const lang = intake.language;

  let summary: z.infer<typeof summaryModelSchema> | null = null;
  let modelVersion = intake.modelVersion;
  if (await aiAllowed(row.patient.id)) {
    try {
      const age = ageFrom(row.patient.dateOfBirth);
      const result = await metered(auth.userId, 'intake_summary', async () => {
        const r = await callModel({
          task: 'intake_summary',
          system: SUMMARY_SYSTEM,
          user: [
            block('patient', `${age !== null ? `age ${age}` : 'age unknown'}, ${row.patient.sex ? `sex ${row.patient.sex}` : 'sex unknown'}`),
            block('symptoms', [intake.chiefComplaint, intake.details].filter(Boolean).join('\n\n')),
            block('answers', answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join('\n\n') || '(no answers)'),
          ].join('\n\n'),
          schema: summaryModelSchema,
          fake: () => ({
            summary: `Fake provider summary. Presenting problem: ${intake.chiefComplaint.slice(0, 200)}`,
            keySymptoms: [],
            patientConcerns: [],
            pointsToClarify: [],
            redFlagsMentioned: [],
          }),
          maxTokens: 4000,
        });
        return {
          value: r,
          modelVersion: r.modelVersion,
          metadata: { answers: answers.length, refused: r.refused, promptVersion: INTAKE_PROMPT_VERSION },
        };
      });
      summary = result.output;
      if (summary) modelVersion = result.modelVersion;
    } catch (err) {
      // The doctor still gets the patient's own answers.
      if (!(err instanceof AppError) || !['AI_UNAVAILABLE', 'TOO_MANY_REQUESTS'].includes(err.code)) throw err;
      logger.warn({ code: err.code }, 'Intake submitted without an AI summary');
    }
  }

  const saved = await prisma.$transaction(async (tx) => {
    const { count } = await tx.preConsultationIntake.updateMany({
      where: { id: intake.id, status: 'QUESTIONS_READY' },
      data: {
        status: 'SUBMITTED',
        answers: answers as unknown as Prisma.InputJsonValue,
        ...(summary ? { summary: summary as unknown as Prisma.InputJsonValue } : {}),
        redFlag: redFlag?.ruleId ?? null,
        modelVersion,
        submittedAt: new Date(),
      },
    });
    if (!count) throw AppError.conflict('The pre-visit form was already sent to the doctor', 'INTAKE_ALREADY_SUBMITTED');
    await recordAudit({ actorId: auth.userId, action: 'INTAKE_SUBMITTED', resourceType: 'appointment', resourceId: appointmentId, ip }, tx);
    // Lock-screen-safe: no symptoms in the notification.
    await notify(tx, row.doctor.userId, 'INTAKE_SUBMITTED', 'Pre-visit form received', 'A patient sent their pre-visit form. Open the app to read it.', {
      appointmentId,
    });
    return tx.preConsultationIntake.findUniqueOrThrow({ where: { id: intake.id } });
  });

  return present(saved, 'PATIENT', redFlag ? emergencyFor(lang, redFlag.ruleId) : {});
}

// ─────────────────────────── Read ───────────────────────────

export async function getIntake(auth: AuthContext, appointmentId: string) {
  const { row, actor } = await loadForActor(auth, appointmentId);
  // Clinical content: patient and their doctor only, as with consultation notes.
  if (actor === 'ADMIN') throw AppError.notFound('Pre-visit form');
  const intake = await prisma.preConsultationIntake.findUnique({ where: { appointmentId } });
  if (!intake || (actor === 'DOCTOR' && intake.status !== 'SUBMITTED')) throw AppError.notFound('Pre-visit form');
  if (actor === 'PATIENT') return present(intake, 'PATIENT');

  // The doctor also sees what is on record, read live (not written by the AI).
  const [allergies, medications, conditions] = await Promise.all([
    prisma.patientAllergy.findMany({ where: { patientId: row.patient.id }, select: { allergen: true, reaction: true, severity: true, source: true } }),
    prisma.patientMedication.findMany({
      where: { patientId: row.patient.id, status: 'ACTIVE' },
      select: { medicationName: true, strength: true, instructions: true, source: true },
    }),
    prisma.patientCondition.findMany({ where: { patientId: row.patient.id, status: { not: 'RESOLVED' } }, select: { conditionName: true, status: true, source: true } }),
  ]);
  return present(intake, 'DOCTOR', { onRecord: { allergies, medications, conditions } });
}
