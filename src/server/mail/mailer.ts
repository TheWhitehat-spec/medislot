import 'server-only';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { env, isLocalhostOrigin, outboxEnabled } from '../env';
import { MAIL_LIMITS, overLimit } from '../security/rateLimit';
import { sha256Hex } from '../crypto/tokens';
import { logger } from '../log';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** The same in HTML. Every value put into it must already be escaped. */
  html?: string;
}

const OUTBOX_DIR = path.join(process.cwd(), 'var', 'outbox');

/**
 * Counts one email of this kind to `to`; false once today's are used up. Ask before making a new link or
 * password: otherwise someone past the limit could keep cancelling the one the patient already received.
 */
export async function reserveMail(to: string, kind: keyof typeof MAIL_LIMITS): Promise<boolean> {
  const limited = await overLimit(`mail:${kind}:${sha256Hex(to)}`, MAIL_LIMITS[kind]);
  if (limited) logger.info({ kind }, 'mail not sent: daily limit for this address');
  return !limited;
}

let smtp: Transporter | null = null;
function smtpTransport(): Transporter {
  if (!smtp) {
    const url = env().SMTP_URL!; // checked when the server starts
    // These emails carry sign-in details: insist on TLS unless the server is on this machine (Mailpit).
    const local = isLocalhostOrigin(url.replace(/^smtps?:/, 'http:'));
    smtp = nodemailer.createTransport({ url, requireTLS: !local, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });
  }
  return smtp;
}

/** Sends the email, or saves it in the outbox. Returns whether that worked. */
export async function deliverMail(mail: Mail): Promise<boolean> {
  const transport = env().MAIL_TRANSPORT;
  if (transport === 'outbox') {
    if (!outboxEnabled()) return false;
    await mkdir(OUTBOX_DIR, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}_${randomUUID()}.eml`;
    const eml = `To: ${mail.to}\r\nSubject: ${mail.subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${mail.text}\r\n`;
    await writeFile(path.join(OUTBOX_DIR, name), eml, { mode: 0o600 });
    return true;
  }
  if (transport === 'smtp') {
    try {
      await smtpTransport().sendMail({ from: env().MAIL_FROM, to: { name: '', address: mail.to }, subject: mail.subject, text: mail.text, html: mail.html });
      return true;
    } catch (e) {
      // Only the kind of failure: the full error can repeat the patient's address.
      logger.error({ smtp: (e as { code?: string }).code ?? 'unknown' }, 'smtp delivery failed');
      return false;
    }
  }
  return false;
}
