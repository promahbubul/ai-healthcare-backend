import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { computeFreeSlots } from '../scheduling/availability.service.js';
import { listableWhere, publicDoctorSelect, toPublicDoctor } from './doctor.service.js';

/**
 * Ranks verified doctors for a patient. Deterministic and explainable: every
 * point comes from a stated reason the app can show ("speaks Bangla",
 * "available today"). The AI only chooses the specialties (see triage); it
 * never ranks doctors, so it cannot favour one doctor over another.
 */

export type MatchReason =
  | 'SPECIALTY_MATCH'
  | 'RELATED_SPECIALTY'
  | 'SPEAKS_YOUR_LANGUAGE'
  | 'AVAILABLE_TODAY'
  | 'AVAILABLE_THIS_WEEK'
  | 'HIGHLY_RATED'
  | 'EXPERIENCED'
  | 'WITHIN_BUDGET';

export interface MatchFeatures {
  /** 0 = the first specialty asked for, 1 = second... null = none (should not happen). */
  specialtyRank: number | null;
  languageMatch: boolean;
  rating: { average: number; count: number } | null;
  /** Whole days until the first free slot; null = none in the window. */
  daysToFirstSlot: number | null;
  experienceYears: number | null;
  urgent: boolean;
}

/** Reviews are pulled toward this average until a doctor has enough of them. */
const PRIOR_RATING = 4;
const PRIOR_WEIGHT = 5;

export function adjustedRating(rating: MatchFeatures['rating']): number {
  if (!rating || rating.count === 0) return PRIOR_RATING;
  return (rating.average * rating.count + PRIOR_RATING * PRIOR_WEIGHT) / (rating.count + PRIOR_WEIGHT);
}

/** Score out of 100 and the reasons behind it. */
export function scoreDoctor(f: MatchFeatures): { score: number; reasons: MatchReason[] } {
  const reasons: MatchReason[] = [];
  let score = 0;

  if (f.specialtyRank === 0) {
    score += 40;
    reasons.push('SPECIALTY_MATCH');
  } else if (f.specialtyRank !== null) {
    score += f.specialtyRank === 1 ? 30 : 20;
    reasons.push('RELATED_SPECIALTY');
  }

  if (f.languageMatch) {
    score += 15;
    reasons.push('SPEAKS_YOUR_LANGUAGE');
  }

  // 3.0 → 0 points, 5.0 → 20 points.
  const rating = adjustedRating(f.rating);
  score += Math.max(0, Math.min(20, ((rating - 3) / 2) * 20));
  if (rating >= 4.5 && (f.rating?.count ?? 0) >= 5) reasons.push('HIGHLY_RATED');

  // Sooner is better; for urgent cases availability counts half again as much.
  const d = f.daysToFirstSlot;
  const soon = d === null ? 0 : d <= 0 ? 20 : d <= 3 ? 15 : d <= 7 ? 10 : 5;
  score += f.urgent ? soon * 1.5 : soon;
  if (d !== null && d <= 0) reasons.push('AVAILABLE_TODAY');
  else if (d !== null && d <= 7) reasons.push('AVAILABLE_THIS_WEEK');

  const years = f.experienceYears ?? 0;
  score += (Math.min(years, 20) / 20) * 5;
  if (years >= 10) reasons.push('EXPERIENCED');

  return { score: Math.round(score * 10) / 10, reasons };
}

const LANGUAGE_WORDS: Record<'BN' | 'EN', string[]> = {
  BN: ['bn', 'bangla', 'bengali', 'বাংলা'],
  EN: ['en', 'english', 'ইংরেজি'],
};

export function speaksLanguage(doctorLanguages: string[], lang: 'BN' | 'EN'): boolean {
  const words = LANGUAGE_WORDS[lang];
  return doctorLanguages.some((l) => words.includes(l.trim().toLowerCase()));
}

export interface MatchCriteria {
  /** In order of preference. */
  specialtyIds: string[];
  language: 'BN' | 'EN';
  maxFee?: number | undefined;
  city?: string | undefined;
  urgent: boolean;
  limit: number;
  viewerPatientId?: string | undefined;
}

/** How many candidates get the (slower) availability lookup. */
const AVAILABILITY_CANDIDATES = 15;
const AVAILABILITY_DAYS = 14;

export async function matchDoctors(c: MatchCriteria) {
  if (!c.specialtyIds.length) return [];
  const where: Prisma.DoctorProfileWhereInput = {
    ...listableWhere,
    specialties: { some: { specialtyId: { in: c.specialtyIds } } },
    ...(c.maxFee !== undefined ? { consultationFee: { lte: c.maxFee } } : {}),
    ...(c.city ? { clinics: { some: { clinic: { status: 'ACTIVE', city: { contains: c.city } } } } } : {}),
  };
  const rows = await prisma.doctorProfile.findMany({ where, select: publicDoctorSelect, take: 200, orderBy: { id: 'asc' } });
  if (!rows.length) return [];

  const ratings = await prisma.doctorReview.groupBy({
    by: ['doctorId'],
    where: { doctorId: { in: rows.map((r) => r.id) }, status: 'PUBLISHED' },
    _avg: { rating: true },
    _count: { _all: true },
  });
  const ratingOf = new Map(ratings.map((r) => [r.doctorId, { average: r._avg.rating ?? 0, count: r._count._all }]));

  const features = (row: (typeof rows)[number], daysToFirstSlot: number | null): MatchFeatures => {
    const doctorSpecialties = row.specialties.map((s) => s.specialty.id);
    const ranks = c.specialtyIds.map((id, i) => (doctorSpecialties.includes(id) ? i : -1)).filter((i) => i >= 0);
    return {
      specialtyRank: ranks.length ? Math.min(...ranks) : null,
      languageMatch: speaksLanguage(row.languages ? row.languages.split(',') : [], c.language),
      rating: ratingOf.get(row.id) ?? null,
      daysToFirstSlot,
      experienceYears: row.experienceYears,
      urgent: c.urgent,
    };
  };

  // Cheap pre-ranking (as if everyone were free today), then real availability for the best few.
  const shortlist = rows
    .map((row) => ({ row, pre: scoreDoctor(features(row, 0)).score }))
    .sort((a, b) => b.pre - a.pre)
    .slice(0, Math.max(AVAILABILITY_CANDIDATES, c.limit));

  const now = Date.now();
  const ranked = await Promise.all(
    shortlist.map(async ({ row }) => {
      const free = await computeFreeSlots(row.id, undefined, AVAILABILITY_DAYS, c.viewerPatientId);
      const first = free.days.find((d) => d.slots.length)?.slots[0] ?? null;
      const days = first ? Math.max(0, Math.floor((first.startsAt.getTime() - now) / 86_400_000)) : null;
      const { score, reasons } = scoreDoctor(features(row, days));
      if (c.maxFee !== undefined) reasons.push('WITHIN_BUDGET');
      const rating = ratingOf.get(row.id);
      return {
        doctor: toPublicDoctor(row, ratingOf.get(row.id)),
        score,
        reasons,
        rating: rating ? { average: Math.round(rating.average * 10) / 10, count: rating.count } : { average: null, count: 0 },
        nextAvailable: first ? { startsAt: first.startsAt, localTime: first.localTime, timezone: free.timezone } : null,
      };
    }),
  );

  return ranked.sort((a, b) => b.score - a.score || a.doctor.id.localeCompare(b.doctor.id)).slice(0, c.limit);
}
