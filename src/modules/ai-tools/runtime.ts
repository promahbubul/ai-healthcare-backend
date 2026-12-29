import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { env } from '../../config/env.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AI_CONSENT_PURPOSE, AI_CONSENT_VERSION } from '../ai/ai.policy.js';
import { getAiProvider, type StructuredRequest, type StructuredResult } from '../ai/provider.js';
import { isEnabled } from '../feature-flags/feature-flag.service.js';

/** Audit actions for calls a user makes. They count against AI_TOOL_CALLS_PER_HOUR. */
export const TOOL_ACTION_PREFIX = 'AI_TOOL_';
/** Audit actions for calls the platform makes on its own (review screening). Not counted. */
export const SYSTEM_ACTION_PREFIX = 'AI_SYSTEM_';

/** True when the care tools may call the model. Features with a non-AI fallback check this. */
export async function aiToolsAvailable(): Promise<boolean> {
  return env.AI_PROVIDER !== 'disabled' && (await isEnabled('ai_tools'));
}

/** For features that have nothing to show without the model. */
export async function requireAiTools() {
  if (!(await aiToolsAvailable())) {
    throw new AppError(503, 'FEATURE_DISABLED', 'This AI feature is temporarily unavailable. For urgent problems call 999.');
  }
}

/**
 * Patient data goes to the AI provider only with the patient's AI consent,
 * whoever starts the call (the patient, or their doctor for a visit summary).
 */
export async function hasAiConsent(patientId: string): Promise<boolean> {
  const consent = await prisma.patientConsent.findFirst({
    where: { patientId, purpose: AI_CONSENT_PURPOSE, status: 'GRANTED' },
    orderBy: { grantedAt: 'desc' },
    select: { version: true },
  });
  return consent?.version === AI_CONSENT_VERSION;
}

export async function requireAiConsent(patientId: string, forDoctor = false) {
  if (await hasAiConsent(patientId)) return;
  throw AppError.forbidden(
    forDoctor
      ? 'This patient has not agreed to AI processing of their data. Write the summary yourself, or ask them to accept the AI terms in the app.'
      : 'Please read and accept the AI assistant terms first',
    'AI_CONSENT_REQUIRED',
  );
}

/** Calls the model. Provider failures become 502 AI_UNAVAILABLE; details go to the log only. */
export async function callModel<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
  const provider = getAiProvider();
  if (!provider) throw AppError.serviceUnavailable('AI features are turned off');
  try {
    return await provider.structured(request);
  } catch (err) {
    logger.error({ err: (err as { cause?: unknown }).cause ?? err, task: request.task }, 'AI tool call failed');
    throw new AppError(502, 'AI_UNAVAILABLE', 'The AI service is not available right now. Please try again later.');
  }
}

export interface MeteredOutcome<T> {
  value: T;
  modelVersion?: string | null | undefined;
  /** Metadata only (counts, kinds, timings). Never health text. */
  metadata?: Record<string, unknown>;
}

/**
 * Runs one AI tool call under the hourly limit and records it in the AI audit
 * trail. As in the assistant, the audit row is written first as a reservation
 * and then counted, so parallel requests cannot all slip under the limit, and
 * a failed call keeps its row and counts too.
 *
 * `counted: false` is for calls the platform makes by itself.
 */
export async function metered<T>(
  userId: string,
  task: string,
  fn: () => Promise<MeteredOutcome<T>>,
  options: { counted?: boolean } = {},
): Promise<T> {
  const counted = options.counted ?? true;
  const action = `${counted ? TOOL_ACTION_PREFIX : SYSTEM_ACTION_PREFIX}${task.toUpperCase()}`;
  const reservation = await prisma.aiAuditEvent.create({
    data: { userId, action, metadata: { pending: true } },
    select: { id: true },
  });

  if (counted) {
    const used = await prisma.aiAuditEvent.count({
      where: { userId, action: { startsWith: TOOL_ACTION_PREFIX }, createdAt: { gte: new Date(Date.now() - 3_600_000) } },
    });
    if (used > env.AI_TOOL_CALLS_PER_HOUR) {
      await prisma.aiAuditEvent.delete({ where: { id: reservation.id } });
      throw AppError.tooManyRequests('You have reached the hourly limit for AI features. Please try again later.');
    }
  }

  const started = Date.now();
  try {
    const outcome = await fn();
    await prisma.aiAuditEvent.update({
      where: { id: reservation.id },
      data: {
        modelVersion: outcome.modelVersion ?? null,
        metadata: { ...(outcome.metadata ?? {}), latencyMs: Date.now() - started } as Prisma.InputJsonValue,
      },
    });
    return outcome.value;
  } catch (err) {
    await prisma.aiAuditEvent
      .update({
        where: { id: reservation.id },
        data: { metadata: { failed: true, error: err instanceof AppError ? err.code : 'INTERNAL_ERROR' } },
      })
      .catch((e: unknown) => logger.error({ err: e }, 'Failed to record failed AI tool call'));
    throw err;
  }
}

/** Age in whole years, or null. */
export function ageFrom(dob: Date | null | undefined, now = new Date()): number | null {
  if (!dob) return null;
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age--;
  return age;
}
