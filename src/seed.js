/**
 * Demo data, so a reviewer landing on the dashboard sees a real business with
 * money outstanding rather than an empty table.
 *
 * Only runs when there are no accounts yet. SEED_RESET=1 wipes and rebuilds.
 */
import { q, one } from './db.js';
import { createAccount } from './auth.js';
import { createInvoice, setReminderPlan } from './invoices.js';
import { today, addDays } from './money.js';
import { runDueReminders } from './scheduler.js';
import { migrate } from './db.js';

const EMAIL = process.env.SEED_EMAIL || 'founder@inkandcode.studio';
const PASSWORD = process.env.SEED_PASSWORD || 'chaseless-demo';

export async function ensureSeed() {
  if (process.env.SEED_RESET === '1') {
    await q('truncate table sessions, outbox, events, reminder_steps, line_items, invoices, clients, accounts restart identity cascade');
    console.log('[seed] wiped existing data');
  }
  const existing = await one('select count(*) as n from accounts');
  if (Number(existing.n) > 0) return null;

  const account = await createAccount({
    company_name: 'Ink & Code Studio',
    email: EMAIL,
    password: PASSWORD,
    from_name: 'Priya at Ink & Code',
    currency: 'USD'
  });
  console.log(`[seed] created account ${EMAIL}`);

  const acct = account.id;

  /* 1. Paid, so "collected" is not zero. */
  const paid = await createInvoice(
    acct,
    {
      client: { name: 'Dani Okafor', email: 'dani@bellweathercoffee.com', company: 'Bellweather Coffee' },
      line_items: [
        { description: 'Packaging design, three SKUs', qty: 1, unit_price: 3200 },
        { description: 'Print-ready artwork and proofing', qty: 1, unit_price: 450 }
      ],
      issue_date: addDays(today(), -52),
      due_date: addDays(today(), -38),
      notes: 'Covers the autumn range. Source files delivered 14 October.',
      terms: 'Net 14. Bank transfer preferred.'
    },
    'claude'
  );
  await q(
    `update invoices set status='paid', sent_at=now() - interval '52 days', paid_at=now() - interval '40 days',
            paid_amount=3650, payment_method='bank transfer' where id=$1`,
    [paid.id]
  );
  await q(`update reminder_steps set status='cancelled' where invoice_id=$1`, [paid.id]);
  await q('delete from events where invoice_id = $1', [paid.id]);
  await q(`insert into events (invoice_id, actor, kind, detail, created_at) values
            ($1,'claude','created','Drafted by Claude from the signed scope of work', now() - interval '52 days'),
            ($1,'app','sent','Invoice sent to dani@bellweathercoffee.com; 4 follow-ups armed', now() - interval '52 days'),
            ($1,'client','paid','Paid in full by bank transfer, 12 days early', now() - interval '40 days')`, [paid.id]);

  /* 2. Badly overdue, with the chase sequence already running. */
  const late = await createInvoice(
    acct,
    {
      client: { name: 'Marcus Lee', email: 'ap@northwindlogistics.com', company: 'Northwind Logistics' },
      line_items: [
        { description: 'October retainer: design and front-end', qty: 1, unit_price: 4800 },
        { description: 'Additional landing page, out of scope', qty: 2, unit_price: 600 }
      ],
      issue_date: addDays(today(), -51),
      due_date: addDays(today(), -37),
      notes: 'October retainer plus the two extra landing pages requested on the 18th.',
      terms: 'Net 14. Late payments accrue 1.5% per month.',
      purchase_order: 'NW-4471',
      reminder_plan: [
        {
          offset_days: -3,
          subject: 'Invoice {{invoice_number}} due {{due_date}}',
          body:
            'Hi {{client_name}},\n\nQuick heads up that invoice {{invoice_number}} for {{amount_due}} is due on {{due_date}}. PO NW-4471 is on it so it should sail through AP.\n\n{{invoice_link}}\n\nThanks,\n{{sender_name}}'
        },
        {
          offset_days: 2,
          subject: 'Invoice {{invoice_number}} is now due',
          body:
            'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} was due on {{due_date}}. If it is already in the payment run, ignore me.\n\n{{invoice_link}}\n\nThanks,\n{{sender_name}}'
        },
        {
          offset_days: 14,
          subject: 'Invoice {{invoice_number}} - {{days_overdue}} days overdue',
          body:
            'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} is {{days_overdue}} days overdue. Could you confirm the payment date, or put me in touch with whoever runs AP this month?\n\n{{invoice_link}}\n\nThanks,\n{{sender_name}}'
        },
        {
          offset_days: 30,
          subject: 'Overdue: {{invoice_number}} ({{amount_due}})',
          body:
            'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} is now {{days_overdue}} days past the due date of {{due_date}}, and the October work has been live for six weeks.\n\nPlease arrange payment this week, or reply with a date. After that I will pause new work until the account is clear.\n\n{{invoice_link}}\n\nThanks,\n{{sender_name}}'
        },
        {
          offset_days: 45,
          subject: 'Final notice before escalation: {{invoice_number}}',
          body:
            'Hi {{client_name}},\n\n{{invoice_number}} for {{amount_due}} is {{days_overdue}} days overdue. Unless payment or a dated commitment reaches me within five working days, I will hand the account to a collections partner, as the terms allow.\n\nI would rather not. One reply fixes it.\n\n{{invoice_link}}\n\n{{sender_name}}'
        }
      ]
    },
    'claude'
  );
  await q(`update invoices set status='sent', sent_at=now() - interval '51 days', viewed_at=now() - interval '50 days' where id=$1`, [late.id]);
  await q('delete from events where invoice_id = $1', [late.id]);
  await q(`insert into events (invoice_id, actor, kind, detail, created_at) values
            ($1,'claude','created','Drafted by Claude from the October work log, with a five-step chase sequence', now() - interval '51 days'),
            ($1,'app','sent','Invoice sent to ap@northwindlogistics.com; 5 follow-ups armed', now() - interval '51 days'),
            ($1,'client','viewed','Client opened the invoice page', now() - interval '50 days')`, [late.id]);

  /* 3. Sent and healthy, follow-ups queued but nothing due. */
  const open = await createInvoice(
    acct,
    {
      client: { name: 'Ava Brennan', email: 'finance@harbourstudios.co', company: 'Harbour Studios' },
      line_items: [
        { description: 'Design system audit', qty: 1, unit_price: 2400 },
        { description: 'Component library rebuild, day rate', qty: 6, unit_price: 850 }
      ],
      issue_date: addDays(today(), -8),
      due_date: addDays(today(), 6),
      notes: 'Audit document and Figma library handed over on the 2nd.',
      terms: 'Net 14.'
    },
    'claude'
  );
  await q(`update invoices set status='sent', sent_at=now() - interval '8 days' where id=$1`, [open.id]);
  await q('delete from events where invoice_id = $1', [open.id]);
  await q(`insert into events (invoice_id, actor, kind, detail, created_at) values
            ($1,'claude','created','Drafted by Claude from the handover notes', now() - interval '8 days'),
            ($1,'app','edited','Edited by a person: day rate 800 -> 850', now() - interval '8 days'),
            ($1,'app','sent','Invoice sent to finance@harbourstudios.co; 4 follow-ups armed', now() - interval '8 days')`, [open.id]);

  /* 4. A draft waiting for a human, which is where the demo starts. */
  const draft = await createInvoice(
    acct,
    {
      client: { name: 'Tom Vasquez', email: 'tom@meridianhealth.io', company: 'Meridian Health' },
      line_items: [{ description: 'Discovery sprint, two weeks', qty: 1, unit_price: 7500 }],
      due_in_days: 30,
      notes: 'Scope agreed on the call of the 3rd: research, two concepts, a clickable prototype.',
      terms: 'Net 30. 50% on acceptance if preferred.'
    },
    'claude'
  );
  await q(`update invoices set created_at=now() - interval '2 days', updated_at=now() - interval '2 days' where id=$1`, [draft.id]);
  await q(`update events set created_at = now() - interval '2 days', detail = 'Drafted by Claude from the call notes of the 3rd, with a 4-step follow-up plan' where invoice_id=$1`, [draft.id]);

  // Run the real engine so the overdue invoice has genuine sent reminders and
  // outbox entries, rather than hand-faked rows.
  const fired = await runDueReminders({ accountId: acct });

  // Those just fired with today's timestamp. Backdate them to the dates they
  // would actually have gone out, so the history reads correctly.
  await q(
    `update reminder_steps set sent_at = (select i.due_date from invoices i where i.id = reminder_steps.invoice_id)
            + (reminder_steps.offset_days || ' days')::interval
      where status = 'sent' and invoice_id = $1`,
    [late.id]
  );
  await q(
    `update outbox set created_at = rs.sent_at
       from reminder_steps rs
      where rs.id = outbox.step_id and outbox.invoice_id = $1 and rs.sent_at is not null`,
    [late.id]
  );
  await q(`delete from events where invoice_id = $1 and kind = 'reminder_sent'`, [late.id]);
  await q(
    `insert into events (invoice_id, actor, kind, detail, created_at)
     select rs.invoice_id, 'scheduler', 'reminder_sent',
            'Follow-up ' || (case when rs.offset_days >= 0 then '+' else '' end) || rs.offset_days || 'd sent to ap@northwindlogistics.com: "' || rs.subject || '"',
            rs.sent_at
       from reminder_steps rs
      where rs.invoice_id = $1 and rs.status = 'sent'`,
    [late.id]
  );
  console.log(`[seed] demo data ready; scheduler sent ${fired.length} historic follow-up(s)`);

  return account;
}

if (process.argv[1] && process.argv[1].endsWith('seed.js')) {
  await migrate();
  await ensureSeed();
  process.exit(0);
}
