import 'server-only';
import type { AlertSeverity } from '@/generated/prisma/enums';
import { db, type DbOrTx } from '../db';

export async function raiseAlert(
  input: {
    type: string;
    severity: AlertSeverity;
    actorUserId?: string | null;
    subjectUserId?: string | null;
    details?: Record<string, string | number | boolean | null>;
  },
  client: DbOrTx = db,
): Promise<void> {
  await client.alert.create({
    data: {
      type: input.type,
      severity: input.severity,
      actorUserId: input.actorUserId ?? null,
      subjectUserId: input.subjectUserId ?? null,
      details: input.details ?? {},
    },
  });
}
