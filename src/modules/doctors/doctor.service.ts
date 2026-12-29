import { documentsOf, missingDocuments, verificationDocumentsSelect } from './verification-documents.service.js';
import type { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { paginated, toSkipTake } from '../../common/validation/common.schema.js';
import { prisma, type Tx } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import type { ApplyInput, UpdateDoctorInput, listDoctorsQuery } from './doctor.schema.js';

/** Fields that are safe to show to any user. No email or phone. */
export const publicDoctorSelect = {
  id: true,
  bio: true,
  experienceYears: true,
  consultationFee: true,
  onlineFee: true,
  currency: true,
  languages: true,
  verificationStatus: true,
  registrationNumber: true,
  // the specialist degree of the approved application, shown with the BMDC number
  verifications: { where: { status: 'APPROVED' }, orderBy: { reviewedAt: 'desc' }, take: 1, select: { specialistDegree: true } },
  // which kinds of session the doctor holds: clinic, online or both
  availability: { select: { type: true } },
  user: { select: { fullName: true } },
  specialties: { select: { specialty: { select: { id: true, name: true, nameBn: true } } } },
  // Inactive clinics are hidden from patients.
  clinics: {
    where: { clinic: { status: 'ACTIVE' } },
    select: { role: true, clinic: { select: { id: true, name: true, city: true } } },
  },
} satisfies Prisma.DoctorProfileSelect;

export type PublicDoctorRow = Prisma.DoctorProfileGetPayload<{ select: typeof publicDoctorSelect }>;

export type Rating = { average: number | null; count: number };

export function toPublicDoctor(row: PublicDoctorRow, rating: Rating = { average: null, count: 0 }) {
  return {
    id: row.id,
    fullName: row.user.fullName,
    bio: row.bio,
    experienceYears: row.experienceYears,
    consultationFee: row.consultationFee?.toString() ?? null,
    /** fee for an online visit (the clinic fee when the doctor set none) */
    onlineFee: (row.onlineFee ?? row.consultationFee)?.toString() ?? null,
    currency: row.currency,
    /** BMDC registration number, shown with the verified badge */
    registrationNumber: row.registrationNumber,
    /** e.g. "FCPS (Medicine)"; null when the doctor is not a specialist */
    specialistDegree: row.verifications[0]?.specialistDegree ?? null,
    /** IN_PERSON and/or ONLINE: the kinds of session the doctor holds each week */
    sessionTypes: [...new Set(row.availability.map((a) => a.type))].sort(),
    /** published reviews: average stars (one decimal) and how many */
    rating,
    languages: row.languages ? row.languages.split(',') : [],
    verified: row.verificationStatus === 'APPROVED',
    specialties: row.specialties.map((s) => s.specialty),
    clinics: row.clinics.map((c) => ({ ...c.clinic, role: c.role })),
  };
}

export const listableWhere: Prisma.DoctorProfileWhereInput = {
  verificationStatus: 'APPROVED',
  user: { status: 'ACTIVE' },
};

export async function listDoctors(query: z.infer<typeof listDoctorsQuery>) {
  const where: Prisma.DoctorProfileWhereInput = {
    ...listableWhere,
    ...(query.q
      ? {
          OR: [
            { user: { fullName: { contains: query.q } } },
            { specialties: { some: { specialty: { name: { contains: query.q } } } } },
            { clinics: { some: { clinic: { status: 'ACTIVE', name: { contains: query.q } } } } },
          ],
        }
      : {}),
    ...(query.specialtyId ? { specialties: { some: { specialtyId: query.specialtyId } } } : {}),
    ...(query.maxFee !== undefined ? { consultationFee: { lte: query.maxFee } } : {}),
    ...(query.language ? { languages: { contains: query.language } } : {}),
    ...(query.clinicId || query.city
      ? {
          clinics: {
            some: {
              clinic: {
                status: 'ACTIVE',
                ...(query.clinicId ? { id: query.clinicId } : {}),
                ...(query.city ? { city: { contains: query.city } } : {}),
              },
            },
          },
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    prisma.doctorProfile.findMany({
      where,
      select: publicDoctorSelect,
      orderBy: [{ experienceYears: 'desc' }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.doctorProfile.count({ where }),
  ]);

  const ratings = await ratingsOf(rows.map((r) => r.id));
  return paginated(
    rows.map((r) => toPublicDoctor(r, ratings.get(r.id))),
    total,
    query,
  );
}

/** Published reviews per doctor: average (one decimal) and count. */
export async function ratingsOf(doctorIds: string[]): Promise<Map<string, Rating>> {
  if (!doctorIds.length) return new Map();
  const rows = await prisma.doctorReview.groupBy({
    by: ['doctorId'],
    where: { doctorId: { in: doctorIds }, status: 'PUBLISHED' },
    _avg: { rating: true },
    _count: { _all: true },
  });
  return new Map(
    rows.map((r) => [r.doctorId, { average: r._avg.rating === null ? null : Math.round(r._avg.rating * 10) / 10, count: r._count._all }]),
  );
}

export async function getDoctor(id: string) {
  const row = await prisma.doctorProfile.findFirst({ where: { id, ...listableWhere }, select: publicDoctorSelect });
  if (!row) throw AppError.notFound('Doctor');
  return toPublicDoctor(row, (await ratingsOf([row.id])).get(row.id));
}

export async function getOwnDoctorProfile(userId: string) {
  const profile = await prisma.doctorProfile.findUnique({ where: { userId } });
  if (!profile) throw AppError.forbidden('A doctor profile is required', 'NOT_A_DOCTOR');
  return profile;
}

export async function getMyDoctorProfile(userId: string) {
  const profile = await getOwnDoctorProfile(userId);
  const [row, latestVerification] = await Promise.all([
    prisma.doctorProfile.findUniqueOrThrow({ where: { id: profile.id }, select: publicDoctorSelect }),
    prisma.doctorVerification.findFirst({
      where: { doctorId: profile.id },
      orderBy: { createdAt: 'desc' },
      select: { status: true, reviewNotes: true, reviewedAt: true, createdAt: true, ...verificationDocumentsSelect },
    }),
  ]);
  return {
    ...toPublicDoctor(row, (await ratingsOf([row.id])).get(row.id)),
    registrationNumber: profile.registrationNumber,
    verificationStatus: profile.verificationStatus,
    autoConfirmBookings: profile.autoConfirmBookings,
    latestVerification: latestVerification
      ? {
          ...latestVerification,
          documents: documentsOf(latestVerification),
          missingDocuments: missingDocuments(latestVerification),
        }
      : null,
  };
}

/** activeOnly: a new application or admin-added doctor may only pick specialties still offered. */
export async function assertSpecialtiesExist(ids: string[], activeOnly = false) {
  const unique = [...new Set(ids)];
  const count = await prisma.specialty.count({ where: { id: { in: unique }, ...(activeOnly ? { isActive: true } : {}) } });
  if (count !== unique.length) {
    throw AppError.badRequest('One or more specialties do not exist', [{ path: 'specialtyIds', message: 'Unknown specialty' }]);
  }
  return unique;
}

export async function replaceSpecialties(tx: Tx, doctorId: string, specialtyIds: string[]) {
  await tx.doctorSpecialty.deleteMany({ where: { doctorId } });
  await tx.doctorSpecialty.createMany({ data: specialtyIds.map((specialtyId) => ({ doctorId, specialtyId })) });
}

export async function applyForVerification(userId: string, input: ApplyInput, ip?: string) {
  const profile = await getOwnDoctorProfile(userId);
  if (profile.verificationStatus === 'PENDING') {
    throw AppError.conflict('Your application is already under review', 'APPLICATION_PENDING');
  }
  if (profile.verificationStatus === 'APPROVED') {
    throw AppError.conflict('Your account is already verified', 'ALREADY_VERIFIED');
  }
  const specialtyIds = await assertSpecialtiesExist(input.specialtyIds, true);

  await prisma.$transaction(async (tx) => {
    await tx.doctorProfile.update({
      where: { id: profile.id },
      data: {
        registrationNumber: input.registrationNumber,
        bio: input.bio,
        experienceYears: input.experienceYears,
        consultationFee: input.consultationFee,
        languages: input.languages.join(','),
        verificationStatus: 'PENDING',
      },
    });
    await replaceSpecialties(tx, profile.id, specialtyIds);
    const verification = await tx.doctorVerification.create({
      data: {
        doctorId: profile.id,
        credentialType: input.credentialType,
        credentialRef: input.credentialRef ?? null,
        isSpecialist: input.isSpecialist,
        specialistDegree: input.isSpecialist ? (input.specialistDegree ?? null) : null,
      },
    });
    await recordAudit(
      { actorId: userId, action: 'DOCTOR_APPLIED', resourceType: 'doctor_verification', resourceId: verification.id, ip },
      tx,
    );
  });

  return getMyDoctorProfile(userId);
}

export async function updateMyDoctorProfile(userId: string, input: UpdateDoctorInput, ip?: string) {
  const profile = await getOwnDoctorProfile(userId);
  const specialtyIds = input.specialtyIds ? await assertSpecialtiesExist(input.specialtyIds) : undefined;

  await prisma.$transaction(async (tx) => {
    await tx.doctorProfile.update({
      where: { id: profile.id },
      data: {
        ...(input.bio !== undefined ? { bio: input.bio } : {}),
        ...(input.experienceYears !== undefined ? { experienceYears: input.experienceYears } : {}),
        ...(input.consultationFee !== undefined ? { consultationFee: input.consultationFee } : {}),
        ...(input.onlineFee !== undefined ? { onlineFee: input.onlineFee } : {}),
        ...(input.languages !== undefined ? { languages: input.languages.join(',') } : {}),
        ...(input.autoConfirmBookings !== undefined ? { autoConfirmBookings: input.autoConfirmBookings } : {}),
      },
    });
    if (specialtyIds) await replaceSpecialties(tx, profile.id, specialtyIds);
    await recordAudit(
      {
        actorId: userId,
        action: 'DOCTOR_PROFILE_UPDATED',
        resourceType: 'doctor_profile',
        resourceId: profile.id,
        ip,
        metadata: { fields: Object.keys(input) },
      },
      tx,
    );
  });

  return getMyDoctorProfile(userId);
}
