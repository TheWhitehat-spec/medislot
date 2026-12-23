// Demo doctors, the consultation fee and demo patients. Runs on localhost in development only.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env');

const { devGateOpen, env } = await import('../src/server/env');
if (!devGateOpen('MEDISLOT_DEV_MODE')) {
  console.error('[seed] refused: dev gate closed (needs MEDISLOT_DEV_MODE=true, NODE_ENV!=production, localhost APP_ORIGIN)');
  process.exit(1);
}

const { db } = await import('../src/server/db');
const { hashSecret } = await import('../src/server/auth/password');
const { CONSENT_VERSION } = await import('../src/server/auth/authService');

const { DEMO_DOCTORS, DEMO_PATIENTS } = await import('./demo-accounts');

const BACKDATE = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);

async function main() {
  console.log(`[seed] seeding ${env().APP_ORIGIN} …`);
  for (const d of DEMO_DOCTORS) {
    // Doctors are here to be booked. Nobody can sign in as them: the password is random and thrown away.
    const user = await db.user.upsert({
      where: { email: d.email },
      update: {},
      create: { email: d.email, role: 'DOCTOR', status: 'ACTIVE', passwordHash: await hashSecret(randomUUID()), emailVerifiedAt: BACKDATE, createdAt: BACKDATE },
      select: { id: true },
    });
    await db.doctorProfile.upsert({
      where: { userId: user.id },
      update: { displayName: d.name, specialty: d.specialty, slotMinutes: 30 },
      create: { userId: user.id, displayName: d.name, specialty: d.specialty, slotMinutes: 30 },
    });
  }

  // The booking fee, in paise.
  await db.serviceCatalog.upsert({ where: { code: 'CONSULT' }, update: {}, create: { code: 'CONSULT', name: 'Consultation', category: 'CONSULTATION', priceMinor: 50000 } });

  for (const [i, p] of DEMO_PATIENTS.entries()) {
    const passwordHash = await hashSecret(p.password);
    const user = await db.user.upsert({
      where: { email: p.email },
      update: { passwordHash, status: 'ACTIVE', emailVerifiedAt: BACKDATE },
      create: { email: p.email, role: 'PATIENT', status: 'ACTIVE', passwordHash, emailVerifiedAt: BACKDATE, createdAt: BACKDATE },
      select: { id: true },
    });
    const profile = await db.patientProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        mrn: `MS9${String(i + 1).padStart(6, '0')}`,
        fullName: p.fullName,
        dob: new Date(`${p.dob}T00:00:00Z`),
        sex: p.sex,
        phone: p.phone,
        email: p.email,
        createdByUserId: user.id,
      },
      select: { id: true },
    });
    const hasConsent = await db.consentRecord.count({ where: { patientId: profile.id } });
    if (!hasConsent) {
      await db.consentRecord.create({
        data: {
          patientId: profile.id,
          version: CONSENT_VERSION,
          purposes: { treatment: true, billing: true, notifications: true },
          grantedVia: 'SELF',
        },
      });
    }
  }
  console.log(`[seed] done: ${DEMO_DOCTORS.length} doctors, ${DEMO_PATIENTS.length} patients`);
}

await main();
await db.$disconnect();
