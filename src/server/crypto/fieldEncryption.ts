import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../env';

// AES-256-GCM for the medical reason a patient types. The table, column and row are part of the seal, so
// an encrypted value copied to another row does not open there.
const VERSION = 'v1';
const key = () => Buffer.from(env().FIELD_ENC_KEY_V1, 'base64');

interface FieldContext {
  table: string;
  column: string;
  rowId: string;
}

const seal = (ctx: FieldContext) => Buffer.from(`${ctx.table}|${ctx.column}|${ctx.rowId}|${VERSION}`, 'utf8');

export function encryptField(plaintext: string, ctx: FieldContext): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), nonce);
  cipher.setAAD(seal(ctx));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, nonce.toString('base64url'), ct.toString('base64url'), tag.toString('base64url')].join('.');
}

export function decryptField(payload: string, ctx: FieldContext): string {
  const [version, n, c, t] = payload.split('.');
  if (version !== VERSION || !n || c === undefined || !t) throw new Error('Malformed encrypted field');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(n, 'base64url'));
  decipher.setAAD(seal(ctx));
  decipher.setAuthTag(Buffer.from(t, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(c, 'base64url')), decipher.final()]).toString('utf8');
}
