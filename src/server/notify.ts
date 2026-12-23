import 'server-only';
import { db, type DbOrTx } from './db';

/** In-app notification. Titles/bodies must never contain clinical detail. */
export async function notify(
  userId: string,
  input: { type: string; title: string; body: string },
  client: DbOrTx = db,
): Promise<void> {
  await client.notification.create({ data: { userId, type: input.type, title: input.title, body: input.body } });
}
