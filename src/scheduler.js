/**
 * The part that keeps working after the chat ends.
 *
 * Every tick it looks for reminder steps whose send date has arrived, renders
 * the template Claude wrote, and sends it. No model call, no API key: the copy
 * was written once, up front, and stored.
 */
import { all, one, q } from './db.js';
import { getInvoice, templateVars, renderTemplate, logEvent } from './invoices.js';
import { today, addDays, daysBetween } from './money.js';
import { send } from './mailer.js';

const TICK_MS = Number(process.env.REMINDER_TICK_MS || 5 * 60 * 1000);

export function baseUrl() {
  // RENDER_EXTERNAL_URL is injected by Render, so a fresh deploy has correct
  // links before anyone sets anything.
  return (process.env.BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
}

/** Date a step should go out: due date shifted by its offset. */
export function stepSendDate(invoice, step) {
  return addDays(invoice.due_date, Number(step.offset_days));
}

/**
 * Send every reminder that is due.
 * @param {object} opts
 * @param {number} [opts.accountId] limit to one account
 * @param {number} [opts.stepId] force one specific step, ignoring its date
 */
export async function runDueReminders({ accountId = null, stepId = null } = {}) {
  const params = [];
  let where = `i.status = 'sent' and i.reminders_on = true and rs.status = 'pending'`;
  if (accountId) {
    params.push(accountId);
    where += ` and i.account_id = $${params.length}`;
  }
  if (stepId) {
    params.push(stepId);
    where += ` and rs.id = $${params.length}`;
  }

  const rows = await all(
    `select rs.id as step_id, rs.offset_days, rs.subject, rs.body, i.id as invoice_id, i.account_id
       from reminder_steps rs join invoices i on i.id = rs.invoice_id
      where ${where}
      order by rs.offset_days, rs.id`,
    params
  );

  const results = [];
  for (const row of rows) {
    const invoice = await getInvoice(row.account_id, row.invoice_id);
    if (!invoice) continue;
    const due = stepSendDate(invoice, row);
    const isDue = stepId ? true : daysBetween(today(), due) >= 0;
    if (!isDue) continue;

    const account = await one('select * from accounts where id = $1', [row.account_id]);
    const vars = templateVars(invoice, account, baseUrl());
    const subject = renderTemplate(row.subject, vars);
    const body = renderTemplate(row.body, vars);

    const outcome = await send({
      accountId: row.account_id,
      invoiceId: invoice.id,
      stepId: row.step_id,
      kind: 'reminder',
      to: invoice.client_email,
      subject,
      body,
      fromName: account.from_name || account.company_name,
      replyTo: account.reply_to || account.email
    });

    await q(`update reminder_steps set status = 'sent', sent_at = now() where id = $1`, [row.step_id]);
    await logEvent(
      invoice.id,
      'reminder_sent',
      `Follow-up ${row.offset_days >= 0 ? `+${row.offset_days}` : row.offset_days}d sent to ${invoice.client_email || 'no address'}: "${subject}" (${outcome.delivery})`,
      'scheduler'
    );
    results.push({ invoice: invoice.number, step_id: row.step_id, subject, delivery: outcome.delivery });
  }
  return results;
}

/** Send the invoice itself, then arm the follow-up plan. */
export async function issueInvoice(accountId, invoiceId, actor = 'app') {
  const invoice = await getInvoice(accountId, invoiceId);
  if (!invoice) throw new Error('Invoice not found');
  const account = await one('select * from accounts where id = $1', [accountId]);
  const vars = templateVars(invoice, account, baseUrl());

  const subject = `Invoice ${invoice.number} from ${account.company_name} - ${vars.amount_due}`;
  const body = [
    `Hi ${vars.client_name},`,
    '',
    `Invoice ${invoice.number} for ${vars.amount_due} is attached below, due ${vars.due_date}.`,
    '',
    ...invoice.items.map((i) => `  ${i.description} - ${i.qty} x ${i.unit_price}`),
    '',
    `View and pay: ${vars.pay_link}`,
    '',
    invoice.notes ? `${invoice.notes}\n` : '',
    'Thanks,',
    vars.sender_name
  ]
    .filter((l) => l !== null)
    .join('\n');

  const outcome = await send({
    accountId,
    invoiceId: invoice.id,
    kind: 'invoice',
    to: invoice.client_email,
    subject,
    body,
    fromName: account.from_name || account.company_name,
    replyTo: account.reply_to || account.email
  });

  await q(`update invoices set status = 'sent', sent_at = coalesce(sent_at, now()), updated_at = now() where id = $1`, [invoice.id]);
  const pending = invoice.steps.filter((s) => s.status === 'pending').length;
  await logEvent(
    invoice.id,
    'sent',
    `Invoice sent to ${invoice.client_email || 'no address'} (${outcome.delivery}); ${pending} follow-up${pending === 1 ? '' : 's'} armed`,
    actor
  );

  // A step whose date has already passed goes out on this tick.
  const fired = await runDueReminders({ accountId });
  return { invoice: await getInvoice(accountId, invoice.id), delivery: outcome.delivery, reminders_fired: fired.length };
}

let timer = null;

export function startScheduler() {
  if (timer) return;
  const tick = async () => {
    try {
      const sent = await runDueReminders();
      if (sent.length) console.log(`[scheduler] sent ${sent.length} follow-up(s)`);
    } catch (err) {
      console.error('[scheduler] tick failed:', err.message);
    }
  };
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
  setTimeout(tick, 2000).unref?.();
  console.log(`[scheduler] running every ${Math.round(TICK_MS / 1000)}s`);
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}
