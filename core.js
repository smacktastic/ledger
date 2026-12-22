// Calculations, encryption and SimpleFIN access. No page code lives here.
// Money is stored as whole cents. Every balance is stored as its effect on net
// worth, so money you owe is negative.

export const KINDS = {
  cash: 'Checking & savings',
  card: 'Credit card',
  invest: 'Investment or retirement',
  asset: 'Asset (house, car…)',
  loan: 'Loan or mortgage',
  hidden: 'Hidden, not counted',
};
export const OWED = new Set(['card', 'loan']);

export const emptyState = () => ({
  v: 1, accessUrl: null, lastSync: 0, syncLog: [], errors: [],
  accounts: [], hist: {}, flows: [], links: {},
});

/* ---------- dates and money ---------- */
export function dayKey(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export const dayNum = k => Math.round(Date.parse(k + 'T00:00:00Z') / 864e5);
export const numDay = n => new Date(n * 864e5).toISOString().slice(0, 10);

export function toCents(s) {
  const t = String(s ?? '').trim().replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const c = Math.round(Number(t) * 100);
  return Number.isSafeInteger(c) ? c + 0 : null;
}

/* ---------- history ---------- */
export function record(state, id, cents, day = dayKey()) {
  (state.hist[id] ??= {})[day] = cents;
}

// Latest value on or before `day`. Before an account's first record we use that
// first value, so adding an existing account never looks like a sudden gain.
export function valueAt(state, id, day) {
  const h = state.hist[id];
  if (!h) return 0;
  let best = null, first = null;
  for (const k in h) {
    if (first === null || k < first) first = k;
    if (k <= day && (best === null || k > best)) best = k;
  }
  const k = best ?? first;
  return k === null ? 0 : h[k];
}
export const latest = (state, id) => valueAt(state, id, '9999-12-31');

export const counted = state => state.accounts.filter(a => a.kind !== 'hidden');
export const total = (state, accts, day = '9999-12-31') =>
  accts.reduce((s, a) => s + valueAt(state, a.id, day), 0);

export function firstDay(state, accts) {
  let f = null;
  for (const a of accts) for (const k in state.hist[a.id] || {}) if (!f || k < f) f = k;
  return f;
}

export function rangeStart(range, first, today = dayKey()) {
  const [y, m, d] = today.split('-').map(Number);
  const back = months => {
    const t = new Date(Date.UTC(y, m - 1 - months, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(d, last));
    return t.toISOString().slice(0, 10);
  };
  const s = { '1M': back(1), '3M': back(3), YTD: `${y - 1}-12-31`, '1Y': back(12) }[range] ?? first;
  return !first || s > first ? s : first;
}

export function series(state, accts, from, to) {
  const days = new Set([from, to]);
  for (const a of accts) for (const k in state.hist[a.id] || {}) if (k > from && k < to) days.add(k);
  return [...days].sort().map(day => ({ day, cents: total(state, accts, day) }));
}

// Change in value. The percentage is omitted when the start is zero or negative,
// because it would be meaningless.
export function change(state, accts, from, to) {
  const start = total(state, accts, from), end = total(state, accts, to);
  return { start, end, cents: end - start, pct: start > 0 ? (end - start) / start : null };
}

// Investment return with your own deposits and withdrawals taken out
// (Modified Dietz: each deposit is weighted by how long it was invested).
export function investReturn(state, accts, from, to) {
  const ids = new Set(accts.map(a => a.id));
  const span = dayNum(to) - dayNum(from);
  const start = total(state, accts, from), end = total(state, accts, to);
  let net = 0, weighted = 0;
  for (const f of state.flows) {
    if (!ids.has(f.acc) || f.day <= from || f.day > to) continue;
    // Flows before an account's first balance are already in that balance.
    const first = firstDay(state, [{ id: f.acc }]);
    if (first && f.day <= first) continue;
    net += f.cents;
    weighted += f.cents * (span ? (dayNum(to) - dayNum(f.day)) / span : 0);
  }
  const gain = end - start - net, base = start + weighted;
  return { gain, net, pct: span > 0 && base > 0 ? gain / base : null };
}

/* ---------- payments due and low balances ---------- */
// Due date in the month `offset` months from `today`. Day 31 becomes the last day of shorter months.
function dueIn(day, today, offset) {
  const [y, m] = today.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + offset, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + offset, Math.min(day, last))).toISOString().slice(0, 10);
}
// The payment to mention now, or null: due within 7 days, or up to 7 days past and not marked paid.
export function paymentDue(state, a, today = dayKey()) {
  if (a.kind !== 'card' || !a.dueDay || latest(state, a.id) >= 0) return null;
  for (const o of [-1, 0, 1]) {
    const due = dueIn(a.dueDay, today, o), days = dayNum(due) - dayNum(today);
    if (Math.abs(days) <= 7 && due >= (a.dueSince || '') && due > (a.paidFor || '')) return { due, days };
  }
  return null;
}
// The account a card is paid from automatically, if one is chosen and still exists.
export const payer = (state, a) => (a.payFrom && state.accounts.find(x => x.id === a.payFrom && x.kind === 'cash')) || null;

// Last statement close before a due date. Issuers leave about 3 weeks or more between the two.
export function closeBefore(closeDay, due) {
  for (const o of [0, -1, -2]) { const c = dueIn(closeDay, due, o); if (dayNum(due) - dayNum(c) >= 18) return c; }
  return null;
}
// The next payment on a card. `cents` is what is left to pay on the statement:
// what is owed now minus purchases made since the statement closed. If that cannot
// be worked out, `exact` is false and `cents` is the full amount owed, the most it could be.
export function nextPayment(state, a, today = dayKey()) {
  if (a.kind !== 'card' || !a.dueDay) return null;
  let due = dueIn(a.dueDay, today, 0);
  if (due < today) due = dueIn(a.dueDay, today, 1);
  const owed = Math.max(0, -latest(state, a.id)), close = a.closeDay ? closeBefore(a.closeDay, due) : null;
  if (close && close >= today) return { due, close, open: true, exact: false, cents: null };
  if (close && a.since?.close === close) return { due, close, open: false, exact: true, cents: Math.max(0, owed - a.since.cents) };
  return { due, close, open: false, exact: false, cents: owed };
}
// Accounts that may not cover the automatic card payments coming out of them.
export function shortfalls(state, today = dayKey()) {
  const by = new Map();
  for (const a of state.accounts) {
    const from = payer(state, a), p = from && nextPayment(state, a, today);
    if (!p || !p.cents) continue;
    // Without a statement amount, look only two weeks ahead so new purchases do not cause false alarms.
    if (!p.exact && dayNum(p.due) - dayNum(today) > 14) continue;
    by.set(from, [...(by.get(from) || []), p]);
  }
  const out = [];
  for (const [a, list] of by) {
    const sum = list.reduce((s, p) => s + p.cents, 0), short = sum - latest(state, a.id);
    if (short > 0) out.push({ type: 'short', a, short, sum, exact: list.every(p => p.exact), days: -1, due: list.map(p => p.due).sort().at(-1) });
  }
  return out;
}
export function attention(state, today = dayKey()) {
  const out = shortfalls(state, today);
  for (const a of state.accounts) {
    const p = payer(state, a) ? null : paymentDue(state, a, today);
    if (p) out.push({ type: 'due', a, ...p });
    if (a.kind === 'cash' && a.low != null && latest(state, a.id) < a.low) out.push({ type: 'low', a, days: 0 });
  }
  return out.sort((x, y) => x.days - y.days);
}
// A repeating calendar event on the due day, with alerts 3 days before and that morning. No amounts.
export function reminderFile(name, day, today = dayKey()) {
  let first = dueIn(day, today, 0);
  if (first < today) first = dueIn(day, today, 1);
  const d = first.replace(/-/g, '');
  const rule = day <= 28 ? `BYMONTHDAY=${day}` : `BYMONTHDAY=${[28, 29, 30, 31].filter(n => n <= day).join(',')};BYSETPOS=-1`;
  const title = `${name} payment due`.replace(/[\r\n]+/g, ' ').replace(/[\\;,]/g, '\\$&');
  const fold = l => { let out = '', n = 0; for (const c of l) { const b = new TextEncoder().encode(c).length; if (n + b > 72) { out += '\r\n '; n = 1; } out += c; n += b; } return out; };
  const alarm = t => ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${title}`, `TRIGGER:${t}`, 'END:VALARM'];
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Ledger//EN', 'BEGIN:VEVENT', `UID:${crypto.randomUUID()}`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`, `DTSTART:${d}T090000`, `DTEND:${d}T091500`,
    `RRULE:FREQ=MONTHLY;${rule}`, `SUMMARY:${title}`, ...alarm('-P3D'), ...alarm('PT0S'), 'END:VEVENT', 'END:VCALENDAR', ''].map(fold).join('\r\n');
}

/* ---------- encryption ---------- */
const ITER = 600000;
const b64 = u8 => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function deriveKey(pass, salt, iter = ITER) {
  const raw = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFKC')),
    'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter },
    raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function newVault(pass) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), key: await deriveKey(pass, salt) };
}
export async function seal(state, vault) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vault.key,
    new TextEncoder().encode(JSON.stringify(state)));
  return { format: 'ledger-vault', v: 1, iter: ITER, salt: vault.salt, iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}
export function isVault(o) {
  return !!o && o.format === 'ledger-vault' && o.v === 1 && Number.isInteger(o.iter) &&
    o.iter >= 100000 && o.iter <= 5000000 && ['salt', 'iv', 'ct'].every(k => typeof o[k] === 'string');
}
export async function unseal(blob, pass) {
  const key = await deriveKey(pass, unb64(blob.salt), blob.iter);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(blob.iv) }, key, unb64(blob.ct));
  const state = Object.assign(emptyState(), JSON.parse(new TextDecoder().decode(pt)));
  // Re-key at the current strength if the file used a different one.
  const vault = blob.iter === ITER ? { salt: blob.salt, key } : await newVault(pass);
  return { state, vault };
}

/* ---------- SimpleFIN (read-only balances) ---------- */
export class SyncError extends Error {}
const okHost = h => h === 'bridge.simplefin.org' || h === 'beta-bridge.simplefin.org';

function checkUrl(s) {
  let u;
  try { u = new URL(s); } catch { throw new SyncError('That is not a SimpleFIN setup token.'); }
  if (u.protocol !== 'https:' || !okHost(u.hostname) || u.port)
    throw new SyncError('That token does not point to SimpleFIN, so it was not used.');
  return u;
}

export async function claim(token, fetcher = fetch) {
  let decoded;
  try { decoded = atob(token.replace(/\s/g, '')); }
  catch { throw new SyncError('That is not a SimpleFIN setup token.'); }
  const url = checkUrl(decoded);
  let r;
  try { r = await fetcher(url.href, { method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer' }); }
  catch { throw new SyncError('Could not reach SimpleFIN. Check your connection and try again.'); }
  if (r.status === 403) throw new SyncError('SimpleFIN rejected this token. It may have been used already. If you did not use it, disable it on the SimpleFIN site, then create a new one.');
  if (!r.ok) throw new SyncError(`SimpleFIN returned an error (${r.status}).`);
  const access = (await r.text()).trim();
  const u = checkUrl(access);
  if (!u.username || !u.password) throw new SyncError('SimpleFIN sent an unexpected reply.');
  return access;
}

export async function fetchBalances(access, fetcher = fetch, query = 'balances-only=1') {
  const u = checkUrl(access);
  const auth = btoa(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password));
  u.username = ''; u.password = '';
  let r;
  try {
    r = await fetcher(u.href.replace(/\/$/, '') + '/accounts?version=2&' + query, {
      headers: { Authorization: 'Basic ' + auth }, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
  } catch { throw new SyncError('Could not reach SimpleFIN. Showing your last saved balances.'); }
  if (r.status === 403 || r.status === 401) throw new SyncError('SimpleFIN no longer accepts this connection. Disconnect it in Settings, then connect again with a new token.');
  if (r.status === 402) throw new SyncError('Your SimpleFIN subscription needs attention. Check billing on the SimpleFIN site.');
  if (!r.ok) throw new SyncError(`SimpleFIN returned an error (${r.status}). Showing your last saved balances.`);
  const data = await r.json().catch(() => null);
  if (!data || !Array.isArray(data.accounts)) throw new SyncError('SimpleFIN sent an unexpected reply.');
  return data;
}

export function guessKind(name, inst, cents) {
  const n = name.toLowerCase(), i = (inst || '').toLowerCase();
  if (/mortgage|\bloan\b|heloc|equity line|auto finance/.test(n)) return 'loan';
  if (/checking|savings|share|money market|certificate|\bcd\b|\bmma\b/.test(n) && !/vanguard|fidelity|schwab/.test(i)) return 'cash';
  if (/\bira\b|roth|401|403|457|\btsp\b|brokerage|invest|retire|pension|529|\bhsa\b|annuity/.test(n)) return 'invest';
  if (/vanguard|fidelity|schwab|etrade|merrill|t\. ?rowe|robinhood|thrift savings/.test(i)) return 'invest';
  if (/card|visa|master|amex|platinum|rewards|credit|signature/.test(n)) return 'card';
  return cents < 0 ? 'card' : 'cash';
}

// Folds a SimpleFIN reply into the state. Returns ids of accounts not seen before.
export function merge(state, data, now = new Date()) {
  const conns = new Map((data.connections || []).map(c => [c.conn_id, c]));
  const today = dayKey(now), added = [], skipped = [];
  const incoming = new Set(data.accounts.map(a => a.conn_id + '|' + a.id));
  for (const a of data.accounts) {
    const cents = toCents(a.balance);
    if (cents === null || !a.id) { skipped.push(`${String(a.name || 'An account')}: SimpleFIN did not send a balance, so it is not updated here.`); continue; }
    const c = conns.get(a.conn_id) || {};
    const key = a.conn_id + '|' + a.id, org = c.org_id || '', name = String(a.name || 'Account');
    let acc = state.accounts.find(x => x.key === key);
    if (!acc) {
      // A reconnected bank can come back under a new connection id. Keep its history.
      const old = state.accounts.filter(x => x.key && x.org === org && org && !incoming.has(x.key));
      const same = old.filter(x => x.rawId === a.id);
      const named = old.filter(x => x.name === name);
      const clash = data.accounts.filter(x => x.conn_id === a.conn_id && x.name === a.name).length > 1;
      acc = same.length === 1 ? same[0] : named.length === 1 && !clash ? named[0] : null;
      if (acc) { acc.key = key; acc.rawId = a.id; }
    }
    if (!acc) {
      const usd = !a.currency || a.currency === 'USD';
      acc = {
        id: crypto.randomUUID(), key, rawId: a.id, org, name, nick: '',
        inst: String(c.org_name || c.name || 'Bank'), url: String(c.org_url || ''),
        currency: usd ? 'USD' : String(a.currency), flip: false,
      };
      acc.kind = usd ? guessKind(name, acc.inst, cents) : 'hidden';
      // Some banks report card and loan debt as a positive number.
      acc.flip = OWED.has(acc.kind) && cents > 0;
      state.accounts.push(acc);
      added.push(acc.id);
    }
    acc.name = name;
    acc.asOf = Number(a['balance-date']) * 1000 || now.getTime();
    record(state, acc.id, acc.flip ? -cents : cents, today);
  }
  state.errors = [...(data.errlist || []).map(e => String(e.msg || e.code || 'Unknown problem').slice(0, 300)), ...skipped];
  state.lastSync = now.getTime();
  return added;
}

// Which cards need their purchases since the last statement, and from when.
export function purchaseQuery(state, today = dayKey()) {
  const cards = [];
  for (const a of state.accounts) {
    const p = a.key && a.closeDay ? nextPayment(state, a, today) : null;
    if (p?.close && !p.open) cards.push({ a, close: p.close });
  }
  if (!cards.length) return null;
  const from = Math.min(...cards.map(c => dayNum(c.close))) * 86400;
  return { cards, query: `start-date=${from}&` + cards.map(c => 'account=' + encodeURIComponent(c.a.rawId)).join('&') };
}
// Keeps only the total of purchases after the statement closed. The transactions themselves are discarded.
export function applyPurchases(cards, data) {
  const failed = new Set((data.errlist || []).filter(e => e.account_id).map(e => e.account_id));
  const badConn = new Set((data.errlist || []).filter(e => e.conn_id && !e.account_id).map(e => e.conn_id));
  for (const { a, close } of cards) {
    const got = data.accounts.find(x => x.conn_id + '|' + x.id === a.key);
    if (!got || !Array.isArray(got.transactions) || failed.has(got.id) || badConn.has(got.conn_id)) { a.since = null; continue; }
    let cents = 0;
    for (const t of got.transactions) {
      const c = toCents(t.amount), n = a.flip ? -c : c;
      if (t.posted && n < 0 && new Date(t.posted * 1000).toISOString().slice(0, 10) > close) cents -= n;
    }
    a.since = { close, cents };
  }
}

// Reverses the sign of an account's whole history.
export function flipAccount(state, acc) {
  acc.flip = !acc.flip;
  const h = state.hist[acc.id] || {};
  for (const k in h) h[k] = -h[k] + 0;
}

/* SimpleFIN allows about 24 requests a day and disables tokens that go far over. */
export function canSync(state, now = Date.now()) {
  state.syncLog = state.syncLog.filter(t => now - t < 864e5);
  return state.syncLog.length < 15;
}

/* ---------- opening the bank's app ---------- */
export function safeLink(s) {
  try {
    const u = new URL(String(s).trim());
    return /^(javascript|data|vbscript|file|blob|about|http):$/.test(u.protocol) ? null : u.href;
  } catch { return null; }
}
// Short, predictable name for the iPhone Shortcut that opens a bank's app.
export function shortcutName(inst) {
  const known = [[/navy ?federal/i, 'Navy Federal'], [/usaa/i, 'USAA'], [/vanguard/i, 'Vanguard']].find(([re]) => re.test(inst));
  const name = known ? known[1] : inst.replace(/\b(federal )?credit union\b|\bN\.?A\.?$|[^\w\s&'-]/gi, ' ').replace(/\s+/g, ' ').trim();
  return 'Open ' + (name || 'Bank');
}
export function linkFor(state, acc) {
  const custom = state.links[acc.inst];
  if (custom?.type === 'shortcut') return 'shortcuts://run-shortcut?name=' + encodeURIComponent(custom.value);
  if (custom?.type === 'url') return safeLink(custom.value);
  const who = (acc.inst + ' ' + (acc.url || '')).toLowerCase();
  // Navy Federal publishes this address as one its iPhone app opens.
  if (/navy ?federal/.test(who)) return 'https://www.navyfederal.org/accountsummary';
  if (/vanguard/.test(who)) return 'https://investor.vanguard.com/';
  if (!acc.url) return null;
  return safeLink(/^[a-z]+:/i.test(acc.url) ? acc.url.replace(/^http:/i, 'https:') : 'https://' + acc.url);
}
