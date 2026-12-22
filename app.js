import * as C from './core.js';

const STORE = 'ledger-vault';
const LOCK_AFTER = 2 * 60e3;       // time in the background before the passcode is needed again
const AUTO_SYNC = 6 * 3600e3;
const $app = document.getElementById('app'), $cover = document.getElementById('cover'), $toast = document.getElementById('toast');
let state = null, vault = null, sample = false, range = '1Y', busy = false, hiddenAt = 0, session = 0;

/* ---------- helpers ---------- */
// Builds elements from text only, so nothing a bank sends can run as code.
function h(tag, props = {}, ...kids) {
  const [name, ...cls] = tag.split('.');
  const e = document.createElement(name || 'div');
  if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== 'list') e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...kids.flat().filter(x => x != null && x !== false));
  return e;
}
const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  e.append(...kids);
  return e;
}
const ICONS = {
  sync: 'M20 11a8 8 0 0 0-14.3-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14.3 4L20 15M20 20v-5h-5',
  gear: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M6 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  x: 'M6 6l12 12M18 6L6 18',
};
const icon = (name, label, onclick, cls = '') =>
  h('button.icon' + cls, { type: 'button', 'aria-label': label, onclick }, s('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: ICONS[name] })));

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const usd0 = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 });
const money = c => usd.format(c / 100).replace('-', '−');
const signed = c => (c > 0 ? '+' : '') + money(c);
const pct = p => p == null ? '' : `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p * 100).toFixed(1)}%`;
const niceDay = k => new Date(k + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const shortDay = k => new Date(k + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const when = t => {
  const d = new Date(t), time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return C.dayKey(d) === C.dayKey() ? `today at ${time}` : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
};
const label = a => a.nick || a.name;
let toastTimer;
function toast(t) { $toast.textContent = t; $toast.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $toast.classList.remove('on'), 3500); }

const readStore = () => { try { const b = JSON.parse(localStorage.getItem(STORE)); return C.isVault(b) ? b : null; } catch { return null; } };
// Saves run one after another, so an older copy can never land on top of a newer one.
let saving = Promise.resolve();
function save() {
  if (sample || !vault) return Promise.resolve();
  const st = state, v = vault, at = session;
  const job = saving.then(async () => { const blob = await C.seal(st, v); if (at === session || readStore()?.salt === v.salt) localStorage.setItem(STORE, JSON.stringify(blob)); });
  saving = job.catch(() => toast('Could not save. Your phone may be out of space.'));
  return job;
}
async function commit() { render(); try { await save(); } catch { /* toast already shown */ } }

function sheet(title, build) {
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove(), onclick: e => { if (e.target === d) d.close(); } });
  d.append(h('.dhead', {}, h('h2', {}, title), icon('x', 'Close', () => d.close())));
  d.append(...[build(d)].flat().filter(Boolean));
  document.body.append(d);
  d.showModal();
  return d;
}
const closeSheets = () => document.querySelectorAll('dialog').forEach(d => d.close());
const field = (text, input) => h('label', {}, text, input);
const input = (props = {}) => h('input', { autocomplete: 'off', ...props });
const moneyInput = (props = {}) => input({ inputMode: 'decimal', placeholder: '0.00', ...props });
const kindSelect = (value, kinds = Object.keys(C.KINDS)) => {
  const el = h('select', {}, kinds.map(k => h('option', { value: k }, C.KINDS[k])));
  el.value = value; return el;
};
function formOf(submit, button, ...kids) {
  const err = h('p.err', { role: 'alert' }), b = h('button.btn.main', { type: 'submit' }, button);
  return h('form', { onsubmit: async e => {
    e.preventDefault(); if (b.disabled) return;
    err.textContent = ''; b.disabled = true;
    try { await submit(); } catch (x) { err.textContent = x.message || 'Something went wrong.'; } finally { b.disabled = false; }
  } }, ...kids, err, b);
}
const need = (ok, msg) => { if (!ok) throw new Error(msg); };
const amount = (el, what) => { const c = C.toCents(el.value); need(c !== null, `Enter ${what} as a number, like 1250.00.`); return c; };
// Buttons that destroy something ask for a second tap.
function twice(text, confirm, act) {
  let armed = false;
  const b = h('button.btn.danger', { type: 'button', onclick: () => { if (armed) act(); else { armed = true; b.textContent = confirm; } } }, text);
  return b;
}

/* ---------- unlock ---------- */
function start() {
  closeSheets();
  session++; state = vault = null; sample = false;
  readStore() ? unlockScreen() : welcome();
}
function lock() { if (state) start(); }

function passFields() {
  const a = input({ type: 'password', autocomplete: 'new-password', required: true }), b = input({ type: 'password', autocomplete: 'new-password', required: true });
  return { a, b, els: [field('Passcode, 8 characters or more', a), field('Type it again', b)], check() {
    need(a.value.length >= 8, 'Use at least 8 characters.'); need(a.value === b.value, 'The two passcodes do not match.'); return a.value;
  } };
}
function welcome() {
  const p = passFields();
  $app.replaceChildren(h('.gate', {},
    h('h1', {}, 'Set your passcode'),
    h('p.soft', {}, 'Everything you add is encrypted on this phone with this passcode. It cannot be reset, so keep a copy somewhere safe.'),
    formOf(async () => {
      const v = await C.newVault(p.check());
      vault = v; state = C.emptyState(); session++;
      navigator.storage?.persist?.().catch(() => {});
      await save(); render();
    }, 'Create', ...p.els),
    restoreButton('Restore from a backup'),
    h('button.btn', { type: 'button', onclick: openSample }, 'Look around with sample data')));
}
function unlockScreen() {
  const p = input({ type: 'password', autocomplete: 'current-password', required: true });
  $app.replaceChildren(h('.gate', {}, h('h1', {}, 'Ledger'),
    formOf(async () => {
      const at = session; let r;
      try { r = await C.unseal(readStore(), p.value); } catch { p.select(); throw new Error('That passcode did not work.'); }
      if (at !== session) return;
      ({ state, vault } = r); session++; render(); autoSync();
    }, 'Unlock', field('Passcode', p)),
    h('details', {}, h('summary', {}, 'Forgot your passcode?'),
      h('p.soft.small', {}, 'It cannot be recovered. You can erase this app and start over. Your bank accounts are not affected.'),
      twice('Erase and start over', 'Tap again to erase everything', erase))));
  p.focus();
}
function erase() { session++; vault = null; localStorage.removeItem(STORE); start(); }

/* ---------- backup ---------- */
function restoreButton(text) {
  const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async () => {
    const f = file.files[0]; file.value = ''; if (!f) return;
    let blob = null; try { blob = JSON.parse(await f.text()); } catch { /* handled below */ }
    if (!C.isVault(blob)) return toast('That file is not a Ledger backup.');
    sheet('Restore backup', d => {
      const p = input({ type: 'password', autocomplete: 'current-password', required: true });
      return [h('p.soft', {}, 'This replaces everything now in the app on this phone.'), formOf(async () => {
        let r; try { r = await C.unseal(blob, p.value); } catch { throw new Error('That passcode does not open this backup.'); }
        await saving; session++; sample = false; ({ state, vault } = r); closeSheets(); await commit(); toast('Backup restored.');
      }, 'Restore', field('Passcode used for the backup', p))];
    });
  } });
  return h('div', {}, file, h('button.btn', { type: 'button', onclick: () => file.click() }, text));
}
const backup = () => handOver(localStorage.getItem(STORE), `ledger-backup-${C.dayKey()}.json`, 'application/json');
// Opens the share sheet with a file, or downloads it where sharing is not available.
async function handOver(text, name, type) {
  const f = new File([text], name, { type });
  if (navigator.canShare?.({ files: [f] })) { try { await navigator.share({ files: [f] }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  const u = URL.createObjectURL(f); h('a', { href: u, download: name }).click(); setTimeout(() => URL.revokeObjectURL(u), 60e3);
}

/* ---------- sync ---------- */
function autoSync() { if (state?.accessUrl && Date.now() - state.lastSync > AUTO_SYNC) sync(true); }
async function sync(quiet = false) {
  if (busy || !state?.accessUrl) return;
  if (!C.canSync(state)) { if (!quiet) toast('Daily refresh limit reached. Banks only update about once a day.'); return; }
  const at = session; busy = true; state.syncLog.push(Date.now()); render();
  let added = [];
  try {
    await save();
    const data = await C.fetchBalances(state.accessUrl);
    if (at !== session) return;
    added = C.merge(state, data);
    const q = C.purchaseQuery(state);
    if (q) {
      try {
        const tx = await C.fetchBalances(state.accessUrl, fetch, q.query);
        if (at !== session) return;
        C.applyPurchases(q.cards, tx);
      } catch { if (at !== session) return; for (const c of q.cards) c.a.since = null; }
    }
  } catch (e) {
    if (at !== session) return;
    state.errors = [e instanceof C.SyncError ? e.message : 'Something went wrong while refreshing.'];
  } finally { busy = false; if (at !== session && state) render(); }
  await commit();
  if (added.length && at === session) review(added);
}
function review(ids) {
  sheet('Check your new accounts', d => {
    const rows = ids.map(id => state.accounts.find(a => a.id === id)).filter(Boolean).map(a => {
      const usdOnly = a.currency === 'USD', sel = kindSelect(a.kind, usdOnly ? undefined : ['hidden']);
      return { a, sel, el: h('.group', {}, h('h3', {}, label(a)), h('p.soft.small', {}, a.inst + (usdOnly ? '' : `. Not in US dollars (${a.currency}), so it is left out.`)),
        h('.num', {}, money(Math.abs(C.latest(state, a.id)))), field('Show under', sel)) };
    });
    return [h('p.soft', {}, 'The app guessed where each account belongs. Fix any that are wrong.'), formOf(async () => {
      for (const r of rows) setKind(r.a, r.sel.value);
      d.close(); await commit();
    }, 'Done', rows.map(r => r.el))];
  });
}
// Moving an account between "money you have" and "money you owe" changes its sign.
function setKind(a, kind) {
  if (a.kind === kind) return;
  const was = C.OWED.has(a.kind);
  a.kind = kind;
  if (!a.key) { if (was !== C.OWED.has(kind)) C.flipAccount(state, a); return; }
  const v = C.latest(state, a.id);
  if ((C.OWED.has(kind) && v > 0) || ((kind === 'cash' || kind === 'asset' || kind === 'invest') && a.flip)) C.flipAccount(state, a);
}
function connect() {
  sheet('Connect your banks', d => {
    const t = input({ required: true, autocapitalize: 'off', spellcheck: false, placeholder: 'Paste the setup token' });
    return [
      h('p', {}, 'Balances come through SimpleFIN, a read-only service that costs $1.50 a month or $15 a year plus tax. It cannot move money.'),
      h('ol', {}, h('li', {}, 'Create a SimpleFIN account and link your banks there.'), h('li', {}, 'Create a setup token for a new app.'), h('li', {}, 'Copy the token and paste it here.')),
      h('p.soft.small', {}, 'SimpleFIN uses a company called MX to reach your banks. MX keeps your account data until you delete the connection on the SimpleFIN site.'),
      h('a.btn', { href: 'https://bridge.simplefin.org/simplefin/create', target: '_blank', rel: 'noopener noreferrer' }, 'Open SimpleFIN'),
      formOf(async () => {
        const at = session, access = await C.claim(t.value);
        need(at === session, 'The app locked while connecting. Create a new token and try again.');
        // Tokens work once, so save the connection before doing anything else.
        state.accessUrl = access; state.errors = []; await save(); d.close(); await sync();
      }, 'Connect', field('Setup token', t))];
  });
}

/* ---------- accounts ---------- */
function editAccount(a) {
  const manual = !a.key, owed = C.OWED.has(a.kind), now = C.latest(state, a.id);
  sheet(label(a), d => {
    const nick = input({ value: a.nick || (manual ? a.name : ''), placeholder: a.name });
    const kind = kindSelect(a.kind, a.currency && a.currency !== 'USD' ? ['hidden'] : undefined);
    const bal = moneyInput({ value: ((owed ? -now : now) / 100).toFixed(2) });
    const cost = moneyInput({ value: a.cost != null ? (a.cost / 100).toFixed(2) : '' });
    const flip = h('input', { type: 'checkbox', checked: a.flip });
    const cur = a.inst ? state.links[a.inst] : null;
    const mode = h('select', {}, h('option', { value: '' }, 'Not set up yet'), h('option', { value: 'shortcut' }, 'The bank\'s app'), h('option', { value: 'site' }, 'The bank\'s website'), h('option', { value: 'url' }, 'Another link'));
    mode.value = cur?.type || '';
    const target = input({ value: cur?.value || '', autocapitalize: 'off', spellcheck: false });
    const targetField = field('Shortcut name or link', target), help = h('p.soft.small');
    const upd = () => { const typed = mode.value === 'shortcut' || mode.value === 'url'; targetField.hidden = !typed;
      if (mode.value === 'shortcut' && !target.value) target.value = C.shortcutName(a.inst);
      help.textContent = mode.value === 'shortcut' ? 'In the Shortcuts app, make a shortcut with the "Open App" action, choose your bank\'s app, and give it a name. Type that exact name here.'
        : mode.value === 'url' ? 'Any https link, or an app link if you know it.' : mode.value === 'site' ? '' : 'The next time you tap this account, Ledger shows you how to set this up.'; };
    mode.onchange = upd; upd();
    const low = moneyInput({ value: a.low != null ? (a.low / 100).toFixed(2) : '' });
    const pd = input({ type: 'date', max: C.dayKey() }), pv = moneyInput();
    return [
      !manual && h('p.soft.small', {}, `${a.inst}. Balance from ${when(a.asOf || state.lastSync)}.`),
      formOf(async () => {
        const c = manual ? amount(bal, 'the value') : null, cc = a.kind === 'asset' && cost.value.trim() ? amount(cost, 'the purchase price') : null;
        if (a.inst && (mode.value === 'shortcut' || mode.value === 'url')) { need(target.value.trim(), 'Enter the shortcut name or link.'); need(mode.value !== 'url' || C.safeLink(target.value), 'Enter a full link, starting with https://'); }
        const lo = a.kind === 'cash' && low.value.trim() ? amount(low, 'the limit') : null;
        if (manual) { need(nick.value.trim(), 'Enter a name.'); a.name = nick.value.trim(); a.nick = ''; if (c !== (owed ? -now : now)) C.record(state, a.id, owed ? -c : c); }
        else a.nick = nick.value.trim();
        if (a.kind === 'asset') a.cost = cc;
        if (a.kind === 'cash') a.low = lo;
        if (!manual && flip.checked !== a.flip) C.flipAccount(state, a);
        setKind(a, kind.value);
        if (a.inst) { if (mode.value) state.links[a.inst] = { type: mode.value, value: target.value.trim() }; else delete state.links[a.inst]; }
        d.close(); await commit();
      }, 'Save',
        field('Name', nick), manual && field(owed ? 'Amount you owe now' : 'Value now', bal), field('Show under', kind),
        a.kind === 'asset' && field('What you paid (optional)', cost),
        a.kind === 'cash' && field('Warn me when it drops below (optional)', low),
        a.kind === 'card' && h('button.btn', { type: 'button', onclick: () => { d.close(); cardPayments(); } }, 'Card payment details'),
        !manual && h('label.check', {}, flip, 'Balance shows with the wrong sign'),
        a.inst && field(`Tapping any ${a.inst} account opens`, mode), a.inst && targetField, a.inst && help),
      h('details', {}, h('summary', {}, 'Add a past balance'),
        h('p.soft.small', {}, 'Use old statements to start your net worth history earlier.'),
        formOf(async () => {
          need(pd.value && pd.value <= C.dayKey(), 'Choose a date that is not in the future.');
          const c = amount(pv, 'the balance'); C.record(state, a.id, owed ? -c : c, pd.value); pv.value = ''; await commit(); toast('Past balance added.');
        }, 'Add', field('Date', pd), field(owed ? 'Amount you owed' : 'Balance', pv))),
      h('details', {}, h('summary', {}, manual ? 'Delete' : 'Remove from this app'),
        h('p.soft.small', {}, manual ? 'This also deletes its history.' : 'This also deletes its history. It will come back at the next refresh while your bank is connected. To leave it out for good, choose Hidden instead.'),
        twice(manual ? 'Delete this' : 'Remove', 'Tap again to confirm', async () => {
          state.accounts = state.accounts.filter(x => x !== a); delete state.hist[a.id]; state.flows = state.flows.filter(f => f.acc !== a.id); d.close(); await commit();
        }))];
  });
}
// First tap on a bank's account: set up a one-time Shortcut that opens its app.
function setupOpen(a) {
  const name = C.shortcutName(a.inst), site = C.linkFor(state, a), bank = name.slice(5);
  sheet(`Open the ${bank} app`, d => {
    const pick = (type, value) => async () => { state.links[a.inst] = { type, value }; d.close(); await commit(); toast(type === 'shortcut' ? `Done. Tap a ${bank} account to open the app.` : `${bank} accounts will open the website.`); };
    return [
      h('p', {}, `iPhones do not let Ledger open the ${bank} app directly. A Shortcut can. You set it up once for each bank.`),
      h('ol', {},
        h('li', {}, 'Tap "Make the Shortcut" below. The Shortcuts app opens with a new, empty shortcut.'),
        h('li', {}, 'Search for the action "Open App" and add it.'),
        h('li', {}, `Tap the word "App" in that action and choose ${bank}.`),
        h('li', {}, 'Tap the name at the top, choose Rename, and name it exactly:', h('p', {}, h('b', {}, name))),
        h('li', {}, 'Tap Done, come back to Ledger, and tap "I made it".')),
      h('button.btn', { type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(name); toast('Name copied.'); } catch { toast('Could not copy. Type the name instead.'); } } }, 'Copy the name'),
      h('a.btn', { href: 'shortcuts://create-shortcut' }, 'Make the Shortcut'),
      h('button.btn.main', { type: 'button', onclick: pick('shortcut', name) }, 'I made it'),
      site && h('button.btn', { type: 'button', onclick: pick('site', '') }, 'Use the website instead')];
  });
}
function addManual(kind) {
  sheet('Add ' + ({ asset: 'an asset', card: 'a card', cash: 'an account', invest: 'an account', loan: 'a loan' })[kind], d => {
    const name = input({ required: true, placeholder: { asset: 'House', loan: 'Mortgage' }[kind] || '' }), k = kindSelect(kind, ['cash', 'card', 'invest', 'asset', 'loan']);
    const v = moneyInput({ required: true }), cost = moneyInput(), inst = input({ placeholder: 'Bank name' });
    const vl = h('label', {}, h('span'), v), costF = field('What you paid (optional)', cost), instF = field('Bank (optional)', inst);
    const upd = () => { vl.firstChild.textContent = C.OWED.has(k.value) ? 'Amount you owe now' : 'Value now'; costF.hidden = k.value !== 'asset'; instF.hidden = k.value === 'asset'; };
    k.onchange = upd; upd();
    return formOf(async () => {
      need(name.value.trim(), 'Enter a name.');
      const c = amount(v, 'the value'), cc = k.value === 'asset' && cost.value.trim() ? amount(cost, 'the purchase price') : null;
      const a = { id: crypto.randomUUID(), name: name.value.trim(), nick: '', kind: k.value, inst: k.value === 'asset' ? '' : inst.value.trim(), url: '', currency: 'USD', flip: false, cost: cc };
      state.accounts.push(a); C.record(state, a.id, C.OWED.has(a.kind) ? -c : c); d.close(); await commit();
    }, 'Add', field('Name', name), field('Type', k), vl, costF, instF);
  });
}
// Due day, statement day and paying account for every card, on one screen.
function cardPayments() {
  const cards = state.accounts.filter(a => a.kind === 'card'), cash = state.accounts.filter(a => a.kind === 'cash');
  sheet('Card payment details', d => {
    const day = v => input({ inputMode: 'numeric', placeholder: 'For example 15', value: v || '' });
    const read = (el, what, a) => { const t = el.value.trim(); if (!t) return null; need(/^\d{1,2}$/.test(t) && +t >= 1 && +t <= 31, `${label(a)}: enter the ${what} as a number from 1 to 31.`); return +t; };
    const rows = cards.map(a => {
      const due = day(a.dueDay), close = day(a.closeDay), from = h('select', {}, h('option', { value: '' }, 'I pay it myself'), cash.map(c => h('option', { value: c.id }, label(c))));
      from.value = C.payer(state, a)?.id || '';
      return { a, due, close, from };
    });
    // Choosing an account for one card fills in the cards not set yet.
    rows.forEach(r => { r.touched = !!r.from.value; r.from.onchange = () => { r.touched = true; rows.forEach(o => { if (!o.touched) o.from.value = r.from.value; }); }; });
    return [h('p.soft', {}, 'Ledger uses the statement closing day to work out how much each autopay will take. It is on your statement. Without it, you see the most it could be.'),
      formOf(async () => {
        const vals = rows.map(r => ({ r, due: read(r.due, 'due day', r.a), close: read(r.close, 'closing day', r.a) }));
        for (const { r, due, close } of vals) need(due || (!close && !r.from.value) || !r.touched, `${label(r.a)}: add the due day too.`);
        let fetchNeeded = false;
        for (const { r, due, close } of vals) {
          const a = r.a;
          if (due !== (a.dueDay || null)) { a.dueDay = due; a.dueSince = C.dayKey(); a.paidFor = null; }
          if (close !== (a.closeDay || null)) { a.closeDay = close; a.since = null; if (close && a.key) fetchNeeded = true; }
          a.payFrom = due && r.from.value ? r.from.value : null;
        }
        d.close(); await commit(); if (fetchNeeded) sync(true);
      }, 'Save', rows.map(r => h('.group', {}, h('h3', {}, label(r.a)),
        field('Payment due day', r.due), field('Statement closing day', r.close), field('Paid automatically from', r.from),
        h('button.btn', { type: 'button', onclick: () => {
          try { const v = read(r.due, 'due day', r.a); need(v, 'Enter the due day first.'); handOver(C.reminderFile(label(r.a), v), 'payment-reminder.ics', 'text/calendar'); } catch (e) { toast(e.message); }
        } }, 'Add a monthly reminder to Calendar'))))];
  });
}
function flowsSheet() {
  const inv = state.accounts.filter(a => a.kind === 'invest');
  sheet('Deposits and withdrawals', d => {
    const acc = h('select', {}, inv.map(a => h('option', { value: a.id }, label(a)))), dir = h('select', {}, h('option', { value: '1' }, 'Deposit'), h('option', { value: '-1' }, 'Withdrawal'));
    const day = input({ type: 'date', value: C.dayKey(), max: C.dayKey() }), v = moneyInput(), list = h('div');
    const draw = () => list.replaceChildren(...[...state.flows].sort((a, b) => b.day.localeCompare(a.day)).map(f => h('.row', {},
      h('.open', {}, h('.who', {}, h('b', {}, label(state.accounts.find(a => a.id === f.acc) || { name: 'Account' })), h('span.soft.small', {}, niceDay(f.day))), h('.amt.num', {}, signed(f.cents))),
      icon('x', 'Delete this entry', async () => { state.flows = state.flows.filter(x => x !== f); draw(); await commit(); }))));
    draw();
    return [h('p.soft', {}, 'Record money you add to or take out of investments, including employer contributions. Otherwise a deposit would look like a gain.'),
      formOf(async () => {
        const c = amount(v, 'the amount'); need(c > 0, 'Enter an amount above zero.'); need(day.value && day.value <= C.dayKey(), 'Choose a date that is not in the future.');
        state.flows.push({ id: crypto.randomUUID(), acc: acc.value, day: day.value, cents: c * Number(dir.value) }); v.value = ''; draw(); await commit();
      }, 'Add', field('Account', acc), field('Type', dir), field('Date', day), field('Amount', v)), h('.group.card', {}, list)];
  });
}

/* ---------- settings ---------- */
function settings() {
  sheet('Settings', d => sample ? [h('p', {}, 'You are looking at made-up sample data. Nothing here is saved.'), h('button.btn.main', { type: 'button', onclick: start }, 'Leave sample data')] : [
    h('.group', {}, h('h3', {}, 'Bank connection'), state.accessUrl
      ? [h('p.soft.small', {}, state.lastSync ? `Last refreshed ${when(state.lastSync)}.` : 'Connected.'),
        twice('Disconnect', 'Tap again to disconnect', async () => { state.accessUrl = null; state.errors = []; d.close(); await commit(); toast('Disconnected here. Also delete the connection on the SimpleFIN site.'); })]
      : h('button.btn', { type: 'button', onclick: () => { d.close(); connect(); } }, 'Connect your banks')),
    h('.group', {}, h('h3', {}, 'Accounts you update yourself'), h('p.soft.small', {}, 'For anything SimpleFIN cannot reach.'),
      h('button.btn', { type: 'button', onclick: () => { d.close(); addManual('cash'); } }, 'Add an account by hand')),
    state.accounts.some(a => a.kind === 'hidden') && h('.group', {}, h('h3', {}, 'Hidden accounts'),
      state.accounts.filter(a => a.kind === 'hidden').map(a => h('button.btn', { type: 'button', onclick: () => { d.close(); editAccount(a); } }, label(a)))),
    h('.group', {}, h('h3', {}, 'Backup'), h('p.soft.small', {}, 'Backups stay encrypted with your passcode. Deleting this app from your phone deletes its data, so save one now and then.'),
      h('button.btn', { type: 'button', onclick: backup }, 'Save a backup'), restoreButton('Restore from a backup')),
    h('.group', {}, h('h3', {}, 'Security'), h('button.btn', { type: 'button', onclick: () => { d.close(); changePass(); } }, 'Change passcode'),
      h('button.btn', { type: 'button', onclick: lock }, 'Lock now'), twice('Erase everything', 'Tap again to erase everything', erase))]);
}
function changePass() {
  sheet('Change passcode', d => { const old = input({ type: 'password', autocomplete: 'current-password', required: true }), p = passFields();
    return [h('p.soft.small', {}, 'Older backups still open with the passcode you had when you saved them.'), formOf(async () => {
      const next = p.check(), at = session; await saving;
      try { await C.unseal(readStore(), old.value); } catch { throw new Error('Your current passcode is not right.'); }
      const v = await C.newVault(next); need(at === session, 'The app locked. Try again.');
      vault = v; await save(); d.close(); toast('Passcode changed.');
    }, 'Change', field('Current passcode', old), ...p.els)]; });
}

/* ---------- dashboard ---------- */
function paymentLine(a) {
  const p = C.nextPayment(state, a), from = C.payer(state, a), day = p && shortDay(p.due);
  if (!p) return null;
  if (p.open) return `Next payment ${day}, statement not closed yet`;
  if (!p.cents) return `Nothing left to pay for ${day}`;
  return `${from ? 'Autopay' : 'You pay'} ${p.exact ? 'about' : 'up to'} ${money(p.cents)} by ${day}`;
}
function row(a) {
  const v = C.latest(state, a.id), owed = C.OWED.has(a.kind), unset = a.kind !== 'asset' && a.inst && !state.links[a.inst], link = a.kind === 'asset' || unset ? null : C.linkFor(state, a);
  const stale = a.key && state.lastSync && a.asOf && Date.now() - a.asOf > 4 * 864e5;
  const gain = a.kind === 'asset' && a.cost > 0 ? (v - a.cost) / a.cost : null;
  const pay = paymentLine(a);
  const sub = [a.inst, stale && `from ${when(a.asOf)}`].filter(Boolean).join(', ');
  const body = [h('.who', {}, h('b', {}, label(a)), sub && h('span.soft.small', {}, sub), pay && h('.small', {}, pay)),
    h('.amt.num', {}, money(owed ? Math.abs(v) : v), owed && v > 0 ? h('span.small.good', {}, 'credit') : gain != null && h('span.small.soft', {}, `${pct(gain) || '0.0%'} since bought`))];
  return h('.row', {}, link
    ? h('a.open', { href: link, rel: 'noopener noreferrer', ...(link.startsWith('https:') ? { target: '_blank' } : {}) }, body)
    : h('button.open', { type: 'button', onclick: () => unset ? setupOpen(a) : editAccount(a) }, body),
    icon('more', `Edit ${label(a)}`, () => editAccount(a)));
}
function section(kind, title, empty, cls = '') {
  const list = state.accounts.filter(a => a.kind === kind), t = C.total(state, list);
  return h('section' + cls, {}, h('.head', {}, h('h2', {}, title), h('span.num', {}, money(C.OWED.has(kind) ? -t + 0 : t))),
    h('.card', {}, list.length ? list.map(row) : h('p.empty', {}, empty)),
    kind === 'card' && list.length > 0 && h('button.btn', { type: 'button', onclick: cardPayments }, 'Card payment details'),
    (kind === 'asset' || kind === 'loan' || !state.accessUrl) && h('button.btn', { type: 'button', onclick: () => addManual(kind) }, { cash: 'Add an account', card: 'Add a card', invest: 'Add an account', asset: 'Add an asset', loan: 'Add a loan' }[kind]));
}
function attentionBox() {
  const list = C.attention(state);
  if (!list.length) return null;
  const phrase = ({ type, a, days, due, short, exact }) => type === 'short' ? `${label(a)} may be ${exact ? 'about' : 'up to'} ${money(short)} short for card payments through ${shortDay(due)}`
    : type === 'low' ? `${label(a)} is below ${money(a.low)}`
    : `${label(a)} payment ${days > 1 ? `due in ${days} days` : days === 1 ? 'due tomorrow' : days === 0 ? 'due today' : `was due ${niceDay(due)}`}`;
  return h('section', {}, h('.head', {}, h('h2', {}, 'Needs attention')), h('.card', {}, list.map(x => h('.row.attn', {}, h('span', {}, phrase(x)),
    x.type === 'due' && h('button', { type: 'button', 'aria-label': `Mark ${label(x.a)} as paid`, onclick: async () => { x.a.paidFor = x.due; await commit(); toast('Marked as paid until next month.'); } }, 'Paid')))));
}
function render() {
  if (!state) return;
  const y = scrollY;
  $app.replaceChildren(...[
    h('.top', {}, h('p.soft.small', {}, sample ? 'Sample data' : busy ? 'Refreshing…' : state.lastSync ? `Refreshed ${when(state.lastSync)}` : ''),
      state.accessUrl && Object.assign(icon('sync', 'Refresh balances', () => sync(), busy ? '.spin' : ''), { disabled: busy }), icon('gear', 'Settings', settings)),
    state.errors.length && h('.notice', { role: 'alert' }, h('b', {}, 'Some balances may be out of date'), state.errors.map(e => h('p.small', {}, e))),
    attentionBox(),
    section('cash', 'Checking & savings', 'Your checking and savings accounts will show here.', '.first'),
    !state.accessUrl && !sample && h('section', {}, h('button.btn.main', { type: 'button', onclick: connect }, 'Connect your banks')),
    section('card', 'Owed on credit cards', 'What you owe on each card will show here.'),
    section('invest', 'Investments & retirement', 'Your Vanguard and other investment accounts will show here.'),
    section('asset', 'Assets', 'Add your house, other property and cars.'),
    section('loan', 'Loans', 'Add a mortgage or car loan so your net worth is right.'),
    worth()].filter(Boolean));
  scrollTo(0, y);
}
function worth() {
  const accts = C.counted(state), first = C.firstDay(state, accts), to = C.dayKey();
  const now = C.total(state, accts);
  if (!first) return h('section', {}, h('.head', {}, h('h2', {}, 'Net worth')), h('.card', {}, h('p.empty', {}, 'Your net worth and its growth will show here once you add an account.')));
  const from = C.rangeStart(range, first, to), ch = C.change(state, accts, from, to), pts = C.series(state, accts, from, to);
  const inv = accts.filter(a => a.kind === 'invest'), iFirst = C.firstDay(state, inv);
  const ret = iFirst ? C.investReturn(state, inv, C.rangeStart(range, iFirst, to), to) : null;
  const tone = c => c > 0 ? '.good' : c < 0 ? '.bad' : '';
  const stat = (t, sub, c, p) => h('div', {}, h('dt', {}, t, h('.soft.small', {}, sub)), h('dd.num' + tone(c), {}, signed(c), h('div', {}, pct(p))));
  return h('section', {}, h('.head', {}, h('h2', {}, 'Net worth')), h('.card.worth', {},
    h('.hero.num', {}, money(now)),
    h('.seg', { role: 'group', 'aria-label': 'Time range' }, ['1M', '3M', 'YTD', '1Y', 'All'].map(r => h('button', { type: 'button', 'aria-pressed': String(r === range), onclick: () => { range = r; render(); } }, r))),
    first < to ? chart(pts) : h('p.soft', {}, 'Tracking starts today. The chart fills in each day you open the app, or you can add past balances from an account\'s ••• menu.'),
    h('dl.stats', {}, stat('Net worth change', `Since ${niceDay(from)}`, ch.cents, ch.pct),
      ret && stat('Investment return', 'Not counting deposits you recorded', ret.gain, ret.pct)),
    inv.length > 0 && h('button.btn', { type: 'button', onclick: flowsSheet }, 'Deposits and withdrawals'),
    h('details', {}, h('summary', {}, 'Show as a table'), h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Net worth'))),
      h('tbody', {}, [...pts].reverse().slice(0, 400).map(p => h('tr', {}, h('td', {}, niceDay(p.day)), h('td.num', {}, money(p.cents)))))))));
}
function chart(pts) {
  const W = 340, H = 170, T = 14, B = 24, x0 = C.dayNum(pts[0].day), x1 = C.dayNum(pts.at(-1).day);
  let lo = Math.min(...pts.map(p => p.cents)), hi = Math.max(...pts.map(p => p.cents));
  const pad = Math.max((hi - lo) * .12, 100); lo -= pad; hi += pad;
  const X = d => (C.dayNum(d) - x0) / Math.max(1, x1 - x0) * W, Y = c => T + (1 - (c - lo) / (hi - lo)) * (H - T - B);
  const read = h('p.read.small.soft', {}, 'Touch the chart to see a date'), line = s('line', { class: 'x', y1: T, y2: H - B, visibility: 'hidden' }), dot = s('circle', { class: 'd', r: 5, cx: X(pts.at(-1).day), cy: Y(pts.at(-1).cents) });
  const a = Math.max(...pts.map(p => p.cents)), b = Math.min(...pts.map(p => p.cents));
  const grid = (a === b ? [a] : [a, b]).flatMap(c => [s('line', { class: 'g', x1: 0, x2: W, y1: Y(c), y2: Y(c) }), s('text', { x: 0, y: Y(c) + (c === a ? -5 : 15) }, usd0.format(c / 100))]);
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `Net worth from ${money(pts[0].cents)} on ${niceDay(pts[0].day)} to ${money(pts.at(-1).cents)} on ${niceDay(pts.at(-1).day)}` },
    ...grid, s('path', { class: 'l', d: pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.day).toFixed(1)} ${Y(p.cents).toFixed(1)}`).join('') }), line, dot,
    s('text', { x: 0, y: H - 4 }, niceDay(pts[0].day)), s('text', { x: W, y: H - 4, 'text-anchor': 'end' }, niceDay(pts.at(-1).day)));
  const move = e => {
    const r = svg.getBoundingClientRect(), x = (e.clientX - r.left - (r.width - r.height * W / H > 0 ? (r.width - r.height * W / H) / 2 : 0)) / Math.min(r.width / W, r.height / H);
    const p = pts.reduce((m, q) => Math.abs(X(q.day) - x) < Math.abs(X(m.day) - x) ? q : m);
    line.setAttribute('x1', X(p.day)); line.setAttribute('x2', X(p.day)); line.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', X(p.day)); dot.setAttribute('cy', Y(p.cents)); read.textContent = `${niceDay(p.day)}: ${money(p.cents)}`;
  };
  return h('.chart', { onpointerdown: move, onpointermove: move }, read, svg);
}

/* ---------- sample data, never saved ---------- */
function openSample() {
  const st = C.emptyState(), today = C.dayNum(C.dayKey());
  const add = (kind, name, inst, end, begin, extra = {}) => {
    const a = { id: crypto.randomUUID(), name, nick: '', kind, inst, url: '', currency: 'USD', flip: false, ...extra }; st.accounts.push(a);
    for (let i = 0; i <= 52; i++) C.record(st, a.id, i === 52 ? end * 100 : Math.round((begin + (end - begin) * i / 52 + Math.sin(i * 1.7 + st.accounts.length) * Math.abs(end) * (kind === 'invest' ? .012 : kind === 'cash' ? .03 : 0)) * 100), C.numDay(today - (52 - i) * 7));
    return a.id;
  };
  add('cash', 'Everyday Checking', 'Navy Federal', 4210, 3900); add('cash', 'Savings', 'Navy Federal', 18500, 14000);
  add('card', 'Cash Rewards Card', 'Navy Federal', -1284, -900); add('card', 'Travel Card', 'Navy Federal', -642, -1500);
  const r = add('invest', 'Roth IRA', 'Vanguard', 64200, 52000); add('invest', 'Brokerage', 'Vanguard', 38900, 33500); add('invest', '401(k)', 'Vanguard', 121000, 104000);
  add('asset', 'House', '', 415000, 402000, { cost: 35000000 }); add('asset', 'Car', '', 19500, 23000, { cost: 3100000 }); add('loan', 'Mortgage', '', -268000, -275000);
  const soon = new Date(); soon.setDate(soon.getDate() + 4);
  const biz = add('cash', 'Business Checking', 'Chase', 900, 1500);
  for (const [n, cents] of [['Cash Rewards Card', 20000], ['Travel Card', 5000]]) {
    const a = st.accounts.find(x => x.name === n), closed = new Date(); closed.setDate(closed.getDate() - 21);
    Object.assign(a, { dueDay: soon.getDate(), closeDay: closed.getDate(), payFrom: biz, dueSince: C.dayKey() });
    a.since = { close: C.nextPayment(st, a).close, cents };
  }
  st.flows.push({ id: '1', acc: r, day: C.numDay(today - 180), cents: 600000 });
  session++; vault = null; sample = true; state = st; render(); scrollTo(0, 0);
}

/* ---------- lifecycle ---------- */
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); if (state && !sample) $cover.hidden = false; return; }
  if (state && !sample && Date.now() - hiddenAt > LOCK_AFTER) lock(); else autoSync();
  $cover.hidden = true;
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
start();
