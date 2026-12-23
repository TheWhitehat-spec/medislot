// Checks the SMTP settings in .env by sending one short email: npm run mail:test -- you@example.com
// Never prints SMTP_URL, because it contains the mail password.
import nodemailer from 'nodemailer';

const fail = (message) => {
  console.error(`Not sent: ${message}`);
  process.exit(1);
};

const { MAIL_TRANSPORT, SMTP_URL, MAIL_FROM } = process.env;
const to = process.argv[2];

if (!to || !to.includes('@')) fail('say who to send to, e.g. npm run mail:test -- you@example.com');
if (MAIL_TRANSPORT !== 'smtp') fail('set MAIL_TRANSPORT=smtp in .env first.');
if (!SMTP_URL || !MAIL_FROM) fail('SMTP_URL and MAIL_FROM must both be set in .env.');

let host;
try {
  host = new URL(SMTP_URL).hostname;
} catch {
  fail('SMTP_URL is not a valid address. In the user name, write @ as %40.');
}

const HINTS = {
  EAUTH: 'the mail server refused the user name or password. Gmail needs an App Password, not your normal one.',
  EDNS: `could not find the mail server "${host}". Check the spelling and your internet connection.`,
  ECONNECTION: `could not connect to "${host}". Check the port, or whether a firewall blocks it.`,
  ESOCKET: `could not connect to "${host}". Use smtps:// with port 465 or smtp:// with port 587, and check that no firewall blocks it.`,
  ETIMEDOUT: `"${host}" did not answer. A firewall or network may block mail ports.`,
  EENVELOPE: 'the mail server refused the sender or recipient address.',
};

// Same TLS rule as src/server/mail/mailer.ts: encrypted unless the server is on this computer.
const local = ['localhost', '127.0.0.1', '[::1]'].includes(host);
const smtp = nodemailer.createTransport({ url: SMTP_URL, requireTLS: !local, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000 });

try {
  await smtp.sendMail({
    from: MAIL_FROM,
    to: { name: '', address: to },
    subject: 'MediSlot email test',
    text: 'Your MediSlot email settings work. Medimo can now send sign-in details to patients.',
  });
  console.log(`Sent. Check the inbox (and spam folder) of ${to}.`);
} catch (e) {
  fail(HINTS[e.code] ?? `the mail server reported ${e.code ?? 'an unknown error'}.`);
}
