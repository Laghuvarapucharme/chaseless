/** Password login with server-side sessions, plus per-account MCP tokens. */
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { q, one } from './db.js';

export const COOKIE = 'chaseless_session';

export function newMcpToken() {
  return `cl_${crypto.randomBytes(18).toString('base64url')}`;
}

export async function createAccount({ company_name, email, password, from_name, currency = 'USD', pay_link = null }) {
  const hash = await bcrypt.hash(password, 10);
  return one(
    `insert into accounts (company_name, email, password_hash, mcp_token, from_name, reply_to, currency, pay_link)
     values ($1,$2,$3,$4,$5,$2,$6,$7) returning *`,
    [company_name, String(email).toLowerCase(), hash, newMcpToken(), from_name || company_name, currency, pay_link]
  );
}

export async function verifyLogin(email, password) {
  const acct = await one('select * from accounts where lower(email) = lower($1)', [String(email || '')]);
  if (!acct) return null;
  const ok = await bcrypt.compare(String(password || ''), acct.password_hash);
  return ok ? acct : null;
}

export async function startSession(accountId) {
  const token = crypto.randomBytes(24).toString('base64url');
  await q('insert into sessions (token, account_id) values ($1,$2)', [token, accountId]);
  return token;
}

export async function endSession(token) {
  if (token) await q('delete from sessions where token = $1', [token]);
}

export async function accountFromSession(token) {
  if (!token) return null;
  return one('select a.* from sessions s join accounts a on a.id = s.account_id where s.token = $1', [token]);
}

export async function accountFromMcpToken(token) {
  if (!token) return null;
  return one('select * from accounts where mcp_token = $1', [String(token)]);
}

export async function rotateMcpToken(accountId) {
  return one('update accounts set mcp_token = $1 where id = $2 returning *', [newMcpToken(), accountId]);
}

/** Express middleware: attach req.account, or bounce to the login page. */
export function requireUser(req, res, next) {
  accountFromSession(req.cookies?.[COOKIE])
    .then((acct) => {
      if (!acct) {
        const next_url = encodeURIComponent(req.originalUrl || '/');
        return res.redirect(`/login?next=${next_url}`);
      }
      req.account = acct;
      next();
    })
    .catch(next);
}
