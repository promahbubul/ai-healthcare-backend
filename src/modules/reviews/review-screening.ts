import { createHash } from 'node:crypto';
import { z } from 'zod';
import { redactPersonalData } from '../ai/safety.js';

/**
 * Decides whether a new review is published at once or held for an admin.
 * Two kinds of evidence, both recorded as flags the admin can read:
 *  - fixed signals computed here (copied text, links, bursts, new accounts);
 *  - the AI's reading of the text (abuse, spam, off-topic, likely fake...).
 * The AI never removes a review: at worst it holds one for a person to decide.
 */

export type FlagCode =
  | 'DUPLICATE_TEXT'
  | 'CONTACT_OR_LINK'
  | 'REVIEW_BURST'
  | 'NEW_ACCOUNT'
  | 'ABUSIVE'
  | 'SPAM'
  | 'IDENTIFIES_SOMEONE'
  | 'LIKELY_FAKE'
  | 'OFF_TOPIC'
  | 'SENSITIVE_HEALTH_DETAILS'
  | 'RATING_TEXT_MISMATCH'
  | 'AI_NOT_CHECKED';

export interface Flag {
  code: FlagCode;
  source: 'RULE' | 'AI';
  detail?: string;
}

/** Points per flag. A "hold" flag sends the review to an admin whatever the total. */
const WEIGHTS: Record<FlagCode, { points: number; hold: boolean }> = {
  DUPLICATE_TEXT: { points: 60, hold: true },
  CONTACT_OR_LINK: { points: 50, hold: true },
  ABUSIVE: { points: 70, hold: true },
  SPAM: { points: 60, hold: true },
  IDENTIFIES_SOMEONE: { points: 50, hold: true },
  AI_NOT_CHECKED: { points: 0, hold: true },
  LIKELY_FAKE: { points: 40, hold: false },
  REVIEW_BURST: { points: 30, hold: false },
  OFF_TOPIC: { points: 25, hold: false },
  SENSITIVE_HEALTH_DETAILS: { points: 20, hold: false },
  NEW_ACCOUNT: { points: 15, hold: false },
  RATING_TEXT_MISMATCH: { points: 15, hold: false },
};

/** At or above this score a review waits for an admin. */
export const HOLD_THRESHOLD = 40;
/** This many reviews for one doctor within 24 hours is unusual. */
export const BURST_PER_DAY = 5;
export const NEW_ACCOUNT_DAYS = 3;

/** For finding the same text posted twice: case, punctuation and spacing do not count. */
export function normalizeComment(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

/** Short comments ("very good doctor") are legitimately repeated, so they get no hash. */
export function commentHash(text: string | null | undefined): string | null {
  if (!text) return null;
  const n = normalizeComment(text);
  return n.length >= 20 ? createHash('sha256').update(n).digest('hex') : null;
}

const LINK = /(https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(com|net|org|info|xyz|bd|io|me|link)\b/i;

export function hasContactOrLink(text: string): boolean {
  return redactPersonalData(text).redactions > 0 || LINK.test(text);
}

export interface RuleSignals {
  /** Other reviews with the same text. */
  duplicates: number;
  /** Reviews this doctor received in the last 24 hours, this one excluded. */
  doctorReviewsLastDay: number;
  reviewerAccountAgeDays: number;
  contactOrLink: boolean;
}

export const aiVerdictSchema = z.object({
  abusive: z.boolean(),
  spam: z.boolean(),
  identifiesSomeone: z.boolean(),
  likelyFake: z.boolean(),
  offTopic: z.boolean(),
  sensitiveHealthDetails: z.boolean(),
  ratingTextMismatch: z.boolean(),
  /** One short sentence for the admin. */
  explanation: z.string(),
});
export type AiVerdict = z.infer<typeof aiVerdictSchema>;

export function screenReview(signals: RuleSignals, ai: AiVerdict | null, hasComment: boolean) {
  const flags: Flag[] = [];
  if (signals.duplicates > 0) flags.push({ code: 'DUPLICATE_TEXT', source: 'RULE', detail: `${signals.duplicates} other review(s) with the same text` });
  if (signals.contactOrLink) flags.push({ code: 'CONTACT_OR_LINK', source: 'RULE' });
  if (signals.doctorReviewsLastDay >= BURST_PER_DAY) {
    flags.push({ code: 'REVIEW_BURST', source: 'RULE', detail: `${signals.doctorReviewsLastDay} reviews for this doctor in 24 hours` });
  }
  if (signals.reviewerAccountAgeDays < NEW_ACCOUNT_DAYS) flags.push({ code: 'NEW_ACCOUNT', source: 'RULE' });

  if (hasComment && !ai) flags.push({ code: 'AI_NOT_CHECKED', source: 'RULE', detail: 'The text could not be screened automatically' });
  if (ai) {
    const detail = ai.explanation.trim().slice(0, 300) || undefined;
    const add = (on: boolean, code: FlagCode) => on && flags.push({ code, source: 'AI', ...(detail ? { detail } : {}) });
    add(ai.abusive, 'ABUSIVE');
    add(ai.spam, 'SPAM');
    add(ai.identifiesSomeone, 'IDENTIFIES_SOMEONE');
    add(ai.likelyFake, 'LIKELY_FAKE');
    add(ai.offTopic, 'OFF_TOPIC');
    add(ai.sensitiveHealthDetails, 'SENSITIVE_HEALTH_DETAILS');
    add(ai.ratingTextMismatch, 'RATING_TEXT_MISMATCH');
  }

  const riskScore = Math.min(100, flags.reduce((sum, f) => sum + WEIGHTS[f.code].points, 0));
  const hold = riskScore >= HOLD_THRESHOLD || flags.some((f) => WEIGHTS[f.code].hold);
  return { riskScore, flags, status: hold ? ('PENDING_MODERATION' as const) : ('PUBLISHED' as const) };
}
