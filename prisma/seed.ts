import argon2 from 'argon2';
import { prisma } from '../src/database/prisma.js';
import { STARTER_CATALOG } from '../src/modules/medicines/catalog-seed.js';

const specialties = [
  { name: 'General Medicine', nameBn: 'মেডিসিন' },
  { name: 'Cardiology', nameBn: 'হৃদরোগ' },
  { name: 'Dermatology', nameBn: 'চর্মরোগ' },
  { name: 'Pediatrics', nameBn: 'শিশুরোগ' },
  { name: 'Gynecology & Obstetrics', nameBn: 'স্ত্রীরোগ ও প্রসূতি' },
  { name: 'Orthopedics', nameBn: 'অর্থোপেডিক্স' },
  { name: 'Neurology', nameBn: 'স্নায়ুরোগ' },
  { name: 'Psychiatry', nameBn: 'মানসিক রোগ' },
  { name: 'ENT', nameBn: 'নাক কান গলা' },
  { name: 'Ophthalmology', nameBn: 'চক্ষু' },
  { name: 'Endocrinology', nameBn: 'হরমোন ও ডায়াবেটিস' },
  { name: 'Gastroenterology', nameBn: 'পরিপাকতন্ত্র' },
];

async function main() {
  for (const s of specialties) {
    await prisma.specialty.upsert({ where: { name: s.name }, update: { nameBn: s.nameBn }, create: s });
  }
  console.log(`Seeded ${specialties.length} specialties`);

  // Starter medicine catalog (development); a licensed drug database replaces it before launch.
  let brandCount = 0;
  for (const m of STARTER_CATALOG) {
    const generic = await prisma.medicineGeneric.upsert({
      where: { name: m.generic },
      update: { drugClass: m.drugClass },
      create: { name: m.generic, drugClass: m.drugClass },
    });
    for (const [name, strength, form, manufacturer] of m.brands) {
      await prisma.medicineBrand.upsert({
        where: { name_strength_form: { name, strength, form } },
        update: { manufacturer, genericId: generic.id },
        create: { name, strength, form, manufacturer, genericId: generic.id },
      });
      brandCount++;
    }
  }
  console.log(`Seeded ${STARTER_CATALOG.length} medicines and ${brandCount} brands`);

  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (email && password) {
    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      console.log(`Admin ${email} already exists, skipped`);
    } else {
      await prisma.user.create({
        data: {
          email,
          fullName: 'System Admin',
          passwordHash: await argon2.hash(password, { type: argon2.argon2id }),
          status: 'ACTIVE',
          emailVerifiedAt: new Date(),
          roles: { create: { role: 'ADMIN' } },
        },
      });
      console.log(`Created admin ${email}`);
    }
  } else {
    console.log('SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set, no admin created');
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
