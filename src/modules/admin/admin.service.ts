import { AppError } from '../../common/errors/app-error.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { RoleName, UserStatus } from '../../generated/prisma/enums.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { hashPassword } from '../auth/auth.service.js';
import { assertSpecialtiesExist, replaceSpecialties } from '../doctors/doctor.service.js';
import { DOCUMENT_LABELS, documentsOf, missingDocuments, verificationDocumentsSelect } from '../doctors/verification-documents.service.js';

const DHAKA_OFFSET_MS = 6 * 3_600_000; // UTC+6, no daylight saving
const OVERVIEW_DAYS = 14;

/** YYYY-MM-DD in Bangladesh time */
export const dhakaDay = (d: Date) => new Date(d.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
/** the last `days` Bangladesh days, oldest first, ending today */
export function lastDays(days: number, now = new Date()) {
  const today = Date.parse(`${dhakaDay(now)}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) => new Date(today - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10));
}
/** start of a Bangladesh day as an instant */
const dayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - DHAKA_OFFSET_MS);

/** Counts for the admin home: totals, then the last 14 days of visits and sign-ups (Bangladesh days). */
export async function overview(now = new Date()) {
  const days = lastDays(OVERVIEW_DAYS, now);
  const from = dayStart(days[0]!);
  const today = dayStart(days[days.length - 1]!);
  const tomorrow = new Date(today.getTime() + 86_400_000);

  const [patients, doctors, pendingDoctors, activeUsers, appointments, flaggedReviews, appointmentsToday, activeUsers7d, openTickets, openIncidents, visits, signups] =
    await Promise.all([
      prisma.userRole.count({ where: { role: 'PATIENT' } }),
      prisma.userRole.count({ where: { role: 'DOCTOR' } }),
      prisma.doctorProfile.count({ where: { verificationStatus: 'PENDING' } }),
      prisma.user.count({ where: { status: 'ACTIVE' } }),
      prisma.appointment.count(),
      prisma.doctorReview.count({ where: { status: 'PENDING_MODERATION' } }),
      prisma.appointment.count({ where: { startsAt: { gte: today, lt: tomorrow }, status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } } }),
      prisma.user.count({ where: { lastLoginAt: { gte: new Date(now.getTime() - 7 * 86_400_000) } } }),
      prisma.supportTicket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      prisma.aiIncident.count({ where: { status: { in: ['NEW', 'INVESTIGATING'] } } }),
      prisma.appointment.findMany({
        where: { startsAt: { gte: from, lt: tomorrow }, status: { in: ['COMPLETED', 'CANCELLED', 'NO_SHOW'] } },
        select: { startsAt: true, status: true },
      }),
      prisma.userRole.findMany({
        where: { role: { in: ['PATIENT', 'DOCTOR'] }, user: { createdAt: { gte: from, lt: tomorrow } } },
        select: { role: true, user: { select: { createdAt: true } } },
      }),
    ]);

  const byDay = new Map(days.map((date) => [date, { date, completed: 0, cancelled: 0, noShow: 0 }]));
  for (const v of visits) {
    const d = byDay.get(dhakaDay(v.startsAt));
    if (!d) continue;
    if (v.status === 'COMPLETED') d.completed++;
    else if (v.status === 'CANCELLED') d.cancelled++;
    else d.noShow++;
  }
  const signupDays = new Map(days.map((date) => [date, { date, patients: 0, doctors: 0 }]));
  for (const r of signups) {
    const d = signupDays.get(dhakaDay(r.user.createdAt));
    if (!d) continue;
    if (r.role === 'PATIENT') d.patients++;
    else d.doctors++;
  }

  return {
    // kept for older clients
    patients,
    doctors,
    pendingDoctors,
    activeUsers,
    appointments,
    totals: {
      patients,
      doctors,
      pendingVerifications: pendingDoctors,
      flaggedReviews,
      appointmentsToday,
      activeUsers7d,
      openTickets,
      openIncidents,
    },
    appointmentsByDay: [...byDay.values()],
    signupsByDay: [...signupDays.values()],
  };
}

export async function listUsers(
  filters: { status?: UserStatus | undefined; role?: RoleName | undefined; q?: string | undefined },
  pagination: Pagination,
) {
  const where: Prisma.UserWhereInput = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.role ? { roles: { some: { role: filters.role } } } : {}),
    ...(filters.q
      ? { OR: [{ fullName: { contains: filters.q } }, { email: { contains: filters.q } }, { phone: { contains: filters.q } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
        status: true,
        lastLoginAt: true,
        createdAt: true,
        roles: { select: { role: true } },
      },
      orderBy: { createdAt: 'desc' },
      ...toSkipTake(pagination),
    }),
    prisma.user.count({ where }),
  ]);
  return paginated(
    rows.map((u) => ({ ...u, roles: u.roles.map((r) => r.role) })),
    total,
    pagination,
  );
}

export async function setUserStatus(
  adminId: string,
  userId: string,
  status: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED',
  reason: string,
  ip?: string,
) {
  if (adminId === userId) throw AppError.badRequest('You cannot change your own status');

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { status } });
    if (status !== 'ACTIVE') {
      await tx.refreshSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await recordAudit(
      { actorId: adminId, action: 'ADMIN_USER_STATUS_CHANGED', resourceType: 'user', resourceId: userId, reason, ip, metadata: { status } },
      tx,
    );
  });
}

export async function listPendingDoctors(pagination: Pagination) {
  const where: Prisma.DoctorProfileWhereInput = { verificationStatus: 'PENDING' };
  const [rows, total] = await Promise.all([
    prisma.doctorProfile.findMany({
      where,
      select: {
        id: true,
        registrationNumber: true,
        experienceYears: true,
        updatedAt: true,
        user: { select: { id: true, fullName: true, email: true, phone: true } },
        specialties: { select: { specialty: { select: { id: true, name: true } } } },
        verifications: {
          where: { status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            credentialType: true,
            credentialRef: true,
            createdAt: true,
            createdByAdminId: true,
            extraction: true,
            extractedAt: true,
            ...verificationDocumentsSelect,
          },
        },
      },
      orderBy: { updatedAt: 'asc' },
      ...toSkipTake(pagination),
    }),
    prisma.doctorProfile.count({ where }),
  ]);
  // every paper the application asks for, and which are still missing
  const items = rows.map((r) => ({
    ...r,
    verifications: r.verifications.map((v) => ({ ...v, documents: documentsOf(v), missingDocuments: missingDocuments(v) })),
  }));
  return paginated(items, total, pagination);
}

export async function reviewDoctor(
  adminId: string,
  doctorId: string,
  decision: 'APPROVE' | 'REJECT',
  notes: string | undefined,
  ip?: string,
) {
  const profile = await prisma.doctorProfile.findUnique({ where: { id: doctorId }, select: { verificationStatus: true } });
  if (!profile) throw AppError.notFound('Doctor');
  if (profile.verificationStatus !== 'PENDING') {
    throw AppError.conflict('This doctor has no pending application', 'NOT_PENDING');
  }

  const status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';

  // No approval without the papers: BMDC certificate, both sides of the NID, and the degree of a specialist.
  if (decision === 'APPROVE') {
    const pending = await prisma.doctorVerification.findFirst({
      where: { doctorId, status: 'PENDING' },
      orderBy: { createdAt: 'desc' },
      select: verificationDocumentsSelect,
    });
    const missing = pending ? missingDocuments(pending) : [];
    if (missing.length) {
      throw new AppError(409, 'DOCUMENTS_MISSING', `Upload these papers before approving: ${missing.map((k) => DOCUMENT_LABELS[k]).join(', ')}`, {
        missingDocuments: missing,
      });
    }
  }

  await prisma.$transaction(async (tx) => {
    await tx.doctorProfile.update({ where: { id: doctorId }, data: { verificationStatus: status } });
    await tx.doctorVerification.updateMany({
      where: { doctorId, status: 'PENDING' },
      data: { status, reviewerId: adminId, reviewNotes: notes ?? null, reviewedAt: new Date() },
    });
    await recordAudit(
      {
        actorId: adminId,
        action: decision === 'APPROVE' ? 'ADMIN_DOCTOR_APPROVED' : 'ADMIN_DOCTOR_REJECTED',
        resourceType: 'doctor_profile',
        resourceId: doctorId,
        ip,
        ...(notes ? { reason: notes.slice(0, 500) } : {}),
      },
      tx,
    );
  });

  return { doctorId, verificationStatus: status };
}

// ───────────────────────────── Add a doctor in person ─────────────────────────────

export type CreateDoctorInput = {
  fullName: string;
  phone: string;
  email?: string | undefined;
  temporaryPassword: string;
  registrationNumber: string;
  isSpecialist: boolean;
  specialistDegree?: string | undefined;
  specialtyIds: string[];
  experienceYears: number;
  consultationFee: number;
  languages: string[];
  bio?: string | undefined;
};

/**
 * An admin adds a doctor who came with their papers. The account is active
 * with a temporary password the doctor must change on first login; the
 * application waits for the same review as one made in the app, so the
 * admin uploads the papers and approves it as usual.
 */
export async function createDoctor(adminId: string, input: CreateDoctorInput, ip?: string) {
  const existing = await prisma.user.findFirst({
    where: { OR: [{ phone: input.phone }, ...(input.email ? [{ email: input.email }] : [])] },
    select: { id: true },
  });
  if (existing) throw AppError.conflict('An account with this phone or email already exists', 'ACCOUNT_EXISTS');
  const taken = await prisma.doctorProfile.findUnique({ where: { registrationNumber: input.registrationNumber }, select: { id: true } });
  if (taken) throw AppError.conflict('Another doctor already has this BMDC number', 'REGISTRATION_EXISTS');
  const specialtyIds = await assertSpecialtiesExist(input.specialtyIds, true);
  const passwordHash = await hashPassword(input.temporaryPassword);

  return prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        fullName: input.fullName,
        phone: input.phone,
        email: input.email ?? null,
        passwordHash,
        status: 'ACTIVE',
        mustChangePassword: true,
        mustAcceptTerms: true,
        roles: { create: { role: 'DOCTOR' } },
        doctorProfile: {
          create: {
            registrationNumber: input.registrationNumber,
            bio: input.bio ?? null,
            experienceYears: input.experienceYears,
            consultationFee: input.consultationFee,
            languages: input.languages.join(','),
            verificationStatus: 'PENDING',
          },
        },
      },
      select: { id: true, doctorProfile: { select: { id: true } } },
    });
    const doctorId = user.doctorProfile!.id;
    await replaceSpecialties(tx, doctorId, specialtyIds);
    const verification = await tx.doctorVerification.create({
      data: {
        doctorId,
        credentialType: 'MEDICAL_COUNCIL_REGISTRATION',
        isSpecialist: input.isSpecialist,
        specialistDegree: input.isSpecialist ? (input.specialistDegree ?? null) : null,
        createdByAdminId: adminId,
      },
    });
    // never the password
    await recordAudit(
      { actorId: adminId, action: 'ADMIN_DOCTOR_CREATED', resourceType: 'doctor_profile', resourceId: doctorId, ip, metadata: { userId: user.id, verificationId: verification.id } },
      tx,
    );
    return { userId: user.id, doctorId, verificationId: verification.id, verificationStatus: 'PENDING' as const, mustChangePassword: true, mustAcceptTerms: true };
  });
}

// ───────────────────────────── User detail and roles ─────────────────────────────

/** Account facts for support and admin work. No health data. */
export async function getUserDetail(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      fullName: true,
      email: true,
      phone: true,
      status: true,
      emailVerifiedAt: true,
      phoneVerifiedAt: true,
      failedLoginAttempts: true,
      lockedUntil: true,
      lastLoginAt: true,
      mfaEnabledAt: true,
      createdAt: true,
      roles: { select: { role: true, createdAt: true } },
      doctorProfile: { select: { id: true, verificationStatus: true, registrationNumber: true } },
      patientProfile: { select: { id: true } },
    },
  });
  if (!user) throw AppError.notFound('User');
  const now = new Date();
  const [activeSessions, activeDevices, openTickets, recentAdminActions] = await Promise.all([
    prisma.refreshSession.count({ where: { userId, revokedAt: null, expiresAt: { gt: now } } }),
    prisma.deviceToken.count({ where: { userId, revokedAt: null } }),
    prisma.supportTicket.count({ where: { userId, status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
    prisma.auditLog.findMany({
      where: { resourceType: 'user', resourceId: userId, action: { startsWith: 'ADMIN_' } },
      select: { action: true, reason: true, metadata: true, createdAt: true, actorId: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);
  return { ...user, activeSessions, activeDevices, openTickets, recentAdminActions };
}

const MANAGED_ROLES = ['ADMIN', 'SUPPORT'] as const;
type ManagedRole = (typeof MANAGED_ROLES)[number];

/**
 * Grant or remove staff roles. Patient and doctor roles come from sign-up and
 * verification, not from here. The user is signed out everywhere so the new
 * roles take effect on their next sign-in.
 */
export async function setStaffRoles(
  adminId: string,
  userId: string,
  input: { add: ManagedRole[]; remove: ManagedRole[]; reason: string },
  ip?: string,
) {
  if (adminId === userId) throw AppError.badRequest('You cannot change your own roles');
  if (input.add.some((r) => input.remove.includes(r))) throw AppError.badRequest('A role cannot be added and removed at once');

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { status: true, roles: { select: { role: true } } } });
  if (!user) throw AppError.notFound('User');
  if (input.add.length && user.status !== 'ACTIVE') throw AppError.conflict('Only active users can be given staff roles', 'USER_NOT_ACTIVE');

  await prisma.$transaction(async (tx) => {
    if (input.remove.includes('ADMIN')) {
      const admins = await tx.userRole.count({ where: { role: 'ADMIN', user: { status: 'ACTIVE' } } });
      const isAdmin = user.roles.some((r) => r.role === 'ADMIN');
      if (isAdmin && admins <= 1) throw AppError.conflict('The last admin cannot be removed', 'LAST_ADMIN');
    }
    if (input.add.length) {
      await tx.userRole.createMany({ data: input.add.map((role) => ({ userId, role })), skipDuplicates: true });
    }
    if (input.remove.length) {
      await tx.userRole.deleteMany({ where: { userId, role: { in: input.remove } } });
    }
    await tx.refreshSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
    await recordAudit(
      {
        actorId: adminId,
        action: 'ADMIN_USER_ROLES_CHANGED',
        resourceType: 'user',
        resourceId: userId,
        reason: input.reason,
        ip,
        metadata: { add: input.add, remove: input.remove },
      },
      tx,
    );
  });

  const roles = await prisma.userRole.findMany({ where: { userId }, select: { role: true } });
  return { userId, roles: roles.map((r) => r.role) };
}

// ───────────────────────────── Appointment monitoring ─────────────────────────────

/** Operational view. The visit reason, notes and cancellation text are clinical and are left out. */
const adminAppointmentSelect = {
  id: true,
  type: true,
  status: true,
  startsAt: true,
  endsAt: true,
  timezone: true,
  feeAmount: true,
  currency: true,
  rescheduleCount: true,
  createdAt: true,
  confirmedAt: true,
  checkedInAt: true,
  completedAt: true,
  cancelledAt: true,
  cancelledById: true,
  doctor: {
    select: {
      id: true,
      user: { select: { id: true, fullName: true } },
      specialties: { select: { specialty: { select: { name: true } } }, take: 1 },
    },
  },
  patient: { select: { id: true, user: { select: { id: true, fullName: true } } } },
  clinic: { select: { id: true, name: true, city: true } },
} as const;

export async function listAppointments(
  filters: {
    status?: 'REQUESTED' | 'CONFIRMED' | 'CHECKED_IN' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED' | 'NO_SHOW' | undefined;
    from?: string | undefined;
    to?: string | undefined;
    doctorId?: string | undefined;
    patientId?: string | undefined;
    clinicId?: string | undefined;
  },
  pagination: Pagination,
) {
  const where: Prisma.AppointmentWhereInput = {
    ...(filters.status ? { status: filters.status } : {}),
    ...(filters.doctorId ? { doctorId: filters.doctorId } : {}),
    ...(filters.patientId ? { patientId: filters.patientId } : {}),
    ...(filters.clinicId ? { clinicId: filters.clinicId } : {}),
    ...(filters.from || filters.to
      ? { startsAt: { ...(filters.from ? { gte: new Date(filters.from) } : {}), ...(filters.to ? { lte: new Date(filters.to) } : {}) } }
      : {}),
  };
  const [items, total] = await Promise.all([
    prisma.appointment.findMany({ where, select: adminAppointmentSelect, orderBy: { startsAt: 'desc' }, ...toSkipTake(pagination) }),
    prisma.appointment.count({ where }),
  ]);
  return paginated(items, total, pagination);
}

export async function getAppointment(id: string) {
  const appt = await prisma.appointment.findUnique({
    where: { id },
    select: { ...adminAppointmentSelect, supportTickets: { select: { id: true, subject: true, status: true, createdAt: true } } },
  });
  if (!appt) throw AppError.notFound('Appointment');
  return appt;
}

/**
 * Doctor applications for the verification screen: pending ones first in, or the
 * approved and rejected history. Each carries the papers, the AI reading of the
 * certificate (advisory) and who decided.
 */
export async function listVerifications(status: 'PENDING' | 'APPROVED' | 'REJECTED' | undefined, pagination: Pagination) {
  const where: Prisma.DoctorVerificationWhereInput = status ? { status } : {};
  const [rows, total] = await Promise.all([
    prisma.doctorVerification.findMany({
      where,
      select: {
        id: true,
        status: true,
        credentialType: true,
        credentialRef: true,
        createdAt: true,
        reviewedAt: true,
        reviewNotes: true,
        createdByAdminId: true,
        extraction: true,
        extractionModel: true,
        extractedAt: true,
        reviewer: { select: { id: true, fullName: true } },
        doctor: {
          select: {
            id: true,
            registrationNumber: true,
            experienceYears: true,
            user: { select: { id: true, fullName: true, phone: true, email: true } },
            specialties: { select: { specialty: { select: { id: true, name: true } } } },
          },
        },
        ...verificationDocumentsSelect,
      },
      // pending: oldest first (fair queue); decided: newest first
      orderBy: status === 'PENDING' ? { createdAt: 'asc' } : { createdAt: 'desc' },
      ...toSkipTake(pagination),
    }),
    prisma.doctorVerification.count({ where }),
  ]);
  const adminIds = [...new Set(rows.map((r) => r.createdByAdminId).filter((id): id is string => !!id))];
  const admins = adminIds.length
    ? new Map((await prisma.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, fullName: true } })).map((u) => [u.id, u]))
    : new Map<string, { id: string; fullName: string }>();
  const items = rows.map(({ createdByAdminId, documents: _documents, ...r }) => ({
    ...r,
    source: createdByAdminId ? ('ADMIN' as const) : ('APP' as const),
    addedBy: createdByAdminId ? (admins.get(createdByAdminId) ?? { id: createdByAdminId, fullName: null }) : null,
    documents: documentsOf({ ...r, documents: _documents }),
    missingDocuments: missingDocuments({ ...r, documents: _documents }),
  }));
  return paginated(items, total, pagination);
}
