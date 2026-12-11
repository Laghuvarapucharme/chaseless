/**
 * Delivery. Every reminder is written to the outbox table so it is visible in
 * the app whether or not real email is configured.
 *
 * Set SMTP_URL (e.g. smtps://user:pass@smtp.example.com:465) and reminders go
 * out for real. Leave it unset and Chaseless runs in demo mode: the outbox
 * shows exactly what would have been sent, which is what you want when the
 * recipients are made-up companies.
 */
import { q } from './db.js';

let transport = null;
let transportTried = false;

async function getTransport() {
  if (transportTried) return transport;
  transportTried = true;
  if (!process.env.SMTP_URL) return null;
  try {
    const { default: nodemailer } = await import('nodemailer');
    transport = nodemailer.createTransport(process.env.SMTP_URL);
  } catch (err) {
    console.warn('[mailer] SMTP transport unavailable:', err.message);
    transport = null;
  }
  return transport;
}

export function deliveryMode() {
  return process.env.SMTP_URL ? 'email' : 'demo';
}

export async function send({ accountId, invoiceId = null, stepId = null, kind = 'reminder', to, subject, body, fromName, replyTo }) {
  const tx = await getTransport();
  let delivery = 'logged';
  let note = 'Demo mode: written to the outbox, not emailed. Set SMTP_URL to send for real.';

  if (tx && to) {
    try {
      const info = await tx.sendMail({
        from: `${fromName || 'Chaseless'} <${process.env.SMTP_FROM || replyTo || 'invoices@localhost'}>`,
        replyTo: replyTo || undefined,
        to,
        subject,
        text: body
      });
      delivery = 'sent';
      note = `SMTP accepted: ${info.messageId || 'ok'}`;
    } catch (err) {
      delivery = 'failed';
      note = `SMTP error: ${err.message}`;
    }
  } else if (!to) {
    delivery = 'failed';
    note = 'No client email address on this invoice.';
  }

  const { rows } = await q(
    `insert into outbox (account_id, invoice_id, step_id, kind, to_email, subject, body, delivery, note)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [accountId, invoiceId, stepId, kind, to || 'unknown', subject, body, delivery, note]
  );
  return { id: rows[0].id, delivery, note };
}
