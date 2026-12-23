import 'server-only';
import type { Role } from '@/generated/prisma/enums';
import { db, type DbOrTx } from '../db';
import { sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';

export interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string | null;
  actorUserId?: string | null;
  actorRole?: Role | null;
  patientId?: string | null;
  sessionId?: string | null;
  /** IDs and codes only — never names, contact details or clinical text. */
  details?: Record<string, string | number | boolean | null>;
}

/**
 * Append an audit row. Pass the business transaction so the audit write commits or rolls back
 * with the change it records (DESIGN §9). Hash chaining is added by the CP5 chainer.
 */
export async function audit(entry: AuditEntry, meta: RequestMeta | null, client: DbOrTx = db): Promise<void> {
  await client.auditLog.create({
    data: {
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      actorUserId: entry.actorUserId ?? null,
      actorRole: entry.actorRole ?? null,
      patientId: entry.patientId ?? null,
      ip: meta?.ip ?? null,
      sessionIdHash: entry.sessionId ? sha256Hex(entry.sessionId).slice(0, 32) : null,
      details: entry.details ?? {},
    },
  });
}
