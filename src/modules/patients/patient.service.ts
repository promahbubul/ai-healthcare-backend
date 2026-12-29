import type { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import type {
  createAllergySchema,
  createConditionSchema,
  createFamilyMemberSchema,
  createMedicationSchema,
  updateFamilyMemberSchema,
  updatePatientSchema,
} from './patient.schema.js';

/** Resolve the patient profile owned by the logged-in user. */
export async function getPatientIdForUser(userId: string): Promise<string> {
  const profile = await prisma.patientProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) throw AppError.forbidden('A patient profile is required', 'NOT_A_PATIENT');
  return profile.id;
}

const toDate = (value: string | null | undefined) =>
  value === undefined ? undefined : value === null ? null : new Date(`${value}T00:00:00.000Z`);

export const familyMemberSelect = {
  id: true,
  fullName: true,
  relation: true,
  dateOfBirth: true,
  sex: true,
  createdAt: true,
} as const;

export async function getMyProfile(userId: string) {
  const profile = await prisma.patientProfile.findUnique({
    where: { userId },
    include: {
      user: { select: { fullName: true, email: true, phone: true } },
      allergies: { orderBy: { recordedAt: 'desc' } },
      conditions: { orderBy: { recordedAt: 'desc' } },
      medications: { where: { status: 'ACTIVE' }, orderBy: { medicationName: 'asc' } },
      familyMembers: { where: { removedAt: null }, orderBy: { createdAt: 'asc' }, select: familyMemberSelect },
    },
  });
  if (!profile) throw AppError.forbidden('A patient profile is required', 'NOT_A_PATIENT');

  const required = [profile.dateOfBirth, profile.emergencyContactName, profile.emergencyContactPhone, profile.city];
  const completion = Math.round((required.filter(Boolean).length / required.length) * 100);

  return { ...profile, profileCompletion: completion };
}

export async function updateMyProfile(userId: string, input: z.infer<typeof updatePatientSchema>, ip?: string) {
  const patientId = await getPatientIdForUser(userId);
  const { fullName, dateOfBirth, bloodGroup, ...rest } = input;

  await prisma.$transaction(async (tx) => {
    if (fullName !== undefined) {
      await tx.user.update({ where: { id: userId }, data: { fullName } });
    }
    await tx.patientProfile.update({
      where: { id: patientId },
      data: {
        ...rest,
        ...(dateOfBirth !== undefined ? { dateOfBirth: toDate(dateOfBirth) } : {}),
        // Any patient edit resets verification of the blood group.
        ...(bloodGroup !== undefined ? { bloodGroup, bloodGroupVerified: false } : {}),
      },
    });
    await recordAudit(
      {
        actorId: userId,
        action: 'PATIENT_PROFILE_UPDATED',
        resourceType: 'patient_profile',
        resourceId: patientId,
        ip,
        metadata: { fields: Object.keys(input) },
      },
      tx,
    );
  });

  return getMyProfile(userId);
}

// ───────────── Allergies / conditions / medications (patient-reported) ─────────────

export async function addAllergy(userId: string, input: z.infer<typeof createAllergySchema>) {
  const patientId = await getPatientIdForUser(userId);
  return prisma.patientAllergy.create({
    data: { patientId, allergen: input.allergen, reaction: input.reaction ?? null, severity: input.severity },
  });
}

export async function deleteAllergy(userId: string, id: string) {
  const patientId = await getPatientIdForUser(userId);
  const { count } = await prisma.patientAllergy.deleteMany({ where: { id, patientId } });
  if (count === 0) throw AppError.notFound('Allergy');
}

export async function addCondition(userId: string, input: z.infer<typeof createConditionSchema>) {
  const patientId = await getPatientIdForUser(userId);
  return prisma.patientCondition.create({ data: { patientId, ...input } });
}

export async function deleteCondition(userId: string, id: string) {
  const patientId = await getPatientIdForUser(userId);
  const { count } = await prisma.patientCondition.deleteMany({ where: { id, patientId } });
  if (count === 0) throw AppError.notFound('Condition');
}

export async function listMedications(userId: string) {
  const patientId = await getPatientIdForUser(userId);
  return prisma.patientMedication.findMany({ where: { patientId }, orderBy: [{ status: 'asc' }, { medicationName: 'asc' }] });
}

export async function addMedication(userId: string, input: z.infer<typeof createMedicationSchema>) {
  const patientId = await getPatientIdForUser(userId);
  return prisma.patientMedication.create({
    data: {
      patientId,
      medicationName: input.medicationName,
      strength: input.strength ?? null,
      instructions: input.instructions ?? null,
      startDate: toDate(input.startDate) ?? null,
      endDate: toDate(input.endDate) ?? null,
      status: input.status,
    },
  });
}

export async function deleteMedication(userId: string, id: string) {
  const patientId = await getPatientIdForUser(userId);
  const { count } = await prisma.patientMedication.deleteMany({ where: { id, patientId } });
  if (count === 0) throw AppError.notFound('Medication');
}

// ───────────── Family members ─────────────

const MAX_FAMILY_MEMBERS = 10;

export async function listFamilyMembers(userId: string) {
  const patientId = await getPatientIdForUser(userId);
  return prisma.familyMember.findMany({ where: { patientId, removedAt: null }, orderBy: { createdAt: 'asc' }, select: familyMemberSelect });
}

export async function addFamilyMember(userId: string, input: z.infer<typeof createFamilyMemberSchema>, ip?: string) {
  const patientId = await getPatientIdForUser(userId);
  const count = await prisma.familyMember.count({ where: { patientId, removedAt: null } });
  if (count >= MAX_FAMILY_MEMBERS) {
    throw AppError.conflict(`You can add up to ${MAX_FAMILY_MEMBERS} family members`, 'FAMILY_LIMIT');
  }
  return prisma.$transaction(async (tx) => {
    const member = await tx.familyMember.create({
      data: {
        patientId,
        fullName: input.fullName,
        relation: input.relation,
        dateOfBirth: toDate(input.dateOfBirth ?? null) ?? null,
        sex: input.sex ?? null,
      },
      select: familyMemberSelect,
    });
    await recordAudit({ actorId: userId, action: 'FAMILY_MEMBER_ADDED', resourceType: 'family_member', resourceId: member.id, ip }, tx);
    return member;
  });
}

async function ownMember(patientId: string, id: string) {
  const member = await prisma.familyMember.findFirst({ where: { id, patientId, removedAt: null }, select: { id: true } });
  if (!member) throw AppError.notFound('Family member');
  return member;
}

export async function updateFamilyMember(userId: string, id: string, input: z.infer<typeof updateFamilyMemberSchema>, ip?: string) {
  const patientId = await getPatientIdForUser(userId);
  await ownMember(patientId, id);
  const { dateOfBirth, ...rest } = input;
  return prisma.$transaction(async (tx) => {
    const member = await tx.familyMember.update({
      where: { id },
      data: { ...rest, ...(dateOfBirth !== undefined ? { dateOfBirth: toDate(dateOfBirth) } : {}) },
      select: familyMemberSelect,
    });
    await recordAudit(
      { actorId: userId, action: 'FAMILY_MEMBER_UPDATED', resourceType: 'family_member', resourceId: id, ip, metadata: { fields: Object.keys(input) } },
      tx,
    );
    return member;
  });
}

/** Hidden, not deleted: past appointments still name the member. Upcoming ones must be cancelled first. */
export async function removeFamilyMember(userId: string, id: string, ip?: string) {
  const patientId = await getPatientIdForUser(userId);
  await ownMember(patientId, id);
  const upcoming = await prisma.appointment.count({
    where: {
      familyMemberId: id,
      status: { in: ['PENDING_PAYMENT', 'REQUESTED', 'CONFIRMED', 'CHECKED_IN', 'IN_PROGRESS'] },
      endsAt: { gt: new Date() },
    },
  });
  if (upcoming > 0) {
    throw AppError.conflict('This family member has an upcoming appointment. Cancel it first', 'HAS_UPCOMING_APPOINTMENTS');
  }
  await prisma.$transaction(async (tx) => {
    await tx.familyMember.update({ where: { id }, data: { removedAt: new Date() } });
    await recordAudit({ actorId: userId, action: 'FAMILY_MEMBER_REMOVED', resourceType: 'family_member', resourceId: id, ip }, tx);
  });
}

/** A member the patient may book for; throws when it is not theirs or was removed. */
export async function assertOwnFamilyMember(patientId: string, familyMemberId: string) {
  await ownMember(patientId, familyMemberId);
}
