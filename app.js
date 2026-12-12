'use strict';

/* ============================================================
   Energy Tracker — all data is stored on this device only.
   ============================================================ */

const STORE_KEY = 'energy-tracker:v1';
const FUELS = { elec: 'Electricity', gas: 'Gas' };
const FUEL_ORDER = ['elec', 'gas'];
const GAS_VOLUME_CORRECTION = 1.02264; // UK standard
const MJ_PER_KWH = 3.6;

const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36);

function defaultData() {
  return {
    version: 1,
    settings: {
      budgetMode: 'combined', // 'combined' | 'separate'
      budget: 150,
      budgetElec: 80,
      budgetGas: 70,
      showVat: true,
      billingDay: 16,
      gasUnit: 'm3', // 'm3' | 'kwh'
      cv: 39.5,
    },
    // Prices from the British Gas bill dated 16 Nov 2026 (entered excluding VAT).
    tariffs: [
      { id: uid(), fuel: 'elec', name: 'British Gas Standard Variable', start: '2026-01-01', unit: 27.044, standing: 65.994, vat: 0, incVat: false },
      { id: uid(), fuel: 'gas', name: 'British Gas Standard Variable', start: '2026-01-01', unit: 7.929, standing: 35.712, vat: 5, incVat: false },
    ],
    // Actual readings from the same bill.
    readings: [
      { id: uid(), fuel: 'elec', date: '2026-10-16', value: 2432 },
      { id: uid(), fuel: 'elec', date: '2026-11-16', value: 2775 },
      { id: uid(), fuel: 'gas', date: '2026-10-16', value: 598 },
      { id: uid(), fuel: 'gas', date: '2026-10-30', value: 612.5, cv: 39.4 },
    ],
  };
}

function isValidData(d) {
  return d && typeof d === 'object' && d.settings && Array.isArray(d.readings) && Array.isArray(d.tariffs);
}

function loadData() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const d = JSON.parse(raw);
      if (isValidData(d)) return { ...d, settings: { ...defaultData().settings, ...d.settings } };
    }
  } catch (e) { /* storage unavailable */ }
  return defaultData();
}

let S = loadData();

function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); }
  catch (e) { toast('Could not save: storage is unavailable'); }
}

/* ---------------- dates (whole days, UTC based) ---------------- */
const DAY_MS = 86400000;
const dn = (s) => { const [y, m, d] = s.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY_MS); };
const ds = (n) => new Date(n * DAY_MS).toISOString().slice(0, 10);
const ymd = (n) => { const t = new Date(n * DAY_MS); return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()]; };
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
function billDate(y, m) {
  while (m > 12) { m -= 12; y++; }
  while (m < 1) { m += 12; y--; }
  return Math.round(Date.UTC(y, m - 1, Math.min(S.settings.billingDay, daysInMonth(y, m))) / DAY_MS);
}
// A day of usage belongs to the billing month that ends on the next billing day (inclusive).
function cycleEndFor(n) { const [y, m] = ymd(n); const b = billDate(y, m); return n <= b ? b : billDate(y, m + 1); }
function cycleStartFor(end) { const [y, m] = ymd(end); return billDate(y, m - 1); }
function todayStr() { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; }
function fmtDate(s, withYear = true) {
  const o = { day: 'numeric', month: 'short', timeZone: 'UTC' };
  if (withYear) o.year = 'numeric';
  return new Date(dn(s) * DAY_MS).toLocaleDateString('en-GB', o);
}
const fmtN = (n) => fmtDate(ds(n));
const monthLabel = (n) => new Date(n * DAY_MS).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });

/* ---------------- formatting ---------------- */
const money = (x) => '£' + (Math.round(x * 100) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money0 = (x) => '£' + Math.round(x).toLocaleString('en-GB');
const kwhFmt = (x) => (Math.round(x * 10) / 10).toLocaleString('en-GB', { maximumFractionDigits: 1 }) + ' kWh';
const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => { const n = parseFloat(String(v).replace(',', '.')); return Number.isFinite(n) ? n : NaN; };
const vatLabel = () => (S.settings.showVat ? 'inc VAT' : 'ex VAT');

/* ---------------- tariffs ---------------- */
function tariffsFor(fuel) { return S.tariffs.filter((t) => t.fuel === fuel).sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)); }
function tariffAt(sorted, n) { let r = null; for (const t of sorted) { if (dn(t.start) <= n) r = t; else break; } return r; }
const exVat = (t, v) => (t.incVat ? v / (1 + t.vat / 100) : v);
const incVat = (t, v) => (t.incVat ? v : v * (1 + t.vat / 100));

/* ---------------- the calculation ----------------
   For each pair of consecutive readings:
   - usage = difference (gas m³ → kWh: m³ × 1.02264 × CV ÷ 3.6)
   - usage is spread evenly over the days (day after first reading → day of second reading)
   - each day is priced with the tariff in force that day, so tariff changes split correctly
   - energy and standing charges are rounded to the penny per line, VAT added per fuel
*/
function compute() {
  const out = { periods: { elec: [], gas: [] }, cycles: new Map(), issues: [] };
  const getCycle = (end) => {
    let c = out.cycles.get(end);
    if (!c) {
      c = { end, start: cycleStartFor(end) };
      for (const f of FUEL_ORDER) c[f] = { kwh: 0, energy: 0, standing: 0, net: 0, vat: 0, days: 0 };
      out.cycles.set(end, c);
    }
    return c;
  };

  for (const f of FUEL_ORDER) {
    const tl = tariffsFor(f);
    const rs = S.readings.filter((r) => r.fuel === f).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let missingDays = 0;
    for (let i = 1; i < rs.length; i++) {
      const a = rs[i - 1], b = rs[i];
      const d0 = dn(a.date), d1 = dn(b.date), days = d1 - d0;
      if (days <= 0) { out.issues.push(`${FUELS[f]}: there are two readings on ${fmtDate(b.date)}. Delete one of them.`); continue; }
      const units = b.value - a.value;
      if (units < 0) { out.issues.push(`${FUELS[f]}: the reading on ${fmtDate(b.date)} (${b.value}) is lower than the one before it (${a.value}). Check it for a typo.`); continue; }
      const cv = b.cv || S.settings.cv;
      const kwh = f === 'gas' && S.settings.gasUnit === 'm3' ? (units * GAS_VOLUME_CORRECTION * cv) / MJ_PER_KWH : units;
      const perDay = kwh / days;

      const segs = new Map();
      for (let d = d0 + 1; d <= d1; d++) {
        const t = tariffAt(tl, d);
        const c = cycleEndFor(d);
        const k = (t ? t.id : '-') + '|' + c;
        let s = segs.get(k);
        if (!s) { s = { t, c, days: 0 }; segs.set(k, s); }
        s.days++;
      }

      const p = { fuel: f, from: a.date, to: b.date, days, units, kwh, cv: f === 'gas' ? cv : null, energy: 0, standing: 0, vat: 0 };
      for (const s of segs.values()) {
        const k = perDay * s.days;
        let e = 0, st = 0, v = 0;
        if (s.t) {
          e = r2((k * exVat(s.t, s.t.unit)) / 100);
          st = r2((s.days * exVat(s.t, s.t.standing)) / 100);
          v = ((e + st) * s.t.vat) / 100;
        } else missingDays += s.days;
        p.energy += e; p.standing += st; p.vat += v;
        const cf = getCycle(s.c)[f];
        cf.kwh += k; cf.energy += e; cf.standing += st; cf.vat += v; cf.days += s.days;
      }
      p.energy = r2(p.energy); p.standing = r2(p.standing);
      p.net = r2(p.energy + p.standing); p.vat = r2(p.vat); p.gross = r2(p.net + p.vat);
      out.periods[f].push(p);
    }
    if (missingDays) out.issues.push(`${FUELS[f]}: ${missingDays} day(s) of usage happen before your first ${FUELS[f].toLowerCase()} tariff starts, so they are priced at £0. Add a tariff with an earlier start date.`);
  }

  for (const c of out.cycles.values()) {
    c.len = c.end - c.start;
    for (const f of FUEL_ORDER) {
      const cf = c[f];
      cf.energy = r2(cf.energy); cf.standing = r2(cf.standing);
      cf.net = r2(cf.energy + cf.standing); cf.vat = r2(cf.vat); cf.gross = r2(cf.net + cf.vat);
      cf.complete = cf.days >= c.len;
    }
  }
  return out;
}

const amt = (cf) => (S.settings.showVat ? cf.gross : cf.net);
const fuelBudget = (f) => (f === 'elec' ? +S.settings.budgetElec : +S.settings.budgetGas) || 0;
const totalBudget = () => (S.settings.budgetMode === 'separate' ? fuelBudget('elec') + fuelBudget('gas') : +S.settings.budget || 0);
// Projected cost for a part-covered billing month (average daily cost so far × days in month).
function projected(cf, len) { return cf.days > 0 ? (amt(cf) / cf.days) * len : 0; }
function cycleTotals(c) {
  let actual = 0, proj = 0, complete = true;
  for (const f of FUEL_ORDER) {
    const cf = c[f];
    actual += amt(cf);
    proj += cf.complete ? amt(cf) : projected(cf, c.len);
    if (!cf.complete) complete = false;
  }
  return { actual, proj, complete };
}

/* ---------------- small UI helpers ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}
const ICON_OK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const ICON_OVER = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3z M12 10v4 M12 17.5v.01"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14 M10 7V4h4v3 M7 7l1 13h8l1-13"/></svg>';
const CHEV = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';

function statusPill(spent, budget, projectedLabel) {
  if (!budget) return '';
  const diff = budget - spent;
  return diff >= 0
    ? `<span class="status good">${ICON_OK}${projectedLabel ? 'On track' : 'Within budget'}: ${money(diff)} left</span>`
    : `<span class="status bad">${ICON_OVER}${projectedLabel ? 'Heading over' : 'Over budget'} by ${money(-diff)}</span>`;
}
function budgetBar(label, spent, budget) {
  const pct = budget ? Math.min(100, (spent / budget) * 100) : 0;
  return `<div class="budget-row">
    <div class="row-head"><span>${label}</span><span class="num">${money(spent)} of ${money(budget)}</span></div>
    <div class="budget-bar ${spent > budget ? 'over' : ''}" role="img" aria-label="${money(spent)} of ${money(budget)} budget"><span style="width:${pct}%"></span></div>
  </div>`;
}
function issuesBlock(issues) {
  if (!issues.length) return '';
  return `<div class="notice"><strong>Please check:</strong><ul>${[...new Set(issues)].map((i) => `<li>${esc(i)}</li>`).join('')}</ul></div>`;
}
function breakdownTable(c) {
  const rows = FUEL_ORDER.map((f) => {
    const cf = c[f];
    if (!cf.days) return `<tr><td><span class="dot ${f}"></span>${FUELS[f]}</td><td colspan="2" class="muted">No readings for this month yet</td></tr>`;
    const part = cf.complete ? '' : `<div class="muted small">${cf.days} of ${c.len} days so far · projected ${money(projected(cf, c.len))}</div>`;
    return `<tr><td><span class="dot ${f}"></span>${FUELS[f]}<div class="muted small">${kwhFmt(cf.kwh)}</div>${part}</td>
      <td class="num muted small">Usage ${money(cf.energy)}<br>Standing ${money(cf.standing)}${S.settings.showVat ? `<br>VAT ${money(cf.vat)}` : ''}</td>
      <td class="num"><strong>${money(amt(cf))}</strong></td></tr>`;
  }).join('');
  const t = cycleTotals(c);
  return `<table><tbody>${rows}<tr class="total"><td>Total</td><td></td><td class="num">${money(t.actual)}</td></tr></tbody></table>`;
}
const cycleLabel = (c) => `${fmtDate(ds(c.start), false)} – ${fmtN(c.end)}`;

/* ---------------- views ---------------- */
function viewHome() {
  const R = compute();
  const cycles = [...R.cycles.values()].sort((a, b) => b.end - a.end);
  if (!cycles.length) {
    return `${issuesBlock(R.issues)}<div class="card empty"><p><strong>No usage yet</strong></p>
      <p>Add at least two meter readings for a fuel to see costs.</p><a class="btn primary" href="#readings">Add readings</a></div>`;
  }
  const latest = cycles[0];
  const t = cycleTotals(latest);
  const sep = S.settings.budgetMode === 'separate';
  const shown = t.complete ? t.actual : t.proj;

  let budgetHtml;
  if (sep) {
    budgetHtml = FUEL_ORDER.map((f) => {
      const cf = latest[f];
      const v = cf.complete ? amt(cf) : projected(cf, latest.len);
      return budgetBar(`<span class="dot ${f}"></span>${FUELS[f]}${cf.complete ? '' : ' (projected)'}`, v, fuelBudget(f));
    }).join('');
  } else {
    budgetHtml = budgetBar(t.complete ? 'Budget' : 'Budget (projected)', shown, totalBudget());
  }

  const hero = `<div class="card">
    <div class="muted">Billing month ${cycleLabel(latest)}</div>
    <div class="hero">${money(t.complete ? t.actual : t.proj)}</div>
    <div class="muted small">${t.complete ? `Total cost, ${vatLabel()}` : `Projected for the full month, ${vatLabel()} · ${money(t.actual)} so far`}</div>
    ${budgetHtml}
    ${statusPill(shown, totalBudget(), !t.complete)}
    <h3>Breakdown</h3>
    ${breakdownTable(latest)}
  </div>`;

  // Last 12 complete months vs budget: winter is higher and summer lower, so the year matters most.
  const complete = cycles.filter((c) => cycleTotals(c).complete).slice(0, 12);
  let yearHtml = '';
  if (complete.length) {
    const spent = complete.reduce((s, c) => s + cycleTotals(c).actual, 0);
    const budget = totalBudget() * complete.length;
    yearHtml = `<div class="card">
      <h2>Last ${complete.length === 1 ? 'complete month' : complete.length + ' complete months'}</h2>
      <div class="muted small">Winter costs more and summer less, so this shows how the months even out.</div>
      ${budgetBar('Spent vs budget', spent, budget)}
      <div class="muted small" style="margin-bottom:8px">Average ${money(spent / complete.length)} a month · budget ${money(totalBudget())} a month</div>
      ${statusPill(spent, budget, false)}
    </div>`;
  }

  const months = cycles.map((c) => {
    const ct = cycleTotals(c);
    const b = totalBudget();
    const val = ct.complete ? ct.actual : ct.proj;
    const icon = !b ? '' : val > b ? `<svg class="icon-over" viewBox="0 0 24 24" role="img" aria-label="Over budget"><path d="M12 4l9 16H3z M12 10v4 M12 17.5v.01"/></svg>` : `<svg class="icon-ok" viewBox="0 0 24 24" role="img" aria-label="Within budget"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
    return `<details class="month"><summary>
        <span><strong>${cycleLabel(c)}</strong>${ct.complete ? '' : '<div class="muted small">In progress</div>'}</span>
        <span class="num">${icon} ${money(ct.actual)}</span>${CHEV}
      </summary><div class="inner">${breakdownTable(c)}</div></details>`;
  }).join('');

  return `${issuesBlock(R.issues)}${hero}${yearHtml}<div class="card"><h2>All months</h2><div class="muted small">Tap a month to see its breakdown. Amounts are ${vatLabel()}.</div>${months}</div>`;
}

function lastBillingDate() {
  const t = dn(todayStr());
  const e = cycleEndFor(t);
  return e === t ? t : cycleStartFor(e);
}

let readingFuel = 'elec';
let editingReading = null;
let showHistory = false;

function viewReadings() {
  const R = compute();
  const ed = editingReading ? S.readings.find((r) => r.id === editingReading) : null;
  const fuel = ed ? ed.fuel : readingFuel;
  const gasM3 = S.settings.gasUnit === 'm3';

  const form = `<div class="card">
    <h2>${ed ? 'Edit reading' : 'Add a meter reading'}</h2>
    <form id="reading-form" novalidate>
      <div class="seg" role="radiogroup" aria-label="Fuel">
        ${FUEL_ORDER.map((f) => `<label><input type="radio" name="fuel" value="${f}" ${fuel === f ? 'checked' : ''}><span>${FUELS[f]}</span></label>`).join('')}
      </div>
      <div class="grid2">
        <div class="field"><label for="r-date">Date</label><input id="r-date" name="date" type="date" required value="${ed ? ed.date : todayStr()}"></div>
        <div class="field"><label for="r-value">Reading <span id="r-unit" class="muted">(${fuel === 'gas' && gasM3 ? 'm³' : 'kWh'})</span></label>
          <input id="r-value" name="value" type="number" inputmode="decimal" step="any" min="0" required value="${ed ? ed.value : ''}"></div>
      </div>
      <div class="field" id="cv-field" ${fuel === 'gas' && gasM3 ? '' : 'hidden'}>
        <label for="r-cv">Calorific value (optional)</label>
        <input id="r-cv" name="cv" type="number" inputmode="decimal" step="any" placeholder="${S.settings.cv}" value="${ed && ed.cv ? ed.cv : ''}">
        <div class="hint">Leave empty to use ${S.settings.cv}. Only enter it if your bill shows a different number for this month.</div>
      </div>
      <div class="btn-row">
        ${ed ? '<button type="button" class="btn" id="r-cancel">Cancel</button>' : ''}
        <button class="btn primary" type="submit">${ed ? 'Save changes' : 'Add reading'}</button>
      </div>
    </form>
  </div>`;

  const history = showHistory ? historyCard() : `<div class="card"><h2>Past readings</h2>
    <p class="muted small">Enter readings from your past bills to give the charts some history.</p>
    <button class="btn block" id="open-history">Enter the last 6 months</button></div>`;

  const lists = FUEL_ORDER.map((f) => {
    const rs = S.readings.filter((r) => r.fuel === f).sort((a, b) => (a.date < b.date ? 1 : -1));
    const pmap = new Map(R.periods[f].map((p) => [p.to, p]));
    const unit = f === 'gas' && gasM3 ? 'm³' : 'kWh';
    const items = rs.length ? rs.map((r) => {
      const p = pmap.get(r.date);
      const usage = p ? `+${(Math.round(p.units * 100) / 100).toLocaleString('en-GB')} ${unit}${unit === 'm³' ? ` (${kwhFmt(p.kwh)})` : ''} in ${p.days} days` : 'First reading';
      return `<div class="list-item"><div class="main">
          <div class="title">${r.value.toLocaleString('en-GB')} ${unit}</div>
          <div class="muted small">${fmtDate(r.date)} · ${usage}${r.cv ? ` · CV ${r.cv}` : ''}</div></div>
          <button class="icon-btn" data-edit-reading="${r.id}" aria-label="Edit reading of ${fmtDate(r.date)}">${ICON_EDIT}</button>
          <button class="icon-btn" data-del-reading="${r.id}" aria-label="Delete reading of ${fmtDate(r.date)}">${ICON_DEL}</button>
        </div>`;
    }).join('') : '<div class="empty small">No readings yet</div>';
    return `<div class="card"><h2><span class="dot ${f}"></span>${FUELS[f]}</h2>${items}</div>`;
  }).join('');

  return issuesBlock(R.issues) + form + history + lists;
}

function historyCard() {
  const last = lastBillingDate();
  const [y, m] = ymd(last);
  const dates = [];
  for (let i = 6; i >= 0; i--) dates.push(ds(billDate(y, m - i)));
  const val = (f, d) => { const r = S.readings.find((x) => x.fuel === f && x.date === d); return r ? r.value : ''; };
  const unitG = S.settings.gasUnit === 'm3' ? 'm³' : 'kWh';
  return `<div class="card"><h2>Enter the last 6 months</h2>
    <p class="muted small">Seven readings give six months of usage. Change a date if the reading was taken on another day. Leave a box empty to skip it. Readings already saved are filled in.</p>
    <form id="history-form" novalidate>
      <table class="history-table"><thead><tr><th>Date</th><th>Electricity (kWh)</th><th>Gas (${unitG})</th></tr></thead><tbody>
      ${dates.map((d, i) => `<tr>
        <td><input type="date" name="d${i}" value="${d}" aria-label="Date, row ${i + 1}"></td>
        <td><input type="number" inputmode="decimal" step="any" min="0" name="e${i}" value="${val('elec', d)}" aria-label="Electricity reading on ${fmtDate(d)}"></td>
        <td><input type="number" inputmode="decimal" step="any" min="0" name="g${i}" value="${val('gas', d)}" aria-label="Gas reading on ${fmtDate(d)}"></td>
      </tr>`).join('')}
      </tbody></table>
      <p class="muted small">Costs for these months use your tariff prices. If your prices were different back then, add the old tariff with its start date in Tariffs.</p>
      <div class="btn-row"><button type="button" class="btn" id="close-history">Cancel</button><button class="btn primary" type="submit">Save readings</button></div>
    </form></div>`;
}

let chartMode = 'cost';
function viewCharts() {
  const R = compute();
  const cycles = [...R.cycles.values()].sort((a, b) => a.end - b.end).slice(-12);
  if (!cycles.length) return `<div class="card empty"><p>Add readings to see charts.</p><a class="btn primary" href="#readings">Add readings</a></div>`;

  const seg = `<div class="seg" role="radiogroup" aria-label="Chart">
    ${[['cost', 'Cost (£)'], ['elec', 'Electricity kWh'], ['gas', 'Gas kWh']].map(([k, l]) => `<label><input type="radio" name="chart" value="${k}" ${chartMode === k ? 'checked' : ''}><span>${l}</span></label>`).join('')}
  </div>`;

  const labels = cycles.map((c) => monthLabel(c.end));
  let series, fmt, ref = null, title, sub;
  if (chartMode === 'cost') {
    series = FUEL_ORDER.map((f) => ({ key: f, name: FUELS[f], values: cycles.map((c) => amt(c[f])) }));
    fmt = money; ref = totalBudget() ? { value: totalBudget(), label: `Budget ${money0(totalBudget())}` } : null;
    title = 'Monthly cost'; sub = `Each bar is a billing month ending on the date shown, ${vatLabel()}.`;
  } else {
    series = [{ key: chartMode, name: FUELS[chartMode], values: cycles.map((c) => c[chartMode].kwh) }];
    fmt = kwhFmt; title = `${FUELS[chartMode]} usage`; sub = 'kWh used in each billing month.';
  }
  const partial = cycles.map((c) => FUEL_ORDER.some((f) => (chartMode === 'cost' || chartMode === f) && !c[f].complete));

  const legend = series.length > 1 ? `<div class="legend">${series.map((s) => `<span><span class="dot ${s.key}"></span>${s.name}</span>`).join('')}</div>` : '';
  const anyPartial = partial.some(Boolean);

  const tableRows = cycles.map((c, i) => `<tr><td>${cycleLabel(c)}${partial[i] ? ' *' : ''}</td>${series.map((s) => `<td class="num">${fmt(s.values[i])}</td>`).join('')}${series.length > 1 ? `<td class="num">${fmt(series.reduce((t, s) => t + s.values[i], 0))}</td>` : ''}</tr>`).join('');

  return `${seg}<div class="card">
    <h2>${title}</h2><div class="muted small">${sub}</div>
    ${legend}
    <div class="chart-wrap" id="chart">${barChart(labels, series, fmt, ref, partial)}<div class="tooltip" hidden></div></div>
    ${anyPartial ? '<div class="muted small">Faded bars are months that are not finished or are missing a reading, so they only show usage so far.</div>' : ''}
    <details style="margin-top:12px"><summary class="muted small">Show as a table</summary>
      <table><thead><tr><th>Month</th>${series.map((s) => `<th class="num">${s.name}</th>`).join('')}${series.length > 1 ? '<th class="num">Total</th>' : ''}</tr></thead><tbody>${tableRows}</tbody></table>
      ${anyPartial ? '<div class="muted small">* not complete yet</div>' : ''}
    </details>
  </div>`;
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function topRounded(x, y, w, h, r) {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}
let chartData = null;
function barChart(labels, series, fmt, ref, partial) {
  const W = 360, H = 230, padL = 44, padR = 8, padT = 22, padB = 26;
  const pw = W - padL - padR, ph = H - padT - padB;
  const n = labels.length;
  const totals = labels.map((_, i) => series.reduce((s, se) => s + se.values[i], 0));
  const max = niceMax(Math.max(...totals, ref ? ref.value * 1.08 : 0));
  const y = (v) => padT + ph - (v / max) * ph;
  const slot = pw / n, bw = Math.min(28, slot * 0.62);
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = (max / 4) * k, yy = y(v);
    g += `<line class="gridline" x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}"/>`;
    g += `<text class="axis" x="${padL - 6}" y="${yy + 4}" text-anchor="end">${fmt === money ? money0(v) : Math.round(v).toLocaleString('en-GB')}</text>`;
  }
  let bars = '', hits = '';
  labels.forEach((lab, i) => {
    const x = padL + slot * i + (slot - bw) / 2;
    let base = 0;
    const nonZero = series.filter((s) => s.values[i] > 0);
    series.forEach((s) => {
      const v = s.values[i];
      if (v <= 0) return;
      const top = s === nonZero[nonZero.length - 1];
      const y0 = y(base), y1 = y(base + v);
      const gap = base > 0 ? 2 : 0; // surface gap between stacked segments
      const h = Math.max(0, y0 - y1 - gap);
      bars += top ? `<path class="${s.key} ${partial[i] ? 'partial' : ''}" d="${topRounded(x, y1, bw, h, 4)}"/>` : `<rect class="${s.key} ${partial[i] ? 'partial' : ''}" x="${x}" y="${y1}" width="${bw}" height="${h}"/>`;
      base += v;
    });
    hits += `<rect class="hit" data-i="${i}" x="${padL + slot * i}" y="${padT}" width="${slot}" height="${ph}"/>`;
    g += `<text class="axis" x="${padL + slot * i + slot / 2}" y="${H - 8}" text-anchor="middle">${lab}</text>`;
  });
  let refs = '';
  if (ref) {
    const yy = y(ref.value);
    refs = `<line class="ref" x1="${padL}" x2="${W - padR}" y1="${yy}" y2="${yy}"/><text class="ref-label" x="${padL + 4}" y="${yy - 5}" text-anchor="start">${ref.label}</text>`;
  }
  chartData = { labels, series, fmt, partial, slot, padL, W };
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart, see the table below for the values">${g}${hits}${bars}${refs}</svg>`;
}
function bindChart() {
  const wrap = $('#chart'); if (!wrap || !chartData) return;
  const tip = $('.tooltip', wrap);
  const show = (el) => {
    $$('.hit', wrap).forEach((h) => h.classList.toggle('active', h === el));
    const i = +el.dataset.i, d = chartData;
    const cycles = [...compute().cycles.values()].sort((a, b) => a.end - b.end).slice(-12);
    const c = cycles[i];
    const rows = d.series.map((s) => `<div class="t-row"><span><span class="dot ${s.key}"></span>${s.name}</span><strong>${d.fmt(s.values[i])}</strong></div>`).join('');
    const total = d.series.length > 1 ? `<div class="t-row"><span>Total</span><strong>${d.fmt(d.series.reduce((t, s) => t + s.values[i], 0))}</strong></div>` : '';
    tip.innerHTML = `<div class="t-title">${cycleLabel(c)}</div>${rows}${total}${d.partial[i] ? '<div class="muted small">So far (not complete)</div>' : ''}`;
    tip.hidden = false;
    const svg = $('svg', wrap); const scale = svg.getBoundingClientRect().width / d.W;
    let left = (d.padL + d.slot * i + d.slot / 2) * scale;
    const half = 85; left = Math.max(half, Math.min(wrap.clientWidth - half, left));
    tip.style.left = left + 'px'; tip.style.top = '-8px';
  };
  $$('.hit', wrap).forEach((h) => { h.addEventListener('click', () => show(h)); h.addEventListener('mouseenter', () => show(h)); });
  wrap.addEventListener('mouseleave', () => { tip.hidden = true; $$('.hit', wrap).forEach((h) => h.classList.remove('active')); });
}

let editingTariff = null;
let tariffFormOpen = false;
function viewTariffs() {
  const ed = editingTariff ? S.tariffs.find((t) => t.id === editingTariff) : null;
  const today = dn(todayStr());
  const lists = FUEL_ORDER.map((f) => {
    const tl = tariffsFor(f);
    const current = tariffAt(tl, today);
    const items = tl.length ? [...tl].reverse().map((t) => `<div class="list-item"><div class="main">
        <div class="title">${esc(t.name || 'Tariff')}${t === current ? '<span class="badge">Current</span>' : ''}</div>
        <div class="muted small">From ${fmtDate(t.start)} · VAT ${t.vat}%</div>
        <div class="small">Unit rate ${(+exVat(t, t.unit).toFixed(3))}p ex VAT / ${(+incVat(t, t.unit).toFixed(3))}p inc VAT per kWh</div>
        <div class="small">Standing ${(+exVat(t, t.standing).toFixed(3))}p ex VAT / ${(+incVat(t, t.standing).toFixed(3))}p inc VAT per day</div>
      </div>
      <button class="icon-btn" data-edit-tariff="${t.id}" aria-label="Edit tariff">${ICON_EDIT}</button>
      <button class="icon-btn" data-del-tariff="${t.id}" aria-label="Delete tariff">${ICON_DEL}</button></div>`).join('') : '<div class="empty small">No tariff yet. Costs cannot be calculated without one.</div>';
    return `<div class="card"><h2><span class="dot ${f}"></span>${FUELS[f]}</h2>${items}</div>`;
  }).join('');

  const open = tariffFormOpen || ed;
  const t = ed || { fuel: 'elec', name: '', start: todayStr(), unit: '', standing: '', vat: '', incVat: false };
  const form = open ? `<div class="card"><h2>${ed ? 'Edit tariff' : 'New tariff'}</h2>
    <p class="muted small">When your prices change (new supplier, new home, new tariff or a price cap change), add a new tariff with the date it starts. Readings before that date keep the old prices.</p>
    <form id="tariff-form" novalidate>
      <div class="seg" role="radiogroup" aria-label="Fuel">
        ${FUEL_ORDER.map((f) => `<label><input type="radio" name="fuel" value="${f}" ${t.fuel === f ? 'checked' : ''}><span>${FUELS[f]}</span></label>`).join('')}
      </div>
      <div class="field"><label for="t-name">Name</label><input id="t-name" name="name" type="text" maxlength="60" placeholder="e.g. British Gas Standard Variable" value="${esc(t.name)}"></div>
      <div class="field"><label for="t-start">Starts on</label><input id="t-start" name="start" type="date" required value="${t.start}"></div>
      <div class="grid2">
        <div class="field"><label for="t-unit">Unit rate (p/kWh)</label><input id="t-unit" name="unit" type="number" inputmode="decimal" step="any" min="0" required value="${t.unit}"></div>
        <div class="field"><label for="t-standing">Standing (p/day)</label><input id="t-standing" name="standing" type="number" inputmode="decimal" step="any" min="0" required value="${t.standing}"></div>
      </div>
      <div class="field"><label for="t-vat">VAT rate (%)</label><input id="t-vat" name="vat" type="number" inputmode="decimal" step="any" min="0" max="100" required value="${t.vat}">
        <div class="hint">Usually 5% for home energy. Enter 0 if no VAT is charged.</div></div>
      <label class="check"><input type="checkbox" name="incVat" ${t.incVat ? 'checked' : ''}> The prices I entered already include VAT</label>
      <div class="hint" style="margin-bottom:12px">Your bill lists prices without VAT. Supplier websites often show them with VAT.</div>
      <div class="btn-row"><button type="button" class="btn" id="t-cancel">Cancel</button><button class="btn primary" type="submit">Save tariff</button></div>
    </form></div>` : `<button class="btn primary block" id="t-new" style="margin-bottom:16px">Add a new tariff</button>`;

  return form + lists;
}

function viewSettings() {
  const s = S.settings;
  return `<form id="settings-form" novalidate>
    <div class="card"><h2>Budget</h2>
      <div class="seg" role="radiogroup" aria-label="Budget type">
        <label><input type="radio" name="budgetMode" value="combined" ${s.budgetMode === 'combined' ? 'checked' : ''}><span>Both together</span></label>
        <label><input type="radio" name="budgetMode" value="separate" ${s.budgetMode === 'separate' ? 'checked' : ''}><span>Each fuel</span></label>
      </div>
      <div class="field" ${s.budgetMode === 'combined' ? '' : 'hidden'} id="b-combined"><label for="s-budget">Monthly budget (£)</label><input id="s-budget" name="budget" type="number" inputmode="decimal" step="any" min="0" value="${s.budget}"></div>
      <div class="grid2" ${s.budgetMode === 'separate' ? '' : 'hidden'} id="b-separate">
        <div class="field"><label for="s-be">Electricity (£)</label><input id="s-be" name="budgetElec" type="number" inputmode="decimal" step="any" min="0" value="${s.budgetElec}"></div>
        <div class="field"><label for="s-bg">Gas (£)</label><input id="s-bg" name="budgetGas" type="number" inputmode="decimal" step="any" min="0" value="${s.budgetGas}"></div>
      </div>
    </div>
    <div class="card"><h2>Costs</h2>
      <label class="check"><input type="checkbox" name="showVat" ${s.showVat ? 'checked' : ''}> Show amounts including VAT</label>
      <div class="field"><label for="s-day">Billing day of the month</label><input id="s-day" name="billingDay" type="number" inputmode="numeric" min="1" max="31" step="1" value="${s.billingDay}">
        <div class="hint">The day your bill period ends and you take readings. Months are grouped by it.</div></div>
    </div>
    <div class="card"><h2>Gas meter</h2>
      <div class="seg" role="radiogroup" aria-label="Gas meter units">
        <label><input type="radio" name="gasUnit" value="m3" ${s.gasUnit === 'm3' ? 'checked' : ''}><span>m³ (cubic metres)</span></label>
        <label><input type="radio" name="gasUnit" value="kwh" ${s.gasUnit === 'kwh' ? 'checked' : ''}><span>kWh</span></label>
      </div>
      <div class="field"><label for="s-cv">Default calorific value</label><input id="s-cv" name="cv" type="number" inputmode="decimal" step="any" min="30" max="45" value="${s.cv}">
        <div class="hint">From your bill (usually 38–41). kWh = m³ × 1.02264 × calorific value ÷ 3.6.</div></div>
    </div>
    <button class="btn primary block" type="submit" style="margin-bottom:16px">Save settings</button>
  </form>
  <div class="card"><h2>Backup</h2>
    <p class="muted small">Your data is stored only on this phone. If you clear Chrome's data or change phones, it is lost. Export a backup now and then (for example to Google Drive).</p>
    <div class="btn-row"><button class="btn" id="export">Export backup</button><label class="btn" for="import-file" style="margin:0">Import backup</label></div>
    <input type="file" id="import-file" accept="application/json,.json" hidden>
  </div>
  <div class="card"><h2>Reset</h2>
    <p class="muted small">Delete all readings, tariffs and settings from this phone.</p>
    <button class="btn danger block" id="reset">Delete all data</button>
  </div>
  <p class="muted small" style="text-align:center">Energy Tracker · data stays on this device</p>`;
}

/* ---------------- routing & events ---------------- */
const VIEWS = {
  home: ['Overview', viewHome],
  readings: ['Readings', viewReadings],
  charts: ['Charts', viewCharts],
  tariffs: ['Tariffs', viewTariffs],
  settings: ['Settings', viewSettings],
};
function currentTab() { const h = location.hash.slice(1); return VIEWS[h] ? h : 'home'; }
function render(keepScroll = true) {
  const tab = currentTab();
  const y = window.scrollY;
  $('#page-title').textContent = VIEWS[tab][0];
  $('#vat-chip').textContent = `Amounts ${vatLabel()}`;
  $('#view').innerHTML = VIEWS[tab][1]();
  $$('.tabbar a').forEach((a) => { const on = a.dataset.tab === tab; a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  if (tab === 'charts') bindChart();
  if (!keepScroll) window.scrollTo(0, 0); else window.scrollTo(0, y);
}
window.addEventListener('hashchange', () => { editingReading = null; editingTariff = null; tariffFormOpen = false; showHistory = false; render(false); });

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.name === 'fuel' && t.closest('#reading-form')) {
    readingFuel = t.value;
    const gasM3 = t.value === 'gas' && S.settings.gasUnit === 'm3';
    $('#cv-field').hidden = !gasM3;
    $('#r-unit').textContent = `(${gasM3 ? 'm³' : 'kWh'})`;
  }
  if (t.name === 'chart') { chartMode = t.value; render(); }
  if (t.name === 'budgetMode') { $('#b-combined').hidden = t.value !== 'combined'; $('#b-separate').hidden = t.value !== 'separate'; }
  if (t.id === 'import-file' && t.files[0]) importBackup(t.files[0]);
});

document.addEventListener('click', (e) => {
  const b = e.target.closest('button, [data-edit-reading]');
  if (!b) return;
  if (b.dataset.editReading) { editingReading = b.dataset.editReading; render(false); return; }
  if (b.dataset.delReading) {
    const r = S.readings.find((x) => x.id === b.dataset.delReading);
    if (r && confirm(`Delete the ${FUELS[r.fuel].toLowerCase()} reading of ${fmtDate(r.date)} (${r.value})?`)) {
      S.readings = S.readings.filter((x) => x.id !== r.id); save(); render(); toast('Reading deleted');
    }
    return;
  }
  if (b.dataset.editTariff) { editingTariff = b.dataset.editTariff; render(false); return; }
  if (b.dataset.delTariff) {
    const t = S.tariffs.find((x) => x.id === b.dataset.delTariff);
    if (t && confirm(`Delete the ${FUELS[t.fuel].toLowerCase()} tariff "${t.name || 'Tariff'}" starting ${fmtDate(t.start)}?`)) {
      S.tariffs = S.tariffs.filter((x) => x.id !== t.id); save(); render(); toast('Tariff deleted');
    }
    return;
  }
  switch (b.id) {
    case 'r-cancel': editingReading = null; render(); break;
    case 'open-history': showHistory = true; render(); break;
    case 'close-history': showHistory = false; render(); break;
    case 't-new': tariffFormOpen = true; render(false); break;
    case 't-cancel': tariffFormOpen = false; editingTariff = null; render(); break;
    case 'export': exportBackup(); break;
    case 'reset':
      if (confirm('Delete ALL readings, tariffs and settings from this phone? This cannot be undone.')) {
        S = { ...defaultData(), readings: [], tariffs: [] }; save(); render(false); toast('All data deleted');
      }
      break;
  }
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target;
  const fd = new FormData(f);
  if (f.id === 'reading-form') saveReading(fd);
  else if (f.id === 'history-form') saveHistory(fd);
  else if (f.id === 'tariff-form') saveTariff(fd);
  else if (f.id === 'settings-form') saveSettings(fd);
});

function saveReading(fd) {
  const fuel = fd.get('fuel'), date = fd.get('date'), value = num(fd.get('value'));
  const cvRaw = fd.get('cv'); const cv = cvRaw ? num(cvRaw) : null;
  if (!date) return toast('Please choose a date');
  if (!Number.isFinite(value) || value < 0) return toast('Please enter the meter reading');
  if (cvRaw && (!Number.isFinite(cv) || cv < 30 || cv > 45)) return toast('Calorific value should be between 30 and 45');
  const clash = S.readings.find((r) => r.fuel === fuel && r.date === date && r.id !== editingReading);
  if (clash && !confirm(`There is already a ${FUELS[fuel].toLowerCase()} reading on ${fmtDate(date)} (${clash.value}). Replace it?`)) return;
  if (clash) S.readings = S.readings.filter((r) => r.id !== clash.id);
  const rec = { id: editingReading || uid(), fuel, date, value };
  if (fuel === 'gas' && cv) rec.cv = cv;
  if (editingReading) S.readings = S.readings.map((r) => (r.id === editingReading ? rec : r));
  else S.readings.push(rec);
  readingFuel = fuel; editingReading = null;
  save(); render(); toast('Reading saved');
}

function saveHistory(fd) {
  let added = 0, bad = 0;
  for (let i = 0; i < 7; i++) {
    const date = fd.get('d' + i);
    for (const [fuel, key] of [['elec', 'e'], ['gas', 'g']]) {
      const raw = fd.get(key + i);
      if (raw === '' || raw == null) continue;
      const value = num(raw);
      if (!date || !Number.isFinite(value) || value < 0) { bad++; continue; }
      const ex = S.readings.find((r) => r.fuel === fuel && r.date === date);
      if (ex) { if (ex.value !== value) { ex.value = value; added++; } }
      else { S.readings.push({ id: uid(), fuel, date, value }); added++; }
    }
  }
  save(); showHistory = false; render();
  toast(bad ? `${added} saved, ${bad} skipped (not a number)` : `${added} reading${added === 1 ? '' : 's'} saved`);
}

function saveTariff(fd) {
  const rec = {
    id: editingTariff || uid(),
    fuel: fd.get('fuel'),
    name: String(fd.get('name') || '').trim(),
    start: fd.get('start'),
    unit: num(fd.get('unit')),
    standing: num(fd.get('standing')),
    vat: num(fd.get('vat')),
    incVat: fd.get('incVat') === 'on',
  };
  if (!rec.start) return toast('Please choose the start date');
  if (!Number.isFinite(rec.unit) || rec.unit < 0) return toast('Please enter the unit rate in pence');
  if (!Number.isFinite(rec.standing) || rec.standing < 0) return toast('Please enter the standing charge in pence');
  if (!Number.isFinite(rec.vat) || rec.vat < 0 || rec.vat > 100) return toast('Please enter the VAT rate (e.g. 5 or 0)');
  if (rec.unit > 200 || rec.standing > 500) { if (!confirm('These prices look very high. Prices are in pence (e.g. 27.044), not pounds. Save anyway?')) return; }
  const clash = S.tariffs.find((t) => t.fuel === rec.fuel && t.start === rec.start && t.id !== rec.id);
  if (clash) return toast(`Another ${FUELS[rec.fuel].toLowerCase()} tariff already starts on that date`);
  if (editingTariff) S.tariffs = S.tariffs.map((t) => (t.id === editingTariff ? rec : t));
  else S.tariffs.push(rec);
  editingTariff = null; tariffFormOpen = false;
  save(); render(false); toast('Tariff saved');
}

function saveSettings(fd) {
  const s = { ...S.settings };
  s.budgetMode = fd.get('budgetMode');
  for (const k of ['budget', 'budgetElec', 'budgetGas']) { const v = num(fd.get(k)); if (Number.isFinite(v) && v >= 0) s[k] = v; }
  s.showVat = fd.get('showVat') === 'on';
  const day = parseInt(fd.get('billingDay'), 10);
  if (day >= 1 && day <= 31) s.billingDay = day; else return toast('Billing day must be 1 to 31');
  s.gasUnit = fd.get('gasUnit');
  const cv = num(fd.get('cv'));
  if (Number.isFinite(cv) && cv >= 30 && cv <= 45) s.cv = cv; else return toast('Calorific value should be between 30 and 45');
  S.settings = s; save(); render(); toast('Settings saved');
}

function exportBackup() {
  const blob = new Blob([JSON.stringify(S, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `energy-backup-${todayStr()}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('Backup downloaded');
}
function importBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const d = JSON.parse(reader.result);
      if (!isValidData(d)) throw new Error('bad');
      if (!confirm(`Replace the data on this phone with this backup (${d.readings.length} readings, ${d.tariffs.length} tariffs)?`)) return;
      S = { ...d, settings: { ...defaultData().settings, ...d.settings } };
      save(); render(); toast('Backup imported');
    } catch (err) { toast('That file is not an Energy Tracker backup'); }
  };
  reader.readAsText(file);
}

/* ---------------- start ---------------- */
try { if (!localStorage.getItem(STORE_KEY)) save(); } catch (e) { /* storage unavailable */ }
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
render(false);
