/**
 * Demo data for development: `npm run db:seed:demo` (after `npm run db:seed`).
 *
 * Five verified doctors with clinic and online sessions, a demo patient and a
 * demo doctor account, so the mobile app has someone to book. Every person and
 * clinic here is made up. Safe to run again: existing rows are kept, and a
 * doctor's hours are only set when they have none.
 *
 * Refuses to run in production or against a database whose name says "prod".
 */
import argon2 from 'argon2';
import { prisma } from '../src/database/prisma.js';
import { TERMS_PURPOSE, TERMS_VERSION } from '../src/modules/patients/consent.policy.js';
import { recordConsent } from '../src/modules/patients/consent.service.js';

const dbName = (() => {
  try {
    return new URL(process.env.DATABASE_URL ?? '').pathname;
  } catch {
    return '';
  }
})();
if (process.env.NODE_ENV === 'production' || /prod/i.test(dbName)) {
  console.error('Demo data is for development databases only. Refusing to run.');
  process.exit(2);
}

type Hours = { weekdays: number[]; from: string; to: string; type: 'IN_PERSON' | 'ONLINE'; max: number };

/** weekday 0 = Sunday … 6 = Saturday (Friday off) */
const DOCTORS: {
  phone: string;
  password: string;
  fullName: string;
  specialty: string;
  bmdc: string;
  degree: string | null;
  years: number;
  fee: number;
  onlineFee: number | null;
  bio: string;
  clinic: { name: string; city: string; address: string };
  hours: Hours[];
}[] = [
  {
    phone: '+8801812345678',
    password: 'Doctor123',
    fullName: 'Dr. Farhana Akter',
    specialty: 'General Medicine',
    bmdc: 'DEMO-10001',
    degree: 'FCPS (Medicine)',
    years: 10,
    fee: 800,
    onlineFee: 600,
    bio: 'Physician for fever, infections, diabetes and blood pressure.',
    clinic: { name: 'Shanti Health Chamber', city: 'Dhaka', address: 'Road 7, Dhanmondi' },
    hours: [
      { weekdays: [6, 0, 1, 2, 3, 4], from: '10:00', to: '13:00', type: 'IN_PERSON', max: 25 },
      { weekdays: [6, 0, 1, 2, 3, 4], from: '20:00', to: '22:00', type: 'ONLINE', max: 20 },
    ],
  },
  {
    phone: '+8801812345601',
    password: 'Doctor123',
    fullName: 'Dr. Mahmud Hasan',
    specialty: 'Cardiology',
    bmdc: 'DEMO-10002',
    degree: 'MD (Cardiology)',
    years: 14,
    fee: 1200,
    onlineFee: 1000,
    bio: 'Cardiologist focused on high blood pressure, heart failure and preventive heart care.',
    clinic: { name: 'Nirapod Heart Centre', city: 'Dhaka', address: 'Mirpur Road, Kalabagan' },
    hours: [
      { weekdays: [6, 0, 1, 2, 3, 4], from: '13:00', to: '15:00', type: 'ONLINE', max: 30 },
      { weekdays: [6, 0, 2, 4], from: '17:00', to: '20:00', type: 'IN_PERSON', max: 25 },
    ],
  },
  {
    phone: '+8801812345602',
    password: 'Doctor123',
    fullName: 'Dr. Farzana Yasmin',
    specialty: 'Gynecology & Obstetrics',
    bmdc: 'DEMO-10003',
    degree: 'FCPS (Obs & Gynae)',
    years: 11,
    fee: 1000,
    onlineFee: 800,
    bio: 'Gynecologist caring for pregnancy, PCOS and menstrual health.',
    clinic: { name: 'Matri Care Clinic', city: 'Dhaka', address: 'Uttara Sector 7' },
    hours: [
      { weekdays: [0, 1, 2, 3, 4], from: '09:00', to: '12:00', type: 'IN_PERSON', max: 25 },
      { weekdays: [6, 1, 3], from: '19:00', to: '21:00', type: 'ONLINE', max: 20 },
    ],
  },
  {
    phone: '+8801812345603',
    password: 'Doctor123',
    fullName: 'Dr. Nusrat Jahan',
    specialty: 'Dermatology',
    bmdc: 'DEMO-10004',
    degree: null,
    years: 9,
    fee: 1000,
    onlineFee: null,
    bio: 'Skin doctor for acne, eczema, fungal infections and hair loss.',
    clinic: { name: 'Twak Skin Clinic', city: 'Chattogram', address: 'GEC Circle' },
    hours: [{ weekdays: [6, 0, 1, 2, 3], from: '11:00', to: '13:00', type: 'IN_PERSON', max: 25 }],
  },
  {
    phone: '+8801812345604',
    password: 'Doctor123',
    fullName: 'Dr. Tanvir Hossain',
    specialty: 'Pediatrics',
    bmdc: 'DEMO-10005',
    degree: 'FCPS (Paediatrics)',
    years: 12,
    fee: 900,
    onlineFee: 700,
    bio: 'Children’s doctor: newborns to teens, growth, vaccines and childhood illness.',
    clinic: { name: 'Shishu Shastho Kendro', city: 'Dhaka', address: 'Mohammadpur' },
    hours: [
      { weekdays: [6, 1, 3], from: '09:00', to: '11:00', type: 'IN_PERSON', max: 20 },
      { weekdays: [6, 0, 1, 2, 3, 4], from: '15:00', to: '17:00', type: 'ONLINE', max: 30 },
    ],
  },
];

const PATIENT = { phone: '+8801712345678', password: 'Health123', fullName: 'Rakib Ahmed' };

async function upsertUser(phone: string, password: string, fullName: string, role: 'PATIENT' | 'DOCTOR') {
  const existing = await prisma.user.findUnique({ where: { phone }, select: { id: true } });
  if (existing) return { id: existing.id, created: false };
  const user = await prisma.user.create({
    data: {
      phone,
      fullName,
      passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
      status: 'ACTIVE',
      phoneVerifiedAt: new Date(),
      roles: { create: { role } },
      ...(role === 'PATIENT' ? { patientProfile: { create: { preferredLanguage: 'EN' } } } : { doctorProfile: { create: {} } }),
    },
    select: { id: true, patientProfile: { select: { id: true } } },
  });
  if (user.patientProfile) {
    await recordConsent(prisma, { userId: user.id, patientId: user.patientProfile.id, purpose: TERMS_PURPOSE, version: TERMS_VERSION });
  }
  return { id: user.id, created: true };
}

async function main() {
  const specialties = await prisma.specialty.findMany({ select: { id: true, name: true } });
  if (!specialties.length) throw new Error('No specialties: run `npm run db:seed` first.');

  for (const d of DOCTORS) {
    const user = await upsertUser(d.phone, d.password, d.fullName, 'DOCTOR');
    const profile = await prisma.doctorProfile.findUniqueOrThrow({ where: { userId: user.id }, select: { id: true, verificationStatus: true } });
    if (!user.created && profile.verificationStatus === 'APPROVED') {
      console.log(`  ${d.fullName}: already set up`);
      continue;
    }
    const specialty = specialties.find((s) => s.name === d.specialty);
    await prisma.doctorProfile.update({
      where: { id: profile.id },
      data: {
        registrationNumber: d.bmdc,
        bio: d.bio,
        experienceYears: d.years,
        consultationFee: d.fee,
        onlineFee: d.onlineFee,
        languages: 'Bangla,English',
        verificationStatus: 'APPROVED',
        ...(specialty ? { specialties: { connectOrCreate: { where: { doctorId_specialtyId: { doctorId: profile.id, specialtyId: specialty.id } }, create: { specialtyId: specialty.id } } } } : {}),
      },
    });
    await prisma.doctorVerification.create({
      data: {
        doctorId: profile.id,
        credentialType: 'BMDC',
        credentialRef: d.bmdc,
        status: 'APPROVED',
        reviewedAt: new Date(),
        reviewNotes: 'Demo data',
        isSpecialist: !!d.degree,
        specialistDegree: d.degree,
      },
    });
    const clinic =
      (await prisma.clinic.findFirst({ where: { name: d.clinic.name }, select: { id: true } })) ??
      (await prisma.clinic.create({ data: { ...d.clinic, status: 'ACTIVE' }, select: { id: true } }));
    await prisma.clinicDoctor.upsert({
      where: { clinicId_doctorId: { clinicId: clinic.id, doctorId: profile.id } },
      update: {},
      create: { clinicId: clinic.id, doctorId: profile.id },
    });
    if ((await prisma.doctorAvailability.count({ where: { doctorId: profile.id } })) === 0) {
      await prisma.doctorAvailability.createMany({
        data: d.hours.flatMap((h) =>
          h.weekdays.map((weekday) => ({
            doctorId: profile.id,
            weekday,
            startTime: h.from,
            endTime: h.to,
            timezone: 'Asia/Dhaka',
            type: h.type,
            maxPatients: h.max,
          })),
        ),
      });
    }
    console.log(`  ${d.fullName}: ready (${d.phone} / ${d.password})`);
  }

  const p = await upsertUser(PATIENT.phone, PATIENT.password, PATIENT.fullName, 'PATIENT');
  console.log(`  Patient ${PATIENT.fullName}: ${p.created ? 'created' : 'already there'} (${PATIENT.phone} / ${PATIENT.password})`);
  console.log('Demo data ready.');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
