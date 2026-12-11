/**
 * Database layer.
 *
 * Speaks Postgres in both modes:
 *  - DATABASE_URL set  -> real Postgres (Render, Neon, Supabase, your own box)
 *  - DATABASE_URL unset -> PGlite, Postgres compiled to WASM, stored in ./data
 *
 * Same SQL, same $1 placeholders, so there is one code path and no ORM.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

let impl = null;

async function connect() {
  if (impl) return impl;

  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    const needsSsl = !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL);
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 5
    });
    impl = {
      kind: 'postgres',
      query: (sql, params = []) => pool.query(sql, params),
      close: () => pool.end()
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const { mkdirSync } = await import('node:fs');
    const dir = process.env.PGLITE_DIR || path.join(ROOT, 'data', 'pgdata');
    // PGlite will not create a missing parent, and ./data is gitignored, so a
    // fresh clone has none.
    mkdirSync(dir, { recursive: true });
    const lite = await new PGlite(dir);
    impl = {
      kind: 'pglite',
      query: (sql, params = []) => lite.query(sql, params),
      close: () => lite.close()
    };
  }
  return impl;
}

/** Run a query. Returns { rows }. */
export async function q(sql, params = []) {
  const db = await connect();
  return db.query(sql, params);
}

/** Run a query, return the first row or null. */
export async function one(sql, params = []) {
  const { rows } = await q(sql, params);
  return rows[0] || null;
}

/** Run a query, return all rows. */
export async function all(sql, params = []) {
  const { rows } = await q(sql, params);
  return rows;
}

export async function dbKind() {
  const db = await connect();
  return db.kind;
}

export async function closeDb() {
  if (impl) await impl.close();
  impl = null;
}

const SCHEMA = `
create table if not exists accounts (
  id            serial primary key,
  company_name  text not null,
  email         text not null unique,
  password_hash text not null,
  mcp_token     text not null unique,
  from_name     text,
  reply_to      text,
  currency      text not null default 'USD',
  pay_link      text,
  created_at    timestamptz not null default now()
);

create table if not exists clients (
  id         serial primary key,
  account_id integer not null references accounts(id) on delete cascade,
  name       text not null,
  email      text,
  company    text,
  created_at timestamptz not null default now()
);
create index if not exists clients_account_idx on clients(account_id);

create table if not exists invoices (
  id            serial primary key,
  account_id    integer not null references accounts(id) on delete cascade,
  client_id     integer not null references clients(id) on delete cascade,
  number        text not null,
  public_id     text not null unique,
  currency      text not null default 'USD',
  issue_date    date not null default current_date,
  due_date      date not null,
  status        text not null default 'draft',
  notes         text,
  terms         text,
  purchase_order text,
  created_via   text not null default 'app',
  reminders_on  boolean not null default true,
  sent_at       timestamptz,
  paid_at       timestamptz,
  paid_amount   numeric(14,2),
  payment_method text,
  viewed_at     timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists invoices_account_idx on invoices(account_id, status);

create table if not exists line_items (
  id          serial primary key,
  invoice_id  integer not null references invoices(id) on delete cascade,
  position    integer not null default 0,
  description text not null,
  qty         numeric(14,3) not null default 1,
  unit_price  numeric(14,2) not null default 0
);
create index if not exists line_items_invoice_idx on line_items(invoice_id);

create table if not exists reminder_steps (
  id          serial primary key,
  invoice_id  integer not null references invoices(id) on delete cascade,
  position    integer not null default 0,
  offset_days integer not null,
  subject     text not null,
  body        text not null,
  status      text not null default 'pending',
  sent_at     timestamptz
);
create index if not exists reminder_steps_invoice_idx on reminder_steps(invoice_id, status);

create table if not exists outbox (
  id         serial primary key,
  account_id integer not null references accounts(id) on delete cascade,
  invoice_id integer references invoices(id) on delete cascade,
  step_id    integer,
  kind       text not null default 'reminder',
  to_email   text not null,
  subject    text not null,
  body       text not null,
  delivery   text not null default 'logged',
  note       text,
  created_at timestamptz not null default now()
);
create index if not exists outbox_account_idx on outbox(account_id, created_at desc);

create table if not exists events (
  id         serial primary key,
  invoice_id integer not null references invoices(id) on delete cascade,
  actor      text not null default 'system',
  kind       text not null,
  detail     text,
  created_at timestamptz not null default now()
);
create index if not exists events_invoice_idx on events(invoice_id, created_at);

create table if not exists sessions (
  token      text primary key,
  account_id integer not null references accounts(id) on delete cascade,
  created_at timestamptz not null default now()
);
`;

export async function migrate() {
  for (const stmt of SCHEMA.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) {
    await q(stmt);
  }
}
