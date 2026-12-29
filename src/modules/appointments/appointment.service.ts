import { AppError } from '../../common/errors/app-error.js';
import { addDays, zonedTimeToUtc } from '../../common/utils/time.js';
import { paginated, toSkipTake, type Pagination } from '../../common/validation/common.schema.js';
import { prisma, type Tx } from '../../database/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AppointmentStatus } from '../../generated/prisma/enums.js';
import { actsAs } from '../../middlewares/authorize.js';
import type { AuthContext } from '../../types/express.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { getOwnDoctorProfile } from '../doctors/doctor.service.js';
import { notify } from '../notifications/notification.service.js';
import { assertOwnFamilyMember, getPatientIdForUser } from '../patients/patient.service.js';
import { feeFor, getAvailabilityRules, getBookableDoctor, requireFreeSlot } from '../scheduling/availability.service.js';
import { lockSessionAndCheck, requireOpenSession, serialsFor } from '../scheduling/session.service.js';
import { ACTIVE_APPOINTMENT_STATUSES } from '../scheduling/scheduling.policy.js';
import { claimSlot, releasePatientHolds, releaseSlot } from '../scheduling/slot.service.js';
import * as video from '../video/video.service.js';
import * as payments from '../payments/payment.service.js';
import { REFUND_REASONS } from '../payments/payment.policy.js';
import { env } from '../../config/env.js';
import { allowedActions, checkAction, type Actor, type AppointmentAction } from './appointment.rules.js';
import type { BookAppointmentInput } from './appointment.schema.js';

// ─────────────────────────── Shaping ───────────────────────────

const appointmentInclude = {
  doctor: {
    select: {
      id: true,
      userId: true,
      user: { select: { fullName: true } },
      specialties: { select: { specialty: { select: { id: true, name: true, nameBn: true } } } },
    },
  },
  patient: {
    select: { id: true, userId: true, dateOfBirth: true, sex: true, user: { select: { fullName: true } } },
  },
  familyMember: { select: { id: true, fullName: true, relation: true, dateOfBirth: true, sex: true } },
  clinic: { select: { id: true, name: true, address: true, city: true, phone: true } },
  videoMeeting: { select: { joinUrl: true } },
  payments: { select: payments.appointmentPaymentSelect, orderBy: { createdAt: 'desc' }, take: 5 },
  consultation: {
    select: {
      id: true,
      status: true,
      startedAt: true,
      endedAt: true,
      followUpPlans: { select: { id: true, instructions: true, dueAt: true } },
      notes: { select: { id: true, note: true, authorId: true, createdAt: true }, orderBy: { createdAt: 'asc' } },
      prescriptions: { select: { id: true, status: true, issuedAt: true }, orderBy: { createdAt: 'asc' } },
    },
  },
} satisfies Prisma.AppointmentInclude;

type AppointmentRow = Prisma.AppointmentGetPayload<{ include: typeof appointmentInclude }>;

function ageFrom(dob: Date | null) {
  if (!dob) return null;
  const now = new Date();
  let age = now.getUTCFullYear() - dob.getUTCFullYear();
  const m = now.getUTCMonth() - dob.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < dob.getUTCDate())) age--;
  return age;
}

function toView(row: AppointmentRow, actor: Actor, serials?: Map<string, number>) {
  // Admins get the operational view only, as in /admin/appointments: no visit
  // reason, cancellation text, follow-up plan or prescriptions (clinical content).
  const clinical = actor !== 'ADMIN';
  return {
    id: row.id,
    status: row.status,
    type: row.type,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    timezone: row.timezone,
    ...(clinical ? { reason: row.reason } : {}),
    fee: row.feeAmount ? { amount: row.feeAmount.toString(), currency: row.currency } : null,
    ...(clinical ? { cancellationReason: row.cancellationReason } : {}),
    cancelledAt: row.cancelledAt,
    confirmedAt: row.confirmedAt,
    checkedInAt: row.checkedInAt,
    completedAt: row.completedAt,
    rescheduleCount: row.rescheduleCount,
    createdAt: row.createdAt,
    /** place in its session's queue (booking order); null when cancelled */
    serial: serials?.get(row.id) ?? null,
    doctor: {
      id: row.doctor.id,
      fullName: row.doctor.user.fullName,
      specialties: row.doctor.specialties.map((s) => s.specialty),
    },
    /** the person seen: the account holder, or the family member it was booked for */
    patient: row.familyMember
      ? {
          id: row.patient.id,
          fullName: row.familyMember.fullName,
          age: ageFrom(row.familyMember.dateOfBirth),
          sex: row.familyMember.sex,
        }
      : {
          id: row.patient.id,
          fullName: row.patient.user.fullName,
          age: ageFrom(row.patient.dateOfBirth),
          sex: row.patient.sex,
        },
    /** booked for a family member of the account holder; null = for themselves */
    familyMember: row.familyMember
      ? { id: row.familyMember.id, fullName: row.familyMember.fullName, relation: row.familyMember.relation, bookedBy: row.patient.user.fullName }
      : null,
    clinic: row.clinic,
    /** online visits paid in the app: amount, how it stands, and while unpaid where to pay (patient) */
    payment: payments.paymentView(row.payments, actor, row.paymentDueAt),
    /** online visits: whether the doctor has opened the call (details at /appointments/:id/video) */
    video: row.type === 'ONLINE' ? { ready: !!row.videoMeeting?.joinUrl } : null,
    consultation: row.consultation
      ? {
          id: row.consultation.id,
          status: row.consultation.status,
          startedAt: row.consultation.startedAt,
          endedAt: row.consultation.endedAt,
          ...(clinical
            ? {
                followUpPlans: row.consultation.followUpPlans,
                // Drafts are visible to the doctor only.
                prescriptions: row.consultation.prescriptions.filter((p) => actor === 'DOCTOR' || p.issuedAt),
              }
            : {}),
          // Clinical notes are the doctor's working record; patients see the follow-up plan.
          ...(actor === 'DOCTOR' ? { notes: row.consultation.notes } : {}),
        }
      : null,
    allowedActions: allowedActions(row, actor),
  };
}

// ─────────────────────────── Access ───────────────────────────

export async function loadForActor(auth: AuthContext, id: string) {
  const row = await prisma.appointment.findUnique({ where: { id }, include: appointmentInclude });
  // 404 rather than 403 so ids of other people's appointments reveal nothing.
  if (!row) throw AppError.notFound('Appointment');

  let actor: Actor;
  if (row.patient.userId === auth.userId) actor = 'PATIENT';
  else if (row.doctor.userId === auth.userId) actor = 'DOCTOR';
  // actsAs, not roles.includes: an admin session without MFA must not get in here.
  else if (actsAs(auth, 'ADMIN')) actor = 'ADMIN';
  else throw AppError.notFound('Appointment');

  return { row, actor };
}

function enforce(row: AppointmentRow, actor: Actor, action: AppointmentAction) {
  const denial = checkAction(row, actor, action);
  if (denial) throw new AppError(denial.statusCode, denial.code, denial.message);
}

/** Conditional update: fails if someone changed the status meanwhile. */
async function transition(
  tx: Tx,
  row: AppointmentRow,
  data: Prisma.AppointmentUncheckedUpdateManyInput,
) {
  const { count } = await tx.appointment.updateMany({
    where: { id: row.id, status: row.status, startsAt: row.startsAt },
    data,
  });
  if (count === 0) {
    throw AppError.conflict('This appointment was changed by someone else. Please refresh', 'STATUS_CHANGED');
  }
}

async function detail(id: string, actor: Actor) {
  const row = await prisma.appointment.findUniqueOrThrow({ where: { id }, include: appointmentInclude });
  return toView(row, actor, await serialsFor([row]));
}

async function assertPatientFree(patientId: string, startsAt: Date, endsAt: Date, excludeId?: string) {
  const clash = await prisma.appointment.count({
    where: {
      patientId,
      status: { in: [...ACTIVE_APPOINTMENT_STATUSES] },
      startsAt: { lt: endsAt },
      endsAt: { gt: startsAt },
      ...(excludeId ? { NOT: { id: excludeId } } : {}),
    },
  });
  if (clash) throw AppError.conflict('You already have an appointment at this time', 'PATIENT_TIME_CONFLICT');
}

// Lock-screen-safe notification texts: no names, no specialties.
const N = {
  booked: ['New appointment', 'A patient booked an appointment with you. Open the app for details.'],
  confirmed: ['Appointment confirmed', 'Your appointment is confirmed. Open the app for details.'],
  requested: ['Appointment requested', 'Your request was sent. You will be notified when it is confirmed.'],
  cancelled: ['Appointment cancelled', 'An appointment was cancelled. Open the app for details.'],
  rescheduled: ['Appointment rescheduled', 'An appointment time has changed. Open the app for details.'],
  checkedIn: ['Patient checked in', 'A patient has checked in for an appointment.'],
  completed: ['Consultation completed', 'Your consultation is complete. Open the app to see the follow-up plan.'],
} as const;

/**
 * The clinic of an in-person visit. ONLINE visits have none. With no clinicId,
 * a doctor's only active clinic is used; a doctor with several must be told which;
 * a doctor with none is booked without one (the location is arranged directly).
 */
async function resolveClinic(doctorId: string, type: 'IN_PERSON' | 'ONLINE', clinicId: string | undefined) {
  if (type === 'ONLINE') return null;
  const links = await prisma.clinicDoctor.findMany({
    where: { doctorId, clinic: { status: 'ACTIVE' }, ...(clinicId ? { clinicId } : {}) },
    select: { clinicId: true },
    take: 2,
  });
  if (clinicId) {
    if (!links.length) {
      throw new AppError(400, 'CLINIC_NOT_AVAILABLE', 'This doctor does not see patients at that clinic', { field: 'clinicId' });
    }
    return clinicId;
  }
  if (links.length > 1) {
    throw new AppError(400, 'CLINIC_REQUIRED', 'This doctor works at several clinics. Choose one with clinicId', { field: 'clinicId' });
  }
  return links[0]?.clinicId ?? null;
}

// ─────────────────────────── Sessions ───────────────────────────

const typeMismatch = (sessionType: 'IN_PERSON' | 'ONLINE') =>
  new AppError(
    400,
    'SESSION_TYPE_MISMATCH',
    sessionType === 'ONLINE' ? 'This session is online. Choose a clinic session for a clinic visit' : 'This session is at the clinic. Choose an online session for a video visit',
    { field: 'type', sessionType },
  );

/** One serial per person per session (a double tap must not book twice); a family member is a separate person. */
async function assertNotInSession(
  db: Pick<Tx, 'appointment'>,
  patientId: string,
  doctorId: string,
  window: { startsAt: Date; endsAt: Date },
  excludeId?: string,
  familyMemberId: string | null = null,
) {
  const mine = await db.appointment.findFirst({
    where: {
      patientId,
      familyMemberId,
      doctorId,
      status: { in: [...ACTIVE_APPOINTMENT_STATUSES, 'PENDING_PAYMENT'] },
      startsAt: { gte: window.startsAt, lt: window.endsAt },
      ...(excludeId ? { NOT: { id: excludeId } } : {}),
    },
    select: { id: true, status: true },
  });
  if (mine?.status === 'PENDING_PAYMENT') {
    throw new AppError(409, 'PAYMENT_PENDING', 'You already booked this session. Complete the payment to keep your place', { appointmentId: mine.id });
  }
  if (mine) throw AppError.conflict('You already have a serial in this session', 'ALREADY_IN_QUEUE');
}

/**
 * Books a session: the patient gets its next serial. The session decides the
 * type (clinic or online); everyone in it shares its start and end, and the
 * doctor sees them in serial order. Taken at once until the session is full.
 */
async function bookSession(userId: string, patientId: string, input: BookAppointmentInput, ip?: string) {
  const { rule, view } = await requireOpenSession(input.sessionId!, input.date!);
  if (input.doctorId && input.doctorId !== rule.doctorId) {
    throw AppError.badRequest('This session belongs to another doctor', [{ path: 'sessionId', message: 'Another doctor' }]);
  }
  if (input.type && input.type !== rule.type) throw typeMismatch(rule.type);
  const doctor = await getBookableDoctor(rule.doctorId);
  if (doctor.userId === userId) throw AppError.forbidden('You cannot book an appointment with yourself');
  if (rule.type === 'ONLINE' && !input.videoEmail) {
    throw AppError.badRequest('Give the Google account email you will join the video call with', [{ path: 'videoEmail', message: 'Required' }]);
  }
  if (rule.type === 'IN_PERSON' && input.videoEmail) {
    throw AppError.badRequest('An email for the video call is only for online visits', [{ path: 'videoEmail', message: 'Online visits only' }]);
  }
  if (rule.type === 'ONLINE' && input.clinicId) {
    throw AppError.badRequest('A clinic can only be chosen for an in-person visit', [{ path: 'clinicId', message: 'In-person only' }]);
  }
  const clinicId = await resolveClinic(rule.doctorId, rule.type, input.clinicId);
  const now = new Date();
  // Online visits are paid when booked: the place is held until paymentDueAt, the serial comes with the payment.
  const fee = feeFor(doctor, rule.type);
  const mustPay = rule.type === 'ONLINE' && payments.paymentsEnabled() && Number(fee ?? 0) > 0;
  const familyMemberId = input.familyMemberId ?? null;
  if (familyMemberId) await assertOwnFamilyMember(patientId, familyMemberId);
  const status: AppointmentStatus = mustPay ? 'PENDING_PAYMENT' : 'CONFIRMED';

  const { appointment, paymentId } = await prisma.$transaction(async (tx) => {
    await lockSessionAndCheck(tx, rule.doctorId, view, rule.maxPatients);
    await assertNotInSession(tx, patientId, rule.doctorId, view, undefined, familyMemberId);
    const created = await tx.appointment.create({
      data: {
        patientId,
        doctorId: rule.doctorId,
        clinicId,
        type: rule.type,
        status,
        startsAt: view.startsAt,
        endsAt: view.endsAt,
        timezone: rule.timezone,
        feeAmount: fee,
        familyMemberId,
        currency: doctor.currency,
        reason: input.reason ?? null,
        confirmedAt: mustPay ? null : now,
        paymentDueAt: mustPay ? new Date(now.getTime() + env.PAYMENT_TIMEOUT_MINUTES * 60_000) : null,
      },
    });
    if (rule.type === 'ONLINE') {
      await tx.videoMeeting.create({ data: { appointmentId: created.id, patientEmail: input.videoEmail! } });
    }
    const attempt = mustPay ? await payments.createAttempt(tx, created) : null;
    await recordAudit(
      {
        actorId: userId,
        action: 'APPOINTMENT_BOOKED',
        resourceType: 'appointment',
        resourceId: created.id,
        ip,
        metadata: { status, sessionId: rule.id, date: input.date, ...(familyMemberId ? { familyMemberId } : {}) },
      },
      tx,
    );
    // An unpaid booking is not the doctor's business yet: both are told once it is paid.
    if (!mustPay) {
      const data = { appointmentId: created.id };
      await notify(tx, doctor.userId, 'APPOINTMENT_BOOKED', ...N.booked, data);
      await notify(tx, userId, 'APPOINTMENT_CONFIRMED', ...N.confirmed, data);
    }
    return { appointment: created, paymentId: attempt?.id ?? null };
  });

  if (paymentId) await openGatewayOrRelease(appointment.id, paymentId);
  return detail(appointment.id, 'PATIENT');
}

/** The gateway would not open: give the place back at once rather than hold it for nothing. */
async function openGatewayOrRelease(appointmentId: string, paymentId: string) {
  try {
    await payments.openGateway(paymentId);
  } catch (err) {
    await prisma.appointment.updateMany({
      where: { id: appointmentId, status: 'PENDING_PAYMENT' },
      data: { status: 'CANCELLED', cancelledAt: new Date(), cancellationReason: 'Payment could not be started', paymentDueAt: null },
    });
    throw err;
  }
}

/**
 * Patient: a new payment page for an unpaid booking, while its place is still
 * held (the first page was closed, or the payment failed).
 */
export async function retryPayment(auth: AuthContext, id: string) {
  const { row, actor } = await loadForActor(auth, id);
  if (actor !== 'PATIENT') throw AppError.notFound('Appointment');
  if (row.status !== 'PENDING_PAYMENT') {
    throw AppError.conflict(row.status === 'CANCELLED' ? 'This booking was released. Please book again' : 'This visit is already paid', 'NOT_AWAITING_PAYMENT');
  }
  if (!row.paymentDueAt || row.paymentDueAt <= new Date()) {
    throw AppError.conflict('The time to pay has run out. Please book again', 'PAYMENT_EXPIRED');
  }
  const attempt = await prisma.$transaction((tx) => payments.createAttempt(tx, row));
  await payments.openGateway(attempt.id);
  return detail(row.id, actor);
}

// ─────────────────────────── Patient ───────────────────────────

export async function holdSlot(userId: string, doctorId: string, startsAt: Date) {
  const patientId = await getPatientIdForUser(userId);
  const doctor = await getBookableDoctor(doctorId);
  if (doctor.userId === userId) throw AppError.forbidden('You cannot book an appointment with yourself');

  const free = await requireFreeSlot(doctorId, startsAt, patientId);
  await assertPatientFree(patientId, free.startsAt, free.endsAt);

  const slot = await prisma.$transaction(async (tx) => {
    await releasePatientHolds(tx, patientId, doctorId, free.startsAt);
    return claimSlot(tx, { doctorId, startsAt: free.startsAt, endsAt: free.endsAt, patientId, mode: 'HOLD' });
  });

  return {
    slotId: slot.id,
    doctorId,
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    timezone: free.timezone,
    heldUntil: slot.heldUntil,
  };
}

export async function releaseHold(userId: string, slotId: string) {
  const patientId = await getPatientIdForUser(userId);
  const { count } = await prisma.appointmentSlot.updateMany({
    where: { id: slotId, heldByPatientId: patientId, status: 'HELD' },
    data: { status: 'AVAILABLE', heldByPatientId: null, heldUntil: null, version: { increment: 1 } },
  });
  if (count === 0) throw AppError.notFound('Hold');
}

export async function book(userId: string, input: BookAppointmentInput, ip?: string) {
  const patientId = await getPatientIdForUser(userId);
  if (input.sessionId) return bookSession(userId, patientId, input, ip);

  // Older clients: a held slot or a time.
  const type = input.type!;
  if (type === 'ONLINE' && payments.paymentsEnabled()) {
    throw AppError.badRequest('Book an online visit by choosing a session, so it can be paid', [{ path: 'sessionId', message: 'Required' }]);
  }
  let doctorId: string;
  let startsAt: Date;

  if (input.slotId) {
    const slot = await prisma.appointmentSlot.findUnique({ where: { id: input.slotId } });
    if (!slot || slot.status !== 'HELD' || slot.heldByPatientId !== patientId) {
      throw AppError.conflict('Your hold on this slot was not found. Please choose the time again', 'HOLD_NOT_FOUND');
    }
    if (!slot.heldUntil || slot.heldUntil <= new Date()) {
      throw AppError.conflict('Your hold on this slot expired. Please choose the time again', 'HOLD_EXPIRED');
    }
    doctorId = slot.doctorId;
    startsAt = slot.startsAt;
  } else {
    doctorId = input.doctorId!;
    startsAt = input.startsAt!;
  }

  const doctor = await getBookableDoctor(doctorId);
  if (doctor.userId === userId) throw AppError.forbidden('You cannot book an appointment with yourself');
  if (input.familyMemberId) await assertOwnFamilyMember(patientId, input.familyMemberId);

  // Re-validate against the live schedule (time off may have been added since the hold).
  const free = await requireFreeSlot(doctorId, startsAt, patientId);
  if (free.session.type !== type) throw typeMismatch(free.session.type);
  await assertPatientFree(patientId, free.startsAt, free.endsAt);
  const clinicId = await resolveClinic(doctorId, type, input.clinicId);
  const status: AppointmentStatus = doctor.autoConfirmBookings ? 'CONFIRMED' : 'REQUESTED';
  const now = new Date();

  const appointment = await prisma.$transaction(async (tx) => {
    await lockSessionAndCheck(tx, doctorId, free.session, free.session.maxPatients);
    const slot = await claimSlot(tx, { doctorId, startsAt: free.startsAt, endsAt: free.endsAt, patientId, mode: 'BOOK' });
    const created = await tx.appointment.create({
      data: {
        patientId,
        doctorId,
        slotId: slot.id,
        clinicId,
        type,
        status,
        startsAt: free.startsAt,
        endsAt: free.endsAt,
        timezone: free.timezone,
        feeAmount: feeFor(doctor, type),
        familyMemberId: input.familyMemberId ?? null,
        currency: doctor.currency,
        reason: input.reason ?? null,
        confirmedAt: status === 'CONFIRMED' ? now : null,
      },
    });
    if (type === 'ONLINE') {
      await tx.videoMeeting.create({ data: { appointmentId: created.id, patientEmail: input.videoEmail! } });
    }
    await recordAudit(
      { actorId: userId, action: 'APPOINTMENT_BOOKED', resourceType: 'appointment', resourceId: created.id, ip, metadata: { status } },
      tx,
    );
    const data = { appointmentId: created.id };
    await notify(tx, doctor.userId, 'APPOINTMENT_BOOKED', ...N.booked, data);
    if (status === 'CONFIRMED') await notify(tx, userId, 'APPOINTMENT_CONFIRMED', ...N.confirmed, data);
    else await notify(tx, userId, 'APPOINTMENT_REQUESTED', ...N.requested, data);
    return created;
  });

  return detail(appointment.id, 'PATIENT');
}

export async function reschedule(
  auth: AuthContext,
  id: string,
  to: { startsAt?: Date; sessionId?: string; date?: string },
  ip?: string,
) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'reschedule');
  if (to.sessionId) await moveToSession(auth, row, to.sessionId, to.date!, ip);
  else await moveToTime(auth, row, to.startsAt!, ip);
  await video.clearLink(row.id);
  return detail(row.id, actor);
}

/** To another session of the same doctor and type: a new serial at the end of it. Stays confirmed. */
async function moveToSession(auth: AuthContext, row: AppointmentRow, sessionId: string, date: string, ip?: string) {
  const { rule, view } = await requireOpenSession(sessionId, date);
  if (rule.doctorId !== row.doctorId) {
    throw AppError.badRequest('Choose a session of the same doctor', [{ path: 'sessionId', message: 'Another doctor' }]);
  }
  if (rule.type !== row.type) {
    throw new AppError(
      400,
      'SESSION_TYPE_MISMATCH',
      row.type === 'ONLINE' ? 'Choose another online session' : 'Choose another clinic session',
      { field: 'sessionId', sessionType: rule.type },
    );
  }
  if (view.startsAt.getTime() === row.startsAt.getTime()) throw AppError.badRequest('This is already your session');

  await prisma.$transaction(async (tx) => {
    await lockSessionAndCheck(tx, row.doctorId, view, rule.maxPatients, row.id);
    await assertNotInSession(tx, row.patientId, row.doctorId, view, row.id, row.familyMemberId);
    await transition(tx, row, {
      slotId: null,
      startsAt: view.startsAt,
      endsAt: view.endsAt,
      timezone: rule.timezone,
      rescheduleCount: { increment: 1 },
    });
    if (row.slotId) await releaseSlot(tx, row.slotId);
    await recordRescheduled(tx, auth, row, view.startsAt, ip);
  });
}

/** Older clients: to another time. */
async function moveToTime(auth: AuthContext, row: AppointmentRow, newStartsAt: Date, ip?: string) {
  if (newStartsAt.getTime() === row.startsAt.getTime()) {
    throw AppError.badRequest('The new time is the same as the current time');
  }
  const doctor = await getBookableDoctor(row.doctorId);
  const free = await requireFreeSlot(row.doctorId, newStartsAt, row.patientId);
  if (free.session.type !== row.type) throw typeMismatch(free.session.type);
  await assertPatientFree(row.patientId, free.startsAt, free.endsAt, row.id);
  // A doctor who confirms manually must approve the new time as well.
  const status: AppointmentStatus = doctor.autoConfirmBookings ? row.status : 'REQUESTED';

  await prisma.$transaction(async (tx) => {
    await lockSessionAndCheck(tx, row.doctorId, free.session, free.session.maxPatients, row.id);
    const slot = await claimSlot(tx, {
      doctorId: row.doctorId,
      startsAt: free.startsAt,
      endsAt: free.endsAt,
      patientId: row.patientId,
      mode: 'BOOK',
    });
    await transition(tx, row, {
      slotId: slot.id,
      startsAt: free.startsAt,
      endsAt: free.endsAt,
      status,
      confirmedAt: status === 'CONFIRMED' ? new Date() : null,
      rescheduleCount: { increment: 1 },
    });
    if (row.slotId) await releaseSlot(tx, row.slotId);
    await recordRescheduled(tx, auth, row, free.startsAt, ip);
  });
}

async function recordRescheduled(tx: Tx, auth: AuthContext, row: AppointmentRow, to: Date, ip?: string) {
  await recordAudit(
    {
      actorId: auth.userId,
      action: 'APPOINTMENT_RESCHEDULED',
      resourceType: 'appointment',
      resourceId: row.id,
      ip,
      metadata: { from: row.startsAt.toISOString(), to: to.toISOString() },
    },
    tx,
  );
  await notify(tx, row.doctor.userId, 'APPOINTMENT_RESCHEDULED', ...N.rescheduled, { appointmentId: row.id });
}

// ─────────────────────────── Shared ───────────────────────────

export async function getAppointment(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  if (actor === 'ADMIN') {
    await recordAudit({ actorId: auth.userId, action: 'ADMIN_APPOINTMENT_VIEWED', resourceType: 'appointment', resourceId: id, ip });
  }
  return toView(row, actor, await serialsFor([row]));
}

export async function cancel(auth: AuthContext, id: string, reason: string | undefined, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'cancel');
  if (actor !== 'PATIENT' && !reason) {
    throw AppError.badRequest('A reason is required when the doctor or admin cancels', [
      { path: 'reason', message: 'Required' },
    ]);
  }

  const refundIds = await prisma.$transaction(async (tx) => {
    await transition(tx, row, {
      status: 'CANCELLED',
      cancelledAt: new Date(),
      cancelledById: auth.userId,
      cancellationReason: reason ?? null,
      slotId: null,
      paymentDueAt: null,
    });
    if (row.slotId) await releaseSlot(tx, row.slotId);
    // A paid fee goes back in full; an unpaid attempt is just cancelled.
    const refundReason =
      actor === 'PATIENT' ? REFUND_REASONS.patientCancelled : actor === 'DOCTOR' ? REFUND_REASONS.doctorCancelled : REFUND_REASONS.adminCancelled;
    const refunds = await payments.onAppointmentCancelled(tx, row.id, refundReason);
    await recordAudit(
      { actorId: auth.userId, action: 'APPOINTMENT_CANCELLED', resourceType: 'appointment', resourceId: row.id, ip, metadata: { by: actor } },
      tx,
    );
    const data = { appointmentId: row.id };
    if (actor !== 'PATIENT') await notify(tx, row.patient.userId, 'APPOINTMENT_CANCELLED', ...N.cancelled, data);
    // the doctor never heard of an unpaid booking
    if (actor !== 'DOCTOR' && row.status !== 'PENDING_PAYMENT') await notify(tx, row.doctor.userId, 'APPOINTMENT_CANCELLED', ...N.cancelled, data);
    return refunds;
  });
  await video.clearLink(row.id);
  await payments.processRefunds(refundIds);

  return detail(row.id, actor);
}

export async function checkIn(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'checkIn');
  await prisma.$transaction(async (tx) => {
    await transition(tx, row, { status: 'CHECKED_IN', checkedInAt: new Date() });
    await recordAudit({ actorId: auth.userId, action: 'APPOINTMENT_CHECKED_IN', resourceType: 'appointment', resourceId: row.id, ip }, tx);
    if (actor === 'PATIENT') await notify(tx, row.doctor.userId, 'APPOINTMENT_CHECKED_IN', ...N.checkedIn, { appointmentId: row.id });
  });
  return detail(row.id, actor);
}

// ─────────────────────────── Doctor ───────────────────────────

export async function confirm(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'confirm');
  await prisma.$transaction(async (tx) => {
    await transition(tx, row, { status: 'CONFIRMED', confirmedAt: new Date() });
    await recordAudit({ actorId: auth.userId, action: 'APPOINTMENT_CONFIRMED', resourceType: 'appointment', resourceId: row.id, ip }, tx);
    await notify(tx, row.patient.userId, 'APPOINTMENT_CONFIRMED', ...N.confirmed, { appointmentId: row.id });
  });
  return detail(row.id, actor);
}

export async function start(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'start');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await transition(tx, row, { status: 'IN_PROGRESS' });
    await tx.consultation.upsert({
      where: { appointmentId: row.id },
      create: { appointmentId: row.id, status: 'IN_PROGRESS', startedAt: now },
      update: { status: 'IN_PROGRESS', startedAt: now },
    });
    await recordAudit({ actorId: auth.userId, action: 'CONSULTATION_STARTED', resourceType: 'appointment', resourceId: row.id, ip }, tx);
  });
  return detail(row.id, actor);
}

export async function complete(
  auth: AuthContext,
  id: string,
  followUp: { instructions: string; dueAt?: Date | undefined } | undefined,
  ip?: string,
) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'complete');
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await transition(tx, row, { status: 'COMPLETED', completedAt: now });
    const consultation = await tx.consultation.update({
      where: { appointmentId: row.id },
      data: { status: 'COMPLETED', endedAt: now },
    });
    if (followUp) {
      await tx.followUpPlan.create({
        data: { consultationId: consultation.id, instructions: followUp.instructions, dueAt: followUp.dueAt ?? null },
      });
    }
    await recordAudit({ actorId: auth.userId, action: 'CONSULTATION_COMPLETED', resourceType: 'appointment', resourceId: row.id, ip }, tx);
    await notify(tx, row.patient.userId, 'CONSULTATION_COMPLETED', ...N.completed, { appointmentId: row.id });
  });
  return detail(row.id, actor);
}

export async function markNoShow(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'noShow');
  await prisma.$transaction(async (tx) => {
    await transition(tx, row, { status: 'NO_SHOW' });
    await recordAudit({ actorId: auth.userId, action: 'APPOINTMENT_NO_SHOW', resourceType: 'appointment', resourceId: row.id, ip }, tx);
  });
  return detail(row.id, actor);
}

/** Notes are append-only: corrections are new notes, never edits. */
export async function addNote(auth: AuthContext, id: string, note: string, ip?: string) {
  const { row, actor } = await loadForActor(auth, id);
  enforce(row, actor, 'addNote');
  if (!row.consultation) throw AppError.conflict('Consultation has not started', 'NO_CONSULTATION');
  const created = await prisma.$transaction(async (tx) => {
    const n = await tx.consultationNote.create({
      data: { consultationId: row.consultation!.id, authorId: auth.userId, note },
      select: { id: true, note: true, authorId: true, createdAt: true },
    });
    await recordAudit({ actorId: auth.userId, action: 'CONSULTATION_NOTE_ADDED', resourceType: 'appointment', resourceId: row.id, ip }, tx);
    return n;
  });
  return created;
}

// ─────────────────────────── Lists ───────────────────────────

const FINISHED: AppointmentStatus[] = ['COMPLETED', 'CANCELLED', 'NO_SHOW'];

function scopeWhere(scope: 'upcoming' | 'past' | 'all', now: Date): Prisma.AppointmentWhereInput {
  // the patient's upcoming visits include one still to pay (doctor lists leave those out)
  if (scope === 'upcoming') return { endsAt: { gte: now }, status: { in: [...ACTIVE_APPOINTMENT_STATUSES, 'PENDING_PAYMENT'] } };
  if (scope === 'past') return { OR: [{ endsAt: { lt: now } }, { status: { in: FINISHED } }] };
  return {};
}

async function list(where: Prisma.AppointmentWhereInput, ascending: boolean, actor: Actor, pagination: Pagination) {
  const [rows, total] = await Promise.all([
    prisma.appointment.findMany({
      where,
      include: appointmentInclude,
      // same session: serial order
      orderBy: [{ startsAt: ascending ? 'asc' : 'desc' }, { queuedAt: 'asc' }, { id: 'asc' }],
      ...toSkipTake(pagination),
    }),
    prisma.appointment.count({ where }),
  ]);
  const serials = await serialsFor(rows);
  return paginated(
    rows.map((r) => toView(r, actor, serials)),
    total,
    pagination,
  );
}

export async function listForPatient(
  userId: string,
  query: { scope: 'upcoming' | 'past' | 'all'; status?: AppointmentStatus | undefined } & Pagination,
) {
  const patientId = await getPatientIdForUser(userId);
  const where: Prisma.AppointmentWhereInput = {
    AND: [{ patientId }, scopeWhere(query.scope, new Date()), ...(query.status ? [{ status: query.status }] : [])],
  };
  return list(where, query.scope === 'upcoming', 'PATIENT', query);
}

export async function listForDoctor(
  userId: string,
  query: { scope: 'upcoming' | 'past' | 'all'; date?: string | undefined; status?: AppointmentStatus | undefined } & Pagination,
) {
  const doctor = await getOwnDoctorProfile(userId);
  // An unpaid booking is not on the doctor's list until it is paid.
  const conditions: Prisma.AppointmentWhereInput[] = [{ doctorId: doctor.id }, { status: { not: 'PENDING_PAYMENT' } }];

  if (query.date) {
    // A "day" is the doctor's local day, not the UTC day.
    const { timezone } = await getAvailabilityRules(doctor.id);
    conditions.push({
      startsAt: { gte: zonedTimeToUtc(query.date, '00:00', timezone), lt: zonedTimeToUtc(addDays(query.date, 1), '00:00', timezone) },
    });
  } else {
    conditions.push(scopeWhere(query.scope, new Date()));
  }
  if (query.status) conditions.push({ status: query.status });

  return list({ AND: conditions }, Boolean(query.date) || query.scope === 'upcoming', 'DOCTOR', query);
}
