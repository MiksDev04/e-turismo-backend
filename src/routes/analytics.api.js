import express from 'express';
import crypto from 'crypto';
import { rateLimit } from 'express-rate-limit';
import db from '../config/db.js';
import auth from '../middleware/auth.js';

/**
 * Admin analytics for the dashboard "Insights" modal. Single file:
 *   GET  /api/admin/analytics/forecast
 *   GET  /api/admin/analytics/flags
 *   POST /api/admin/analytics/insights   { year, month }   (month 0 = All Months)
 * Env (optional): GEMINI_API_KEY, GEMINI_MODEL, ANALYTICS_NO_RECORD_DAYS, INSIGHT_MIN_HOURS
 */
const pool = db.pool;

// Flag thresholds. 7 days matches the existing "low_activity" rule on the
// Accommodations / Attractions pages. Override with ANALYTICS_NO_RECORD_DAYS.
const NO_RECORD_DAYS = Math.max(1, parseInt(process.env.ANALYTICS_NO_RECORD_DAYS, 10) || 7);
const REPEAT_MIN_DAYS = 5; // same daily total this many days in a row
const ORIGIN_MISSING_PCT = 50; // % of visit entries with no origin
const ORIGIN_MISSING_MIN_ENTRIES = 5;

// Forecast tuning. With fewer than SEASONAL_MONTHS of history there is no
// "same month last year", so a damped recent trend is used instead.
const MIN_MONTHS = 3;
const SEASONAL_MONTHS = 12;
const DAMPING = 0.7;

const num = (v) => Number(v) || 0;
const pad = (x) => String(x).padStart(2, '0');
const ymKey = (y, m) => `${y}-${pad(m)}`;
const DAY = 86400000;

function manilaString() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Manila' }); // YYYY-MM-DD HH:mm:ss
}
function manilaYM() {
  const s = manilaString();
  return [Number(s.slice(0, 4)), Number(s.slice(5, 7))];
}
function addMonths(y, m, k) {
  const t = y * 12 + (m - 1) + k;
  return [Math.floor(t / 12), (t % 12) + 1];
}

/* ------------------------------------------------------------------ */
/* Monthly totals, counted exactly like GET /api/dashboard/trend:      */
/*  - accommodations: guests x days, spread over check_in..checkout    */
/*  - attractions: approved attractions only, guest_count > 0          */
/* ------------------------------------------------------------------ */
function spreadGuestDays(records, into) {
  for (const r of records) {
    const guests = Number(r.total_guests);
    if (!Number.isFinite(guests) || guests <= 0) continue;
    const ci = Date.parse(`${String(r.check_in).substring(0, 10)}T00:00:00Z`);
    const co = Date.parse(`${String(r.actual_check_out ?? r.check_out).substring(0, 10)}T00:00:00Z`);
    if (Number.isNaN(ci) || Number.isNaN(co) || co < ci) continue;
    const end = ci + (Math.round((co - ci) / DAY) + 1) * DAY;
    let cur = ci;
    while (cur < end) {
      const d = new Date(cur);
      const monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
      const chunkEnd = Math.min(monthEnd, end);
      const key = ymKey(d.getUTCFullYear(), d.getUTCMonth() + 1);
      into.set(key, (into.get(key) || 0) + guests * Math.round((chunkEnd - cur) / DAY));
      cur = chunkEnd;
    }
  }
}

/* Tourist count of one stay inside [startStr, endStr): guests x days present,
   same rule as the dashboard's _recordGuestDays (check-in .. check-out inclusive). */
function stayCountInPeriod(r, startStr, endStr) {
  const guests = Number(r.total_guests);
  if (!Number.isFinite(guests) || guests <= 0) return 0;
  const ci = Date.parse(`${String(r.check_in).substring(0, 10)}T00:00:00Z`);
  const co = Date.parse(`${String(r.actual_check_out ?? r.check_out).substring(0, 10)}T00:00:00Z`);
  if (Number.isNaN(ci) || Number.isNaN(co) || co < ci) return 0;
  const s = Math.max(ci, Date.parse(`${startStr}T00:00:00Z`));
  const e = Math.min(co + DAY, Date.parse(`${endStr}T00:00:00Z`));
  return e > s ? guests * Math.round((e - s) / DAY) : 0;
}

async function monthlySeries() {
  const [y] = manilaYM();
  const from = `${y - 5}-01-01`;
  const [accRows] = await pool.execute(
    `SELECT check_in, check_out, actual_check_out, total_guests
       FROM guest_records
      WHERE is_deleted = FALSE AND check_in >= ?`,
    [from]
  );
  const [attRows] = await pool.execute(
    `SELECT DATE_FORMAT(avl.visit_date, '%Y-%m') AS ym, SUM(avl.guest_count) AS c
       FROM attraction_visit_logs avl
       JOIN tourist_attractions ta ON ta.id = avl.attraction_id
      WHERE avl.deleted_at IS NULL AND ta.deleted_at IS NULL AND ta.status = 'approved'
        AND avl.guest_count > 0 AND avl.visit_date >= ?
      GROUP BY ym`,
    [from]
  );
  const acc = new Map();
  const att = new Map();
  const total = new Map();
  spreadGuestDays(accRows, acc);
  attRows.forEach((r) => att.set(r.ym, num(r.c)));
  new Set([...acc.keys(), ...att.keys()]).forEach((k) =>
    total.set(k, (acc.get(k) || 0) + (att.get(k) || 0))
  );
  return { acc, att, total };
}

/* ------------------------------------------------------------------ */
/* Forecast: same month last year x recent year-over-year growth       */
/* Pure function (easy to test): totals Map<'YYYY-MM', n>, current y/m */
/* ------------------------------------------------------------------ */
function forecastFromTotals(totals, cy, cm) {
  const curKey = ymKey(cy, cm);
  const done = [...totals.keys()].filter((k) => k < curKey).sort();
  if (!done.length) return { enough: false, needed: MIN_MONTHS, have: 0, history: [], forecast: [] };

  let [y, m] = done[0].split('-').map(Number);
  const [ey, em] = addMonths(cy, cm, -1);
  const series = [];
  while (y < ey || (y === ey && m <= em)) {
    series.push({ key: ymKey(y, m), total: totals.get(ymKey(y, m)) || 0 });
    [y, m] = addMonths(y, m, 1);
  }
  const N = series.length;
  if (N < MIN_MONTHS) return { enough: false, needed: MIN_MONTHS, have: N, history: [], forecast: [] };

  const sum = (arr) => arr.reduce((a, b) => a + b.total, 0);
  const lastThreeAvg = sum(series.slice(-3)) / 3;
  const seasonal = N >= SEASONAL_MONTHS;
  const forecast = [];
  let growth = null;

  if (seasonal) {
    growth = 1;
    if (N >= 15) {
      const prior = sum(series.slice(-15, -12));
      if (prior > 0) growth = Math.min(1.6, Math.max(0.6, sum(series.slice(-3)) / prior));
    }
    const band = N >= 24 ? 0.15 : 0.2;
    for (let j = 1; j <= 3; j++) {
      const [fy, fm] = addMonths(cy, cm, j);
      const base = series[N + j - 12].total;
      const predicted = Math.round(base > 0 ? base * growth : lastThreeAvg);
      forecast.push({ month: ymKey(fy, fm), predicted, low: Math.round(predicted * (1 - band)), high: Math.round(predicted * (1 + band)) });
    }
  } else {
    const recent = series.slice(-6).map((s) => s.total);
    const k = recent.length;
    const xMean = (k - 1) / 2;
    const yMean = recent.reduce((a, b) => a + b, 0) / k;
    let nu = 0, de = 0;
    recent.forEach((v, i) => { nu += (i - xMean) * (v - yMean); de += (i - xMean) ** 2; });
    const maxStep = lastThreeAvg * 0.25;
    const slope = de ? Math.max(-maxStep, Math.min(maxStep, nu / de)) : 0;
    const level = lastThreeAvg + slope;
    const dampedSum = (n) => { let s = 0; for (let i = 1; i <= n; i++) s += DAMPING ** i; return s; };
    const baseBand = N < 6 ? 0.3 : 0.25;
    for (let j = 1; j <= 3; j++) {
      const [fy, fm] = addMonths(cy, cm, j);
      const predicted = Math.max(0, Math.round(level + slope * dampedSum(j + 1)));
      const band = baseBand + 0.05 * (j - 1);
      forecast.push({ month: ymKey(fy, fm), predicted, low: Math.round(predicted * (1 - band)), high: Math.round(predicted * (1 + band)) });
    }
  }

  const history = series.slice(-11).map((s) => ({ month: s.key, total: s.total, partial: false }));
  history.push({ month: curKey, total: totals.get(curKey) || 0, partial: true });
  return { enough: true, seasonal, method: seasonal ? 'same month last year x recent growth' : 'damped recent trend (short history)', growthFactor: growth === null ? null : Number(growth.toFixed(2)), history, forecast };
}

async function getForecast() {
  const { total } = await monthlySeries();
  const [cy, cm] = manilaYM();
  return forecastFromTotals(total, cy, cm);
}

/* ------------------------------------------------------------------ */
/* Needs-follow-up flags                                               */
/* ------------------------------------------------------------------ */
function longestRun(days) {
  let best = { len: 0, total: 0 };
  let cur = { len: 0, total: null, last: null };
  for (const x of days) {
    const t = Date.parse(`${x.d}T00:00:00Z`);
    if (cur.last !== null && x.total === cur.total && t - cur.last === DAY) cur.len += 1;
    else cur = { len: 1, total: x.total, last: null };
    cur.last = t;
    if (cur.len > best.len) best = { len: cur.len, total: cur.total };
  }
  return best;
}

async function getFlags() {
  const D = NO_RECORD_DAYS; // sanitized integer, safe to inline
  const [[noRecAcc], [noRecAtt], [overdue], [overCap], [daily], [origin]] = await Promise.all([
    pool.execute(
      `SELECT b.id, b.business_name AS name, COUNT(gr.id) AS records,
              DATEDIFF(CURDATE(), MAX(COALESCE(gr.actual_check_out, CURDATE()))) AS days
         FROM businesses b
         LEFT JOIN guest_records gr
           ON gr.business_id = b.id AND gr.is_deleted = FALSE AND gr.check_in <= CURDATE()
        WHERE b.deleted_at IS NULL AND b.status = 'approved'
          AND b.created_at < DATE_SUB(CURDATE(), INTERVAL ${D} DAY)
        GROUP BY b.id, b.business_name
       HAVING records = 0 OR days >= ${D}`
    ),
    pool.execute(
      `SELECT ta.id, ta.attraction_name AS name, COUNT(avl.id) AS records,
              DATEDIFF(CURDATE(), MAX(avl.visit_date)) AS days
         FROM tourist_attractions ta
         LEFT JOIN attraction_visit_logs avl
           ON avl.attraction_id = ta.id AND avl.deleted_at IS NULL
        WHERE ta.deleted_at IS NULL AND ta.status = 'approved'
          AND ta.created_at < DATE_SUB(CURDATE(), INTERVAL ${D} DAY)
        GROUP BY ta.id, ta.attraction_name
       HAVING records = 0 OR days >= ${D}`
    ),
    pool.execute(
      `SELECT b.id, b.business_name AS name, COUNT(*) AS cnt,
              MAX(DATEDIFF(CURDATE(), gr.check_out)) AS max_days
         FROM guest_records gr
         JOIN businesses b ON b.id = gr.business_id AND b.deleted_at IS NULL
        WHERE gr.is_deleted = FALSE AND gr.status = 'active'
          AND gr.actual_check_out IS NULL AND gr.check_out < CURDATE()
        GROUP BY b.id, b.business_name`
    ),
    pool.execute(
      `SELECT t.business_id AS id, b.business_name AS name, COUNT(*) AS cnt,
              SUBSTRING_INDEX(GROUP_CONCAT(CONCAT(t.total_guests, '/', t.cap)
                ORDER BY (t.total_guests - t.cap) DESC), ',', 1) AS worst
         FROM (
           SELECT gr.id, gr.business_id, gr.total_guests, SUM(r.capacity) AS cap
             FROM guest_records gr
             JOIN guest_record_rooms grr ON grr.guest_record_id = gr.id AND grr.deleted_at IS NULL
             JOIN rooms r ON r.id = grr.room_id
            WHERE gr.is_deleted = FALSE AND gr.status = 'active'
            GROUP BY gr.id, gr.business_id, gr.total_guests
           HAVING SUM(r.capacity) < gr.total_guests
         ) t
         JOIN businesses b ON b.id = t.business_id AND b.deleted_at IS NULL
        GROUP BY t.business_id, b.business_name`
    ),
    pool.execute(
      `SELECT ta.id, ta.attraction_name AS name,
              DATE_FORMAT(avl.visit_date, '%Y-%m-%d') AS d, SUM(avl.guest_count) AS total
         FROM attraction_visit_logs avl
         JOIN tourist_attractions ta
           ON ta.id = avl.attraction_id AND ta.deleted_at IS NULL AND ta.status = 'approved'
        WHERE avl.deleted_at IS NULL AND avl.visit_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
        GROUP BY ta.id, ta.attraction_name, avl.visit_date
        ORDER BY ta.id, avl.visit_date`
    ),
    pool.execute(
      `SELECT ta.id, ta.attraction_name AS name, COUNT(*) AS entries,
              SUM(avl.is_foreign = 0 AND avl.country IS NULL
                  AND avl.province IS NULL AND avl.city_municipality IS NULL) AS missing
         FROM attraction_visit_logs avl
         JOIN tourist_attractions ta
           ON ta.id = avl.attraction_id AND ta.deleted_at IS NULL AND ta.status = 'approved'
        WHERE avl.deleted_at IS NULL AND avl.visit_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
        GROUP BY ta.id, ta.attraction_name`
    ),
  ]);

  const flags = [];
  noRecAcc.forEach((r) =>
    flags.push({
      type: 'no_records', label: 'No records', kind: 'accommodation', id: r.id, name: r.name,
      detail: num(r.records) === 0 ? 'No guest record saved yet' : `No guest activity for ${num(r.days)} days`,
    }));
  noRecAtt.forEach((r) =>
    flags.push({
      type: 'no_records', label: 'No records', kind: 'attraction', id: r.id, name: r.name,
      detail: num(r.records) === 0 ? 'No visit record saved yet' : `No visit record saved for ${num(r.days)} days`,
    }));
  overdue.forEach((r) =>
    flags.push({
      type: 'overdue', label: 'Overdue', kind: 'accommodation', id: r.id, name: r.name,
      detail: `${num(r.cnt)} ${num(r.cnt) === 1 ? 'stay' : 'stays'} still active past planned check-out (oldest: ${num(r.max_days)} days)`,
    }));
  overCap.forEach((r) => {
    const [g, c] = String(r.worst).split('/');
    flags.push({
      type: 'over_capacity', label: 'Over capacity', kind: 'accommodation', id: r.id, name: r.name,
      detail: num(r.cnt) === 1
        ? `${g} guests assigned to rooms with a total capacity of ${c}`
        : `${num(r.cnt)} stays exceed room capacity (worst: ${g} guests, capacity ${c})`,
    });
  });

  const byAttraction = new Map();
  daily.forEach((r) => {
    if (!byAttraction.has(r.id)) byAttraction.set(r.id, { name: r.name, days: [] });
    byAttraction.get(r.id).days.push({ d: r.d, total: num(r.total) });
  });
  byAttraction.forEach((v, id) => {
    const run = longestRun(v.days);
    if (run.len >= REPEAT_MIN_DAYS)
      flags.push({
        type: 'check_data', label: 'Check data', kind: 'attraction', id, name: v.name,
        detail: `Same daily total (${run.total}) logged ${run.len} days in a row`,
      });
  });

  origin.forEach((r) => {
    const entries = num(r.entries);
    const pct = entries ? Math.round((num(r.missing) / entries) * 100) : 0;
    if (entries >= ORIGIN_MISSING_MIN_ENTRIES && pct >= ORIGIN_MISSING_PCT)
      flags.push({
        type: 'origin_missing', label: 'Origin missing', kind: 'attraction', id: r.id, name: r.name,
        detail: `${pct}% of visit entries in the last 30 days have no origin entered`,
      });
  });

  const rank = { no_records: 0, overdue: 1, over_capacity: 2, check_data: 3, origin_missing: 4 };
  flags.sort((a, b) => rank[a.type] - rank[b.type] || a.name.localeCompare(b.name));
  return { thresholdDays: D, count: flags.length, flags };
}

/* ------------------------------------------------------------------ */
/* Aggregate for the AI reading: numbers only, no names/personal data. */
/* Origin is read the way the dashboard donuts read it: accommodation  */
/* stays by lead guest (1 per record), attractions by guest_count.     */
/* ------------------------------------------------------------------ */
async function buildAggregate(year, month) {
  const full = month === 0; // 0 = "All Months" (whole year), like the dashboard filter
  const start = full ? `${year}-01-01` : `${year}-${pad(month)}-01`;
  const [ny, nm] = full ? [year + 1, 1] : addMonths(year, month, 1);
  const end = `${ny}-${pad(nm)}-01`; // exclusive

  const [series, [stays], [visits]] = await Promise.all([
    monthlySeries(),
    pool.execute(
      `SELECT lead_country, lead_province, lead_is_overseas, purpose_of_visit,
              total_guests, check_in, check_out, actual_check_out,
              DATEDIFF(COALESCE(actual_check_out, check_out), check_in) AS nights
         FROM guest_records
        WHERE is_deleted = FALSE
          AND ((actual_check_out IS NOT NULL AND actual_check_out >= ?)
               OR (actual_check_out IS NULL AND check_out >= ?))
          AND check_in < ?`,
      [start, start, end]
    ),
    pool.execute(
      `SELECT avl.is_foreign, avl.country, avl.province, avl.city_municipality, avl.guest_count
         FROM attraction_visit_logs avl
         JOIN tourist_attractions ta
           ON ta.id = avl.attraction_id AND ta.deleted_at IS NULL AND ta.status = 'approved'
        WHERE avl.deleted_at IS NULL AND avl.guest_count > 0
          AND avl.visit_date >= ? AND avl.visit_date < ?`,
      [start, end]
    ),
  ]);

  let phil = 0, ofw = 0, foreign = 0, unspec = 0;
  const provinces = new Map();
  const countries = new Map();
  const bump = (map, key, w) => key && map.set(key, (map.get(key) || 0) + w);

  // Same rules as the dashboard donuts: accommodation stays are weighted by
  // their tourist count in the period (guests x days), attractions by
  // guest_count; origin is read from the country (Overseas Filipino first).
  stays.forEach((r) => {
    const w = stayCountInPeriod(r, start, end);
    if (w <= 0) return;
    const country = String(r.lead_country || '').trim();
    if (num(r.lead_is_overseas)) ofw += w;
    else if (!country) unspec += w;
    else if (country.toLowerCase() === 'philippines') phil += w;
    else { foreign += w; bump(countries, country, w); }
    bump(provinces, String(r.lead_province || '').trim(), w);
  });
  visits.forEach((r) => {
    const w = num(r.guest_count);
    const country = String(r.country || '').trim();
    if (!country) unspec += w;
    else if (country.toLowerCase() === 'philippines') phil += w;
    else { foreign += w; bump(countries, country, w); }
    bump(provinces, String(r.province || '').trim(), w);
  });

  const originTotal = phil + ofw + foreign + unspec;
  const pct = (x) => (originTotal ? Math.round((x / originTotal) * 1000) / 10 : 0);
  const top = (map) =>
    [...map].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, guests]) => ({ name, guests }));

  const purposes = new Map();
  stays.forEach((r) => bump(purposes, String(r.purpose_of_visit || '').trim().toLowerCase(), 1));
  const nights = stays.map((r) => num(r.nights));
  const avgStay = nights.length ? Math.round((nights.reduce((a, b) => a + b, 0) / nights.length) * 10) / 10 : null;

  const sumYear = (map, y) => {
    let t = 0;
    for (let m = 1; m <= 12; m++) t += map.get(ymKey(y, m)) || 0;
    return t;
  };
  const key = full ? String(year) : ymKey(year, month);
  const accommodations = full ? sumYear(series.acc, year) : series.acc.get(key) || 0;
  const attractions = full ? sumYear(series.att, year) : series.att.get(key) || 0;
  const total = accommodations + attractions;
  const [py, pm] = addMonths(year, month || 1, -1);
  const previousPeriod = full ? sumYear(series.total, year - 1) : series.total.get(ymKey(py, pm)) || 0;
  const sameMonthLastYear = full ? null : series.total.get(ymKey(year - 1, month)) || 0;
  const change = (cur, prev) => (prev > 0 ? Math.round(((cur - prev) / prev) * 100) : null);

  return {
    period: key,
    totalTourists: total,
    accommodations,
    attractions,
    periodType: full ? 'full year' : 'month',
    countingNote:
      'accommodations = guests x days stayed (guest-days); attractions = visitors; totalTourists = sum of both, not unique people',
    previousPeriod,
    sameMonthLastYear,
    changeVsPreviousPeriodPct: change(total, previousPeriod),
    changeVsSameMonthLastYearPct: full ? null : change(total, sameMonthLastYear),
    avgStayNights: avgStay,
    originSharePct: { philippines: pct(phil), overseasFilipino: pct(ofw), foreign: pct(foreign), unspecified: pct(unspec) },
    topProvinces: top(provinces),
    topForeignCountries: top(countries),
    topPurposes: top(purposes).map(({ name, guests }) => ({ name, stays: guests })),
  };
}



// Env: GEMINI_API_KEY, GEMINI_MODEL (copy the exact ID from Google AI Studio),
// INSIGHT_MIN_HOURS (default 6): reuse a saved reading this long even if new records arrived.
const COOLDOWN_MIN = (Number(process.env.INSIGHT_MIN_HOURS) || 6) * 60;
const TIMEOUT_MS = 15000;
// Bump this whenever SYSTEM_PROMPT changes: saved readings written by an older
// prompt are then regenerated instead of reused (even inside the cooldown).
const PROMPT_VERSION = 2;

const SYSTEM_PROMPT =
  'You are a data analyst for the San Pablo City Tourism Office. Interpret the JSON statistics for the given period (one month or a full year). ' +
  'Use ONLY the numbers in the JSON. Never invent figures, causes or events. If a value is null, say it is unavailable. ' +
  'HOW THE NUMBERS ARE COUNTED: "accommodations" is guest-days, meaning each stay counts its number of guests multiplied by every day of the stay, ' +
  'so one guest staying 4 days counts as 4. "attractions" is the number of visitors logged. "totalTourists" is the sum of both, so it is a volume ' +
  'figure and NOT the number of different people. Never call it unique tourists or arrivals, and never divide it by stays or guests. ' +
  'Say "tourist count" or "guest-days" for accommodations and "visitors" for attractions. A longer average stay raises the accommodation figure. ' +
  'originSharePct counts each accommodation stay once (by its lead guest) and attractions by visitors, so it is not weighted by days. ' +
  'Do not draw conclusions about male/female trends. Write plain English for non-technical staff. ' +
  'Important about the counts: each accommodation guest is counted for every day of their stay, so a longer stay adds more to the accommodations and totalTourists figures. ' +
  'Treat accommodations and totalTourists as tourist counts that already include length of stay, and do not describe them as individual arrivals or unique visitors. ' +
  'Never mention multiplication, formulas or how the counts are calculated, and never use the words "guest-days" or "visitor-days"; simply call them tourists recorded. ' +
  'Return ONLY JSON in this shape: {"summary": string (max 2 sentences), "highlights": array of 2 to 3 short strings, ' +
  '"dataQuality": string (one sentence about unspecified origins or missing data)}.';

function monthLabel(period) {
  if (!period.includes('-')) return period; // full year, e.g. "2026"
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/* Plain summary used when the AI is unavailable (no key, quota hit, timeout). */
function templateInsight(a) {
  let change = '';
  if (a.changeVsPreviousPeriodPct !== null) {
    const p = a.changeVsPreviousPeriodPct;
    change = `, ${p >= 0 ? 'up' : 'down'} ${Math.abs(p)}% from the previous ${a.periodType === 'month' ? 'month' : 'year'}`;
  }
  const highlights = [
    `Accommodations recorded ${a.accommodations} guest-days (guests multiplied by days stayed) and attractions ${a.attractions} visitors.`,
  ];
  if (a.avgStayNights !== null) highlights.push(`The average stay was ${a.avgStayNights} nights.`);
  if (a.topProvinces[0]) highlights.push(`Most domestic visitors came from ${a.topProvinces[0].name}.`);
  else if (a.topPurposes[0]) highlights.push(`The most common purpose of visit was ${a.topPurposes[0].name}.`);
  return {
    summary: `The tourist count (accommodation guest-days plus attraction visitors) was ${a.totalTourists} in ${monthLabel(a.period)}${change}.`,
    highlights: highlights.slice(0, 3),
    dataQuality: `${a.originSharePct.unspecified}% of origins are unspecified, so country and province figures may be understated.`,
  };
}

async function callGemini(aggregate) {
  const key = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL;
  if (!key || !model) throw new Error('Gemini is not configured');

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(aggregate) }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096, responseMimeType: 'application/json' },
        }),
      }
    );
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
    if (typeof parsed.summary !== 'string' || !Array.isArray(parsed.highlights) || typeof parsed.dataQuality !== 'string')
      throw new Error('Unexpected Gemini response shape');
    return {
      summary: parsed.summary,
      highlights: parsed.highlights.filter((h) => typeof h === 'string').slice(0, 3),
      dataQuality: parsed.dataQuality,
    };
  } finally {
    clearTimeout(timer);
  }
}

const inflight = new Map(); // stops double taps from spending quota twice

let tableReady = null;
function ensureTable() {
  tableReady ??= pool
    .execute(
      `CREATE TABLE IF NOT EXISTS analytics_insights (
         id char(36) NOT NULL DEFAULT (uuid()),
         period_year smallint NOT NULL,
         period_month tinyint NOT NULL,
         data_hash char(64) NOT NULL,
         content text NOT NULL,
         created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
         PRIMARY KEY (id),
         UNIQUE KEY uq_insight_period (period_year, period_month)
       ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`
    )
    .catch((err) => {
      tableReady = null;
      throw err;
    });
  return tableReady;
}

async function compute(year, month) {
  await ensureTable();
  const aggregate = await buildAggregate(year, month);
  const hash = crypto.createHash('sha256').update(JSON.stringify(aggregate)).digest('hex');

  const [rows] = await pool.execute(
    `SELECT data_hash, content, created_at, TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS age_min
       FROM analytics_insights WHERE period_year = ? AND period_month = ?`,
    [year, month]
  );
  const row = rows[0];
  const saved = row ? JSON.parse(row.content) : null;
  const { _v, ...savedContent } = saved || {};
  if (row && _v === PROMPT_VERSION && (row.data_hash === hash || Number(row.age_min) < COOLDOWN_MIN)) {
    return { period: aggregate.period, content: savedContent, source: 'cache', generatedAt: row.created_at };
  }

  try {
    const content = await callGemini(aggregate);
    await pool.execute(
      `INSERT INTO analytics_insights (period_year, period_month, data_hash, content)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE data_hash = VALUES(data_hash), content = VALUES(content), created_at = NOW()`,
      [year, month, hash, JSON.stringify({ ...content, _v: PROMPT_VERSION })]
    );
    return { period: aggregate.period, content, source: 'ai', generatedAt: manilaString() };
  } catch (err) {
    console.error('[insights] AI call failed:', err.message);
    if (row) return { period: aggregate.period, content: savedContent, source: 'stale', generatedAt: row.created_at };
    return { period: aggregate.period, content: templateInsight(aggregate), source: 'template', generatedAt: null };
  }
}

function getInsights(year, month) {
  const k = `${year}-${month}`;
  if (!inflight.has(k)) inflight.set(k, compute(year, month).finally(() => inflight.delete(k)));
  return inflight.get(k);
}


const router = express.Router();
const adminGuard = [auth.authenticate, auth.requireRole('admin')];

// Protects the free AI quota: 10 insight requests per admin per 15 minutes.
const insightsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.user.id,
  handler: (req, res) => res.status(429).json({ message: 'Too many requests. Please try again later.' }),
});

/**
 * GET /api/admin/analytics/forecast
 * Admin only: 11 completed months + current month, and a 3-month forecast.
 */
router.get('/forecast', ...adminGuard, async (req, res, next) => {
  try {
    res.json(await getForecast());
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/admin/analytics/flags
 * Admin only: accounts that need follow-up (no records, overdue stays,
 * over capacity, repeated daily totals, missing origin).
 */
router.get('/flags', ...adminGuard, async (req, res, next) => {
  try {
    res.json(await getFlags());
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/admin/analytics/insights   body: { year, month }  (month 0 = All Months)
 * Admin only: AI reading of one month or a full year (cached; falls back to a plain summary).
 */
router.post('/insights', ...adminGuard, insightsLimiter, async (req, res, next) => {
  const year = Number(req.body?.year);
  const month = Number(req.body?.month);
  if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 0 || month > 12) {
    return res.status(400).json({ message: 'year and month (0-12) are required' });
  }
  try {
    res.json(await getInsights(year, month));
  } catch (err) {
    next(err);
  }
});


export default router;