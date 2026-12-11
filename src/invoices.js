/**
 * Invoice domain logic. Shared by the web app and the MCP server, so a thing
 * Claude does and a thing a human does in the UI go through identical code.
 *
 * Nothing in this file calls out to an AI model. Reminder copy arrives as
 * plain text templates (from Claude, or from the built-in default plan) and is
 * rendered by string substitution.
 */
import crypto from 'node:crypto';
import { q, all, one } from './db.js';
import { num, invoiceTotal, today, addDays, daysBetween, formatMoney, prettyDate, isValidIsoDate } from './money.js';

export const STATUSES = ['draft', 'sent', 'paid', 'void'];

const INVOICE_COLS = `
  i.id, i.account_id, i.client_id, i.number, i.public_id, i.currency,
  i.issue_date::text as issue_date, i.due_date::text as due_date,
  i.status, i.notes, i.terms, i.purchase_order, i.created_via, i.reminders_on,
  i.sent_at, i.paid_at, i.paid_amount, i.payment_method, i.viewed_at,
  i.created_at, i.updated_at
`;

/* ------------------------------------------------------------------ reads */

export async function getClient(accountId, id) {
  return one('select * from clients where id = $1 and account_id = $2', [id, accountId]);
}

export async function findOrCreateClient(accountId, { name, email, company }) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Client name is required');
  let row = null;
  if (email) {
    row = await one('select * from clients where account_id = $1 and lower(email) = lower($2)', [accountId, email]);
  }
  if (!row) {
    row = await one('select * from clients where account_id = $1 and lower(name) = lower($2)', [accountId, clean]);
  }
  if (row) {
    // Fill in blanks we learn later without overwriting what is already there.
    const patch = {};
    if (email && !row.email) patch.email = email;
    if (company && !row.company) patch.company = company;
    if (Object.keys(patch).length) {
      row = await one(
        'update clients set email = coalesce($1, email), company = coalesce($2, company) where id = $3 returning *',
        [patch.email ?? null, patch.company ?? null, row.id]
      );
    }
    return row;
  }
  return one('insert into clients (account_id, name, email, company) values ($1,$2,$3,$4) returning *', [
    accountId,
    clean,
    email || null,
    company || null
  ]);
}

/** Full invoice with client, line items, reminder steps and timeline. */
export async function getInvoice(accountId, idOrNumber) {
  const byNumber = typeof idOrNumber === 'string' && !/^\d+$/.test(idOrNumber);
  const inv = await one(
    `select ${INVOICE_COLS}, c.name as client_name, c.email as client_email, c.company as client_company
       from invoices i join clients c on c.id = i.client_id
      where i.account_id = $1 and ${byNumber ? 'lower(i.number) = lower($2)' : 'i.id = $2'}`,
    [accountId, byNumber ? String(idOrNumber) : Number(idOrNumber)]
  );
  if (!inv) return null;
  return decorate(inv, {
    items: await all('select * from line_items where invoice_id = $1 order by position, id', [inv.id]),
    steps: await all('select * from reminder_steps where invoice_id = $1 order by offset_days, position, id', [inv.id]),
    events: await all('select * from events where invoice_id = $1 order by created_at desc, id desc limit 40', [inv.id])
  });
}

export async function getInvoiceByPublicId(publicId) {
  const inv = await one(
    `select ${INVOICE_COLS}, c.name as client_name, c.email as client_email, c.company as client_company,
            a.company_name, a.from_name, a.reply_to, a.pay_link
       from invoices i
       join clients c on c.id = i.client_id
       join accounts a on a.id = i.account_id
      where i.public_id = $1`,
    [publicId]
  );
  if (!inv) return null;
  return decorate(inv, {
    items: await all('select * from line_items where invoice_id = $1 order by position, id', [inv.id]),
    steps: [],
    events: []
  });
}

function decorate(inv, { items, steps, events }) {
  const total = invoiceTotal(items);
  const paid = num(inv.paid_amount);
  const overdueDays = inv.status === 'sent' ? daysBetween(today(), inv.due_date) : 0;
  return {
    ...inv,
    items: items.map((i) => ({ ...i, qty: num(i.qty), unit_price: num(i.unit_price), amount: num(i.qty) * num(i.unit_price) })),
    steps,
    events,
    total,
    paid_amount: paid,
    balance: Math.round((total - (inv.status === 'paid' ? paid : 0)) * 100) / 100,
    is_overdue: inv.status === 'sent' && overdueDays > 0,
    days_overdue: Math.max(0, overdueDays),
    days_until_due: Math.max(0, -overdueDays),
    total_formatted: formatMoney(total, inv.currency)
  };
}

export async function listInvoices(accountId, { status, client, overdue_only, limit = 50 } = {}) {
  const params = [accountId];
  let where = 'i.account_id = $1';
  if (status && STATUSES.includes(status)) {
    params.push(status);
    where += ` and i.status = $${params.length}`;
  }
  if (client) {
    params.push(`%${client}%`);
    where += ` and (c.name ilike $${params.length} or c.company ilike $${params.length})`;
  }
  if (overdue_only) where += ` and i.status = 'sent' and i.due_date < current_date`;
  params.push(Math.min(Number(limit) || 50, 200));

  const rows = await all(
    `select ${INVOICE_COLS}, c.name as client_name, c.email as client_email, c.company as client_company,
            (select coalesce(sum(li.qty * li.unit_price),0) from line_items li where li.invoice_id = i.id) as total,
            (select count(*) from reminder_steps rs where rs.invoice_id = i.id and rs.status = 'pending') as reminders_pending
       from invoices i join clients c on c.id = i.client_id
      where ${where}
      order by case i.status when 'sent' then 0 when 'draft' then 1 else 2 end, i.due_date asc, i.id desc
      limit $${params.length}`,
    params
  );
  return rows.map((r) => {
    const overdueDays = r.status === 'sent' ? daysBetween(today(), r.due_date) : 0;
    return {
      ...r,
      total: num(r.total),
      total_formatted: formatMoney(num(r.total), r.currency),
      reminders_pending: Number(r.reminders_pending),
      is_overdue: r.status === 'sent' && overdueDays > 0,
      days_overdue: Math.max(0, overdueDays),
      days_until_due: Math.max(0, -overdueDays)
    };
  });
}

export async function receivablesSummary(accountId) {
  const rows = await listInvoices(accountId, { limit: 200 });
  const bucket = { current: 0, d1_30: 0, d31_60: 0, d60_plus: 0 };
  let outstanding = 0;
  let overdue = 0;
  let draft = 0;
  let paidTotal = 0;
  const byClient = new Map();

  for (const r of rows) {
    if (r.status === 'draft') draft += r.total;
    if (r.status === 'paid') paidTotal += r.total;
    if (r.status !== 'sent') continue;
    outstanding += r.total;
    if (r.is_overdue) {
      overdue += r.total;
      if (r.days_overdue <= 30) bucket.d1_30 += r.total;
      else if (r.days_overdue <= 60) bucket.d31_60 += r.total;
      else bucket.d60_plus += r.total;
    } else {
      bucket.current += r.total;
    }
    const key = r.client_company || r.client_name;
    const prev = byClient.get(key) || { client: key, outstanding: 0, oldest_days_overdue: 0, invoices: 0 };
    prev.outstanding += r.total;
    prev.invoices += 1;
    prev.oldest_days_overdue = Math.max(prev.oldest_days_overdue, r.days_overdue);
    byClient.set(key, prev);
  }

  const round = (n) => Math.round(n * 100) / 100;
  return {
    outstanding: round(outstanding),
    overdue: round(overdue),
    draft: round(draft),
    paid_total: round(paidTotal),
    aging: { current: round(bucket.current), '1_30_days': round(bucket.d1_30), '31_60_days': round(bucket.d31_60), '60_plus_days': round(bucket.d60_plus) },
    top_debtors: [...byClient.values()].sort((a, b) => b.outstanding - a.outstanding).slice(0, 5).map((d) => ({ ...d, outstanding: round(d.outstanding) })),
    invoice_counts: {
      draft: rows.filter((r) => r.status === 'draft').length,
      sent: rows.filter((r) => r.status === 'sent').length,
      overdue: rows.filter((r) => r.is_overdue).length,
      paid: rows.filter((r) => r.status === 'paid').length
    }
  };
}

/* ----------------------------------------------------------------- writes */

async function nextNumber(accountId) {
  const year = new Date().getUTCFullYear();
  const row = await one(
    `select number from invoices where account_id = $1 and number like $2 order by id desc limit 1`,
    [accountId, `INV-${year}-%`]
  );
  const last = row ? Number(String(row.number).split('-').pop()) : 0;
  return `INV-${year}-${String((Number.isFinite(last) ? last : 0) + 1).padStart(4, '0')}`;
}

export const DEFAULT_REMINDER_PLAN = [
  {
    offset_days: -3,
    subject: 'Invoice {{invoice_number}} is due on {{due_date}}',
    body:
      'Hi {{client_name}},\n\nA quick heads up that invoice {{invoice_number}} for {{amount_due}} is due on {{due_date}}.\n\nYou can view it here: {{invoice_link}}\n\nThanks,\n{{sender_name}}'
  },
  {
    offset_days: 1,
    subject: 'Invoice {{invoice_number}} is now due',
    body:
      'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} was due on {{due_date}}. If it is already scheduled, ignore this.\n\nInvoice: {{invoice_link}}\n\nThanks,\n{{sender_name}}'
  },
  {
    offset_days: 7,
    subject: 'Invoice {{invoice_number}} - {{days_overdue}} days overdue',
    body:
      'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} is now {{days_overdue}} days overdue. Could you let me know when it will be paid, or point me to the right person in accounts payable?\n\nInvoice: {{invoice_link}}\n\nThanks,\n{{sender_name}}'
  },
  {
    offset_days: 21,
    subject: 'Overdue: invoice {{invoice_number}} ({{amount_due}})',
    body:
      'Hi {{client_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} is {{days_overdue}} days past the due date of {{due_date}} and is still unpaid.\n\nPlease arrange payment this week, or reply with a date I can hold you to.\n\nInvoice: {{invoice_link}}\n\nThanks,\n{{sender_name}}'
  }
];

function normaliseSteps(steps) {
  return (Array.isArray(steps) ? steps : [])
    .filter((s) => s && s.subject && s.body)
    .map((s, idx) => ({
      position: idx,
      offset_days: Math.round(Number(s.offset_days ?? 0)),
      subject: String(s.subject).slice(0, 300),
      body: String(s.body).slice(0, 8000)
    }))
    .sort((a, b) => a.offset_days - b.offset_days)
    .slice(0, 12);
}

export async function logEvent(invoiceId, kind, detail, actor = 'system') {
  await q('insert into events (invoice_id, actor, kind, detail) values ($1,$2,$3,$4)', [invoiceId, actor, kind, detail || null]);
}

export async function createInvoice(accountId, input, actor = 'app') {
  const account = await one('select * from accounts where id = $1', [accountId]);
  const client = await findOrCreateClient(accountId, input.client || {});

  const items = (Array.isArray(input.line_items) ? input.line_items : [])
    .filter((i) => i && String(i.description || '').trim())
    .map((i, idx) => ({
      position: idx,
      description: String(i.description).slice(0, 500),
      qty: num(i.qty ?? 1) || 1,
      unit_price: Math.round(num(i.unit_price) * 100) / 100
    }));
  if (!items.length) throw new Error('At least one line item with a description is required');

  const issue = isValidIsoDate(input.issue_date) ? input.issue_date : today();
  let due = isValidIsoDate(input.due_date) ? input.due_date : null;
  if (!due) due = addDays(issue, Number.isFinite(Number(input.due_in_days)) ? Number(input.due_in_days) : 14);

  const number = input.number || (await nextNumber(accountId));
  const publicId = crypto.randomBytes(9).toString('base64url');
  const currency = (input.currency || account.currency || 'USD').toUpperCase().slice(0, 4);

  const inv = await one(
    `insert into invoices (account_id, client_id, number, public_id, currency, issue_date, due_date,
                           status, notes, terms, purchase_order, created_via)
     values ($1,$2,$3,$4,$5,$6,$7,'draft',$8,$9,$10,$11) returning id`,
    [accountId, client.id, number, publicId, currency, issue, due, input.notes || null, input.terms || null, input.purchase_order || null, actor]
  );

  for (const it of items) {
    await q('insert into line_items (invoice_id, position, description, qty, unit_price) values ($1,$2,$3,$4,$5)', [
      inv.id,
      it.position,
      it.description,
      it.qty,
      it.unit_price
    ]);
  }

  const steps = normaliseSteps(input.reminder_plan?.length ? input.reminder_plan : DEFAULT_REMINDER_PLAN);
  for (const s of steps) {
    await q('insert into reminder_steps (invoice_id, position, offset_days, subject, body) values ($1,$2,$3,$4,$5)', [
      inv.id,
      s.position,
      s.offset_days,
      s.subject,
      s.body
    ]);
  }

  const customPlan = Boolean(input.reminder_plan?.length);
  await logEvent(
    inv.id,
    'created',
    `Draft created by ${actor === 'claude' ? 'Claude' : 'the app'} with ${items.length} line item${items.length === 1 ? '' : 's'} and a ${steps.length}-step follow-up plan${customPlan ? ' written by Claude' : ' (default copy)'}`,
    actor
  );

  return getInvoice(accountId, inv.id);
}

const EDITABLE = ['currency', 'issue_date', 'due_date', 'notes', 'terms', 'purchase_order', 'number'];

export async function updateInvoice(accountId, idOrNumber, patch = {}, actor = 'app') {
  const inv = await getInvoice(accountId, idOrNumber);
  if (!inv) throw new Error('Invoice not found');
  if (inv.status === 'paid' && patch.status !== 'void') {
    // Allow notes on a paid invoice, nothing that changes what was charged.
    for (const k of ['line_items', 'currency', 'due_date', 'issue_date']) delete patch[k];
  }

  const changed = [];
  for (const key of EDITABLE) {
    if (patch[key] === undefined || patch[key] === null) continue;
    if (['issue_date', 'due_date'].includes(key) && !isValidIsoDate(patch[key])) continue;
    if (String(inv[key] ?? '') === String(patch[key])) continue;
    await q(`update invoices set ${key} = $1, updated_at = now() where id = $2`, [patch[key], inv.id]);
    changed.push(`${key.replace(/_/g, ' ')} -> ${patch[key]}`);
  }

  if (patch.client && (patch.client.name || patch.client.email)) {
    const client = await findOrCreateClient(accountId, { ...patch.client, name: patch.client.name || inv.client_name });
    if (client.id !== inv.client_id) {
      await q('update invoices set client_id = $1, updated_at = now() where id = $2', [client.id, inv.id]);
      changed.push(`client -> ${client.name}`);
    }
  }

  if (Array.isArray(patch.line_items) && patch.line_items.length) {
    const items = patch.line_items
      .filter((i) => i && String(i.description || '').trim())
      .map((i, idx) => ({
        position: idx,
        description: String(i.description).slice(0, 500),
        qty: num(i.qty ?? 1) || 1,
        unit_price: Math.round(num(i.unit_price) * 100) / 100
      }));
    if (items.length) {
      await q('delete from line_items where invoice_id = $1', [inv.id]);
      for (const it of items) {
        await q('insert into line_items (invoice_id, position, description, qty, unit_price) values ($1,$2,$3,$4,$5)', [
          inv.id,
          it.position,
          it.description,
          it.qty,
          it.unit_price
        ]);
      }
      changed.push(`line items replaced (${items.length})`);
    }
  }

  if (patch.reminders_on !== undefined) {
    await q('update invoices set reminders_on = $1, updated_at = now() where id = $2', [Boolean(patch.reminders_on), inv.id]);
    changed.push(`follow-ups ${patch.reminders_on ? 'on' : 'paused'}`);
  }

  if (patch.status && STATUSES.includes(patch.status) && patch.status !== inv.status) {
    await setStatus(accountId, inv.id, patch.status, actor);
    changed.push(`status -> ${patch.status}`);
  }

  if (changed.length) await logEvent(inv.id, 'edited', `Edited by ${actor === 'claude' ? 'Claude' : 'a person'}: ${changed.join('; ')}`, actor);
  return { invoice: await getInvoice(accountId, inv.id), changed };
}

export async function setStatus(accountId, id, status, actor = 'app') {
  if (!STATUSES.includes(status)) throw new Error(`Unknown status: ${status}`);
  const inv = await getInvoice(accountId, id);
  if (!inv) throw new Error('Invoice not found');

  if (status === 'sent') {
    await q(`update invoices set status = 'sent', sent_at = coalesce(sent_at, now()), updated_at = now() where id = $1`, [inv.id]);
    await logEvent(inv.id, 'sent', `Invoice issued to ${inv.client_email || inv.client_name}; follow-up plan armed`, actor);
  } else if (status === 'paid') {
    await q(`update invoices set status = 'paid', paid_at = coalesce(paid_at, now()), paid_amount = coalesce(paid_amount, $2), updated_at = now() where id = $1`, [inv.id, inv.total]);
    await q(`update reminder_steps set status = 'cancelled' where invoice_id = $1 and status = 'pending'`, [inv.id]);
    await logEvent(inv.id, 'paid', 'Marked paid; pending follow-ups cancelled', actor);
  } else if (status === 'void') {
    await q(`update invoices set status = 'void', updated_at = now() where id = $1`, [inv.id]);
    await q(`update reminder_steps set status = 'cancelled' where invoice_id = $1 and status = 'pending'`, [inv.id]);
    await logEvent(inv.id, 'void', 'Voided; pending follow-ups cancelled', actor);
  } else {
    await q(`update invoices set status = 'draft', updated_at = now() where id = $1`, [inv.id]);
    await logEvent(inv.id, 'reopened', 'Moved back to draft', actor);
  }
  return getInvoice(accountId, inv.id);
}

export async function setReminderPlan(accountId, idOrNumber, steps, actor = 'app') {
  const inv = await getInvoice(accountId, idOrNumber);
  if (!inv) throw new Error('Invoice not found');
  const normalised = normaliseSteps(steps);
  if (!normalised.length) throw new Error('A reminder plan needs at least one step with a subject and body');

  await q(`delete from reminder_steps where invoice_id = $1 and status = 'pending'`, [inv.id]);
  for (const s of normalised) {
    await q('insert into reminder_steps (invoice_id, position, offset_days, subject, body) values ($1,$2,$3,$4,$5)', [
      inv.id,
      s.position,
      s.offset_days,
      s.subject,
      s.body
    ]);
  }
  await q('update invoices set reminders_on = true, updated_at = now() where id = $1', [inv.id]);
  await logEvent(
    inv.id,
    'plan_set',
    `${actor === 'claude' ? 'Claude' : 'A person'} set a ${normalised.length}-step follow-up plan (${normalised.map((s) => `${s.offset_days >= 0 ? '+' : ''}${s.offset_days}d`).join(', ')})`,
    actor
  );
  return getInvoice(accountId, inv.id);
}

export async function recordPayment(accountId, idOrNumber, { amount, method, date } = {}, actor = 'app') {
  const inv = await getInvoice(accountId, idOrNumber);
  if (!inv) throw new Error('Invoice not found');
  const paid = amount === undefined || amount === null ? inv.total : Math.round(num(amount) * 100) / 100;
  const when = isValidIsoDate(date) ? `${date}T00:00:00Z` : new Date().toISOString();

  await q(`update invoices set status = 'paid', paid_at = $2, paid_amount = $3, payment_method = $4, updated_at = now() where id = $1`, [
    inv.id,
    when,
    paid,
    method || null
  ]);
  await q(`update reminder_steps set status = 'cancelled' where invoice_id = $1 and status = 'pending'`, [inv.id]);
  const cancelled = inv.steps.filter((s) => s.status === 'pending').length;
  await logEvent(
    inv.id,
    'paid',
    `Payment of ${formatMoney(paid, inv.currency)}${method ? ` by ${method}` : ''} recorded${cancelled ? `; ${cancelled} pending follow-up${cancelled === 1 ? '' : 's'} cancelled` : ''}`,
    actor
  );
  return getInvoice(accountId, inv.id);
}

/* --------------------------------------------------------- template render */

export function templateVars(inv, account, baseUrl) {
  const link = `${baseUrl}/i/${inv.public_id}`;
  return {
    client_name: inv.client_name || 'there',
    client_company: inv.client_company || inv.client_name || '',
    company_name: account.company_name || '',
    sender_name: account.from_name || account.company_name || '',
    invoice_number: inv.number,
    amount_due: formatMoney(inv.total, inv.currency),
    currency: inv.currency,
    due_date: prettyDate(inv.due_date),
    issue_date: prettyDate(inv.issue_date),
    days_overdue: String(inv.days_overdue || 0),
    days_until_due: String(inv.days_until_due || 0),
    invoice_link: link,
    pay_link: account.pay_link || link,
    line_summary: inv.items.map((i) => i.description).join(', ')
  };
}

export function renderTemplate(text, vars) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (match, key) => {
    const v = vars[key.toLowerCase()];
    return v === undefined ? match : String(v);
  });
}

export const TEMPLATE_KEYS = Object.keys(
  templateVars(
    { public_id: 'x', number: 'INV', total: 0, currency: 'USD', due_date: '2026-01-01', issue_date: '2026-01-01', items: [], client_name: '', client_company: '' },
    {},
    ''
  )
);
