import { randomUUID } from 'node:crypto';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../common/logger/logger.js';
import { prisma } from '../../database/prisma.js';
import type { AuthContext } from '../../types/express.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { notify } from '../notifications/notification.service.js';
import { videoProvider } from './video.provider.js';
import { callOpensAt, doctorJoinDenial, EMAIL_STATUSES, normalizeEmail, patientJoinDenial, type Denial } from './video.rules.js';

const RESOURCE = 'appointment';

const select = {
  id: true,
  type: true,
  status: true,
  startsAt: true,
  endsAt: true,
  timezone: true,
  patient: { select: { userId: true } },
  doctor: { select: { userId: true, user: { select: { email: true } } } },
  videoMeeting: true,
} as const;

/** Only the appointment's patient and doctor; anyone else gets 404, as elsewhere. */
async function load(auth: AuthContext, id: string) {
  const row = await prisma.appointment.findUnique({ where: { id }, select });
  if (!row) throw AppError.notFound('Appointment');
  if (row.patient.userId === auth.userId) return { row, actor: 'PATIENT' as const };
  if (row.doctor.userId === auth.userId) return { row, actor: 'DOCTOR' as const };
  throw AppError.notFound('Appointment');
}

type Row = Awaited<ReturnType<typeof load>>['row'];
type Actor = 'PATIENT' | 'DOCTOR';

const raise = (d: Denial | null) => {
  if (d) throw new AppError(d.statusCode, d.code, d.message);
};

/** Each side sees its own email only; the link only while it can be used. */
function view(row: Row, actor: Actor) {
  const vm = row.videoMeeting;
  const ready = !!vm?.joinUrl;
  const denial = actor === 'DOCTOR' ? doctorJoinDenial(row) : patientJoinDenial(row, ready);
  return {
    appointmentId: row.id,
    online: row.type === 'ONLINE',
    /** the doctor has opened the call */
    ready,
    opensAt: callOpensAt(row),
    /** why joining is not possible now (code), or null */
    blockedBy: denial?.code ?? null,
    ...(actor === 'PATIENT'
      ? { email: vm?.patientEmail ?? null }
      : { email: vm?.doctorEmail ?? row.doctor.user.email ?? null, patientEmailGiven: !!vm?.patientEmail }),
  };
}

export async function getVideo(auth: AuthContext, id: string) {
  const { row, actor } = await load(auth, id);
  return view(row, actor);
}

/** The appointment decides the side, not the account's roles (someone may be both). */
export async function join(auth: AuthContext, id: string, email: string | undefined, ip?: string) {
  const { actor } = await load(auth, id);
  return actor === 'DOCTOR' ? joinAsDoctor(auth, id, email, ip) : joinAsPatient(auth, id, ip);
}

/**
 * Doctor opens the call. The first time, creates the Meet with the doctor and the
 * patient as the only guests. Returns the link to open.
 */
export async function joinAsDoctor(auth: AuthContext, id: string, email: string | undefined, ip?: string) {
  const { row, actor } = await load(auth, id);
  if (actor !== 'DOCTOR') throw AppError.forbidden('Only the doctor opens the call');
  raise(doctorJoinDenial(row));

  const vm = row.videoMeeting;
  if (!vm) throw AppError.conflict('The patient has not given an email for the video call yet', 'PATIENT_EMAIL_MISSING');
  const doctorEmail = email ? normalizeEmail(email) : (vm.doctorEmail ?? row.doctor.user.email?.toLowerCase() ?? null);
  if (!doctorEmail) {
    throw AppError.badRequest('Give the Google account email you will join with', [{ path: 'email', message: 'Required' }]);
  }
  if (doctorEmail === vm.patientEmail) {
    throw AppError.badRequest('Use your own Google account, not the patient’s', [{ path: 'email', message: 'Same as the patient' }]);
  }
  const provider = videoProvider();

  // Already created: maybe the doctor now joins with another account.
  if (vm.joinUrl && vm.externalEventId) {
    if (doctorEmail !== vm.doctorEmail) {
      await provider.setAttendees(vm.externalEventId, [doctorEmail, vm.patientEmail]);
      await prisma.videoMeeting.update({ where: { id: vm.id }, data: { doctorEmail } });
      await recordAudit({ actorId: auth.userId, action: 'VIDEO_DOCTOR_EMAIL_CHANGED', resourceType: RESOURCE, resourceId: row.id, ip });
    }
    await recordAudit({ actorId: auth.userId, action: 'VIDEO_JOINED', resourceType: RESOURCE, resourceId: row.id, ip, metadata: { by: 'DOCTOR' } });
    return { joinUrl: vm.joinUrl, email: doctorEmail };
  }

  const created = await provider.createMeeting({
    requestId: randomUUID(),
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    timezone: row.timezone,
    attendees: [doctorEmail, vm.patientEmail],
  });

  // Two taps at once: the first one to save wins; the other meeting is removed.
  const saved = await prisma.$transaction(async (tx) => {
    const { count } = await tx.videoMeeting.updateMany({
      where: { id: vm.id, joinUrl: null },
      data: {
        doctorEmail,
        provider: provider.name,
        externalEventId: created.eventId,
        joinUrl: created.joinUrl,
        restricted: created.restricted,
        meetingCreatedAt: new Date(),
      },
    });
    if (!count) return false;
    await recordAudit(
      { actorId: auth.userId, action: 'VIDEO_MEETING_CREATED', resourceType: RESOURCE, resourceId: row.id, ip, metadata: { provider: provider.name, restricted: created.restricted } },
      tx,
    );
    await notify(tx, row.patient.userId, 'VIDEO_CALL_READY', 'Your doctor is ready', 'Open the app to join the video call.', { appointmentId: row.id });
    return true;
  });
  if (!saved) {
    await provider.remove(created.eventId).catch((err) => logger.warn({ err }, 'Could not remove a duplicate meeting'));
    const fresh = await prisma.videoMeeting.findUniqueOrThrow({ where: { id: vm.id } });
    return { joinUrl: fresh.joinUrl!, email: fresh.doctorEmail ?? doctorEmail };
  }
  if (!created.restricted) logger.warn({ appointmentId: row.id }, 'Meet created without "invitees only" access');
  await recordAudit({ actorId: auth.userId, action: 'VIDEO_JOINED', resourceType: RESOURCE, resourceId: row.id, ip, metadata: { by: 'DOCTOR' } });
  return { joinUrl: created.joinUrl, email: doctorEmail };
}

/** Patient gets the link once the doctor has opened the call. */
export async function joinAsPatient(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await load(auth, id);
  if (actor !== 'PATIENT') throw AppError.forbidden('Use the doctor’s join instead');
  raise(patientJoinDenial(row, !!row.videoMeeting?.joinUrl));
  await recordAudit({ actorId: auth.userId, action: 'VIDEO_JOINED', resourceType: RESOURCE, resourceId: row.id, ip, metadata: { by: 'PATIENT' } });
  return { joinUrl: row.videoMeeting!.joinUrl!, email: row.videoMeeting!.patientEmail };
}

/** Patient gives or changes the Google account they will join with. */
export async function setPatientEmail(auth: AuthContext, id: string, email: string, ip?: string) {
  const { row, actor } = await load(auth, id);
  if (actor !== 'PATIENT') throw AppError.forbidden('Only the patient can change this');
  if (row.type !== 'ONLINE') throw AppError.conflict('This is an in-person visit', 'NOT_ONLINE');
  if (!EMAIL_STATUSES.includes(row.status)) throw AppError.conflict('This visit is over', 'VISIT_ENDED');
  const patientEmail = normalizeEmail(email);
  const vm = row.videoMeeting;
  if (vm?.patientEmail === patientEmail) return view(row, actor);
  if (vm?.doctorEmail === patientEmail) {
    throw AppError.badRequest('Use your own Google account', [{ path: 'email', message: 'Same as the doctor' }]);
  }

  // The meeting exists: swap the invited guest first, so the old email loses access.
  if (vm?.externalEventId && vm.doctorEmail) {
    await videoProvider().setAttendees(vm.externalEventId, [vm.doctorEmail, patientEmail]);
  }
  await prisma.videoMeeting.upsert({
    where: { appointmentId: row.id },
    create: { appointmentId: row.id, patientEmail },
    update: { patientEmail },
  });
  await recordAudit({ actorId: auth.userId, action: 'VIDEO_EMAIL_CHANGED', resourceType: RESOURCE, resourceId: row.id, ip });
  return getVideo(auth, id);
}

// ─────────────────────────── Keep the meeting in step with the appointment ───────────────────────────
// Called after the appointment change is saved. A Google failure must not undo it: logged only.

export async function onRescheduled(appointmentId: string) {
  const vm = await prisma.videoMeeting.findUnique({ where: { appointmentId }, include: { appointment: { select: { startsAt: true, endsAt: true, timezone: true } } } });
  if (!vm?.externalEventId) return;
  await videoProvider()
    .move(vm.externalEventId, vm.appointment.startsAt, vm.appointment.endsAt, vm.appointment.timezone)
    .catch((err) => logger.error({ err, appointmentId }, 'Could not move the video meeting'));
}

export async function onCancelled(appointmentId: string) {
  const vm = await prisma.videoMeeting.findUnique({ where: { appointmentId } });
  if (!vm?.externalEventId) return;
  try {
    await videoProvider().remove(vm.externalEventId);
    await prisma.videoMeeting.update({ where: { id: vm.id }, data: { joinUrl: null, externalEventId: null } });
  } catch (err) {
    logger.error({ err, appointmentId }, 'Could not remove the video meeting');
  }
}
