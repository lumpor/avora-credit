'use strict';
const VERSION = '1.1.0';

/* ---------- small helpers ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '')); return isFinite(n) ? n : 0; };
const sum = (arr, f = x => x) => arr.reduce((s, x) => s + f(x), 0);
const peso = n => '₱' + Math.round(n || 0).toLocaleString('en-PH');
const isHundreds = n => n > 0 && n % 100 === 0;

// Small line icons shown inside buttons.
const ICONS = {
  plus: '<path d="M12 5v14 M5 12h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  cash: '<path d="M3 7h18v10H3z M6 10v4 M18 10v4"/><circle cx="12" cy="12" r="2.5"/>',
  back: '<path d="M9 14l-5-5 5-5 M4 9h11a5 5 0 0 1 0 10h-3"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z M14 6l4 4"/>',
  lock: '<path d="M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 7 0v3"/>',
  unlock: '<path d="M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 6.6-1.6"/>',
  trash: '<path d="M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  image: '<path d="M4 5h16v14H4z M4 16l5-5 4 4 3-3 4 4"/><circle cx="9" cy="9" r="1.5"/>',
  download: '<path d="M12 4v11 M7 10l5 5 5-5 M5 20h14"/>',
  personPlus: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6 M19 8v6 M16 11h6"/>',
};
const ic = name => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

/* ---------- dates (all stored as local 'YYYY-MM-DD' strings) ---------- */
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d || 1); };
const today = () => iso(new Date());
const addDays = (s, n) => { const d = parseDate(s); d.setDate(d.getDate() + n); return iso(d); };
const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);
const monthOf = s => s.slice(0, 7);
const thisMonth = () => monthOf(today());
const addMonths = (m, n) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const fmtDate = s => {
  if (!s) return '—';
  const opts = { weekday: 'short', day: 'numeric', month: 'short' };
  if (s.slice(0, 4) !== today().slice(0, 4)) opts.year = 'numeric';
  return parseDate(s).toLocaleDateString('en-PH', opts);
};
const fmtMonth = m => parseDate(m + '-01').toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
const weekday = s => parseDate(s).toLocaleDateString('en-PH', { weekday: 'long' });

/* ---------- database (IndexedDB, everything except photos is kept in memory) ---------- */
const STORES = ['borrowers', 'loans', 'payments', 'photos', 'meta', 'outbox'];
const S = { borrowers: new Map(), loans: new Map(), payments: new Map() };
let db;
let meta = { id: 'meta', syncKey: '', syncUser: '', lastSync: null, hideInstall: false };

function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('avoracredit', 1);
    r.onupgradeneeded = () => {
      for (const s of STORES) {
        if (r.result.objectStoreNames.contains(s)) continue;
        const os = r.result.createObjectStore(s, { keyPath: 'id' });
        if (s === 'photos') os.createIndex('loanId', 'loanId');
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const store = (name, mode = 'readonly') => db.transaction(name, mode).objectStore(name);
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

async function loadAll() {
  for (const k of Object.keys(S)) S[k] = new Map((await req(store(k).getAll())).map(o => [o.id, o]));
  const m = await req(store('meta').get('meta'));
  if (m) meta = { ...meta, ...m };
}
async function put(name, obj) {
  if (S[name]) S[name].set(obj.id, obj);
  await req(store(name, 'readwrite').put(obj));
  await enqueue(name, 'put', obj.id, withNames(name, obj));
}
async function del(name, id) {
  if (S[name]) S[name].delete(id);
  await req(store(name, 'readwrite').delete(id));
  await enqueue(name, 'delete', id);
}
const saveMeta = () => req(store('meta', 'readwrite').put(meta));

/* ---------- loan rules ---------- */
// Every loan is the same kind: interest is paid every week, and the loan itself is paid back
// whenever the borrower can. Weekly interest depends on what is still owed, rounded UP to the
// next ₱1,000: 1k → ₱20, 2k → ₱30, 3k → ₱40, 4k → ₱60, 5k → ₱80, then +₱20 per extra ₱1,000.
const RATES = [0, 20, 30, 40, 60, 80];
const STANDARD = [1000, 2000, 3000, 4000, 5000];
function weeklyInterest(owed) {
  if (owed <= 0) return 0;
  const k = Math.ceil(owed / 1000);
  return k < RATES.length ? RATES[k] : RATES[RATES.length - 1] + 20 * (k - (RATES.length - 1));
}

const bName = l => S.borrowers.get(l.borrowerId)?.name || '?';
const loansOf = bid => [...S.loans.values()].filter(l => l.borrowerId === bid).sort((a, b) => b.startDate.localeCompare(a.startDate));
const loanPayments = id => [...S.payments.values()].filter(p => p.loanId === id).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
const isInterest = p => p.kind !== 'principal';

// What is still owed before day `d` (repayments made on `d` itself count from the next week).
const owedBefore = (l, d) => l.principal - sum(loanPayments(l.id).filter(p => !isInterest(p) && p.date < d), p => p.amount);
const interestOn = (l, d) => weeklyInterest(owedBefore(l, d));
const isDueDay = (l, d) => d >= l.firstDue && daysBetween(l.firstDue, d) % 7 === 0;

// Interest that should have been paid by the end of day `upto`.
function interestDueBy(l, upto) {
  let total = 0;
  for (let d = l.firstDue; d <= upto; d = addDays(d, 7)) total += interestOn(l, d);
  return total;
}

// Interest payments are matched to the weeks in order: arrears are covered first, and money
// received early counts for the coming week. A week is paid once everything up to it is paid.
const weekCovered = (l, d) => sum(loanPayments(l.id).filter(isInterest), p => p.amount) >= interestDueBy(l, d);
// First interest day on or after `from`.
const nextDueDay = (l, from) => (from <= l.firstDue ? l.firstDue : addDays(l.firstDue, 7 * Math.ceil(daysBetween(l.firstDue, from) / 7)));

function loanStats(l) {
  const pays = loanPayments(l.id);
  const interestPaid = sum(pays.filter(isInterest), p => p.amount);
  const paidBack = sum(pays.filter(p => !isInterest(p)), p => p.amount);
  const owed = Math.max(0, l.principal - paidBack);
  const weekly = weeklyInterest(owed);
  const behind = l.closed ? 0 : Math.max(0, interestDueBy(l, addDays(today(), -1)) - interestPaid);
  return {
    pays, interestPaid, paidBack, owed, weekly, behind,
    missed: weekly > 0 ? Math.ceil(behind / weekly - 0.001) : 0,
    lastPayment: pays.length ? pays[pays.length - 1].date : null,
  };
}

// What should be collected from loan `l` on day `d` (null if nothing is due that day).
function dueEntry(l, d) {
  const paidThatDay = loanPayments(l.id).filter(p => p.date === d);
  const st = loanStats(l);
  if (paidThatDay.length) return { loan: l, st, amount: sum(paidThatDay, p => p.amount), paid: sum(paidThatDay, p => p.amount) };
  if (l.closed || !isDueDay(l, d)) return null;
  const amount = interestOn(l, d);
  if (amount <= 0) return null;
  if (weekCovered(l, d)) return { loan: l, st, amount, paid: amount, early: true };
  return { loan: l, st, amount, paid: 0 };
}

// Close a loan once it is fully paid back (and reopen it if that payment is removed again).
async function refreshStatus(l) {
  l = S.loans.get(l.id);
  if (!l) return;
  const done = loanStats(l).owed <= 0;
  if (done && !l.closed) {
    await put('loans', { ...l, closed: true, autoClosed: true, closedOn: today() });
    toast(`${bName(l)}'s loan is fully paid back ✓`);
  } else if (!done && l.closed && l.autoClosed) {
    await put('loans', { ...l, closed: false, autoClosed: false, closedOn: null });
  }
}

/* ---------- UI plumbing ---------- */
const view = $('#view');
const UI = { lastHash: null, after: null, urls: [], backHref: null, installEvt: null };

function setHeader(title, back) {
  $('#title').textContent = title;
  UI.backHref = back || null;
  $('#back').hidden = !back;
}
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}
function openSheet(html) {
  const s = $('#sheet');
  s.innerHTML = `<div class="sheet-bg" data-act="closeSheet"></div><div class="sheet-card">${html}</div>`;
  s.hidden = false;
}
function closeSheet() { const s = $('#sheet'); s.hidden = true; s.innerHTML = ''; }
const go = hash => { location.hash = hash; };
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const PAGES = {
  collect: a => pageCollect(a[0] || today()),
  loans: () => pageLoans(),
  borrower: a => pageBorrower(a[0]),
  loan: a => pageLoan(a[0]),
  'loan-new': a => pageLoanForm(null, a[0]),
  'loan-edit': a => pageLoanForm(a[0]),
  stats: a => pageStats(a[0] || thisMonth()),
  settings: () => pageSettings(),
};
const TAB_OF = { borrower: 'loans', loan: 'loans', 'loan-new': 'loans', 'loan-edit': 'loans' };

function render() {
  const hash = location.hash.slice(1) || 'collect';
  const [name, ...args] = hash.split('/').map(decodeURIComponent);
  const page = PAGES[name] ? name : 'collect';
  document.querySelectorAll('#tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === (TAB_OF[page] || page)));
  UI.urls.forEach(u => URL.revokeObjectURL(u)); UI.urls = [];
  UI.after = null;
  view.innerHTML = PAGES[page](args);
  if (UI.lastHash !== hash) { window.scrollTo(0, 0); UI.lastHash = hash; }
  if (UI.after) UI.after();
}
const notFound = () => { setHeader('Not found', '#collect'); return `<div class="card">This item no longer exists.</div>`; };

/* ---------- page: collect ---------- */
function installTip() {
  if (isStandalone() || meta.hideInstall) return '';
  return `<div class="card tip"><b>Add this app to your home screen</b>
    <p>${isIOS() ? 'In Safari tap the Share button, then “Add to Home Screen”.' : 'In Chrome tap the ⋮ menu, then “Install app” or “Add to Home screen”.'}
    Then always open it from the home screen icon.</p>
    <div class="btns">${UI.installEvt ? `<button class="btn" data-act="install">${ic('download')}Install now</button>` : ''}
    <button class="btn ghost" data-act="hideInstall">OK, got it</button></div></div>`;
}

function pageCollect(d) {
  setHeader('Collect');
  const entries = [...S.loans.values()].map(l => dueEntry(l, d)).filter(Boolean)
    .sort((a, b) => bName(a.loan).localeCompare(bName(b.loan)));
  const expected = sum(entries, e => e.paid || e.amount);
  const collected = sum(entries, e => e.paid);
  const nPaid = entries.filter(e => e.paid).length;
  const isToday = d === today();
  const rows = entries.map(e => {
    const l = e.loan;
    const info = [`${peso(e.st.owed)} owed`];
    if (e.st.behind > 0) info.push(`<span class="bad">behind ${peso(e.st.behind)}</span>`);
    const right = e.early
      ? `<a class="btn small paidbtn" href="#loan/${l.id}">✓ Paid early</a>`
      : e.paid
      ? `<button class="btn small paidbtn" data-act="unpay" data-loan="${l.id}" data-date="${d}">✓ ${peso(e.paid)}</button>`
      : `<button class="btn small ghost" data-act="payOther" data-loan="${l.id}" data-date="${d}" data-amount="${e.amount}">Other</button>
         <button class="btn small" data-act="pay" data-loan="${l.id}" data-date="${d}" data-amount="${e.amount}">${ic('check')}Paid ${peso(e.amount)}</button>`;
    return `<div class="item ${e.paid ? 'paid' : ''}">
      <a class="item-main" href="#loan/${l.id}"><b>${esc(bName(l))}</b><small>${info.join(' · ')}</small></a>${right}</div>`;
  }).join('');
  return `${syncPrompt()}${installTip()}
    <div class="datenav">
      <a class="btn ghost" href="#collect/${addDays(d, -1)}" aria-label="Previous day">‹</a>
      <input type="date" value="${d}" data-change="collectDate" aria-label="Collection date">
      <a class="btn ghost" href="#collect/${addDays(d, 1)}" aria-label="Next day">›</a>
    </div>
    <div class="card">
      <small>${isToday ? 'Today' : fmtDate(d)} · weekly interest · ${nPaid} of ${entries.length} paid</small>
      <div class="big">${peso(collected)} <small>of ${peso(expected)}</small></div>
      <div class="bar"><i style="width:${expected ? Math.min(100, collected / expected * 100) : 0}%"></i></div>
      ${isToday ? '' : '<p><a href="#collect">← Back to today</a></p>'}
    </div>
    ${entries.length ? `<div class="list">${rows}</div>` : '<div class="list"><div class="empty">No interest due on this day.</div></div>'}
    ${nPaid < entries.length ? `<button class="btn block" data-act="payAll" data-date="${d}">${ic('check')}Mark all as paid</button>` : ''}
    ${isToday ? comingUp(d) : ''}
    <a class="btn ghost block" href="#loan-new">${ic('plus')}New loan</a>`;
}

// Interest due in the next 6 days, so money received early can be marked straight away.
function comingUp(d) {
  const rows = [...S.loans.values()].filter(l => !l.closed).map(l => ({ l, due: nextDueDay(l, addDays(d, 1)) }))
    .filter(x => x.due <= addDays(d, 6))
    .map(x => ({ ...x, amount: interestOn(x.l, x.due), covered: weekCovered(x.l, x.due) }))
    .filter(x => x.amount > 0)
    .sort((a, b) => a.due.localeCompare(b.due) || bName(a.l).localeCompare(bName(b.l)));
  if (!rows.length) return '';
  return `<h2>Coming up this week</h2>
    <div class="list">${rows.map(({ l, due, amount, covered }) => `<div class="item ${covered ? 'paid' : ''}">
      <a class="item-main" href="#loan/${l.id}"><b>${esc(bName(l))}</b><small>${peso(amount)} due ${fmtDate(due)}</small></a>
      ${covered ? `<a class="btn small paidbtn" href="#loan/${l.id}">✓ Paid early</a>`
        : `<button class="btn small ghost" data-act="payOther" data-loan="${l.id}" data-date="${d}" data-amount="${amount}">Other</button>
           <button class="btn small" data-act="payEarly" data-loan="${l.id}" data-amount="${amount}">${ic('check')}Paid early</button>`}</div>`).join('')}</div>`;
}

/* ---------- page: loans / borrowers ---------- */
function pageLoans() {
  setHeader('Loans');
  const rows = [...S.borrowers.values()].map(b => {
    const active = loansOf(b.id).filter(l => !l.closed);
    const stats = active.map(loanStats);
    return { b, active, owed: sum(stats, s => s.owed), behind: sum(stats, s => s.behind) };
  }).sort((x, y) => (y.active.length > 0) - (x.active.length > 0) || x.b.name.localeCompare(y.b.name));
  const list = rows.map(r => `<div class="item" data-name="${esc(r.b.name.toLowerCase())}">
      <a class="item-main" href="#borrower/${r.b.id}"><b>${esc(r.b.name)}</b>
      <small>${r.active.length ? `${r.active.length} active loan${r.active.length > 1 ? 's' : ''} · ${peso(r.owed)} owed` : 'No active loans'}</small></a>
      ${r.behind > 0 ? `<span class="badge bad">behind ${peso(r.behind)}</span>` : ''}</div>`).join('');
  return `<div class="btns"><a class="btn" href="#loan-new">${ic('plus')}New loan</a><button class="btn ghost" data-act="newBorrower">${ic('personPlus')}New borrower</button></div>
    ${rows.length > 6 ? '<input type="search" placeholder="Search name…" data-input="filterNames" style="margin-bottom:12px">' : ''}
    <div class="list" id="names">${list || '<div class="empty">No borrowers yet. Tap “New loan” to start.</div>'}</div>`;
}

function loanLine(l) {
  const st = loanStats(l);
  const status = l.closed ? '<span class="badge grey">Paid back</span>'
    : st.behind > 0 ? `<span class="badge bad">${st.missed} missed</span>` : '<span class="badge">OK</span>';
  return `<div class="item"><a class="item-main" href="#loan/${l.id}">
    <b>${peso(l.principal)} loan</b>
    <small>${fmtDate(l.startDate)}${l.closed ? '' : ` · ${peso(st.owed)} owed · ${peso(st.weekly)} a week`}</small></a>${status}</div>`;
}

function pageBorrower(id) {
  const b = S.borrowers.get(id);
  if (!b) return notFound();
  setHeader(b.name, '#loans');
  const loans = loansOf(id);
  const active = loans.filter(l => !l.closed), closed = loans.filter(l => l.closed);
  return `<div class="btns"><a class="btn" href="#loan-new/${id}">${ic('plus')}New loan for ${esc(b.name)}</a></div>
    <h2>Active loans</h2>
    <div class="list">${active.map(loanLine).join('') || '<div class="empty">No active loans</div>'}</div>
    ${closed.length ? `<h2>Paid back</h2><div class="list">${closed.map(loanLine).join('')}</div>` : ''}
    <div class="btns"><button class="btn ghost" data-act="renameBorrower" data-id="${id}">${ic('edit')}Rename</button>
    <button class="btn danger" data-act="deleteBorrower" data-id="${id}">${ic('trash')}Delete</button></div>`;
}

/* ---------- page: loan detail ---------- */
function pageLoan(id) {
  const l = S.loans.get(id);
  if (!l) return notFound();
  setHeader(bName(l), `#borrower/${l.borrowerId}`);
  const st = loanStats(l);
  const facts = [
    ['Amount lent', peso(l.principal)],
    ['Still owed', peso(st.owed)],
    ['Interest', l.closed ? '—' : `${peso(st.weekly)} a week<br><small>every ${weekday(l.firstDue)}</small>`],
    l.closed ? null : (() => { const nd = nextDueDay(l, today());
      return ['Next interest', `${fmtDate(nd)}${weekCovered(l, nd) ? '<br><small class="ok">already paid ✓</small>' : ''}`]; })(),
    ['Interest paid', peso(st.interestPaid)],
    ['Loan date', fmtDate(l.startDate)],
    ['First interest', fmtDate(l.firstDue)],
    ['Status', l.closed ? `Paid back ${fmtDate(l.closedOn)}` : st.behind > 0 ? `<span class="bad">Behind ${peso(st.behind)} (${st.missed} missed)</span>` : '<span class="ok">Up to date</span>'],
    ['Last payment', st.lastPayment ? fmtDate(st.lastPayment) : 'None yet'],
  ].filter(Boolean);
  const pays = [...st.pays].reverse();
  const payRow = p => `<div class="item"><div class="item-main"><b>${peso(p.amount)}</b>
    <small>${fmtDate(p.date)} · ${isInterest(p) ? 'interest' : 'loan paid back'}</small></div>
    <button class="btn small danger" data-act="deletePayment" data-id="${p.id}" aria-label="Delete payment">✕</button></div>`;
  const photoRow = (kind, label) => `<div class="photo-row"><b>${label}</b>
    <label class="btn small ghost">${ic('camera')}Take photo<input type="file" accept="image/*" capture="environment" data-change="photo" data-loan="${l.id}" data-kind="${kind}" hidden></label>
    <label class="btn small ghost">${ic('image')}From gallery<input type="file" accept="image/*" data-change="photo" data-loan="${l.id}" data-kind="${kind}" hidden></label></div>`;
  UI.after = () => loadPhotos(l.id);
  return `<div class="card">
      <small>${peso(st.paidBack)} of ${peso(l.principal)} paid back</small>
      <div class="bar"><i style="width:${Math.min(100, st.paidBack / l.principal * 100)}%"></i></div><br>
      <div class="facts">${facts.map(([k, v]) => `<div><small>${k}</small><b>${v}</b></div>`).join('')}</div>
    </div>
    <div class="btns">
      <button class="btn" data-act="recordPayment" data-loan="${l.id}">${ic('cash')}Record payment</button>
      ${l.closed ? '' : `<button class="btn ghost" data-act="paidBack" data-loan="${l.id}">${ic('back')}Loan paid back</button>`}
    </div>
    <h2>Contract and ID</h2>
    <div class="card"><div class="photos" id="photos"><small>Loading…</small></div>
      ${photoRow('contract', 'Contract')}${photoRow('id', 'ID')}</div>
    <h2>Notes</h2>
    <div class="card">${l.notes ? esc(l.notes).replace(/\n/g, '<br>') : '<span class="muted">No notes</span>'}
      <button class="btn small ghost block" data-act="editNotes" data-loan="${l.id}">${ic('edit')}${l.notes ? 'Edit notes' : 'Add note'}</button></div>
    <h2>Payments (${pays.length})</h2>
    <div class="list">${pays.slice(0, 15).map(payRow).join('') || '<div class="empty">No payments yet</div>'}</div>
    ${pays.length > 15 ? `<details><summary>Show all ${pays.length} payments</summary><div class="list">${pays.slice(15).map(payRow).join('')}</div></details>` : ''}
    <div class="btns">
      <a class="btn ghost" href="#loan-edit/${l.id}">${ic('edit')}Edit loan</a>
      <button class="btn ghost" data-act="toggleClosed" data-loan="${l.id}">${ic(l.closed ? 'unlock' : 'lock')}${l.closed ? 'Reopen loan' : 'Close loan'}</button>
      <button class="btn danger" data-act="deleteLoan" data-loan="${l.id}">${ic('trash')}Delete loan</button>
    </div>`;
}

/* ---------- page: new / edit loan ---------- */
function pageLoanForm(id, borrowerId) {
  const l = id ? S.loans.get(id) : null;
  if (id && !l) return notFound();
  setHeader(l ? 'Edit loan' : 'New loan', l ? `#loan/${id}` : borrowerId ? `#borrower/${borrowerId}` : '#loans');
  const t = today();
  const v = l || { startDate: t, firstDue: addDays(t, 7), borrowerId: borrowerId || '', principal: '' };
  const borrowers = [...S.borrowers.values()].sort((a, b) => a.name.localeCompare(b.name));
  const sel = v.borrowerId || (borrowers.length ? '' : '__new');
  UI.after = () => updateLoanCalc($('form[data-form=loan]'));
  return `<form class="card" data-form="loan" data-id="${l ? l.id : ''}" data-new="${l ? '' : '1'}">
    <label class="field"><span>Borrower</span>
      <select name="borrower" required data-change="borrowerSelect">
        <option value="" ${sel === '' ? 'selected' : ''} disabled>Choose…</option>
        ${borrowers.map(b => `<option value="${b.id}" ${b.id === sel ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
        <option value="__new" ${sel === '__new' ? 'selected' : ''}>＋ New borrower…</option>
      </select></label>
    <label class="field" id="newNameField" ${sel === '__new' ? '' : 'hidden'}><span>New borrower's name</span>
      <input name="newName" autocomplete="off"></label>
    <label class="field"><span>Amount lent (₱)</span>
      <input name="principal" type="number" inputmode="numeric" min="100" step="100" required value="${v.principal}"></label>
    <div class="chips">${STANDARD.map(a => `<button type="button" class="chip" data-act="setAmount" data-amount="${a}">${peso(a)}</button>`).join('')}</div>
    <div class="calc" id="loanCalc"></div>
    <div class="row2">
      <label class="field"><span>Loan date</span><input name="startDate" type="date" required value="${v.startDate}"></label>
      <label class="field"><span>First interest</span><input name="firstDue" type="date" required value="${v.firstDue}"></label>
    </div>
    <label class="field"><span>Notes</span><textarea name="notes">${esc(v.notes || '')}</textarea></label>
    <button class="btn block" type="submit">${l ? 'Save changes' : 'Save loan'}</button>
    <p class="muted"><small>Add photos of the contract and ID after saving.</small></p>
  </form>
  <details><summary>Interest table</summary><div class="card"><table class="rates">
    <tr><th>Owed up to</th><th>Interest a week</th></tr>
    ${[1, 2, 3, 4, 5, 6, 7].map(k => `<tr><td>${peso(k * 1000)}</td><td>${peso(weeklyInterest(k * 1000))}</td></tr>`).join('')}
  </table><p><small>What is owed is rounded up to the next ₱1,000, so ₱4,300 owed pays ₱80 a week.</small></p></div></details>`;
}

function updateLoanCalc(f) {
  if (!f) return;
  const p = num(f.principal.value);
  f.querySelectorAll('.chip').forEach(c => c.classList.toggle('on', num(c.dataset.amount) === p));
  const due = f.firstDue.value;
  $('#loanCalc').innerHTML = p > 0
    ? `Interest: <b>${peso(weeklyInterest(p))} a week</b>${due ? `, every ${weekday(due)}` : ''}<br>
       <small>It goes down as the loan is paid back.</small>`
    : 'Pick an amount or type your own.';
}

/* ---------- page: stats ---------- */
function pageStats(month) {
  setHeader('Stats');
  const byDay = new Map(), byMonth = new Map();
  const add = (map, k, c, i) => { const o = map.get(k) || { c: 0, i: 0 }; o.c += c; o.i += i; map.set(k, o); };
  for (const p of S.payments.values()) {
    const i = isInterest(p) ? p.amount : 0;
    add(byDay, p.date, p.amount, i);
    add(byMonth, monthOf(p.date), p.amount, i);
  }
  const t = today(), m = thisMonth();
  const weekStart = addDays(t, -6);
  const thisWeek = sum([...S.payments.values()].filter(p => isInterest(p) && p.date >= weekStart && p.date <= t), p => p.amount);
  const all = [...byMonth.values()];
  const tile = (label, v) => `<div class="tile"><small>${label}</small><b>${peso(v)}</b></div>`;
  const active = [...S.loans.values()].filter(l => !l.closed);
  const st = active.map(loanStats);
  const lentThisMonth = [...S.loans.values()].filter(l => monthOf(l.startDate) === m);
  const months = [];
  const first = [...byMonth.keys(), ...[...S.loans.values()].map(l => monthOf(l.startDate))].sort()[0] || m;
  for (let k = m; k >= first; k = addMonths(k, -1)) months.push(k);
  const days = [...byDay.keys()].filter(d => monthOf(d) === month).sort().reverse();
  const sel = byMonth.get(month) || { c: 0, i: 0 };
  return `<h2>Interest earned</h2>
    <div class="tiles">${tile('Last 7 days', thisWeek)}${tile('This month', byMonth.get(m)?.i)}${tile('All time', sum(all, o => o.i))}</div>
    <h2>Right now</h2>
    <div class="card"><div class="facts">
      <div><small>Active loans</small><b>${active.length}</b></div>
      <div><small>Lent out</small><b>${peso(sum(st, s => s.owed))}</b></div>
      <div><small>Interest per week</small><b>${peso(sum(st, s => s.weekly))}</b></div>
      <div><small>Behind on interest</small><b class="${sum(st, s => s.behind) > 0 ? 'bad' : ''}">${peso(sum(st, s => s.behind))}</b></div>
      <div><small>Lent this month</small><b>${peso(sum(lentThisMonth, l => l.principal))}</b> <small>(${lentThisMonth.length})</small></div>
      <div><small>Paid back this month</small><b>${peso((byMonth.get(m)?.c || 0) - (byMonth.get(m)?.i || 0))}</b></div>
    </div></div>
    <h2>By month</h2>
    <div class="card"><table><tr><th>Month</th><th>Lent</th><th>Paid back</th><th>Interest</th></tr>
      ${months.map(k => { const o = byMonth.get(k) || { c: 0, i: 0 };
        const lent = sum([...S.loans.values()].filter(l => monthOf(l.startDate) === k), l => l.principal);
        return `<tr class="${k === month ? 'sel' : ''}"><td><a href="#stats/${k}">${fmtMonth(k)}</a></td><td>${peso(lent)}</td><td>${peso(o.c - o.i)}</td><td>${peso(o.i)}</td></tr>`; }).join('')}
    </table></div>
    <h2>Days in ${fmtMonth(month)}</h2>
    <div class="card"><table><tr><th>Day</th><th>Paid back</th><th>Interest</th></tr>
      ${days.map(d => `<tr><td><a href="#collect/${d}">${fmtDate(d)}</a></td><td>${peso(byDay.get(d).c - byDay.get(d).i)}</td><td>${peso(byDay.get(d).i)}</td></tr>`).join('')
        || '<tr><td colspan="3" class="muted">No payments this month</td></tr>'}
      ${days.length ? `<tr><td><b>Total</b></td><td><b>${peso(sel.c - sel.i)}</b></td><td><b>${peso(sel.i)}</b></td></tr>` : ''}
    </table></div>`;
}

/* ---------- sync with the Google Sheet ---------- */
// Every change is saved on the phone first and put in the 'outbox' queue. The queue is sent to
// the sheet in the background whenever there is internet, so a bad connection never slows the app.
const SYNC_URL = 'https://script.google.com/macros/s/AKfycbxirHkuj8XboiE062f8bNiOBo4W332M0Oje0RjVP6KSqI5r2fcltbeGKYdzxeX91smNbA/exec'; // the Apps Script web app URL (…/exec)
const SYNC_APP = 'avora-credit';
const SYNCED = ['borrowers', 'loans', 'payments'];
const Sync = { busy: false, timer: null, error: null, pending: 0 };

async function enqueue(storeName, op, id, data = null) {
  if (!SYNCED.includes(storeName)) return;
  await req(store('outbox', 'readwrite').put({ id: `${storeName}|${id}`, store: storeName, op, recId: id, data, ts: Date.now() }));
  scheduleSync();
}
const scheduleSync = (ms = 1500) => { clearTimeout(Sync.timer); Sync.timer = setTimeout(() => guard(syncNow)(), ms); };

async function syncPost(body) {
  // A plain-text body keeps this a "simple" request, which Apps Script accepts from other sites.
  const r = await fetch(SYNC_URL, { method: 'POST', body: JSON.stringify({ app: SYNC_APP, key: meta.syncKey, ...body }) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Sync failed');
  if (j.user && j.user !== meta.syncUser) { meta.syncUser = j.user; await saveMeta(); }
  return j;
}

async function syncNow() {
  Sync.pending = await req(store('outbox').count());
  if (!SYNC_URL || !meta.syncKey || Sync.busy || !Sync.pending || !navigator.onLine) return updateSyncInfo();
  Sync.busy = true;
  try {
    const items = (await req(store('outbox').getAll())).slice(0, 300);
    await syncPost({ action: 'push', ops: items.map(i => ({ store: i.store, op: i.op, id: i.recId, data: i.data })) });
    for (const i of items) {
      // keep an item that was changed again while it was being sent
      const cur = await req(store('outbox').get(i.id));
      if (cur && cur.ts === i.ts) await req(store('outbox', 'readwrite').delete(i.id));
    }
    meta.lastSync = new Date().toISOString();
    await saveMeta();
    Sync.error = null;
  } catch (err) {
    Sync.error = err.message;
    scheduleSync(30000);
  } finally {
    Sync.busy = false;
  }
  Sync.pending = await req(store('outbox').count());
  if (Sync.pending && !Sync.error) scheduleSync(200);
  updateSyncInfo();
}

// A setup link (…/#setup/<password>) switches sync on for this phone.
async function handleSetupLink() {
  const m = location.hash.match(/^#setup\/(.+)$/);
  if (!m) return false;
  meta.syncKey = decodeURIComponent(m[1]);
  await saveMeta();
  history.replaceState(null, '', location.pathname);
  await queueEverything();
  toast('Sync is on ✓');
  return true;
}

function syncInfoHtml() {
  if (!SYNC_URL) return '<p><b>Sync is not available yet.</b></p>';
  if (!meta.syncKey) return syncSetupForm();
  const last = meta.lastSync ? new Date(meta.lastSync).toLocaleString('en-PH', { dateStyle: 'medium', timeStyle: 'short' }) : 'never';
  return `<p class="${Sync.pending ? '' : 'ok'}"><b>${Sync.pending ? `${Sync.pending} change${Sync.pending === 1 ? '' : 's'} waiting to be sent` : 'Everything is synced ✓'}</b></p>
    ${Sync.pending && !navigator.onLine ? '<p><small>No internet right now. They will be sent automatically.</small></p>' : ''}
    ${Sync.error ? `<p class="bad"><small>Last try failed: ${esc(Sync.error)}. Trying again soon.</small></p>` : ''}
    <p><small>${meta.syncUser ? `Synced as ${esc(meta.syncUser)} · ` : ''}Last synced: ${last}</small></p>`;
}
function updateSyncInfo() {
  const el = $('#syncInfo');
  if (el) el.innerHTML = syncInfoHtml();
}
function syncSetupForm() {
  return `<form data-form="syncSetup">
    <p><b>Connect to the sheet</b></p>
    <p><small>Enter the password you got. You only do this once.</small></p>
    <label class="field"><input name="code" type="password" autocomplete="current-password" autocapitalize="none" placeholder="Password" required></label>
    <button class="btn block" type="submit">Connect</button></form>`;
}
// Shown at the top of the main page until sync is connected.
const syncPrompt = () => (SYNC_URL && !meta.syncKey ? `<div class="card tip">${syncSetupForm()}</div>` : '');

async function connectSync(f) {
  const code = new FormData(f).get('code').trim();
  if (!code) return;
  if (!navigator.onLine) return alert('Connect to the internet first.');
  const before = meta.syncKey;
  meta.syncKey = code;
  let res;
  try {
    res = await syncPost({ action: 'pull' });
  } catch (err) {
    meta.syncKey = before;
    return alert(err.message === 'wrong secret code' ? 'Wrong password. Check it and try again.' : `Could not connect: ${err.message}`);
  }
  await saveMeta();
  // A new or reset phone gets its records back from the sheet.
  if (!hasLocalData()) await applyPulled(res.data);
  await queueEverything();
  toast(`Connected as ${res.user} ✓`);
  render();
}
function syncCard() {
  const on = SYNC_URL && meta.syncKey;
  return `<h2>Sync with the sheet</h2>
    <div class="card"><div id="syncInfo">${syncInfoHtml()}</div>
      ${on ? `<button class="btn block" data-act="syncNow">Sync now</button>
      <button class="btn ghost block" data-act="loadFromSheet">Load everything from the sheet</button>
      <p><small>Only needed on a new phone. It replaces what is on this phone.</small></p>` : ''}
    </div>`;
}

// Replace the given stores on this phone with what the sheet has.
async function replaceFromSheet(stores, data) {
  const t = db.transaction(STORES, 'readwrite');
  t.objectStore('outbox').clear();
  for (const s of stores) {
    t.objectStore(s).clear();
    for (const o of data[s] || []) t.objectStore(s).put(o);
  }
  t.objectStore('meta').put(meta);
  await new Promise((res, rej) => { t.oncomplete = res; t.onerror = () => rej(t.error); });
}

// The sheet gets the borrower's name next to each loan and payment, so it is easy to read there.
function withNames(name, obj) {
  if (name === 'loans') return { ...obj, borrower: S.borrowers.get(obj.borrowerId)?.name || '' };
  if (name === 'payments') { const l = S.loans.get(obj.loanId); return { ...obj, borrower: l ? bName(l) : '' }; }
  return obj;
}

async function queueEverything() {
  for (const name of SYNCED) for (const o of S[name].values()) await enqueue(name, 'put', o.id, withNames(name, o));
}

const hasLocalData = () => SYNCED.some(name => S[name].size);
async function applyPulled(data) {
  await replaceFromSheet(SYNCED, data);
  await loadAll();
}

async function loadFromSheet() {
  if (!navigator.onLine) return toast('No internet right now');
  toast('Loading from the sheet…', 15000);
  const { data } = await syncPost({ action: 'pull' });
  const n = k => (data[k] || []).length;
  if (!confirm(`Load from the sheet?\n\n${n('loans')} loans, ${n('payments')} payments.\n\nEverything on this phone will be REPLACED (photos stay).`)) return;
  await applyPulled(data);
  toast('Loaded ✓');
  go('#collect');
  render();
}

/* ---------- page: sync / settings ---------- */
function pageSettings() {
  setHeader('Sync & settings');
  UI.after = async () => {
    Sync.pending = await req(store('outbox').count());
    updateSyncInfo();
    const est = await navigator.storage?.estimate?.();
    const persisted = await navigator.storage?.persisted?.();
    const s = $('#storageInfo');
    if (s) s.textContent = `${persisted ? 'Storage is protected.' : 'Storage may be cleared by the phone if space runs low.'}${est ? ` Using ${(est.usage / 1048576).toFixed(1)} MB.` : ''}`;
  };
  return `${syncCard()}
    <p class="muted" style="margin:0 4px 12px"><small>Contract and ID photos stay on this phone and are not sent to the sheet.</small></p>
    <h2>App</h2>
    <div class="card">
      ${isStandalone() ? '<p class="ok">Installed on home screen ✓</p>'
        : `<p><b>Not installed yet.</b> ${isIOS() ? 'In Safari tap Share → “Add to Home Screen”.' : 'In Chrome tap ⋮ → “Install app”.'}</p>
           ${UI.installEvt ? `<button class="btn block" data-act="install">${ic('download')}Install now</button>` : ''}`}
      <p><small id="storageInfo"></small></p>
      <p><small>${S.borrowers.size} borrowers · ${S.loans.size} loans · ${S.payments.size} payments · version ${VERSION}</small></p>
    </div>`;
}

/* ---------- photos (contract and ID) ---------- */
const PHOTO_KIND = { contract: 'Contract', id: 'ID' };
async function compressImage(file, max = 1600, quality = 0.78) {
  try {
    const url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    return await new Promise(res => c.toBlob(b => res(b || file), 'image/jpeg', quality));
  } catch { return file; }
}
async function loadPhotos(loanId) {
  const el = $('#photos');
  const photos = (await req(store('photos').index('loanId').getAll(loanId))).sort((a, b) => a.createdAt - b.createdAt);
  if (!el || !el.isConnected) return;
  el.innerHTML = photos.map(p => {
    const u = URL.createObjectURL(p.blob); UI.urls.push(u);
    return `<figure><img src="${u}" alt="${PHOTO_KIND[p.kind] || 'Photo'}" data-act="viewPhoto" data-id="${p.id}"><figcaption>${PHOTO_KIND[p.kind] || 'Photo'}</figcaption></figure>`;
  }).join('') || '<small>No photos yet</small>';
}
async function viewPhoto(id) {
  const p = await req(store('photos').get(id));
  if (!p) return;
  const u = URL.createObjectURL(p.blob);
  const v = document.createElement('div');
  v.className = 'viewer';
  v.innerHTML = `<div class="vbar"><button class="btn danger small" data-act="deletePhoto" data-id="${id}">${ic('trash')}Delete</button>
    <button class="btn small" data-act="closeViewer">Close</button></div>
    <div class="vimg" data-act="zoomPhoto"><img src="${u}" alt="${PHOTO_KIND[p.kind] || 'Photo'}"></div>`;
  v.dataset.url = u;
  document.body.appendChild(v);
}
function closeViewer() {
  const v = $('.viewer');
  if (v) { URL.revokeObjectURL(v.dataset.url); v.remove(); }
}

/* ---------- payment sheet ---------- */
// Interest and part of the loan can be paid together. Default is interest only.
function paymentSheet({ title, loan, date, interest, paidBack = 0, showDate }) {
  const owed = loanStats(S.loans.get(loan)).owed;
  openSheet(`<form data-form="payment">
    <h3>${title}</h3>
    <input type="hidden" name="loan" value="${loan}">
    <label class="field"><span>Interest paid (₱)</span>
      <input name="amount" type="number" inputmode="numeric" min="0" step="10" required value="${interest}"></label>
    <label class="field"><span>Loan paid back (₱)</span>
      <input name="principal" type="number" inputmode="numeric" min="0" step="100" value="${paidBack}">
      <small>Part of the ${peso(owed)} still owed. Leave 0 if only interest was paid.</small></label>
    <label class="field" ${showDate ? '' : 'hidden'}><span>Date</span><input name="date" type="date" required value="${date}"></label>
    <button class="btn block" type="submit">Save payment</button></form>`);
  setTimeout(() => $('#sheet input[name=amount]')?.select(), 60);
}
async function addPayment(loanId, date, amount, kind = 'interest') {
  await put('payments', { id: uid(), loanId, date, amount, kind, createdAt: Date.now() });
  await refreshStatus(S.loans.get(loanId));
}

/* ---------- actions (buttons with data-act) ---------- */
const ACT = {
  back: () => (UI.backHref ? go(UI.backHref) : history.back()),
  closeSheet,
  closeViewer,
  zoomPhoto: (d, el) => el.classList.toggle('zoom'),
  install: async () => { if (UI.installEvt) { UI.installEvt.prompt(); UI.installEvt = null; render(); } },
  hideInstall: async () => { meta.hideInstall = true; await saveMeta(); render(); },
  setAmount: (d, el) => { const f = el.form; f.principal.value = d.amount; updateLoanCalc(f); },

  // A payment is dated the day the money came in, never in the future.
  pay: async d => { await addPayment(d.loan, d.date > today() ? today() : d.date, num(d.amount)); render(); },
  payEarly: async d => { await addPayment(d.loan, today(), num(d.amount)); toast('Marked as paid early ✓'); render(); },
  payAll: async d => {
    const unpaid = [...S.loans.values()].map(l => dueEntry(l, d.date)).filter(e => e && !e.paid);
    if (!confirm(`Mark ${unpaid.length} interest payment${unpaid.length === 1 ? '' : 's'} on ${fmtDate(d.date)} as paid, ${peso(sum(unpaid, e => e.amount))} in total?`)) return;
    for (const e of unpaid) await addPayment(e.loan.id, d.date, e.amount);
    render();
  },
  payOther: d => paymentSheet({ title: `${bName(S.loans.get(d.loan))} — ${fmtDate(d.date)}`, loan: d.loan, date: d.date > today() ? today() : d.date, interest: d.amount }),
  unpay: async d => {
    const l = S.loans.get(d.loan);
    const pays = loanPayments(d.loan).filter(p => p.date === d.date);
    if (!confirm(`Remove ${peso(sum(pays, p => p.amount))} paid by ${bName(l)} on ${fmtDate(d.date)}?`)) return;
    for (const p of pays) await del('payments', p.id);
    await refreshStatus(l); render();
  },
  recordPayment: d => paymentSheet({ title: 'Record payment', loan: d.loan, date: today(), interest: interestOn(S.loans.get(d.loan), today()), showDate: true }),
  paidBack: d => paymentSheet({ title: 'Loan paid back', loan: d.loan, date: today(), interest: 0, paidBack: loanStats(S.loans.get(d.loan)).owed, showDate: true }),
  deletePayment: async d => {
    const p = S.payments.get(d.id);
    if (!p || !confirm(`Delete payment of ${peso(p.amount)} on ${fmtDate(p.date)}?`)) return;
    await del('payments', p.id); await refreshStatus(S.loans.get(p.loanId)); render();
  },
  editNotes: d => {
    const l = S.loans.get(d.loan);
    openSheet(`<form data-form="notes" data-loan="${l.id}"><h3>Notes</h3>
      <label class="field"><textarea name="notes" rows="6">${esc(l.notes || '')}</textarea></label>
      <button class="btn block" type="submit">Save</button></form>`);
    setTimeout(() => $('#sheet textarea')?.focus(), 60);
  },
  toggleClosed: async d => {
    const l = S.loans.get(d.loan);
    if (!l.closed && !confirm('Close this loan? It will no longer appear on the collection list.')) return;
    await put('loans', { ...l, closed: !l.closed, autoClosed: false, closedOn: l.closed ? null : today() }); render();
  },
  deleteLoan: async d => {
    const l = S.loans.get(d.loan);
    if (!confirm(`Delete this loan of ${peso(l.principal)} to ${bName(l)}, with all its payments and photos? This cannot be undone.`)) return;
    for (const p of loanPayments(l.id)) await del('payments', p.id);
    for (const key of await req(store('photos').index('loanId').getAllKeys(l.id))) await req(store('photos', 'readwrite').delete(key));
    await del('loans', l.id); go(`#borrower/${l.borrowerId}`);
  },
  newBorrower: () => openSheet(`<form data-form="borrower"><h3>New borrower</h3>
    <label class="field"><span>Name</span><input name="name" required autocomplete="off"></label>
    <button class="btn block" type="submit">Save</button></form>`),
  renameBorrower: d => openSheet(`<form data-form="borrower" data-id="${d.id}"><h3>Rename</h3>
    <label class="field"><span>Name</span><input name="name" required autocomplete="off" value="${esc(S.borrowers.get(d.id).name)}"></label>
    <button class="btn block" type="submit">Save</button></form>`),
  deleteBorrower: async d => {
    if (loansOf(d.id).length) return alert('Delete this person’s loans first.');
    if (!confirm('Delete this borrower?')) return;
    await del('borrowers', d.id); go('#loans');
  },

  viewPhoto: d => viewPhoto(d.id),
  deletePhoto: async d => {
    if (!confirm('Delete this photo?')) return;
    await req(store('photos', 'readwrite').delete(d.id)); closeViewer(); render();
  },

  syncNow: async () => { Sync.error = null; await syncNow(); toast(Sync.error ? 'Sync failed — will try again' : Sync.pending ? 'Still sending…' : 'Synced ✓'); },
  loadFromSheet: () => loadFromSheet(),
};

/* ---------- forms (data-form) ---------- */
const FORMS = {
  syncSetup: f => connectSync(f),
  loan: async f => {
    const fd = new FormData(f);
    const principal = num(fd.get('principal'));
    const startDate = fd.get('startDate'), firstDue = fd.get('firstDue');
    let borrowerId = fd.get('borrower');
    if (!borrowerId) return alert('Choose a borrower.');
    if (!isHundreds(principal)) return alert('Amount lent must be in whole ₱100s.');
    if (firstDue <= startDate) return alert('The first interest day must be after the loan date.');
    if (borrowerId === '__new') {
      const name = (fd.get('newName') || '').trim();
      if (!name) return alert('Enter the borrower’s name.');
      borrowerId = uid();
      await put('borrowers', { id: borrowerId, name, createdAt: Date.now() });
    }
    const old = f.dataset.id ? S.loans.get(f.dataset.id) : null;
    const loan = { ...(old || { id: uid(), closed: false, createdAt: Date.now() }), borrowerId, principal, startDate, firstDue, notes: (fd.get('notes') || '').trim() };
    await put('loans', loan);
    await refreshStatus(loan);
    toast('Loan saved ✓');
    go(`#loan/${loan.id}`);
  },
  payment: async f => {
    const fd = new FormData(f);
    const interest = num(fd.get('amount'));
    const principal = num(fd.get('principal'));
    if (interest < 0 || principal < 0 || interest + principal <= 0) return alert('Enter an amount.');
    if (interest % 10) return alert('Interest is in whole ₱10s.');
    if (principal % 100) return alert('Loan paid back must be in whole ₱100s.');
    const l = S.loans.get(fd.get('loan'));
    const owed = loanStats(l).owed;
    if (principal > owed) return alert(`Only ${peso(owed)} of the loan is still owed.`);
    if (interest) await addPayment(l.id, fd.get('date'), interest, 'interest');
    if (principal) await addPayment(l.id, fd.get('date'), principal, 'principal');
    closeSheet(); render();
  },
  notes: async f => {
    const l = S.loans.get(f.dataset.loan);
    await put('loans', { ...l, notes: new FormData(f).get('notes').trim() });
    closeSheet(); render();
  },
  borrower: async f => {
    const name = new FormData(f).get('name').trim();
    if (!name) return;
    const b = f.dataset.id ? { ...S.borrowers.get(f.dataset.id), name } : { id: uid(), name, createdAt: Date.now() };
    await put('borrowers', b);
    closeSheet();
    if (f.dataset.id) render(); else go(`#borrower/${b.id}`);
  },
};

/* ---------- inputs that react on change (data-change) ---------- */
const CHANGE = {
  collectDate: el => el.value && go(`#collect/${el.value}`),
  borrowerSelect: el => { $('#newNameField').hidden = el.value !== '__new'; if (el.value === '__new') $('input[name=newName]').focus(); },
  photo: async el => {
    const file = el.files[0];
    if (!file) return;
    toast('Saving photo…');
    const blob = await compressImage(file);
    await req(store('photos', 'readwrite').put({ id: uid(), loanId: el.dataset.loan, kind: el.dataset.kind, blob, createdAt: Date.now() }));
    toast('Photo saved ✓'); render();
  },
};

const guard = fn => (...a) => Promise.resolve(fn(...a)).catch(err => { console.error(err); alert('Something went wrong: ' + err.message); });

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el || !ACT[el.dataset.act]) return;
  e.preventDefault();
  guard(ACT[el.dataset.act])({ ...el.dataset }, el, e);
});
document.addEventListener('submit', e => {
  const f = e.target;
  if (!FORMS[f.dataset.form]) return;
  e.preventDefault();
  guard(FORMS[f.dataset.form])(f);
});
document.addEventListener('change', e => {
  const el = e.target;
  if (CHANGE[el.dataset.change]) guard(CHANGE[el.dataset.change])(el);
});
document.addEventListener('input', e => {
  const el = e.target;
  if (el.dataset.input === 'filterNames') {
    const q = el.value.trim().toLowerCase();
    document.querySelectorAll('#names .item').forEach(r => { r.hidden = !r.dataset.name.includes(q); });
  }
  const f = el.form;
  if (f?.dataset.form === 'loan') {
    // New loans: interest is due one week after the loan date, until that day is changed by hand.
    if (el.name === 'firstDue') f.dataset.dueTouched = '1';
    if (f.dataset.new && el.name === 'startDate' && !f.dataset.dueTouched && el.value) f.firstDue.value = addDays(el.value, 7);
    updateLoanCalc(f);
  }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeViewer(); closeSheet(); } });

window.addEventListener('hashchange', async () => { closeSheet(); closeViewer(); await handleSetupLink(); render(); });
window.addEventListener('online', () => scheduleSync(100));
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); UI.installEvt = e; render(); });
// Re-render when the app comes back to the foreground, so "today" is always right.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if ($('#sheet').hidden) render();
  scheduleSync(100);
});

// Offer the newer version as soon as the service worker has downloaded it.
function showUpdateBar() {
  if (document.getElementById('updateBar')) return;
  const b = document.createElement('button');
  b.id = 'updateBar';
  b.textContent = 'New version available — tap to update';
  b.addEventListener('click', () => location.reload());
  document.body.appendChild(b);
}
navigator.serviceWorker?.addEventListener('message', e => { if (e.data?.type === 'update-ready') showUpdateBar(); });

(async function init() {
  try {
    db = await openDB();
    await loadAll();
  } catch (err) {
    view.innerHTML = `<div class="card alert">Could not open storage: ${esc(err.message)}</div>`;
    return;
  }
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  await handleSetupLink();
  render();
  scheduleSync(500);
  setInterval(() => scheduleSync(0), 60000);
})();
