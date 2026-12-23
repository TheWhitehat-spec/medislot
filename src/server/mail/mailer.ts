import 'server-only';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { env, isLocalhostOrigin, outboxEnabled } from '../env';
import { hit, LIMITS } from '../security/rateLimit';
import { sha256Hex } from '../crypto/tokens';
import { logger } from '../log';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Optional rich version; every interpolated value must already be HTML-escaped. */
  html?: string;
  /** Category used for the per-address cap (L5). */
  kind: 'ACCOUNT_EXISTS' | 'LOGIN_DETAILS' | 'EMAIL_VERIFY' | 'PASSWORD_RESET' | 'STAFF_SETUP' | 'MFA_REENROLL' | 'NOTICE';
}

const OUTBOX_DIR = process.env.OUTBOX_DIR
  ? path.resolve(process.env.OUTBOX_DIR)
  : path.join(process.cwd(), 'var', 'outbox');

type CappedKind = keyof typeof LIMITS.emailPerAddress;
const isCapped = (k: Mail['kind']): k is CappedKind => k in LIMITS.emailPerAddress;

/**
 * Reserve one send of a capped kind to `to` (L5, CP1-M2). Buckets are PER KIND, so e.g. spam
 * registrations cannot block a victim's password reset. Callers that mint tokens must reserve
 * FIRST and only issue/rotate the token if this returns true — otherwise an attacker past the cap
 * could keep invalidating the victim's already-delivered link.
 */
export async function reserveMail(to: string, kind: Mail['kind']): Promise<boolean> {
  if (!isCapped(kind)) return true;
  const { limit, windowSec } = LIMITS.emailPerAddress[kind];
  const r = await hit(`mail:${kind}:${sha256Hex(to.toLowerCase())}`, limit, windowSec);
  if (!r.allowed) logger.info({ kind }, 'mail suppressed by per-address cap');
  return r.allowed;
}

/** Reserve (if capped) and deliver. For token-bearing mail use reserveMail() + deliverMail(). */
export async function sendMail(mail: Mail): Promise<boolean> {
  if (!(await reserveMail(mail.to, mail.kind))) return false;
  return deliverMail(mail);
}

let smtp: Transporter | null = null;
function smtpTransport(): Transporter {
  if (!smtp) {
    const url = env().SMTP_URL;
    if (!url) throw new Error('SMTP_URL is not set');
    // These emails carry sign-in details: insist on TLS unless the server is on this machine (Mailpit).
    const local = isLocalhostOrigin(url.replace(/^smtps?:/, 'http:'));
    smtp = nodemailer.createTransport({ url, requireTLS: !local, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
  }
  return smtp;
}

/** Hand an already-reserved mail to the transport. */
export async function deliverMail(mail: Mail): Promise<boolean> {
  const transport = env().MAIL_TRANSPORT;
  if (transport === 'outbox') {
    if (!outboxEnabled()) {
      logger.warn('outbox transport configured but dev gate closed; mail dropped');
      return false;
    }
    await mkdir(OUTBOX_DIR, { recursive: true });
    const id = `${new Date().toISOString().replace(/[:.]/g, '-')}_${randomUUID()}`;
    const record = { id, at: new Date().toISOString(), ...mail };
    await writeFile(path.join(OUTBOX_DIR, `${id}.json`), JSON.stringify(record, null, 2), { mode: 0o600 });
    const eml = `To: ${mail.to}\r\nSubject: ${mail.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${mail.text}\r\n`;
    await writeFile(path.join(OUTBOX_DIR, `${id}.eml`), eml, { mode: 0o600 });
    return true;
  }
  if (transport === 'smtp') {
    try {
      await smtpTransport().sendMail({ from: env().MAIL_FROM, to: { name: '', address: mail.to }, subject: mail.subject, text: mail.text, html: mail.html });
      return true;
    } catch (e) {
      // Log the failure class only: SMTP errors can echo the recipient address.
      logger.error({ kind: mail.kind, smtp: (e as { code?: string }).code ?? 'unknown' }, 'smtp delivery failed');
      return false;
    }
  }
  return false;
}
