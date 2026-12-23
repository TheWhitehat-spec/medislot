import 'server-only';
import { db } from '../db';
import { env } from '../env';
import { decryptField } from '../crypto/fieldEncryption';
import type { SessionContext } from '../auth/session';
import { NotFoundError, type Grant } from '../authz/access';
import type { VisitDTO } from './dto';

// A patient's own appointments. Explicit columns only, mapped to a DTO: never raw Prisma rows.

const dec = (table: string, column: string, rowId: string, v: string | null | undefined) =>
  v ? decryptField(v, { table, column, rowId }) : null;

const iso = (d: Date) => d.toISOString();

const visitSelect = {
  id: true,
  patientId: true,
  slotStart: true,
  slotEnd: true,
  status: true,
  channel: true,
  version: true,
  reasonForVisitEnc: true,
  doctor: { select: { displayName: true } },
} as const;

async function startOfClinicToday(): Promise<Date> {
  const rows = await db.$queryRaw<{ t: Date }[]>`
    SELECT (date_trunc('day', now() AT TIME ZONE ${env().CLINIC_TZ}) AT TIME ZONE ${env().CLINIC_TZ}) AS t`;
  return rows[0]!.t;
}

async function toVisitDTO(
  v: { id: string; patientId: string; slotStart: Date; slotEnd: Date; status: string; channel: string; version: number; reasonForVisitEnc: string | null; doctor: { displayName: string } },
  g: Grant,
): Promise<VisitDTO> {
  let showReason = g.basis !== 'ADMIN_METADATA';
  if (g.basis === 'FRONT_DESK') showReason = v.slotStart >= (await startOfClinicToday()); // L7
  return {
    visitId: v.id,
    patientId: v.patientId,
    doctorName: v.doctor.displayName,
    slotStart: iso(v.slotStart),
    slotEnd: iso(v.slotEnd),
    status: v.status,
    channel: v.channel,
    version: v.version,
    ...(showReason ? { reasonForVisit: dec('visit', 'reasonForVisitEnc', v.id, v.reasonForVisitEnc) } : {}),
  };
}

/** A patient's own visits (newest first). */
export async function listMyVisits(ctx: SessionContext): Promise<VisitDTO[]> {
  if (ctx.state !== 'ACTIVE' || ctx.user.role !== 'PATIENT') throw new NotFoundError();
  const me = await db.patientProfile.findUnique({ where: { userId: ctx.user.id }, select: { id: true } });
  if (!me) return [];
  const rows = await db.visit.findMany({ where: { patientId: me.id }, orderBy: { slotStart: 'desc' }, take: 100, select: visitSelect });
  return Promise.all(rows.map((v) => toVisitDTO(v, { basis: 'SELF', patientId: me.id, visitId: v.id })));
}
