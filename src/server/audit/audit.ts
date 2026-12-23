import 'server-only';
import { db, type DbOrTx } from '../db';
import { sha256Hex } from '../crypto/tokens';
import type { RequestMeta } from '../http/requestMeta';

interface AuditEntry {
  action: string;
  entityType: string;
  entityId?: string;
  /** The patient who did it. Left out when the system did, or when nobody is signed in. */
  actorUserId?: string;
  patientId?: string;
  sessionId?: string;
  /** IDs and codes only: never names, contact details or clinical text. */
  details?: Record<string, string | number | boolean | null>;
}

/** Adds a row to the audit log. Pass the transaction, so the row is saved or undone with the change it records. */
export async function audit(entry: AuditEntry, meta: RequestMeta | null, client: DbOrTx = db): Promise<void> {
  const { sessionId, ...rest } = entry;
  await client.auditLog.create({
    data: {
      ...rest,
      actorRole: entry.actorUserId ? 'PATIENT' : null,
      ip: meta?.ip,
      sessionIdHash: sessionId && sha256Hex(sessionId).slice(0, 32),
    },
  });
}
