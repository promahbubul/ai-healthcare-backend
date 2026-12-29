import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../database/prisma.js';
import type { AuthContext } from '../../types/express.js';
import { recordAudit } from '../audit-logs/audit-log.service.js';
import { notify } from '../notifications/notification.service.js';
import { addDays, localDateOf, zonedTimeToUtc } from '../../common/utils/time.js';
import {
  callOpensAt,
  doctorJoinDenial,
  EMAIL_STATUSES,
  nextInQueue,
  normalizeEmail,
  parseMeetLink,
  patientJoinDenial,
  queuePosition,
  type Denial,
} from './video.rules.js';

/**
 * Video visits on Google Meet, run as a queue. The doctor makes the meeting in
 * their own Google account, sees patients one by one in booking order, and sends
 * the link to each when it is their turn; they host it and let in only that
 * patient (the email given at booking). Waiting patients see their serial and
 * which serial is being seen now.
 */

const RESOURCE = 'appointment';

const select = {
  id: true,
  type: true,
  status: true,
  startsAt: true,
  timezone: true,
  doctorId: true,
  patient: { select: { userId: true } },
  doctor: { select: { userId: true } },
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

/** The doctor's online visits on this visit's day, in booking order. */
async function dayQueue(row: Row) {
  const day = localDateOf(row.startsAt, row.timezone);
  const rows = await prisma.appointment.findMany({
    where: {
      doctorId: row.doctorId,
      type: 'ONLINE',
      status: { not: 'CANCELLED' },
      startsAt: { gte: zonedTimeToUtc(day, '00:00', row.timezone), lt: zonedTimeToUtc(addDays(day, 1), '00:00', row.timezone) },
    },
    orderBy: [{ startsAt: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      status: true,
      patient: { select: { user: { select: { fullName: true } } } },
      videoMeeting: { select: { joinUrl: true, linkSetAt: true } },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    status: r.status,
    hasLink: !!r.videoMeeting?.joinUrl,
    linkSetAt: r.videoMeeting?.linkSetAt ?? null,
    joinUrl: r.videoMeeting?.joinUrl ?? null,
    patientName: r.patient.user.fullName,
  }));
}

async function view(row: Row, actor: Actor) {
  const vm = row.videoMeeting;
  const ready = !!vm?.joinUrl;
  const denial = actor === 'DOCTOR' ? doctorJoinDenial(row) : patientJoinDenial(row, ready);
  const queue = row.type === 'ONLINE' ? await dayQueue(row) : [];
  const position = queuePosition(queue, row.id);
  return {
    appointmentId: row.id,
    online: row.type === 'ONLINE',
    /** the doctor has given the Meet link */
    ready,
    opensAt: callOpensAt(row),
    /** why joining (or, for the doctor, giving the link) is not possible now, or null */
    blockedBy: denial?.code ?? null,
    /** serial numbers only: patients never see each other's names */
    queue: position,
    ...(actor === 'PATIENT' ? { email: vm?.patientEmail ?? null } : doctorExtras(row, queue)),
  };
}

/** The doctor also gets whom to let in, the next patient, and today's link to reuse. */
function doctorExtras(row: Row, queue: Awaited<ReturnType<typeof dayQueue>>) {
  const next = nextInQueue(queue, row.id);
  const latest = queue.filter((e) => e.joinUrl && e.linkSetAt).sort((a, b) => b.linkSetAt!.getTime() - a.linkSetAt!.getTime())[0];
  return {
    patientEmail: row.videoMeeting?.patientEmail ?? null,
    joinUrl: row.videoMeeting?.joinUrl ?? null,
    next: next ? { appointmentId: next.id, serial: next.serial, patientName: queue.find((e) => e.id === next.id)!.patientName } : null,
    /** the link sent most recently today, to send the next patient into the same meeting */
    lastLink: latest?.joinUrl ?? null,
  };
}

/** An online visit's place in its day's queue (for the booking reply), or null. */
export async function serialOf(appointmentId: string) {
  const row = await prisma.appointment.findUnique({ where: { id: appointmentId }, select });
  if (!row || row.type !== 'ONLINE') return null;
  return queuePosition(await dayQueue(row), row.id);
}

export async function getVideo(auth: AuthContext, id: string) {
  const { row, actor } = await load(auth, id);
  return view(row, actor);
}

/** Doctor gives (or replaces) the Meet link; the patient is told the call is open. */
export async function setLink(auth: AuthContext, id: string, link: string, ip?: string) {
  const { row, actor } = await load(auth, id);
  if (actor !== 'DOCTOR') throw AppError.forbidden('Only the doctor gives the meeting link');
  raise(doctorJoinDenial(row));
  const vm = row.videoMeeting;
  if (!vm) throw AppError.conflict('The patient has not given an email for the video call yet', 'PATIENT_EMAIL_MISSING');
  const joinUrl = parseMeetLink(link);
  if (!joinUrl) {
    throw AppError.badRequest('Paste a Google Meet link, like https://meet.google.com/abc-defg-hij', [{ path: 'joinUrl', message: 'Not a Meet link' }]);
  }
  if (joinUrl === vm.joinUrl) return view(row, actor);

  await prisma.$transaction(async (tx) => {
    await tx.videoMeeting.update({ where: { id: vm.id }, data: { joinUrl, linkSetAt: new Date() } });
    await recordAudit(
      { actorId: auth.userId, action: vm.joinUrl ? 'VIDEO_LINK_CHANGED' : 'VIDEO_LINK_SET', resourceType: RESOURCE, resourceId: row.id, ip },
      tx,
    );
    await notify(tx, row.patient.userId, 'VIDEO_CALL_READY', 'It is your turn', 'Your doctor is ready. Open the app to join the video call.', { appointmentId: row.id });
  });
  return getVideo(auth, id);
}

/** The link to open: the patient's only once the doctor has given it. */
export async function join(auth: AuthContext, id: string, ip?: string) {
  const { row, actor } = await load(auth, id);
  const vm = row.videoMeeting;
  if (actor === 'DOCTOR') {
    raise(doctorJoinDenial(row));
    if (!vm?.joinUrl) throw AppError.conflict('Give the Meet link first', 'LINK_NOT_SET');
  } else {
    raise(patientJoinDenial(row, !!vm?.joinUrl));
  }
  await recordAudit({ actorId: auth.userId, action: 'VIDEO_JOINED', resourceType: RESOURCE, resourceId: row.id, ip, metadata: { by: actor } });
  return { joinUrl: vm!.joinUrl!, email: vm!.patientEmail };
}

/** Patient gives or changes the Google account they will join with. */
export async function setPatientEmail(auth: AuthContext, id: string, email: string, ip?: string) {
  const { row, actor } = await load(auth, id);
  if (actor !== 'PATIENT') throw AppError.forbidden('Only the patient can change this');
  if (row.type !== 'ONLINE') throw AppError.conflict('This is an in-person visit', 'NOT_ONLINE');
  if (!EMAIL_STATUSES.includes(row.status)) throw AppError.conflict('This visit is over', 'VISIT_ENDED');
  const patientEmail = normalizeEmail(email);
  if (row.videoMeeting?.patientEmail === patientEmail) return view(row, actor);

  await prisma.videoMeeting.upsert({
    where: { appointmentId: row.id },
    create: { appointmentId: row.id, patientEmail },
    update: { patientEmail },
  });
  await recordAudit({ actorId: auth.userId, action: 'VIDEO_EMAIL_CHANGED', resourceType: RESOURCE, resourceId: row.id, ip });
  return getVideo(auth, id);
}

/**
 * The link was for that sitting: a cancelled or moved visit needs a new one,
 * so the patient never joins at the old time.
 */
export async function clearLink(appointmentId: string) {
  await prisma.videoMeeting.updateMany({ where: { appointmentId, joinUrl: { not: null } }, data: { joinUrl: null, linkSetAt: null } });
}
