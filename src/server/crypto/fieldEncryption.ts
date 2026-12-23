import 'server-only';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../env';

// AES-256-GCM field encryption (DESIGN §3.5, L2): random 96-bit nonce per encryption and
// AAD = table|column|rowId|keyVersion so ciphertext cannot be moved between rows/columns.
const CURRENT_VERSION = 'v1';

function keyFor(version: string): Buffer {
  if (version !== 'v1') throw new Error('Unknown field-encryption key version');
  const key = Buffer.from(env().FIELD_ENC_KEY_V1, 'base64');
  if (key.length !== 32) throw new Error('FIELD_ENC_KEY_V1 must decode to 32 bytes');
  return key;
}

export interface FieldContext {
  table: string;
  column: string;
  rowId: string;
}

const aad = (ctx: FieldContext, version: string) =>
  Buffer.from(`${ctx.table}|${ctx.column}|${ctx.rowId}|${version}`, 'utf8');

export function encryptField(plaintext: string, ctx: FieldContext): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(CURRENT_VERSION), nonce);
  cipher.setAAD(aad(ctx, CURRENT_VERSION));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [CURRENT_VERSION, nonce.toString('base64url'), ct.toString('base64url'), tag.toString('base64url')].join('.');
}

export function decryptField(payload: string, ctx: FieldContext): string {
  const [version, n, c, t] = payload.split('.');
  if (!version || !n || c === undefined || !t) throw new Error('Malformed encrypted field');
  const decipher = createDecipheriv('aes-256-gcm', keyFor(version), Buffer.from(n, 'base64url'));
  decipher.setAAD(aad(ctx, version));
  decipher.setAuthTag(Buffer.from(t, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(c, 'base64url')), decipher.final()]).toString('utf8');
}
