import 'server-only';
import { createHmac, randomUUID } from 'node:crypto';
import { sha256Hex } from '../crypto/tokens';
import { env } from '../env';

// The staff side of MediSlot (reception, nurse, doctors, lab, pharmacy, administrator) is a separate
// Django app on this computer. server.mjs shows its pages at this address; this file talks to it
// directly. Every message is signed with STAFF_SHARED_SECRET. Without STAFF_ORIGIN nothing here runs.

export const staffLinked = () => !!env().STAFF_ORIGIN;

const sign = (purpose: 'api' | 'enter', text: string) => createHmac('sha256', env().STAFF_SHARED_SECRET!).update(`${purpose}.${text}`).digest('hex');

/** Throws when the staff side is off, slow or refuses: callers decide what a patient should see. */
export async function callStaff<T>(path: '/medimo/sync/' | '/medimo/busy/' | '/medimo/referrals/', data: object): Promise<T> {
  const body = JSON.stringify(data);
  const at = String(Math.floor(Date.now() / 1000));
  const res = await fetch(env().STAFF_ORIGIN + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Medimo-Time': at, 'X-Medimo-Signature': sign('api', `${path}.${at}.${body}`) },
    body,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(3_000),
  });
  if (!res.ok) throw new Error(`staff side answered ${res.status}`);
  return (await res.json()) as T;
}

/** A link that signs this patient in to their own record on the staff side: once, within a minute, in the browser with this Medimo sign-in. */
export function staffEntry(patientId: string, page: 'visits' | 'bills', session: string): string {
  const body = Buffer.from(JSON.stringify({ patient: patientId, page, browser: sha256Hex(session), nonce: randomUUID(), exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  return `/medimo/enter/?token=${body}.${sign('enter', body)}`;
}

/** Times a doctor is taken on the staff side, or `null` if they take no bookings. If it cannot be asked, reception sorts out any clash. */
export async function staffBusy(doctor: { displayName: string; specialty: string }): Promise<{ slotStart: Date; slotEnd: Date }[] | null> {
  if (!staffLinked()) return [];
  try {
    const { busy } = await callStaff<{ busy: [string, string][] | null }>('/medimo/busy/', { doctor: { name: doctor.displayName, specialty: doctor.specialty } });
    return busy && busy.map(([start, end]) => ({ slotStart: new Date(start), slotEnd: new Date(end) }));
  } catch {
    return [];
  }
}

/** Which of these doctors a doctor at the clinic has referred this patient to. None if the staff side cannot be asked. */
export async function staffReferrals<D extends { displayName: string; specialty: string }>(patientId: string, doctors: D[]): Promise<D[]> {
  if (!staffLinked()) return [];
  try {
    const { referred } = await callStaff<{ referred: boolean[] }>('/medimo/referrals/', { patient: patientId, doctors: doctors.map((d) => ({ name: d.displayName, specialty: d.specialty })) });
    return doctors.filter((_, i) => referred[i]);
  } catch {
    return [];
  }
}
