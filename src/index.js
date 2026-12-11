/**
 * Chaseless - invoices that chase themselves.
 *
 * One Express process serves three things:
 *   /            the app the business owner logs into and edits in
 *   /i/:id       the client-facing invoice page
 *   /mcp/:token  the MCP endpoint the customer's own Claude connects to
 *
 * There is no AI provider SDK in this project and no model is ever called.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import ejs from 'ejs';

import { migrate, q, all, one, dbKind } from './db.js';
import { COOKIE, requireUser, verifyLogin, startSession, endSession } from './auth.js';
import {
  createInvoice,
  updateInvoice,
  getInvoice,
  getInvoiceByPublicId,
  listInvoices,
  setReminderPlan,
  recordPayment,
  setStatus,
  receivablesSummary,
  logEvent,
  TEMPLATE_KEYS
} from './invoices.js';
import { formatMoney, prettyDate, prettyDateTime, today, addDays } from './money.js';
import { handleMcpPost } from './mcp.js';
import { startScheduler, runDueReminders, issueInvoice, baseUrl, stepSendDate } from './scheduler.js';
import { deliveryMode } from './mailer.js';
import { ensureSeed } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);

const app = express();
app.engine('ejs', ejs.__express);
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));
app.set('trust proxy', 1);
app.locals.h = { money: formatMoney, date: prettyDate, datetime: prettyDateTime };

app.use('/styles.css', express.static(path.join(ROOT, 'public', 'styles.css'), { maxAge: '1h' }));
app.use(cookieParser());

/* ------------------------------------------------------------------- MCP */
// Mounted before the form parser: MCP speaks JSON only.
app.post('/mcp', express.json({ limit: '2mb' }), handleMcpPost);
app.post('/mcp/:token', express.json({ limit: '2mb' }), handleMcpPost);
app.all(['/mcp', '/mcp/:token'], (req, res) => {
  res
    .status(405)
    .set('Allow', 'POST')
    .json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Chaseless MCP speaks Streamable HTTP over POST. Add this URL as a custom connector in Claude rather than opening it in a browser.'
      },
      id: null
    });
});

app.use(express.urlencoded({ extended: true, limit: '1mb' }));

/* ------------------------------------------------------------------ misc */

app.get('/healthz', async (req, res) => {
  res.json({ ok: true, db: await dbKind(), delivery: deliveryMode(), ai_inside: false });
});

const notice = (req) => ({ msg: req.query.msg || '', kind: req.query.kind || 'ok' });
const back = (url, msg, kind = 'ok') => `${url}${url.includes('?') ? '&' : '?'}msg=${encodeURIComponent(msg)}&kind=${kind}`;
const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

function itemsFromForm(body) {
  const d = arr(body['desc[]'] ?? body.desc);
  const qt = arr(body['qty[]'] ?? body.qty);
  const pr = arr(body['price[]'] ?? body.price);
  return d
    .map((description, i) => ({ description: String(description || '').trim(), qty: Number(qt[i] ?? 1), unit_price: Number(pr[i] ?? 0) }))
    .filter((i) => i.description);
}

function stepsFromForm(body) {
  const ids = arr(body['step_id[]'] ?? body.step_id);
  const offsets = arr(body['offset[]'] ?? body.offset);
  const subjects = arr(body['subject[]'] ?? body.subject);
  const bodies = arr(body['body[]'] ?? body.body);
  return subjects.map((subject, i) => ({
    id: ids[i],
    offset_days: Number(offsets[i] ?? 0),
    subject: String(subject || '').trim(),
    body: String(bodies[i] || '').trim()
  }));
}

/* ------------------------------------------------------------------ login */

app.get('/login', async (req, res) => {
  const demo = process.env.HIDE_DEMO_LOGIN
    ? null
    : { email: process.env.SEED_EMAIL || 'founder@inkandcode.studio', password: process.env.SEED_PASSWORD || 'chaseless-demo' };
  res.render('login', { ...notice(req), next: req.query.next || '/', email: req.query.email || '', demo });
});

app.post('/login', async (req, res, next) => {
  try {
    const acct = await verifyLogin(req.body.email, req.body.password);
    if (!acct) {
      return res.redirect(back(`/login?email=${encodeURIComponent(req.body.email || '')}`, 'That email and password did not match.', 'err'));
    }
    const token = await startSession(acct.id);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 30 * 864e5 });
    res.redirect(req.body.next && req.body.next.startsWith('/') ? req.body.next : '/');
  } catch (err) {
    next(err);
  }
});

app.post('/logout', async (req, res) => {
  await endSession(req.cookies?.[COOKIE]);
  res.clearCookie(COOKIE);
  res.redirect('/login');
});

/* ------------------------------------------------------------- public page */

app.get('/i/:publicId', async (req, res, next) => {
  try {
    const inv = await getInvoiceByPublicId(req.params.publicId);
    if (!inv) return res.status(404).render('login', { ...notice(req), msg: 'That invoice link is not valid.', kind: 'err', next: '/', email: '', demo: null });
    if (inv.status === 'sent' && !inv.viewed_at) {
      await q('update invoices set viewed_at = now() where id = $1', [inv.id]);
      await logEvent(inv.id, 'viewed', 'Client opened the invoice page', 'client');
    }
    res.render('public_invoice', { inv, ...notice(req) });
  } catch (err) {
    next(err);
  }
});

app.post('/i/:publicId/paid', async (req, res, next) => {
  try {
    const inv = await getInvoiceByPublicId(req.params.publicId);
    if (!inv) return res.status(404).send('Not found');
    if (inv.status === 'sent') {
      await recordPayment(inv.account_id, inv.id, { method: 'marked paid by client' }, 'client');
    }
    res.redirect(back(`/i/${inv.public_id}`, 'Thank you. Reminders for this invoice have stopped.', 'ok'));
  } catch (err) {
    next(err);
  }
});

/* --------------------------------------------------------------- the app */

app.use(['/', '/invoices', '/invoices/*', '/outbox', '/settings', '/settings/*', '/run-followups'], requireUser);

app.get('/', async (req, res, next) => {
  try {
    const filters = { limit: 100 };
    if (req.query.status) filters.status = req.query.status;
    if (req.query.overdue) filters.overdue_only = true;
    const invoices = await listInvoices(req.account.id, filters);
    const summary = await receivablesSummary(req.account.id);
    const queued = Number(
      (
        await one(
          `select count(*) as n from reminder_steps rs join invoices i on i.id = rs.invoice_id
            where i.account_id = $1 and rs.status = 'pending' and i.status = 'sent' and i.reminders_on = true`,
          [req.account.id]
        )
      ).n
    );
    res.render('dashboard', { account: req.account, invoices, summary, queued, ...notice(req) });
  } catch (err) {
    next(err);
  }
});

app.post('/invoices', async (req, res, next) => {
  try {
    const inv = await createInvoice(
      req.account.id,
      {
        client: { name: 'New client' },
        line_items: [{ description: 'Describe the work', qty: 1, unit_price: 0 }],
        due_in_days: 14
      },
      'app'
    );
    res.redirect(back(`/invoices/${inv.id}`, 'Blank draft created. Fill it in, or ask Claude to do it next time.', 'info'));
  } catch (err) {
    next(err);
  }
});

app.get('/invoices/:id', async (req, res, next) => {
  try {
    const inv = await getInvoice(req.account.id, req.params.id);
    if (!inv) return res.redirect(back('/', 'That invoice does not exist.', 'err'));
    const steps = inv.steps.map((s) => ({ ...s, send_date: stepSendDate(inv, s) }));
    const pendingSteps = steps
      .filter((s) => s.status === 'pending')
      .sort((a, b) => a.offset_days - b.offset_days)
      .map((s) => ({ ...s, subject_preview: s.subject.replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => (k === 'invoice_number' ? inv.number : m)) }));
    res.render('invoice', { account: req.account, inv, steps, pendingSteps, placeholders: TEMPLATE_KEYS.map((k) => `{{${k}}}`), ...notice(req) });
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id', async (req, res, next) => {
  try {
    const patch = {
      line_items: itemsFromForm(req.body),
      due_date: req.body.due_date,
      issue_date: req.body.issue_date,
      currency: req.body.currency,
      notes: req.body.notes,
      terms: req.body.terms,
      purchase_order: req.body.purchase_order,
      client: { name: req.body.client_name, email: req.body.client_email || undefined, company: req.body.client_company || undefined }
    };
    const { changed } = await updateInvoice(req.account.id, req.params.id, patch, 'app');
    res.redirect(back(`/invoices/${req.params.id}`, changed.length ? 'Saved.' : 'Nothing to save.', changed.length ? 'ok' : 'info'));
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/send', async (req, res, next) => {
  try {
    const inv = await getInvoice(req.account.id, req.params.id);
    if (!inv) return res.redirect(back('/', 'That invoice does not exist.', 'err'));
    if (!inv.client_email) {
      return res.redirect(back(`/invoices/${inv.id}`, 'Add an email address for the client first.', 'warn'));
    }
    const { reminders_fired } = await issueInvoice(req.account.id, inv.id, 'app');
    const extra = reminders_fired ? ` ${reminders_fired} follow-up${reminders_fired === 1 ? '' : 's'} were already due and went out.` : '';
    res.redirect(
      back(
        `/invoices/${inv.id}`,
        deliveryMode() === 'demo'
          ? `Sent. Demo mode, so it is in the outbox rather than the client's inbox.${extra}`
          : `Sent to ${inv.client_email}.${extra}`,
        'ok'
      )
    );
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/paid', async (req, res, next) => {
  try {
    const inv = await recordPayment(req.account.id, req.params.id, { method: req.body.method || 'bank transfer' }, 'app');
    res.redirect(back(`/invoices/${inv.id}`, 'Marked paid. Pending follow-ups cancelled.', 'ok'));
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/void', async (req, res, next) => {
  try {
    const inv = await setStatus(req.account.id, req.params.id, 'void', 'app');
    res.redirect(back(`/invoices/${inv.id}`, 'Voided. Nothing more will be sent.', 'info'));
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/reminders', async (req, res, next) => {
  try {
    const inv = await getInvoice(req.account.id, req.params.id);
    if (!inv) return res.redirect(back('/', 'That invoice does not exist.', 'err'));
    const pendingIds = new Set(inv.steps.filter((s) => s.status === 'pending').map((s) => String(s.id)));
    const submitted = stepsFromForm(req.body).filter((s) => s.subject && s.body && (s.id === 'new' || pendingIds.has(String(s.id))));
    if (!submitted.length) {
      return res.redirect(back(`/invoices/${inv.id}`, 'A follow-up step needs a subject and a body.', 'warn'));
    }
    await setReminderPlan(req.account.id, inv.id, submitted, 'app');
    res.redirect(back(`/invoices/${inv.id}`, `Follow-up plan saved: ${submitted.length} step${submitted.length === 1 ? '' : 's'}.`, 'ok'));
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/reminders/toggle', async (req, res, next) => {
  try {
    const inv = await getInvoice(req.account.id, req.params.id);
    if (!inv) return res.redirect(back('/', 'That invoice does not exist.', 'err'));
    await updateInvoice(req.account.id, inv.id, { reminders_on: !inv.reminders_on }, 'app');
    res.redirect(back(`/invoices/${inv.id}`, inv.reminders_on ? 'Follow-ups paused.' : 'Follow-ups resumed.', 'info'));
  } catch (err) {
    next(err);
  }
});

app.post('/invoices/:id/reminders/:stepId/send', async (req, res, next) => {
  try {
    const inv = await getInvoice(req.account.id, req.params.id);
    if (!inv) return res.redirect(back('/', 'That invoice does not exist.', 'err'));
    const fired = await runDueReminders({ accountId: req.account.id, stepId: Number(req.params.stepId) });
    res.redirect(
      back(
        `/invoices/${inv.id}`,
        fired.length ? `Sent: "${fired[0].subject}"` : 'That step could not be sent. It may already have gone out.',
        fired.length ? 'ok' : 'warn'
      )
    );
  } catch (err) {
    next(err);
  }
});

app.post('/run-followups', async (req, res, next) => {
  try {
    const fired = await runDueReminders({ accountId: req.account.id });
    res.redirect(back('/', fired.length ? `${fired.length} follow-up${fired.length === 1 ? '' : 's'} sent.` : 'Nothing is due right now.', fired.length ? 'ok' : 'info'));
  } catch (err) {
    next(err);
  }
});

app.get('/outbox', async (req, res, next) => {
  try {
    const messages = await all(
      `select o.*, i.number from outbox o left join invoices i on i.id = o.invoice_id
        where o.account_id = $1 order by o.created_at desc, o.id desc limit 60`,
      [req.account.id]
    );
    res.render('outbox', { account: req.account, messages, mode: deliveryMode(), ...notice(req) });
  } catch (err) {
    next(err);
  }
});

app.get('/settings', async (req, res, next) => {
  try {
    res.render('settings', {
      account: req.account,
      mcpUrl: `${baseUrl()}/mcp/${req.account.mcp_token}`,
      mode: deliveryMode(),
      dbKind: await dbKind(),
      tickSeconds: Math.round(Number(process.env.REMINDER_TICK_MS || 300000) / 1000),
      ...notice(req)
    });
  } catch (err) {
    next(err);
  }
});

app.post('/settings', async (req, res, next) => {
  try {
    await q('update accounts set company_name = $1, from_name = $2, reply_to = $3, pay_link = $4 where id = $5', [
      String(req.body.company_name || req.account.company_name).slice(0, 120),
      String(req.body.from_name || '').slice(0, 120) || null,
      String(req.body.reply_to || '').slice(0, 160) || null,
      String(req.body.pay_link || '').slice(0, 400) || null,
      req.account.id
    ]);
    res.redirect(back('/settings', 'Saved.', 'ok'));
  } catch (err) {
    next(err);
  }
});

app.post('/settings/rotate', async (req, res, next) => {
  try {
    const { rotateMcpToken } = await import('./auth.js');
    await rotateMcpToken(req.account.id);
    res.redirect(back('/settings', 'New token issued. Update the connector in Claude.', 'info'));
  } catch (err) {
    next(err);
  }
});

/* ---------------------------------------------------------------- errors */

app.use((req, res) => res.status(404).redirect(back('/', 'That page does not exist.', 'warn')));

app.use((err, req, res, _next) => {
  console.error('[error]', err);
  if (res.headersSent) return;
  const where = req.get('referer') && req.get('referer').includes(req.get('host')) ? req.get('referer') : '/';
  res.status(500).redirect(back(where.split('?')[0], err.message || 'Something went wrong.', 'err'));
});

/* ----------------------------------------------------------------- boot */

export async function start() {
  await migrate();
  await ensureSeed();
  startScheduler();
  return new Promise((resolve) => {
    const server = app.listen(PORT, () => {
      console.log(`Chaseless on ${baseUrl()}  (db: ${process.env.DATABASE_URL ? 'postgres' : 'pglite'}, delivery: ${deliveryMode()})`);
      resolve(server);
    });
  });
}

export { app };

if (process.argv[1] && process.argv[1].endsWith('index.js')) {
  start().catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}
