# Chaseless

**Invoices that chase themselves.** Your Claude writes the invoice and the follow-up emails. Chaseless hosts the invoice, sends it, and keeps chasing on schedule for the next six weeks, long after the chat is closed.

There is no AI in this app. No OpenAI key, no Anthropic key, no model call anywhere. The thinking is paid for by the customer's own Claude subscription; Chaseless only pays for hosting. Run `npm run check:no-ai` to see that proved against the full dependency tree.

---

## The 60-second version

1. In Claude: *"Invoice Northwind 4,800 for the October retainer, net 14. They always pay late, so write a firm chase sequence."*
2. Claude works out the line items and **writes the five follow-up emails**, then calls `create_invoice`.
3. A draft appears in Chaseless. You open it, fix the day rate, hit **Send**.
4. Chaseless emails the invoice, then sends Claude's follow-ups at −3, +2, +14, +30 and +45 days. Each one is rendered from the stored template with real figures.
5. The client opens a hosted invoice page and pays. Reminders stop automatically.

The division of labour matters: **anything needing judgement or wording happens in Claude, once. Everything that needs to happen reliably for six weeks happens here, with no model in the loop.**

---

## Run it locally

```bash
npm install
npm start          # http://localhost:3000
```

No database to install. With no `DATABASE_URL`, Chaseless runs on PGlite (Postgres compiled to WASM) in `./data`, and seeds a demo studio with four invoices, one of them 37 days overdue with four chase emails already sent.

```
founder@inkandcode.studio
chaseless-demo
```

Then run the end-to-end test, which drives the MCP server exactly as Claude would:

```bash
npm run smoke       # 24 checks: create -> human edit -> send -> chase -> pay
npm run check:no-ai # proves there is no AI inside
```

---

## Deploy to Render

1. Push this repo to GitHub.
2. Render → **New** → **Blueprint** → select the repo. `render.yaml` provisions the web service and a free Postgres.
3. Wait for the first deploy. The app seeds itself and is live.

Nothing else is required: invoice links use `RENDER_EXTERNAL_URL`, which Render injects.

**Optional env vars**

| Variable | Effect |
|---|---|
| `SMTP_URL` | Send real email. Without it, Chaseless runs in demo mode and records every message in the in-app Outbox instead, which is what you want while the clients are fictional. |
| `BASE_URL` | Override the public URL used in invoice links. |
| `REMINDER_TICK_MS` | How often the scheduler wakes. Default 300000 (5 min). |
| `HIDE_DEMO_LOGIN` | Stop showing the demo credentials on the login page. |
| `SEED_RESET=1` | Wipe and rebuild the demo data on next boot. |

**One caveat on Render's free tier:** free web services sleep after 15 minutes of inactivity, so the scheduler sleeps too. Nothing is lost — reminders are evaluated by date, so everything due fires on the next wake — but a reminder can be hours late. The $7 instance, or any uptime pinger hitting `/healthz`, fixes it.

Any other host works the same way: `npm ci && npm start` with a `DATABASE_URL`.

---

## Connect it to Claude

Sign in, open **Connect Claude**, and copy the MCP URL. It looks like:

```
https://your-app.onrender.com/mcp/cl_XXXXXXXXXXXXXXXXXXXXXXXX
```

The account token is in the path, so there is no OAuth step and any MCP client can connect.

**Claude desktop or web:** Settings → Connectors → *Add custom connector* → paste the URL → save → start a new chat.

**Claude Code:**

```bash
claude mcp add --transport http chaseless https://your-app.onrender.com/mcp/cl_XXXX
```

A bearer token works too, if you prefer not to put it in the URL:

```
POST https://your-app.onrender.com/mcp
Authorization: Bearer cl_XXXX
```

Rotate the token any time from the same page.

### The eight tools

| Tool | What Claude uses it for |
|---|---|
| `create_invoice` | Turn an email thread, a contract or a sentence into a draft, **including the follow-up copy** |
| `get_invoice` | Read one invoice: line items, chase plan with send dates, full history |
| `list_invoices` | Browse, filter by status or client, or list only what is overdue |
| `update_invoice` | Change amounts, dates, client, terms; pause follow-ups |
| `set_reminder_plan` | Rewrite the chase sequence for a specific client relationship |
| `send_invoice` | Issue it and arm the schedule |
| `record_payment` | Mark paid and stop the chasing |
| `get_receivables_summary` | Totals, ageing buckets, who owes the most |

Things worth saying to Claude once it is connected:

- *"Here's the email thread with Harbour Studios. Work out what we agreed and raise the invoice."*
- *"How much am I owed, and who should I chase first?"*
- *"Northwind is 37 days late. Write a firmer final notice and schedule it for Friday."*
- *"Meridian paid 0002 by bank transfer. Stop chasing them."*

---

## How it is built

```
src/
  index.js      Express app: the dashboard, the editor, the public invoice page
  mcp.js        MCP server, Streamable HTTP, stateless, token in the URL
  invoices.js   Domain logic shared by Claude and by humans, so both edit the same way
  scheduler.js  The loop that sends follow-ups on their dates
  mailer.js     SMTP if configured, outbox always
  db.js         Postgres in production, PGlite locally, identical SQL
  auth.js       Password login, server-side sessions, per-account MCP tokens
  seed.js       Demo studio with realistic history
views/          EJS, no build step
scripts/        no-ai-check.mjs
test/           smoke.mjs, end-to-end through the real MCP client
```

Two decisions worth knowing about:

**Claude and the UI call the same functions.** `createInvoice`, `updateInvoice` and `setReminderPlan` in `invoices.js` are what both the MCP tools and the HTML forms call, with an `actor` argument of `claude` or `app`. That is why the history on an invoice reads like a conversation between the two, and why an edit made by hand is immediately visible to Claude.

**Reminder copy is stored, not generated.** Claude writes the emails once, with `{{placeholders}}`. The scheduler does string substitution at send time. A six-week chase sequence therefore costs zero model calls, keeps working if the customer cancels their Claude plan, and can be read and edited by a human before it ever goes out.
