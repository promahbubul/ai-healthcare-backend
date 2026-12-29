import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ReviewStatus } from '../../generated/prisma/enums.js';
import type { AuthContext } from '../../types/express.js';
import { redactPersonalData } from '../ai/safety.js';
import { block, DATA_NOT_INSTRUCTIONS } from '../ai-tools/prompt-utils.js';
import { aiToolsAvailable, callModel, metered } from '../ai-tools/runtime.js';
import { loadForActor } from '../appointments/appointment.service.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { aiVerdictSchema, commentHash, hasContactOrLink, screenReview, type AiVerdict, type Flag } from './review-screening.js';

export const REVIEW_PROMPT_VERSION = 'review-screen-v1';
/** A visit can be reviewed for this long after it was completed. */
const REVIEW_WINDOW_DAYS = 90;

const SCREEN_SYSTEM = `You screen patient reviews of doctors before they are published in a Bangladeshi telemedicine app. Reviews may be in Bangla, English or a mix. Your answer only decides whether a person checks the review first; you never delete one, so flag when in doubt.

You get the star rating (1-5) and the review text in <review>. Mark each field true or false:
- abusive: insults, threats, hate speech, harassment or obscene language.
- spam: advertising, promotion of another doctor, clinic, pharmacy or product, or text unrelated to any care received.
- identifiesSomeone: names, phone numbers, addresses or other details that identify a patient or a third party (naming the doctor being reviewed is fine).
- likelyFake: signs the review was not written by a real patient of this doctor: generic praise or attack with no detail about a visit, marketing tone, text that reads like a template, or claims that are impossible for a consultation.
- offTopic: not about the doctor, the consultation or the service.
- sensitiveHealthDetails: the reviewer reveals detailed, sensitive health information (for example a mental-health, sexual-health or HIV diagnosis) that they may regret making public.
- ratingTextMismatch: the text clearly contradicts the star rating (glowing text with 1 star, or angry text with 5 stars).

A short, honest, negative review is not abusive, spam or fake. Criticism of a doctor is allowed.

explanation: one sentence in English for the admin, saying which problem you saw, or "No issues." if none.

${DATA_NOT_INSTRUCTIONS}`;

async function aiScreen(userId: string, rating: number, comment: string): Promise<{ verdict: AiVerdict; modelVersion: string } | null> {
  if (!(await aiToolsAvailable())) return null;
  try {
    return await metered(
      userId,
      'review_screen',
      async () => {
        const result = await callModel({
          task: 'review_screen',
          system: SCREEN_SYSTEM,
          user: block('review', `Rating: ${rating}/5\n\n${comment}`),
          schema: aiVerdictSchema,
          fake: () => ({
            abusive: comment.includes('FAKE_ABUSIVE'),
            spam: false,
            identifiesSomeone: false,
            likelyFake: false,
            offTopic: false,
            sensitiveHealthDetails: false,
            ratingTextMismatch: false,
            explanation: 'Fake provider.',
          }),
          maxTokens: 2000,
        });
        const value = result.output ? { verdict: result.output, modelVersion: result.modelVersion } : null;
        return { value, modelVersion: result.modelVersion, metadata: { screened: !!value, refused: result.refused, promptVersion: REVIEW_PROMPT_VERSION } };
      },
      // The platform's own check, not the patient's request: not counted against their allowance.
      { counted: false },
    );
  } catch (err) {
    // Not fatal: the review is held for an admin instead (flag AI_NOT_CHECKED).
    logger.warn({ err: err instanceof AppError ? err.code : err }, 'Review screening failed');
    return null;
  }
}

// ─────────────────────────── Patient ───────────────────────────

const ownSelect = { id: true, appointmentId: true, rating: true, comment: true, status: true, createdAt: true, updatedAt: true } as const;

export async function createReview(auth: AuthContext, appointmentId: string, input: { rating: number; comment?: string | undefined }, ip?: string) {
  const { row, actor } = await loadForActor(auth, appointmentId);
  if (actor !== 'PATIENT') throw AppError.forbidden('Only the patient can review this visit');
  if (row.status !== 'COMPLETED' || !row.completedAt) {
    throw AppError.conflict('You can review a doctor after your consultation is completed', 'VISIT_NOT_COMPLETED');
  }
  if (Date.now() - row.completedAt.getTime() > REVIEW_WINDOW_DAYS * 86_400_000) {
    throw AppError.conflict(`Visits can be reviewed for ${REVIEW_WINDOW_DAYS} days`, 'REVIEW_WINDOW_CLOSED');
  }
  if (await prisma.doctorReview.count({ where: { appointmentId } })) {
    throw AppError.conflict('You have already reviewed this visit', 'ALREADY_REVIEWED');
  }

  const comment = input.comment?.trim() || null;
  const hash = commentHash(comment);
  const [duplicates, doctorReviewsLastDay, user] = await Promise.all([
    hash ? prisma.doctorReview.count({ where: { commentHash: hash } }) : Promise.resolve(0),
    prisma.doctorReview.count({ where: { doctorId: row.doctor.id, createdAt: { gte: new Date(Date.now() - 86_400_000) } } }),
    prisma.user.findUniqueOrThrow({ where: { id: auth.userId }, select: { createdAt: true } }),
  ]);

  // Contact details are removed before the text goes to the AI, as everywhere else.
  const ai = comment ? await aiScreen(auth.userId, input.rating, redactPersonalData(comment).text) : null;
  const screening = screenReview(
    {
      duplicates,
      doctorReviewsLastDay,
      reviewerAccountAgeDays: (Date.now() - user.createdAt.getTime()) / 86_400_000,
      contactOrLink: comment ? hasContactOrLink(comment) : false,
    },
    ai?.verdict ?? null,
    !!comment,
  );

  let review;
  try {
    review = await prisma.$transaction(async (tx) => {
      const r = await tx.doctorReview.create({
        data: {
          appointmentId,
          patientId: row.patient.id,
          doctorId: row.doctor.id,
          rating: input.rating,
          comment,
          commentHash: hash,
          status: screening.status,
          riskScore: screening.riskScore,
          flags: screening.flags as unknown as Prisma.InputJsonValue,
          moderationModel: ai?.modelVersion ?? null,
        },
        select: ownSelect,
      });
      await recordAudit(
        {
          actorId: auth.userId,
          action: 'REVIEW_SUBMITTED',
          resourceType: 'doctor_review',
          resourceId: r.id,
          ip,
          metadata: { status: screening.status, riskScore: screening.riskScore, flags: screening.flags.map((f) => f.code) },
        },
        tx,
      );
      return r;
    });
  } catch (err) {
    // Two submits at once: the unique appointmentId lets only one through.
    if ((err as { code?: string }).code === 'P2002') throw AppError.conflict('You have already reviewed this visit', 'ALREADY_REVIEWED');
    throw err;
  }

  return {
    ...review,
    // Patients are not told which checks fired, so the checks cannot be tuned against.
    message: review.status === 'PUBLISHED' ? 'Thank you. Your review is published.' : 'Thank you. Your review will appear after a quick check.',
  };
}

export async function getOwnReview(auth: AuthContext, appointmentId: string) {
  const { actor } = await loadForActor(auth, appointmentId);
  if (actor !== 'PATIENT') throw AppError.notFound('Review');
  const review = await prisma.doctorReview.findUnique({ where: { appointmentId }, select: ownSelect });
  if (!review) throw AppError.notFound('Review');
  return review;
}

// ─────────────────────────── Public ───────────────────────────

export async function listDoctorReviews(doctorId: string, page: Pagination) {
  const doctor = await prisma.doctorProfile.findFirst({
    where: { id: doctorId, verificationStatus: 'APPROVED', user: { status: 'ACTIVE' } },
    select: { id: true },
  });
  if (!doctor) throw AppError.notFound('Doctor');

  const where: Prisma.DoctorReviewWhereInput = { doctorId, status: 'PUBLISHED' };
  const [items, total, stats, distribution] = await Promise.all([
    prisma.doctorReview.findMany({
      where,
      // No reviewer name: that someone saw this doctor is itself health information.
      select: { id: true, rating: true, comment: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(page),
    }),
    prisma.doctorReview.count({ where }),
    prisma.doctorReview.aggregate({ where, _avg: { rating: true } }),
    prisma.doctorReview.groupBy({ by: ['rating'], where, _count: { _all: true } }),
  ]);
  const counts = Object.fromEntries([1, 2, 3, 4, 5].map((r) => [r, distribution.find((d) => d.rating === r)?._count._all ?? 0]));
  return {
    summary: { average: stats._avg.rating === null ? null : Math.round(stats._avg.rating * 10) / 10, count: total, distribution: counts },
    ...paginated(
      items.map((r) => ({ ...r, reviewer: 'Verified patient' })),
      total,
      page,
    ),
  };
}

// ─────────────────────────── Admin ───────────────────────────

export async function listForModeration(filters: { status?: ReviewStatus | undefined; minRisk?: number | undefined; doctorId?: string | undefined }, page: Pagination) {
  const where: Prisma.DoctorReviewWhereInput = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.minRisk !== undefined ? { riskScore: { gte: filters.minRisk } } : {}),
    ...(filters.doctorId ? { doctorId: filters.doctorId } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.doctorReview.findMany({
      where,
      select: {
        id: true,
        rating: true,
        comment: true,
        status: true,
        riskScore: true,
        flags: true,
        moderationModel: true,
        moderatedAt: true,
        moderationNotes: true,
        createdAt: true,
        doctor: { select: { id: true, user: { select: { fullName: true } } } },
        patient: { select: { id: true, user: { select: { createdAt: true } }, _count: { select: { reviews: true } } } },
      },
      orderBy: [{ riskScore: 'desc' }, { createdAt: 'asc' }],
      ...toSkipTake(page),
    }),
    prisma.doctorReview.count({ where }),
  ]);
  return paginated(
    rows.map(({ patient, doctor, ...r }) => ({
      ...r,
      flags: (r.flags as Flag[] | null) ?? [],
      doctor: { id: doctor.id, fullName: doctor.user.fullName },
      // Enough to judge whether it looks fake, without naming the patient.
      reviewer: {
        ref: patient.id,
        accountAgeDays: Math.floor((Date.now() - patient.user.createdAt.getTime()) / 86_400_000),
        reviewCount: patient._count.reviews,
      },
    })),
    total,
    page,
  );
}

const ACTION_STATUS = { PUBLISH: 'PUBLISHED', HIDE: 'HIDDEN', REMOVE: 'REMOVED' } as const;

export async function moderateReview(adminId: string, id: string, action: keyof typeof ACTION_STATUS, notes: string | undefined, ip?: string) {
  const existing = await prisma.doctorReview.findUnique({ where: { id }, select: { status: true } });
  if (!existing) throw AppError.notFound('Review');
  const status = ACTION_STATUS[action];
  return prisma.$transaction(async (tx) => {
    const r = await tx.doctorReview.update({
      where: { id },
      data: { status, moderatedById: adminId, moderatedAt: new Date(), moderationNotes: notes ?? null },
      select: { id: true, status: true, moderatedAt: true, moderationNotes: true },
    });
    await recordAudit(
      { actorId: adminId, action: 'REVIEW_MODERATED', resourceType: 'doctor_review', resourceId: id, ip, ...(notes ? { reason: notes.slice(0, 500) } : {}), metadata: { from: existing.status, to: status } },
      tx,
    );
    return r;
  });
}
