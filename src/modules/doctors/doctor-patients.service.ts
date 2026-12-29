import { AppError } from '../../common/errors/app-error.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { prisma } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { activeShareWhere } from '../medical-records/medical-record.service.js';
import { assertCareRelationship, summary as latestMetrics } from '../health-metrics/health-metric.service.js';
import { ACTIVE_APPOINTMENT_STATUSES } from '../scheduling/scheduling.policy.js';

/**
 * The doctor's side of a patient: who they have seen, and one patient's chart.
 *
 * The list holds names and visit dates only (the doctor sees these on their
 * appointments already). The chart is clinical and follows the same rule as
 * patient readings: only around a real appointment between them (24 h before
 * a confirmed visit, during it, and 7 days after it is completed). Every
 * chart view is written to the audit log.
 */

const VISITS_IN_CHART = 20;
const PRESCRIPTIONS_IN_CHART = 10;

function ageFrom(dob: Date | null, now = new Date()) {
  if (!dob) return null;
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age--;
  return age;
}

async function verifiedDoctorId(userId: string) {
  const doctor = await prisma.doctorProfile.findUnique({ where: { userId }, select: { id: true, verificationStatus: true } });
  if (!doctor) throw AppError.forbidden('A doctor profile is required', 'NOT_A_DOCTOR');
  if (doctor.verificationStatus !== 'APPROVED') throw AppError.forbidden('Only verified doctors can view patients', 'DOCTOR_NOT_VERIFIED');
  return doctor.id;
}

/** Patients with at least one appointment with this doctor (cancelled-only patients are left out). */
export async function listMyPatients(userId: string, query: Pagination & { q?: string | undefined }) {
  const doctorId = await verifiedDoctorId(userId);
  const where: Prisma.PatientProfileWhereInput = {
    appointments: { some: { doctorId, status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } } },
    ...(query.q ? { user: { fullName: { contains: query.q } } } : {}),
  };
  const now = new Date();
  const [rows, total] = await Promise.all([
    prisma.patientProfile.findMany({
      where,
      select: {
        id: true,
        dateOfBirth: true,
        sex: true,
        user: { select: { fullName: true } },
        appointments: {
          where: { doctorId, status: { notIn: ['CANCELLED', 'PENDING_PAYMENT'] } },
          select: { startsAt: true, status: true },
          orderBy: { startsAt: 'desc' },
        },
      },
      orderBy: { user: { fullName: 'asc' } },
      ...toSkipTake(query),
    }),
    prisma.patientProfile.count({ where }),
  ]);

  const active = new Set<string>(ACTIVE_APPOINTMENT_STATUSES);
  const items = rows.map((p) => {
    const lastVisit = p.appointments.find((a) => a.status === 'COMPLETED');
    const next = p.appointments
      .filter((a) => active.has(a.status) && a.startsAt >= now)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0];
    return {
      id: p.id,
      fullName: p.user.fullName,
      age: ageFrom(p.dateOfBirth, now),
      sex: p.sex,
      visits: p.appointments.filter((a) => a.status === 'COMPLETED').length,
      lastVisitAt: lastVisit?.startsAt ?? null,
      nextVisitAt: next?.startsAt ?? null,
    };
  });
  return paginated(items, total, query);
}

/** One patient's chart for this doctor. 404 NO_CARE_RELATIONSHIP outside the care window. */
export async function getPatientChart(userId: string, patientId: string, ip?: string) {
  const doctorId = await verifiedDoctorId(userId);
  const appointmentId = await assertCareRelationship(userId, patientId, 'read');

  const patient = await prisma.patientProfile.findUnique({
    where: { id: patientId },
    select: {
      id: true,
      userId: true,
      dateOfBirth: true,
      sex: true,
      bloodGroup: true,
      bloodGroupVerified: true,
      user: { select: { fullName: true } },
      allergies: {
        select: { id: true, allergen: true, reaction: true, severity: true, source: true, recordedAt: true },
        orderBy: { recordedAt: 'desc' },
      },
      conditions: {
        select: { id: true, conditionName: true, status: true, source: true, recordedAt: true },
        orderBy: [{ status: 'asc' }, { recordedAt: 'desc' }],
      },
      medications: {
        where: { status: 'ACTIVE' },
        select: { id: true, medicationName: true, strength: true, instructions: true, startDate: true, source: true },
        orderBy: { medicationName: 'asc' },
      },
    },
  });
  if (!patient) throw AppError.notFound('Patient');

  const [visits, prescriptions, metrics, sharedRecords] = await Promise.all([
    // Only visits with this doctor: other doctors' consultations are not shared here.
    prisma.appointment.findMany({
      where: { doctorId, patientId, status: { not: 'PENDING_PAYMENT' } },
      select: { id: true, startsAt: true, status: true, type: true, reason: true, completedAt: true },
      orderBy: { startsAt: 'desc' },
      take: VISITS_IN_CHART,
    }),
    prisma.prescription.findMany({
      where: { doctorId, patientId, issuedAt: { not: null } },
      select: { id: true, status: true, diagnosis: true, issuedAt: true, _count: { select: { items: true } } },
      orderBy: { issuedAt: 'desc' },
      take: PRESCRIPTIONS_IN_CHART,
    }),
    latestMetrics(patient.userId),
    // Records the patient chose to share with this doctor, still active.
    prisma.medicalRecord.count({
      where: {
        patientId,
        status: 'AVAILABLE',
        shares: { some: { sharedWithUserId: userId, ...activeShareWhere() } },
      },
    }),
  ]);

  await recordAudit({
    actorId: userId,
    action: 'PATIENT_CHART_VIEWED',
    resourceType: 'PatientProfile',
    resourceId: patientId,
    ip,
    metadata: { appointmentId },
  });

  return {
    patient: {
      id: patient.id,
      fullName: patient.user.fullName,
      age: ageFrom(patient.dateOfBirth),
      sex: patient.sex,
      // Patient-provided unless verified.
      bloodGroup: patient.bloodGroup,
      bloodGroupVerified: patient.bloodGroupVerified,
    },
    allergies: patient.allergies,
    conditions: patient.conditions,
    medications: patient.medications,
    latestMetrics: metrics.filter((m) => m.latest),
    visits,
    prescriptions: prescriptions.map(({ _count, ...p }) => ({ ...p, itemCount: _count.items })),
    sharedRecords,
    /** The appointment that gives access right now. */
    accessVia: appointmentId,
  };
}
