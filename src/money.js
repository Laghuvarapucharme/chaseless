/** Money and date helpers. No dependencies, no surprises. */

export const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

const SYMBOLS = { USD: '$', SGD: 'S$', AUD: 'A$', EUR: '€', GBP: '£', INR: '₹', AED: 'AED ', IDR: 'Rp' };

export function formatMoney(amount, currency = 'USD') {
  const n = num(amount);
  const sym = SYMBOLS[currency] || `${currency} `;
  const body = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${sym}${body}`;
}

export function lineTotal(item) {
  return Math.round(num(item.qty) * num(item.unit_price) * 100) / 100;
}

export function invoiceTotal(items = []) {
  return Math.round(items.reduce((sum, i) => sum + lineTotal(i), 0) * 100) / 100;
}

/** Today in YYYY-MM-DD, in the server's timezone. */
export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

/** Positive when the first date is later. */
export function daysBetween(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((a - b) / 86400000);
}

/** Accepts a YYYY-MM-DD string, an ISO timestamp, or a Date. */
export function prettyDate(value) {
  if (!value) return '';
  const iso = value instanceof Date ? value.toISOString() : String(value);
  const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** "4 Dec 2026, 09:14" from a Date or an ISO timestamp. */
export function prettyDateTime(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return '';
  return `${prettyDate(d)}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function isValidIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}
