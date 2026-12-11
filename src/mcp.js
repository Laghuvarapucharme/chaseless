/**
 * The MCP server: the plug between the customer's own Claude and Chaseless.
 *
 * Every tool here is plumbing. Claude does the reading, the judgement and the
 * writing; these tools store, schedule and serve the result. There is no model
 * call anywhere in this file, and no AI provider SDK in package.json.
 *
 * Auth: the account's token is part of the URL (/mcp/<token>), or an
 * Authorization: Bearer header. Token in the URL means any MCP client can
 * connect with no OAuth dance.
 */
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { accountFromMcpToken } from './auth.js';
import {
  createInvoice,
  updateInvoice,
  getInvoice,
  listInvoices,
  setReminderPlan,
  recordPayment,
  receivablesSummary,
  DEFAULT_REMINDER_PLAN,
  TEMPLATE_KEYS
} from './invoices.js';
import { issueInvoice, baseUrl, stepSendDate } from './scheduler.js';
import { formatMoney, prettyDate } from './money.js';
import { deliveryMode } from './mailer.js';

const PLACEHOLDERS = TEMPLATE_KEYS.map((k) => `{{${k}}}`).join(', ');

const lineItemSchema = z.object({
  description: z.string().min(1).describe('What the client is being charged for, e.g. "Brand strategy workshop, 2 days"'),
  qty: z.number().positive().default(1).describe('Quantity, hours or days. Defaults to 1.'),
  unit_price: z.number().describe('Price per unit, in the invoice currency, excluding tax')
});

const reminderStepSchema = z.object({
  offset_days: z
    .number()
    .int()
    .describe('When to send, relative to the due date. Negative is before (-3 = three days early), positive is after (7 = a week overdue).'),
  subject: z.string().min(1).describe(`Email subject line. Placeholders allowed: ${PLACEHOLDERS}`),
  body: z.string().min(1).describe('Plain-text email body, written in the sender\'s voice. Same placeholders as the subject.')
});

const text = (s) => ({ content: [{ type: 'text', text: s }] });

function invoiceLines(inv) {
  const url = `${baseUrl()}/invoices/${inv.id}`;
  const pub = `${baseUrl()}/i/${inv.public_id}`;
  const out = [
    `${inv.number} - ${inv.client_company || inv.client_name} - ${formatMoney(inv.total, inv.currency)} - ${inv.status}${inv.is_overdue ? ` (${inv.days_overdue}d overdue)` : ''}`,
    `Issued ${prettyDate(inv.issue_date)}, due ${prettyDate(inv.due_date)}`,
    '',
    'Line items:',
    ...inv.items.map((i) => `  - ${i.description}: ${i.qty} x ${formatMoney(i.unit_price, inv.currency)} = ${formatMoney(i.amount, inv.currency)}`),
    `  Total: ${formatMoney(inv.total, inv.currency)}`
  ];
  if (inv.notes) out.push('', `Notes: ${inv.notes}`);
  if (inv.terms) out.push(`Terms: ${inv.terms}`);
  if (inv.steps?.length) {
    out.push('', `Follow-up plan (${inv.reminders_on ? 'armed' : 'paused'}):`);
    for (const s of inv.steps) {
      out.push(
        `  ${s.offset_days >= 0 ? '+' : ''}${s.offset_days}d (${prettyDate(stepSendDate(inv, s))}) [${s.status}] "${s.subject}"`
      );
    }
  }
  if (inv.events?.length) {
    out.push('', 'History:');
    for (const e of inv.events.slice(0, 8)) out.push(`  ${new Date(e.created_at).toISOString().slice(0, 16).replace('T', ' ')} ${e.detail}`);
  }
  out.push('', `Edit in Chaseless: ${url}`, `Client-facing page: ${pub}`);
  return out.join('\n');
}

export function buildMcpServer(account) {
  const server = new McpServer(
    { name: 'chaseless', version: '1.0.0' },
    {
      instructions: [
        `Chaseless is the invoicing and collections system for ${account.company_name}.`,
        '',
        'Division of labour: you do the reading, judgement and writing. Chaseless stores the invoice,',
        'hosts a client-facing page, sends the invoice, and sends the follow-up emails on schedule',
        'long after this conversation is over. Chaseless contains no AI, so anything that needs',
        'wording or interpretation has to come from you in the tool arguments.',
        '',
        'Normal flow: create_invoice (draft) -> the user checks or edits it in the app -> send_invoice.',
        'When you create an invoice, write the follow-up emails yourself in reminder_plan; escalate the',
        'tone step by step and keep it short. If you omit reminder_plan a generic default is used,',
        'which is worse. Available placeholders, substituted at send time:',
        PLACEHOLDERS,
        '',
        'Amounts are plain numbers excluding tax. Always report back the edit link so the user can review.'
      ].join('\n')
    }
  );

  const acct = account.id;

  server.registerTool(
    'create_invoice',
    {
      title: 'Create an invoice',
      description:
        'Create a draft invoice from details you have worked out (from an email thread, a photo of a receipt, a contract, a chat with the user). Returns the invoice number and a link the user can open to review and edit. Also write the follow-up emails in reminder_plan: that copy is stored and sent on schedule by Chaseless, with no AI involved at send time.',
      inputSchema: {
        client: z
          .object({
            name: z.string().min(1).describe('Contact name, or the company name if that is all you have'),
            email: z.string().email().optional().describe('Where the invoice and follow-ups are sent'),
            company: z.string().optional()
          })
          .describe('The client being billed. An existing client is reused and matched on email, then name.'),
        line_items: z.array(lineItemSchema).min(1).max(40),
        currency: z.string().length(3).optional().describe('ISO code, e.g. USD, SGD, EUR, INR. Defaults to the account currency.'),
        issue_date: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
        due_date: z.string().optional().describe('YYYY-MM-DD. Use this or due_in_days.'),
        due_in_days: z.number().int().optional().describe('Payment terms in days from the issue date, e.g. 14 or 30. Defaults to 14.'),
        notes: z.string().optional().describe('Short note shown on the invoice, e.g. what the work covered'),
        terms: z.string().optional().describe('Payment terms line, e.g. "Net 30. Bank transfer preferred."'),
        purchase_order: z.string().optional().describe('The client\'s PO or reference number, if they need one to pay'),
        reminder_plan: z
          .array(reminderStepSchema)
          .max(12)
          .optional()
          .describe(
            'The follow-up sequence, written by you. Typically 3 to 5 steps from a polite pre-due nudge to a firm overdue chase. Omitting this falls back to generic default copy.'
          )
      }
    },
    async (args) => {
      const inv = await createInvoice(acct, args, 'claude');
      return text(
        [
          `Draft created.`,
          '',
          invoiceLines(inv),
          '',
          args.reminder_plan?.length
            ? `Your ${args.reminder_plan.length}-step follow-up copy is stored and will send automatically once the invoice is sent.`
            : `No reminder_plan given, so the ${DEFAULT_REMINDER_PLAN.length}-step default copy was used. Call set_reminder_plan to replace it with something written for this client.`,
          '',
          'It is a draft: nothing has gone to the client. The user can edit it at the link above, or call send_invoice.'
        ].join('\n')
      );
    }
  );

  server.registerTool(
    'list_invoices',
    {
      title: 'List invoices',
      description: 'List invoices, newest first within status. Use overdue_only to see what needs chasing.',
      inputSchema: {
        status: z.enum(['draft', 'sent', 'paid', 'void']).optional(),
        client: z.string().optional().describe('Filter by client name or company, partial match'),
        overdue_only: z.boolean().optional(),
        limit: z.number().int().min(1).max(200).optional()
      }
    },
    async (args) => {
      const rows = await listInvoices(acct, args);
      if (!rows.length) return text('No invoices match that.');
      const lines = rows.map(
        (r) =>
          `${r.number}  ${(r.client_company || r.client_name).slice(0, 28).padEnd(28)} ${formatMoney(r.total, r.currency).padStart(12)}  due ${r.due_date}  ${r.status}${r.is_overdue ? ` (${r.days_overdue}d overdue)` : ''}${r.reminders_pending ? `  ${r.reminders_pending} follow-up(s) queued` : ''}`
      );
      return text([`${rows.length} invoice(s):`, '', ...lines].join('\n'));
    }
  );

  server.registerTool(
    'get_invoice',
    {
      title: 'Get one invoice',
      description: 'Full detail for one invoice: line items, follow-up plan with send dates, and history.',
      inputSchema: { invoice: z.string().describe('Invoice number like INV-2026-0003, or its numeric id') }
    },
    async ({ invoice }) => {
      const inv = await getInvoice(acct, invoice);
      if (!inv) return text(`No invoice found for "${invoice}".`);
      return text(invoiceLines(inv));
    }
  );

  server.registerTool(
    'update_invoice',
    {
      title: 'Update an invoice',
      description:
        'Change an invoice. Supplying line_items replaces all of them, so send the full set. A paid invoice will not accept changes to amounts or dates.',
      inputSchema: {
        invoice: z.string().describe('Invoice number or numeric id'),
        line_items: z.array(lineItemSchema).max(40).optional().describe('Replaces every existing line item'),
        due_date: z.string().optional().describe('YYYY-MM-DD'),
        issue_date: z.string().optional().describe('YYYY-MM-DD'),
        currency: z.string().length(3).optional(),
        notes: z.string().optional(),
        terms: z.string().optional(),
        purchase_order: z.string().optional(),
        client: z.object({ name: z.string().optional(), email: z.string().email().optional(), company: z.string().optional() }).optional(),
        reminders_on: z.boolean().optional().describe('Pause or resume automatic follow-ups'),
        status: z.enum(['draft', 'sent', 'paid', 'void']).optional().describe('Prefer send_invoice and record_payment over setting this directly')
      }
    },
    async ({ invoice, ...patch }) => {
      const { invoice: inv, changed } = await updateInvoice(acct, invoice, patch, 'claude');
      return text([changed.length ? `Updated: ${changed.join('; ')}` : 'Nothing changed.', '', invoiceLines(inv)].join('\n'));
    }
  );

  server.registerTool(
    'set_reminder_plan',
    {
      title: 'Write the follow-up plan',
      description:
        'Replace the pending follow-up emails on an invoice with copy you write now. Chaseless renders the placeholders and sends each one on its date, with no AI at send time. Use this to match the client relationship: gentler for a good client, firmer for a repeat late payer.',
      inputSchema: {
        invoice: z.string().describe('Invoice number or numeric id'),
        steps: z.array(reminderStepSchema).min(1).max(12).describe('The full sequence, in any order. Already-sent steps are left alone.')
      }
    },
    async ({ invoice, steps }) => {
      const inv = await setReminderPlan(acct, invoice, steps, 'claude');
      return text([`Follow-up plan saved: ${steps.length} step(s).`, '', invoiceLines(inv)].join('\n'));
    }
  );

  server.registerTool(
    'send_invoice',
    {
      title: 'Send the invoice',
      description:
        'Send the invoice to the client and arm the follow-up plan. Only do this when the user has said to send it; otherwise leave it as a draft for them to review in the app.',
      inputSchema: { invoice: z.string().describe('Invoice number or numeric id') }
    },
    async ({ invoice }) => {
      const found = await getInvoice(acct, invoice);
      if (!found) return text(`No invoice found for "${invoice}".`);
      const { invoice: inv, delivery, reminders_fired } = await issueInvoice(acct, found.id, 'claude');
      const mode =
        deliveryMode() === 'email'
          ? `Email delivery: ${delivery}.`
          : 'Running in demo mode, so it is written to the outbox in the app rather than emailed. Set SMTP_URL to send for real.';
      return text(
        [
          `${inv.number} sent to ${inv.client_email || 'no address on file'}.`,
          mode,
          reminders_fired ? `${reminders_fired} follow-up(s) were already due and went out too.` : 'Follow-ups are queued and will go out on their dates.',
          '',
          invoiceLines(inv)
        ].join('\n')
      );
    }
  );

  server.registerTool(
    'record_payment',
    {
      title: 'Record a payment',
      description: 'Mark an invoice paid and cancel its pending follow-ups, so the client stops being chased.',
      inputSchema: {
        invoice: z.string().describe('Invoice number or numeric id'),
        amount: z.number().optional().describe('Defaults to the invoice total'),
        method: z.string().optional().describe('e.g. bank transfer, card, cheque'),
        date: z.string().optional().describe('YYYY-MM-DD, defaults to today')
      }
    },
    async ({ invoice, amount, method, date }) => {
      const inv = await recordPayment(acct, invoice, { amount, method, date }, 'claude');
      return text([`${inv.number} marked paid. Pending follow-ups cancelled.`, '', invoiceLines(inv)].join('\n'));
    }
  );

  server.registerTool(
    'get_receivables_summary',
    {
      title: 'Receivables summary',
      description: 'Totals and ageing across every invoice: what is outstanding, what is overdue, and who owes the most. Use this to answer "how much am I owed?" or to decide who to chase.',
      inputSchema: {}
    },
    async () => {
      const s = await receivablesSummary(acct);
      const cur = account.currency || 'USD';
      return text(
        [
          `Receivables for ${account.company_name}`,
          '',
          `Outstanding (sent, unpaid): ${formatMoney(s.outstanding, cur)} across ${s.invoice_counts.sent} invoice(s)`,
          `  of which overdue:         ${formatMoney(s.overdue, cur)} across ${s.invoice_counts.overdue} invoice(s)`,
          `Unsent drafts:              ${formatMoney(s.draft, cur)} across ${s.invoice_counts.draft} invoice(s)`,
          `Collected to date:          ${formatMoney(s.paid_total, cur)} across ${s.invoice_counts.paid} invoice(s)`,
          '',
          'Ageing:',
          `  Not yet due   ${formatMoney(s.aging.current, cur)}`,
          `  1-30 days     ${formatMoney(s.aging['1_30_days'], cur)}`,
          `  31-60 days    ${formatMoney(s.aging['31_60_days'], cur)}`,
          `  60+ days      ${formatMoney(s.aging['60_plus_days'], cur)}`,
          '',
          s.top_debtors.length ? 'Who owes the most:' : '',
          ...s.top_debtors.map((d) => `  ${d.client}: ${formatMoney(d.outstanding, cur)} (${d.invoices} invoice(s), oldest ${d.oldest_days_overdue}d overdue)`)
        ]
          .filter(Boolean)
          .join('\n')
      );
    }
  );

  return server;
}

/** Express handler for POST /mcp/:token and POST /mcp with a bearer token. */
export async function handleMcpPost(req, res) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const token = req.params.token || bearer || req.query.token;
  const account = await accountFromMcpToken(token);

  if (!account) {
    res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unknown Chaseless MCP token. Copy the MCP URL from Settings in the app.' },
      id: null
    });
    return;
  }

  const server = buildMcpServer(account);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });

  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[mcp] request failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }
}
