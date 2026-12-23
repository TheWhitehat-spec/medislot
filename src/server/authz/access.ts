import 'server-only';
import type { VisitStatus } from '@/generated/prisma/enums';
import { db } from '../db';
import { env } from '../env';
import { audit } from '../audit/audit';
import type { RequestMeta } from '../http/requestMeta';
import type { SessionContext } from '../auth/session';
import { PRODUCT_ROLES } from '../auth/policy';

// Object-level authorization (DESIGN §3.4, §5.2). Every DAL read/write calls requireAccess()
// BEFORE touching the resource. Denials surface as 404 (NotFoundError) so callers cannot probe
// which IDs exist. Roles are an allowlist: anything that is not a product role (DEV_INSPECTOR)
// is denied up front (N4).

export class NotFoundError extends Error {
  readonly status = 404;
  constructor() {
    super('Not found');
    this.name = 'NotFoundError';
  }
}

/** Remember-device patient idle > 30 min: clinical content needs the password again (M11). */
export class ReauthRequiredError extends Error {
  readonly status = 401;
  constructor() {
    super('Re-authentication required');
    this.name = 'ReauthRequiredError';
  }
}

export type Permission =
  | 'patient:demographics' // resource = PatientProfile.id
  | 'patient:history' // doctor reading a patient's other visits; resource = PatientProfile.id
  | 'visit:read' // scheduling view of a visit; resource = Visit.id
  | 'visit:clinical' // notes (no internal), Rx, orders, results, referrals; resource = Visit.id
  | 'visit:internal-notes' // doctor internal notes; resource = Visit.id
  | 'visit:clinical-write' // write clinical record; resource = Visit.id
  | 'vitals:read'
  | 'vitals:write'
  | 'bill:read'; // resource = Visit.id

export interface Grant {
  /** How access was granted — DAL uses it to pick the DTO variant. */
  basis: 'SELF' | 'FRONT_DESK' | 'NURSE_QUEUE' | 'OWN_VISIT' | 'OWN_RECORD_RETROSPECTIVE' | 'CARE_RELATIONSHIP' | 'BREAK_GLASS' | 'ADMIN_METADATA';
  patientId: string;
  visitId?: string;
  breakGlassGrantId?: string;
}

const CLINICAL: readonly Permission[] = ['visit:clinical', 'vitals:read', 'patient:history', 'visit:internal-notes'];
const IN_PROGRESS: readonly VisitStatus[] = ['VITALS_DONE', 'WITH_DOCTOR', 'BILLING'];
const NURSE_QUEUE: readonly VisitStatus[] = ['CONFIRMED', 'VITALS_DONE'];

interface VisitFacts {
  id: string;
  patientId: string;
  doctorId: string;
  status: VisitStatus;
  slotStart: Date;
  seenAt: Date | null;
}

async function visitFacts(visitId: string): Promise<VisitFacts | null> {
  if (!isUuid(visitId)) return null;
  return db.visit.findUnique({ where: { id: visitId }, select: { id: true, patientId: true, doctorId: true, status: true, slotStart: true, seenAt: true } });
}

const isUuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** Is `d` on today's date in the clinic time zone? Evaluated in SQL so the DB clock is the source of truth. */
async function isClinicToday(d: Date): Promise<boolean> {
  const tz = env().CLINIC_TZ;
  const rows = await db.$queryRaw<{ today: boolean }[]>`
    SELECT ((${d}::timestamptz AT TIME ZONE ${tz})::date = (now() AT TIME ZONE ${tz})::date) AS today`;
  return rows[0]?.today ?? false;
}

/**
 * H1 care relationship (analyst's call, PM-accepted). A doctor has one with a patient iff they have
 * a visit with that patient that is either
 *   - in progress: VITALS_DONE / WITH_DOCTOR / BILLING, or CONFIRMED with slotStart TODAY (clinic tz);
 *     a CONFIRMED visit on a future date grants nothing; or
 *   - recently seen: seenAt IS NOT NULL (it reached WITH_DOCTOR) and slotStart within 30 days.
 * CANCELLED / EXPIRED / NO_SHOW / never-seen visits do not count.
 */
export async function hasCareRelationship(doctorProfileId: string, patientId: string): Promise<boolean> {
  const tz = env().CLINIC_TZ;
  const rows = await db.$queryRaw<{ ok: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM visit v
      WHERE v."doctorId" = ${doctorProfileId}::uuid
        AND v."patientId" = ${patientId}::uuid
        AND (
          v."status" IN ('VITALS_DONE', 'WITH_DOCTOR', 'BILLING')
          OR (v."status" = 'CONFIRMED'
              AND (v."slotStart" AT TIME ZONE ${tz})::date = (now() AT TIME ZONE ${tz})::date)
          OR (v."seenAt" IS NOT NULL
              AND v."status" NOT IN ('CANCELLED', 'EXPIRED', 'NO_SHOW')
              AND v."slotStart" > now() - interval '30 days')
        )
    ) AS ok`;
  return rows[0]?.ok ?? false;
}

async function doctorProfileId(userId: string): Promise<string | null> {
  return (await db.doctorProfile.findUnique({ where: { userId }, select: { id: true } }))?.id ?? null;
}

async function patientProfileId(userId: string): Promise<string | null> {
  return (await db.patientProfile.findUnique({ where: { userId }, select: { id: true } }))?.id ?? null;
}

/** Nurse queue: the visit is on today's clinic date and in CONFIRMED / VITALS_DONE. */
async function inNurseQueue(v: VisitFacts): Promise<boolean> {
  return NURSE_QUEUE.includes(v.status) && (await isClinicToday(v.slotStart));
}

async function activeBreakGlass(adminId: string, patientId: string): Promise<string | null> {
  const g = await db.breakGlassGrant.findFirst({
    where: { adminId, patientId, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return g?.id ?? null;
}

/**
 * Throws NotFoundError (404) unless `ctx` may exercise `perm` on `resourceId`.
 * Returns the basis of the grant so the DAL can choose the right DTO and audit appropriately.
 */
export async function requireAccess(
  ctx: SessionContext,
  perm: Permission,
  resourceId: string,
  meta: RequestMeta | null = null,
): Promise<Grant> {
  const role = ctx.user.role;
  if (ctx.state !== 'ACTIVE' || !(PRODUCT_ROLES as readonly string[]).includes(role)) throw new NotFoundError();

  const isPatientResource = perm === 'patient:demographics' || perm === 'patient:history';
  let patientId: string;
  let visit: VisitFacts | null = null;
  if (isPatientResource) {
    if (!isUuid(resourceId)) throw new NotFoundError();
    const p = await db.patientProfile.findUnique({ where: { id: resourceId }, select: { id: true } });
    if (!p) throw new NotFoundError();
    patientId = p.id;
  } else {
    visit = await visitFacts(resourceId);
    if (!visit) throw new NotFoundError();
    patientId = visit.patientId;
  }

  const grant = await decide(ctx, perm, patientId, visit);
  if (!grant) throw new NotFoundError();

  // M11: a remember-device patient session must re-enter the password for clinical content.
  if (role === 'PATIENT' && CLINICAL.includes(perm) && !ctx.clinicalReauthAt) throw new ReauthRequiredError();

  if (grant.basis === 'BREAK_GLASS') {
    await audit(
      { action: 'BREAK_GLASS_READ', entityType: isPatientResource ? 'patient' : 'visit', entityId: resourceId, actorUserId: ctx.user.id, actorRole: role, patientId, sessionId: ctx.sessionId, details: { perm, grantId: grant.breakGlassGrantId ?? null } },
      meta,
    );
  } else if (grant.basis === 'OWN_RECORD_RETROSPECTIVE') {
    await audit(
      { action: 'PHI_READ_OWN_RECORD_RETROSPECTIVE', entityType: 'visit', entityId: resourceId, actorUserId: ctx.user.id, actorRole: role, patientId, sessionId: ctx.sessionId, details: { perm, tag: 'own-record-retrospective' } },
      meta,
    );
  } else if (grant.basis === 'CARE_RELATIONSHIP') {
    await audit(
      { action: perm === 'visit:internal-notes' ? 'PHI_READ_INTERNAL_NOTES' : 'PHI_READ_HISTORY', entityType: isPatientResource ? 'patient' : 'visit', entityId: resourceId, actorUserId: ctx.user.id, actorRole: role, patientId, sessionId: ctx.sessionId, details: { perm } },
      meta,
    );
  }
  return grant;
}

async function decide(ctx: SessionContext, perm: Permission, patientId: string, visit: VisitFacts | null): Promise<Grant | null> {
  const base = { patientId, visitId: visit?.id };
  switch (ctx.user.role) {
    case 'PATIENT': {
      const own = await patientProfileId(ctx.user.id);
      if (!own || own !== patientId) return null;
      const allowed: Permission[] = ['patient:demographics', 'visit:read', 'visit:clinical', 'vitals:read', 'bill:read'];
      return allowed.includes(perm) ? { basis: 'SELF', ...base } : null;
    }
    case 'RECEPTIONIST': {
      const allowed: Permission[] = ['patient:demographics', 'visit:read', 'bill:read'];
      return allowed.includes(perm) ? { basis: 'FRONT_DESK', ...base } : null;
    }
    case 'NURSE': {
      if (perm === 'patient:demographics') {
        // only patients with a visit in today's queue
        const tz = env().CLINIC_TZ;
        const rows = await db.$queryRaw<{ ok: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM visit v WHERE v."patientId" = ${patientId}::uuid
            AND v."status" IN ('CONFIRMED', 'VITALS_DONE')
            AND (v."slotStart" AT TIME ZONE ${tz})::date = (now() AT TIME ZONE ${tz})::date) AS ok`;
        return rows[0]?.ok ? { basis: 'NURSE_QUEUE', ...base } : null;
      }
      if (!visit) return null;
      if (!['visit:read', 'vitals:read', 'vitals:write'].includes(perm)) return null;
      if (!(await inNurseQueue(visit))) return null;
      if (perm === 'vitals:write' && visit.status !== 'CONFIRMED') return null;
      return { basis: 'NURSE_QUEUE', ...base };
    }
    case 'DOCTOR': {
      const me = await doctorProfileId(ctx.user.id);
      if (!me) return null;
      if (visit && visit.doctorId === me) {
        if (perm === 'visit:clinical-write') return visit.status === 'WITH_DOCTOR' ? { basis: 'OWN_VISIT', ...base } : null;
        const allowed: Permission[] = ['visit:read', 'visit:clinical', 'visit:internal-notes', 'vitals:read', 'bill:read'];
        if (!allowed.includes(perm)) return null;
        if (perm === 'visit:read' || perm === 'bill:read') return { basis: 'OWN_VISIT', ...base };
        if (await hasCareRelationship(me, patientId)) return { basis: 'OWN_VISIT', ...base };
        // PM decision (CP2): outside the care window a doctor keeps READ-ONLY access, with no time
        // limit, to visits they personally conducted (seenAt set) and the notes on them — but NOT
        // vitals, other doctors' notes or later visits. Audited as "own-record-retrospective".
        if ((perm === 'visit:clinical' || perm === 'visit:internal-notes') && visit.seenAt) {
          return { basis: 'OWN_RECORD_RETROSPECTIVE', ...base };
        }
        return null;
      }
      // Other doctors' visits / patient-level reads: care relationship only, read-only, audited.
      const readOnly: Permission[] = ['patient:demographics', 'patient:history', 'visit:read', 'visit:clinical', 'vitals:read', 'visit:internal-notes'];
      if (!readOnly.includes(perm)) return null;
      return (await hasCareRelationship(me, patientId)) ? { basis: 'CARE_RELATIONSHIP', ...base } : null;
    }
    case 'ADMIN': {
      if (perm === 'bill:read') return { basis: 'ADMIN_METADATA', ...base };
      const writes: Permission[] = ['visit:clinical-write', 'vitals:write'];
      if (writes.includes(perm)) return null;
      const g = await activeBreakGlass(ctx.user.id, patientId);
      return g ? { basis: 'BREAK_GLASS', breakGlassGrantId: g, ...base } : null;
    }
    default:
      return null;
  }
}

/** Patient visit statuses that still need the slot (used by scheduling checks later). */
export const ACTIVE_VISIT_STATUSES: readonly VisitStatus[] = ['PENDING_PAYMENT', 'BOOKED', 'CONFIRMED', ...IN_PROGRESS];
