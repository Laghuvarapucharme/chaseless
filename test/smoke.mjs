/**
 * End-to-end smoke test: drives the MCP server exactly as Claude would, then
 * checks the result is visible on the public invoice page.
 *
 *   node test/smoke.mjs [baseUrl]
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const BASE = (process.argv[2] || process.env.BASE_URL || 'http://localhost:3100').replace(/\/$/, '');
const EMAIL = process.env.SEED_EMAIL || 'founder@inkandcode.studio';
const PASSWORD = process.env.SEED_PASSWORD || 'chaseless-demo';

let passed = 0;
let failed = 0;
function check(name, condition, extra = '') {
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${extra ? ` :: ${extra}` : ''}`);
  }
}

async function loginAndGetToken() {
  const res = await fetch(`${BASE}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: EMAIL, password: PASSWORD, next: '/' }),
    redirect: 'manual'
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  if (!cookie) throw new Error('login failed: no session cookie');
  const settings = await (await fetch(`${BASE}/settings`, { headers: { cookie } })).text();
  const m = settings.match(/\/mcp\/(cl_[A-Za-z0-9_-]+)/);
  if (!m) throw new Error('could not find the MCP token on the settings page');
  return { cookie, token: m[1] };
}

const textOf = (r) => (r.content || []).map((c) => c.text || '').join('\n');

const run = async () => {
  console.log(`Chaseless smoke test against ${BASE}\n`);
  const { cookie, token } = await loginAndGetToken();
  check('app login works', Boolean(cookie));

  const client = new Client({ name: 'chaseless-smoke', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${token}`)));
  console.log('  ok   MCP handshake');
  passed += 1;

  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check('eight tools exposed', tools.length === 8, names.join(','));
  check('create_invoice present', names.includes('create_invoice'));
  check('set_reminder_plan present', names.includes('set_reminder_plan'));

  /* --- Claude creates an invoice, including the follow-up copy ---------- */
  const created = await client.callTool({
    name: 'create_invoice',
    arguments: {
      client: { name: 'Jo Adeyemi', email: 'ap@smoketest.example', company: 'Smoke Test Ltd' },
      line_items: [
        { description: 'Audit of the onboarding flow', qty: 1, unit_price: 1800 },
        { description: 'Follow-up workshop, half day', qty: 2, unit_price: 450 }
      ],
      currency: 'USD',
      due_in_days: 7,
      notes: 'Created by the smoke test.',
      reminder_plan: [
        { offset_days: -2, subject: 'Invoice {{invoice_number}} due {{due_date}}', body: 'Hi {{client_name}}, {{amount_due}} is due on {{due_date}}. {{invoice_link}}' },
        { offset_days: 3, subject: '{{invoice_number}} is {{days_overdue}} days late', body: 'Hi {{client_name}}, {{amount_due}} is now {{days_overdue}} days overdue. {{invoice_link}}' }
      ]
    }
  });
  const createdText = textOf(created);
  const number = (createdText.match(/INV-\d{4}-\d{4}/) || [])[0];
  check('create_invoice returns an invoice number', Boolean(number), createdText.slice(0, 120));
  check('total is calculated (2700)', createdText.includes('$2,700.00'), createdText.slice(0, 200));
  check('it starts as a draft', /draft/i.test(createdText));
  check('the reply carries an edit link', createdText.includes('/invoices/'));

  /* --- a person edits it in the app ------------------------------------ */
  const editPath = (createdText.match(/\/invoices\/(\d+)/) || [])[0];
  const editRes = await fetch(`${BASE}${editPath}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams([
      ['client_name', 'Jo Adeyemi'],
      ['client_company', 'Smoke Test Ltd'],
      ['client_email', 'ap@smoketest.example'],
      ['issue_date', new Date().toISOString().slice(0, 10)],
      ['due_date', new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10)],
      ['currency', 'USD'],
      ['desc[]', 'Audit of the onboarding flow'],
      ['qty[]', '1'],
      ['price[]', '1800'],
      ['desc[]', 'Follow-up workshop, half day'],
      ['qty[]', '2'],
      ['price[]', '500'],
      ['notes', 'Edited by a human in the app.'],
      ['terms', 'Net 7.']
    ]),
    redirect: 'manual'
  });
  check('a person can save an edit in the app', editRes.status === 302);

  const afterEdit = textOf(await client.callTool({ name: 'get_invoice', arguments: { invoice: number } }));
  check('Claude sees the human edit (2800)', afterEdit.includes('$2,800.00'), afterEdit.slice(0, 200));
  check('the human edit is in the history', /Edited by a person/.test(afterEdit));

  /* --- Claude rewrites the chase sequence ------------------------------ */
  const planned = textOf(
    await client.callTool({
      name: 'set_reminder_plan',
      arguments: {
        invoice: number,
        steps: [
          { offset_days: -1, subject: 'Due tomorrow: {{invoice_number}}', body: 'Hi {{client_name}}, a nudge that {{amount_due}} is due tomorrow. {{invoice_link}}' },
          { offset_days: 0, subject: '{{invoice_number}} is due today', body: 'Hi {{client_name}}, {{amount_due}} is due today. {{invoice_link}}' },
          { offset_days: 10, subject: 'Overdue: {{invoice_number}}', body: 'Hi {{client_name}}, {{amount_due}} is {{days_overdue}} days overdue. {{invoice_link}}' }
        ]
      }
    })
  );
  check('set_reminder_plan stores three steps', (planned.match(/\[pending\]/g) || []).length === 3, planned.slice(0, 300));

  /* --- send it, which arms the scheduler ------------------------------- */
  const sent = textOf(await client.callTool({ name: 'send_invoice', arguments: { invoice: number } }));
  check('send_invoice marks it sent', /sent to ap@smoketest\.example/i.test(sent), sent.slice(0, 160));

  const outbox = await (await fetch(`${BASE}/outbox`, { headers: { cookie } })).text();
  check('the invoice email lands in the outbox', outbox.includes('Smoke Test') || outbox.includes('ap@smoketest.example'));

  /* --- a due step fires without any AI --------------------------------- */
  const fired = await fetch(`${BASE}/run-followups`, { method: 'POST', headers: { cookie }, redirect: 'manual' });
  check('the scheduler can be run on demand', fired.status === 302);

  /* --- the public page a client would open ----------------------------- */
  const pub = (afterEdit.match(/\/i\/[A-Za-z0-9_-]+/) || [])[0];
  const pubHtml = await (await fetch(`${BASE}${pub}`)).text();
  check('the client-facing page is live', pubHtml.includes('$2,800.00'), pub);
  check('the public page needs no login', !pubHtml.includes('name="password"'));

  /* --- summary and payment --------------------------------------------- */
  const summary = textOf(await client.callTool({ name: 'get_receivables_summary', arguments: {} }));
  check('receivables summary reports ageing', /Ageing:/.test(summary), summary.slice(0, 160));

  const paid = textOf(await client.callTool({ name: 'record_payment', arguments: { invoice: number, method: 'bank transfer' } }));
  check('record_payment marks it paid', /marked paid/i.test(paid));
  check('pending follow-ups are cancelled', /cancelled/i.test(paid));

  const listed = textOf(await client.callTool({ name: 'list_invoices', arguments: { overdue_only: true } }));
  check('the paid invoice drops off the overdue list', !listed.includes(number), listed.slice(0, 200));

  /* --- a bad token must not work --------------------------------------- */
  const badRes = await fetch(`${BASE}/mcp/cl_not_a_real_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  });
  check('an unknown MCP token is rejected', badRes.status === 401);

  const health = await (await fetch(`${BASE}/healthz`)).json();
  check('health endpoint declares no AI inside', health.ai_inside === false);

  await client.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
};

run().catch((err) => {
  console.error('\nsmoke test crashed:', err);
  process.exit(1);
});
