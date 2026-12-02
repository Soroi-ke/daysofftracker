// Soroi Leave Planner - single serverless endpoint.
// POST /api  { action: "...", ...params }   (Authorization: Bearer <token> after login)
// Storage: Upstash Redis (REST). Falls back to in-memory storage for local testing only.

const crypto = require('crypto');

/* ---------- configuration ---------- */
const norm = (s) => String(s || '').trim().toLowerCase();
const OWNER_EMAIL = norm(process.env.OWNER_EMAIL || 'michela@soroi.com'); // the only built-in admin
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim(); // trimmed: Vercel's value box can keep stray spaces/newlines                  // optional: password for the owner account

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const SUPA_URL = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '').replace(/\/+$/, '');
const SUPA_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const SUPA = !!(SUPA_URL && SUPA_KEY);          // Supabase wins if configured, then Upstash Redis, else in-memory (demo)
const PERSISTENT = SUPA || !!REDIS_URL;
const SECRET = process.env.SESSION_SECRET || SUPA_KEY || REDIS_TOKEN || 'local-dev-secret';
const P = 'soroi:';

const ROLES = ['admin', 'user', 'viewer'];
const DEFAULT_DEPTS = [
  { id: 'reservations', name: 'Reservations', order: 1 },
  { id: 'sales-marketing', name: 'Sales & Marketing', order: 2 },
];
const DEFAULT_TYPES = [
  { id: 'sick', name: 'Sick leave', code: 'S', color: '#D9534F', order: 1 },
  { id: 'annual', name: 'Annual leave', code: 'A', color: '#3E9B6E', order: 2 },
  { id: 'off', name: 'Off days', code: 'O', color: '#4A86C5', order: 3 },
  { id: 'tradeshow', name: 'Trade show', code: 'T', color: '#E0A030', order: 4 },
  { id: 'event', name: 'Work event', code: 'E', color: '#8E5BB5', order: 5 },
  // a "work" type is time WORKED (e.g. on a Sunday or public holiday): markable on any day, counted as extra days worked, not as leave
  { id: 'worked', name: 'Worked weekend/holiday', code: 'W', color: '#2A9D8F', order: 6, work: true },
];
// satWeight: how much a leave day on a Saturday counts (Sundays and public holidays never count).
const DEFAULT_SETTINGS = { start: '2026-12', end: '2027-12', clash: 3, satWeight: 0 };

/* ---------- Kenya public holidays ---------- */
// Moon-dependent dates (confirmed by gazette notice each year). Edit them in Admin -> Holidays if the gazette differs.
const EID = {
  2026: { fitr: '2026-03-20', adha: '2026-05-27' },
  2027: { fitr: '2027-03-10', adha: '2027-05-17' },
};
const addDays = (s, n) => new Date(Date.parse(s + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = (s) => new Date(s + 'T00:00:00Z').getUTCDay(); // 0 = Sunday
function easterSunday(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
/** Kenya's gazetted holidays for a year. A holiday that falls on a Sunday moves to the following Monday. */
function kenyaHolidays(y) {
  const base = [
    [`${y}-01-01`, "New Year's Day"],
    [addDays(easterSunday(y), -2), 'Good Friday'],
    [addDays(easterSunday(y), 1), 'Easter Monday'],
    [`${y}-05-01`, 'Labour Day'],
    [`${y}-06-01`, 'Madaraka Day'],
    [`${y}-10-10`, 'Mazingira Day'],
    [`${y}-10-20`, 'Mashujaa Day'],
    [`${y}-12-12`, 'Jamhuri Day'],
    [`${y}-12-25`, 'Christmas Day'],
    [`${y}-12-26`, 'Boxing Day'],
  ];
  const prov = new Set();
  if (EID[y]) {
    base.push([EID[y].fitr, 'Idd-ul-Fitr'], [EID[y].adha, 'Idd-ul-Azha']);
    prov.add(EID[y].fitr).add(EID[y].adha);
  }
  const out = {};
  for (const [d, n] of base) out[d] = { n, ...(prov.has(d) ? { p: 1 } : {}) };
  for (const [d, n] of base) {
    if (weekday(d) !== 0) continue;
    let m = addDays(d, 1);
    while (out[m]) m = addDays(m, 1);
    out[m] = { n: n + ' (observed)', ...(prov.has(d) ? { p: 1 } : {}) };
  }
  return out;
}

/* ---------- storage ---------- */
const mem = {};
async function pipeline(cmds) {
  const r = await fetch(REDIS_URL.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmds),
  });
  if (!r.ok) throw new Error('Database error ' + r.status);
  const out = await r.json();
  return out.map((o) => {
    if (o.error) throw new Error('Database: ' + o.error);
    return o.result;
  });
}

/* Supabase (Postgres) via its REST API: one table kv(hash, field, value) - see supabase/schema.sql */
async function supaFetch(path, opts = {}) {
  const r = await fetch(SUPA_URL + '/rest/v1/' + path, {
    ...opts,
    // legacy service_role keys are JWTs (eyJ...) and go in both headers; new sb_secret_ keys go in apikey only
    headers: { apikey: SUPA_KEY, ...(SUPA_KEY.startsWith('eyJ') ? { Authorization: 'Bearer ' + SUPA_KEY } : {}), 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('Database error ' + r.status + ' ' + t.slice(0, 200));
  }
  return r.status === 204 ? null : r.json().catch(() => null);
}
const supa = {
  async hgetall(key) {
    const o = {};
    for (let off = 0; ; off += 1000) {
      const rows = await supaFetch(`kv?hash=eq.${encodeURIComponent(key)}&select=field,value&order=field&limit=1000&offset=${off}`);
      for (const r of rows || []) o[r.field] = r.value;
      if (!rows || rows.length < 1000) break;
    }
    return o;
  },
  async hset(key, obj) {
    const rows = Object.entries(obj).map(([field, value]) => ({ hash: key, field, value: String(value) }));
    for (let i = 0; i < rows.length; i += 500)
      await supaFetch('kv?on_conflict=hash,field', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + 500)) });
  },
  async hdel(key, fields) {
    for (let i = 0; i < fields.length; i += 60) {
      const list = '(' + fields.slice(i, i + 60).map((f) => '"' + f.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + ')';
      await supaFetch(`kv?hash=eq.${encodeURIComponent(key)}&field=in.${encodeURIComponent(list)}`, { method: 'DELETE' });
    }
  },
  async setnx(key, val) {
    const rows = await supaFetch('kv?on_conflict=hash,field', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify([{ hash: 'flag', field: key, value: String(val) }]) });
    return Array.isArray(rows) && rows.length > 0;
  },
};

const db = {
  async hgetall(key) {
    if (SUPA) return supa.hgetall(key);
    if (!REDIS_URL) return { ...(mem[key] || {}) };
    const [flat] = await pipeline([['HGETALL', P + key]]);
    const o = {};
    for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
    return o;
  },
  async hset(key, obj) {
    if (SUPA) return supa.hset(key, obj);
    const entries = Object.entries(obj);
    if (!entries.length) return;
    if (!REDIS_URL) {
      mem[key] = mem[key] || {};
      for (const [k, v] of entries) mem[key][k] = String(v);
      return;
    }
    for (let i = 0; i < entries.length; i += 500) {
      const args = [];
      for (const [k, v] of entries.slice(i, i + 500)) args.push(k, String(v));
      await pipeline([['HSET', P + key, ...args]]);
    }
  },
  async hdel(key, fields) {
    if (!fields.length) return;
    if (SUPA) return supa.hdel(key, fields);
    if (!REDIS_URL) {
      for (const f of fields) delete (mem[key] || {})[f];
      return;
    }
    for (let i = 0; i < fields.length; i += 500) await pipeline([['HDEL', P + key, ...fields.slice(i, i + 500)]]);
  },
  async setnx(key, val) {
    if (SUPA) return supa.setnx(key, val);
    if (!REDIS_URL) {
      if (mem['flag:' + key]) return false;
      mem['flag:' + key] = val;
      return true;
    }
    const [r] = await pipeline([['SET', P + key, val, 'NX']]);
    return r === 'OK';
  },
};

const parse = (m) => Object.values(m).map((v) => JSON.parse(v));
const byOrder = (a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name));
const uid = () => crypto.randomBytes(4).toString('hex');

async function ensureSeed() {
  if (await db.setnx('seeded', '1')) {
    await db.hset('depts', Object.fromEntries(DEFAULT_DEPTS.map((d) => [d.id, JSON.stringify(d)])));
    await db.hset('types', Object.fromEntries(DEFAULT_TYPES.map((t) => [t.id, JSON.stringify(t)])));
    await db.hset('settings', Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, JSON.stringify(v)])));
  }
  if (await db.setnx('worktype-seeded', '1')) {
    // existing installs: add the default "Worked weekend/holiday" type once (unless it's already there)
    const t = DEFAULT_TYPES.find((x) => x.id === 'worked');
    if (!(await db.hgetall('types')).worked) await db.hset('types', { worked: JSON.stringify(t) });
  }
  if (await db.setnx('holidays-seeded', '1')) {
    const all = {};
    for (const y of [2026, 2027, 2028]) for (const [d, h] of Object.entries(kenyaHolidays(y))) all[d] = JSON.stringify(h);
    await db.hset('holidays', all);
  }
}
async function getSettings() {
  const raw = await db.hgetall('settings');
  const s = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(raw)) s[k] = JSON.parse(v);
  return s;
}
async function getHolidays() {
  const raw = await db.hgetall('holidays');
  const o = {};
  for (const [d, v] of Object.entries(raw)) o[d] = JSON.parse(v);
  return o;
}
async function getUsers() {
  return parse(await db.hgetall('users'));
}

/* ---------- passwords and sessions ---------- */
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 32).toString('hex');
function makePw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashPw(pw, salt) };
}
function checkPw(user, pw) {
  if (!user || !user.hash) return false;
  const a = Buffer.from(hashPw(pw, user.salt), 'hex'), b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sameSecret(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
const b64 = (b) => Buffer.from(b).toString('base64url');
function sign(user) {
  const payload = b64(JSON.stringify({ u: user.id, v: String(user.hash).slice(0, 10), x: Date.now() + 1000 * 60 * 60 * 24 * 30 }));
  return payload + '.' + crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
}
function verify(token) {
  try {
    const [payload, sig] = String(token || '').split('.');
    const good = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return p.x > Date.now() ? p : null;
  } catch {
    return null;
  }
}

/* ---------- helpers ---------- */
class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}
const fail = (status, msg) => {
  throw new HttpError(status, msg);
};
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isColor = (s) => /^#[0-9a-fA-F]{6}$/.test(s);
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
const clean = (s, max = 60) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, max);
const adminOnly = (me) => {
  if (me.role !== 'admin') fail(403, 'Only admins can do that.');
};
function checkNewPassword(pw) {
  pw = String(pw || '');
  if (pw.length < 8) fail(400, 'Passwords need at least 8 characters.');
  if (pw.length > 100) fail(400, 'That password is too long.');
  return pw;
}
/** Sundays and public holidays can never hold leave. */
const markable = (date, holidays) => weekday(date) !== 0 && !holidays[date];

const publicUser = (u, isAdmin) => ({
  id: u.id, name: u.name, role: u.role, dept: u.dept || '', order: u.order || 0,
  ...(isAdmin ? { email: u.email, mustChange: !!u.mustChange, owner: u.email === OWNER_EMAIL } : {}),
});
const meOf = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, dept: u.dept || '', mustChange: !!u.mustChange, owner: u.email === OWNER_EMAIL });

async function createOwner(password) {
  const id = uid();
  const user = { id, email: OWNER_EMAIL, name: OWNER_EMAIL.split('@')[0].replace(/^./, (c) => c.toUpperCase()), role: 'admin', dept: '', order: 0, ...makePw(password) };
  await db.hset('users', { [id]: JSON.stringify(user) });
  return user;
}


/* ---------- optional: one-way sync to a Google Sheet ---------- */
function googleCreds() {
  let email = process.env.GOOGLE_CLIENT_EMAIL, key = process.env.GOOGLE_PRIVATE_KEY;
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    try {
      const j = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
      email = j.client_email;
      key = j.private_key;
    } catch {}
  }
  const id = String(process.env.GOOGLE_SHEET_ID || '').trim().replace(/^.*\/d\/([^/?#]+).*$/, '$1');
  if (!email || !key || !id) return null;
  return { email, key: String(key).replace(/\\n/g, '\n'), id };
}
async function googleToken(c) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64(JSON.stringify({ iss: c.email, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  let sig;
  try {
    sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(c.key, 'base64url');
  } catch {
    fail(400, 'The Google service account key is not valid. Paste the full JSON key into GOOGLE_SERVICE_ACCOUNT_JSON.');
  }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) fail(400, 'Google refused the service account sign-in. Check the key in GOOGLE_SERVICE_ACCOUNT_JSON.');
  return d.access_token;
}
async function gfetch(url, token, c, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 403) fail(400, `Google says no access. Share the sheet with ${c.email} as an Editor, and make sure the Google Sheets API is enabled.`);
    if (r.status === 404) fail(400, 'Google could not find that sheet. Check GOOGLE_SHEET_ID.');
    fail(502, 'Google Sheets error: ' + ((d.error && d.error.message) || r.status));
  }
  return d;
}
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
async function buildSheetTabs() {
  const [users, depts, types, leave, settings, holidays] = await Promise.all([getUsers(), db.hgetall('depts'), db.hgetall('types'), db.hgetall('leave'), getSettings(), getHolidays()]);
  const D = parse(depts).sort(byOrder), T = parse(types).sort(byOrder);
  const deptName = (id) => (D.find((d) => d.id === id) || {}).name || '';
  const typeOf = Object.fromEntries(T.map((t) => [t.id, t]));
  const userOf = Object.fromEntries(users.map((u) => [u.id, u]));
  const wt = (date, e, t) => (t.work ? 1 : weekday(date) === 0 || holidays[date] ? 0 : weekday(date) === 6 ? settings.satWeight : 1) * (e.h ? 0.5 : 1);
  const entries = [];
  for (const [k, v] of Object.entries(leave)) {
    const [uid, date] = k.split('|'), e = JSON.parse(v), u = userOf[uid], t = typeOf[e.t];
    if (u && t) entries.push({ date, u, e, t });
  }
  const dOrder = (u) => { const i = D.findIndex((d) => d.id === u.dept); return i < 0 ? 999 : i; };
  entries.sort((a, b) => a.date.localeCompare(b.date) || dOrder(a.u) - dOrder(b.u) || (a.u.order || 0) - (b.u.order || 0));
  const lengthOf = (e) => (e.h === 'am' ? 'Half day (morning)' : e.h === 'pm' ? 'Half day (afternoon)' : 'Full day');
  const log = [['Date', 'Day', 'Person', 'Department', 'Leave type', 'Kind', 'Length', 'Counts as (days)', 'Note', 'Recorded by']]
    .concat(entries.map(({ date, u, e, t }) => [date, DAY_NAMES[weekday(date)], u.name, deptName(u.dept), t.name, t.work ? 'Worked (extra day)' : 'Leave', lengthOf(e), wt(date, e, t), e.n || '', e.by || '']));
  // summary over the calendar range
  const inRange = (date) => date.slice(0, 7) >= settings.start && date.slice(0, 7) <= settings.end;
  const people = users.filter((u) => u.dept).sort((a, b) => dOrder(a) - dOrder(b) || (a.order || 0) - (b.order || 0));
  const totals = {};
  for (const u of people) totals[u.id] = {};
  for (const { date, u, e, t } of entries) if (totals[u.id] && inRange(date)) totals[u.id][t.id] = (totals[u.id][t.id] || 0) + wt(date, e, t);
  const sumKind = (o, work) => T.filter((t) => !!t.work === work).reduce((a, t) => a + (o[t.id] || 0), 0);
  const summary = [['Person', 'Department', ...T.map((t) => t.name), 'Leave days', 'Extra days worked']]
    .concat(people.map((u) => [u.name, deptName(u.dept), ...T.map((t) => totals[u.id][t.id] || 0), sumKind(totals[u.id], false), sumKind(totals[u.id], true)]));
  const grandBy = Object.fromEntries(T.map((t) => [t.id, people.reduce((a, u) => a + (totals[u.id][t.id] || 0), 0)]));
  summary.push(['All teams', '', ...T.map((t) => grandBy[t.id]), sumKind(grandBy, false), sumKind(grandBy, true)], [], [`Calendar range ${settings.start} to ${settings.end}. Sundays and public holidays never count as leave; Saturdays count as ${settings.satWeight} day. Work types (worked on weekends/holidays) are counted as extra days worked.`], ['Last synced (UTC)', new Date().toISOString().slice(0, 16).replace('T', ' ')]);
  const hol = [['Date', 'Day', 'Public holiday', 'Status']].concat(Object.entries(holidays).sort().map(([d, h]) => [d, DAY_NAMES[weekday(d)], h.n, h.p ? 'To be confirmed' : 'Confirmed']));
  return { tabs: { 'Leave log': log, Summary: summary, Holidays: hol }, count: entries.length };
}
async function pushToSheet(c, tabs) {
  const token = await googleToken(c);
  const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + c.id;
  const meta = await gfetch(base + '?fields=sheets.properties(title,sheetId)', token, c);
  const have = new Map((meta.sheets || []).map((x) => [x.properties.title, x.properties.sheetId]));
  const missing = Object.keys(tabs).filter((t) => !have.has(t));
  if (missing.length) {
    const r = await gfetch(base + ':batchUpdate', token, c, { method: 'POST', body: JSON.stringify({ requests: missing.map((title) => ({ addSheet: { properties: { title } } })) }) });
    (r.replies || []).forEach((x, i) => have.set(missing[i], x.addSheet.properties.sheetId));
  }
  const names = Object.keys(tabs);
  await gfetch(base + '/values:batchClear', token, c, { method: 'POST', body: JSON.stringify({ ranges: names.map((t) => `'${t}'!A:Z`) }) });
  await gfetch(base + '/values:batchUpdate', token, c, { method: 'POST', body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: names.map((t) => ({ range: `'${t}'!A1`, values: tabs[t] })) }) });
  const fmt = [];
  for (const t of names) {
    const sheetId = have.get(t), cols = Math.max(...tabs[t].map((r) => r.length));
    fmt.push(
      { updateSheetProperties: { properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } },
      { repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.96, green: 0.89, blue: 0.85 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } },
      { autoResizeDimensions: { dimensions: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: cols } } },
    );
  }
  await gfetch(base + ':batchUpdate', token, c, { method: 'POST', body: JSON.stringify({ requests: fmt }) });
}

/* ---------- login throttling ---------- */
async function throttleCheck(email) {
  const raw = (await db.hgetall('loginfail'))[email];
  if (!raw) return;
  const f = JSON.parse(raw);
  if (f.n >= 8 && Date.now() - f.t < 15 * 60 * 1000) fail(429, 'Too many failed attempts. Please wait 15 minutes and try again.');
}
async function throttleFail(email) {
  const raw = (await db.hgetall('loginfail'))[email];
  const f = raw ? JSON.parse(raw) : { n: 0, t: 0 };
  const n = Date.now() - f.t < 15 * 60 * 1000 ? f.n + 1 : 1;
  await db.hset('loginfail', { [email]: JSON.stringify({ n, t: Date.now() }) });
}

/* ---------- actions ---------- */
const actions = {
  async config() {
    let users;
    try {
      users = await getUsers();
    } catch (e) {
      // report why the database can't be reached (no secrets in these messages)
      return { needsSetup: false, owner: OWNER_EMAIL, persistent: PERSISTENT, backend: SUPA ? 'Supabase' : REDIS_URL ? 'Redis' : 'none (demo)', adminPasswordSet: !!ADMIN_PASSWORD, accounts: '?', dbError: String(e.message || e).slice(0, 300) };
    }
    return { needsSetup: !users.length && !ADMIN_PASSWORD, owner: OWNER_EMAIL, persistent: PERSISTENT, backend: SUPA ? 'Supabase' : REDIS_URL ? 'Redis' : 'none (demo)', adminPasswordSet: !!ADMIN_PASSWORD, accounts: users.length };
  },

  // First-run only: the owner picks their password when ADMIN_PASSWORD has not been set in Vercel.
  async setup({ password }) {
    if ((await getUsers()).length || ADMIN_PASSWORD) fail(400, 'Setup has already been done.');
    const user = await createOwner(checkNewPassword(password));
    return { token: sign(user), me: meOf(user) };
  },

  async login({ email, password }) {
    email = norm(email);
    password = String(password || '');
    if (!isEmail(email) || !password) fail(400, 'Enter your email and password.');
    await throttleCheck(email);
    const users = await getUsers();
    let user = users.find((u) => u.email === email);
    const ownerEnvOk = email === OWNER_EMAIL && ADMIN_PASSWORD && (sameSecret(password, ADMIN_PASSWORD) || sameSecret(password.trim(), ADMIN_PASSWORD));
    if (!user && ownerEnvOk) user = await createOwner(password); // first login of the owner
    let ok = user && (checkPw(user, password) || (ownerEnvOk && user.email === OWNER_EMAIL));
    if (!ok) {
      await throttleFail(email);
      fail(401, 'Incorrect email or password.');
    }
    await db.hdel('loginfail', [email]);
    return { token: sign(user), me: meOf(user) };
  },

  async 'password.change'({ current, next }, me, user) {
    if (!checkPw(user, current)) fail(401, 'Your current password is not correct.');
    next = checkNewPassword(next);
    if (next === String(current)) fail(400, 'Choose a different password from the current one.');
    const updated = { ...user, ...makePw(next), mustChange: false };
    await db.hset('users', { [user.id]: JSON.stringify(updated) });
    return { token: sign(updated) };
  },

  async state(_p, me) {
    await ensureSeed();
    const [depts, users, types, leave, settings, holidays] = await Promise.all([
      db.hgetall('depts'), getUsers(), db.hgetall('types'), db.hgetall('leave'), getSettings(), getHolidays(),
    ]);
    const leaveOut = {};
    for (const [k, v] of Object.entries(leave)) leaveOut[k] = JSON.parse(v);
    const isAdmin = me.role === 'admin';
    return {
      me,
      depts: parse(depts).sort(byOrder),
      users: users.map((u) => publicUser(u, isAdmin)).sort(byOrder),
      types: parse(types).sort(byOrder),
      leave: leaveOut,
      holidays,
      settings,
      persistent: PERSISTENT,
      ...(isAdmin && !PERSISTENT ? { dbStatus: { supabaseUrl: !!SUPA_URL, supabaseKey: !!SUPA_KEY, redis: !!REDIS_URL } } : {}),
      ...(isAdmin ? { sheet: (() => { const c = googleCreds(); return { configured: !!c, email: c ? c.email : '', url: c ? 'https://docs.google.com/spreadsheets/d/' + c.id : '', lastSync: settings.lastSync || '' }; })() } : {}),
    };
  },

  /* copy the current data into the Google Sheet (one way: app -> sheet) */
  async 'sheet.sync'(_p, me) {
    adminOnly(me);
    const c = googleCreds();
    if (!c) fail(400, 'Google Sheets is not set up yet. See Admin → Google Sheet for the steps.');
    const { tabs, count } = await buildSheetTabs();
    await pushToSheet(c, tabs);
    const lastSync = new Date().toISOString();
    await db.hset('settings', { lastSync: JSON.stringify(lastSync) });
    return { ok: true, rows: count, lastSync, url: 'https://docs.google.com/spreadsheets/d/' + c.id };
  },

  /* Record or clear leave. Sundays and public holidays are skipped automatically. */
  async 'leave.set'({ userId, dates, type, note, half }, me) {
    const users = await db.hgetall('users');
    if (!users[userId]) fail(404, 'Person not found.');
    if (me.role === 'viewer') fail(403, 'Your account is view-only.');
    if (me.role !== 'admin' && userId !== me.id) fail(403, 'You can only edit your own leave.');
    if (!Array.isArray(dates) || !dates.length || dates.length > 400 || !dates.every(isDate)) fail(400, 'Invalid dates.');
    let saved = dates.length, skipped = 0;
    if (type) {
      const types = await db.hgetall('types');
      if (!types[type]) fail(400, 'Unknown leave type.');
      const holidays = await getHolidays();
      const ok = JSON.parse(types[type]).work ? dates : dates.filter((d) => markable(d, holidays)); // work types may be marked on any day
      skipped = dates.length - ok.length;
      saved = ok.length;
      if (!ok.length) fail(400, 'Those days are Sundays or public holidays, so nothing was recorded.');
      const h = half === 'am' || half === 'pm' ? half : '';
      const val = JSON.stringify({ t: type, n: clean(note, 140), by: me.email, ...(h ? { h } : {}) });
      await db.hset('leave', Object.fromEntries(ok.map((d) => [userId + '|' + d, val])));
    } else {
      await db.hdel('leave', dates.map((d) => userId + '|' + d));
    }
    return { ok: true, saved, skipped };
  },

  /* ----- admin only below ----- */
  async 'users.add'({ name, email, role, dept, password }, me) {
    adminOnly(me);
    name = clean(name);
    email = norm(email);
    if (!name) fail(400, 'Enter a name.');
    if (!isEmail(email)) fail(400, 'Enter a valid email address.');
    if (!ROLES.includes(role)) fail(400, 'Choose a role.');
    const depts = await db.hgetall('depts');
    dept = dept || '';
    if (dept && !depts[dept]) fail(400, 'Unknown department.');
    if (role !== 'admin' && !dept) fail(400, 'Choose a department for this person.');
    password = checkNewPassword(password);
    const users = await getUsers();
    if (users.some((u) => u.email === email)) fail(400, 'Someone with that email already exists.');
    const id = uid();
    const order = users.reduce((m, u) => Math.max(m, u.order || 0), 0) + 1;
    const user = { id, email, name, role: email === OWNER_EMAIL ? 'admin' : role, dept, order, mustChange: true, ...makePw(password) };
    await db.hset('users', { [id]: JSON.stringify(user) });
    return { ok: true };
  },
  async 'users.update'({ id, name, email, role, dept, password, move }, me) {
    adminOnly(me);
    const all = await db.hgetall('users');
    if (!all[id]) fail(404, 'Person not found.');
    const u = JSON.parse(all[id]);
    if (move === 'up' || move === 'down') {
      const mates = parse(all).filter((x) => (x.dept || '') === (u.dept || '')).sort(byOrder);
      const i = mates.findIndex((x) => x.id === id), j = move === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < mates.length) {
        const a = mates[i], b = mates[j];
        const [na, nb] = a.order === b.order ? [a.order + (move === 'up' ? -0.5 : 0.5), b.order] : [b.order, a.order];
        await db.hset('users', { [a.id]: JSON.stringify({ ...a, order: na }), [b.id]: JSON.stringify({ ...b, order: nb }) });
      }
      return { ok: true };
    }
    const isOwner = u.email === OWNER_EMAIL;
    if (name !== undefined) u.name = clean(name) || u.name;
    if (email !== undefined) {
      const e = norm(email);
      if (!isEmail(e)) fail(400, 'Enter a valid email address.');
      if (isOwner && e !== u.email) fail(400, 'The owner’s email cannot be changed here.');
      if (Object.values(all).some((v) => JSON.parse(v).email === e && JSON.parse(v).id !== id)) fail(400, 'Someone with that email already exists.');
      u.email = e;
    }
    if (role !== undefined) {
      if (!ROLES.includes(role)) fail(400, 'Unknown role.');
      if (isOwner && role !== 'admin') fail(400, 'The owner must stay an admin.');
      if (id === me.id && role !== 'admin') fail(400, 'You cannot remove your own admin role.');
      u.role = role;
    }
    if (dept !== undefined) {
      if (dept && !(await db.hgetall('depts'))[dept]) fail(400, 'Unknown department.');
      u.dept = dept || '';
    }
    if (u.role !== 'admin' && !u.dept) fail(400, 'Choose a department for this person.');
    if (password !== undefined && password !== '') {
      Object.assign(u, makePw(checkNewPassword(password)));
      u.mustChange = id !== me.id;
    }
    await db.hset('users', { [id]: JSON.stringify(u) });
    return { ok: true };
  },
  async 'users.remove'({ id }, me) {
    adminOnly(me);
    const all = await db.hgetall('users');
    if (!all[id]) fail(404, 'Person not found.');
    if (JSON.parse(all[id]).email === OWNER_EMAIL) fail(400, 'The owner account cannot be removed.');
    if (id === me.id) fail(400, 'You cannot remove yourself.');
    await db.hdel('users', [id]);
    const leave = await db.hgetall('leave');
    await db.hdel('leave', Object.keys(leave).filter((k) => k.startsWith(id + '|')));
    return { ok: true };
  },

  async 'depts.save'({ id, name }, me) {
    adminOnly(me);
    name = clean(name);
    if (!name) fail(400, 'Enter a department name.');
    const all = await db.hgetall('depts');
    if (id && all[id]) {
      await db.hset('depts', { [id]: JSON.stringify({ ...JSON.parse(all[id]), name }) });
    } else {
      const nid = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + uid().slice(0, 3);
      const order = parse(all).reduce((m, d) => Math.max(m, d.order || 0), 0) + 1;
      await db.hset('depts', { [nid]: JSON.stringify({ id: nid, name, order }) });
    }
    return { ok: true };
  },
  async 'depts.remove'({ id }, me) {
    adminOnly(me);
    if ((await getUsers()).some((u) => u.dept === id)) fail(400, 'Move or remove the people in this department first.');
    await db.hdel('depts', [id]);
    return { ok: true };
  },

  async 'types.save'({ id, name, code, color, work }, me) {
    adminOnly(me);
    name = clean(name, 30);
    code = clean(code, 2).toUpperCase() || name.slice(0, 1).toUpperCase();
    if (!name) fail(400, 'Enter a leave type name.');
    if (!isColor(color)) fail(400, 'Pick a colour.');
    const all = await db.hgetall('types');
    if (id && all[id]) {
      await db.hset('types', { [id]: JSON.stringify({ ...JSON.parse(all[id]), name, code, color, ...(work !== undefined ? { work: !!work } : {}) }) });
    } else {
      const nid = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + uid().slice(0, 3);
      const order = parse(all).reduce((m, t) => Math.max(m, t.order || 0), 0) + 1;
      await db.hset('types', { [nid]: JSON.stringify({ id: nid, name, code, color, order, ...(work ? { work: true } : {}) }) });
    }
    return { ok: true };
  },
  async 'types.remove'({ id }, me) {
    adminOnly(me);
    const leave = await db.hgetall('leave');
    const used = Object.entries(leave).filter(([, v]) => JSON.parse(v).t === id);
    await db.hdel('leave', used.map(([k]) => k));
    await db.hdel('types', [id]);
    return { ok: true, removedEntries: used.length };
  },

  /* public holidays */
  async 'holidays.save'({ date, name, was }, me) {
    adminOnly(me);
    name = clean(name, 60);
    if (!isDate(date)) fail(400, 'Choose a date.');
    if (!name) fail(400, 'Enter the holiday name.');
    if (was && was !== date) await db.hdel('holidays', [was]);
    await db.hset('holidays', { [date]: JSON.stringify({ n: name }) });
    // leave already recorded on a day that is now a holiday no longer counts, so clear it
    // (time worked on that day, i.e. "work" types, is kept)
    const [leave, types] = await Promise.all([db.hgetall('leave'), db.hgetall('types')]);
    const isWorkType = (id) => !!(types[id] && JSON.parse(types[id]).work);
    await db.hdel('leave', Object.entries(leave).filter(([k, v]) => k.endsWith('|' + date) && !isWorkType(JSON.parse(v).t)).map(([k]) => k));
    return { ok: true };
  },
  async 'holidays.remove'({ date }, me) {
    adminOnly(me);
    await db.hdel('holidays', [date]);
    return { ok: true };
  },
  async 'holidays.year'({ year }, me) {
    adminOnly(me);
    year = parseInt(year, 10);
    if (!(year >= 2024 && year <= 2040)) fail(400, 'Enter a year between 2024 and 2040.');
    const have = await getHolidays();
    const add = {};
    for (const [d, h] of Object.entries(kenyaHolidays(year))) if (!have[d]) add[d] = JSON.stringify(h);
    await db.hset('holidays', add);
    return { ok: true, added: Object.keys(add).length, eidKnown: !!EID[year] };
  },

  async 'settings.save'(p, me) {
    adminOnly(me);
    const next = { ...(await getSettings()) };
    if (p.start !== undefined) {
      if (!isMonth(p.start)) fail(400, 'Invalid start month.');
      next.start = p.start;
    }
    if (p.end !== undefined) {
      if (!isMonth(p.end)) fail(400, 'Invalid end month.');
      next.end = p.end;
    }
    if (next.end < next.start) fail(400, 'The end month must be after the start month.');
    const months = (+next.end.slice(0, 4) - +next.start.slice(0, 4)) * 12 + (+next.end.slice(5) - +next.start.slice(5)) + 1;
    if (months > 60) fail(400, 'The calendar can cover at most 60 months.');
    if (p.clash !== undefined) next.clash = Math.max(0, Math.min(50, parseInt(p.clash, 10) || 0));
    if (p.satWeight !== undefined) {
      const w = Number(p.satWeight);
      if (![0, 0.5, 1].includes(w)) fail(400, 'Saturday must count as 0, 0.5 or 1 day.');
      next.satWeight = w;
    }
    await db.hset('settings', Object.fromEntries(Object.entries(next).map(([k, v]) => [k, JSON.stringify(v)])));
    return { ok: true };
  },
};
const PUBLIC = new Set(['config', 'login', 'setup']);

/* ---------- entry point ---------- */
module.exports = async (req, res) => {
  const send = (status, body) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.end(JSON.stringify(body));
  };
  try {
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    body = body || {};
    const fn = actions[body.action];
    if (!fn) return send(400, { error: 'Unknown action' });
    let me = null, user = null;
    if (!PUBLIC.has(body.action)) {
      const tok = verify(String(req.headers.authorization || '').replace(/^Bearer /, ''));
      const raw = tok && (await db.hgetall('users'))[tok.u];
      user = raw && JSON.parse(raw);
      if (!user || String(user.hash).slice(0, 10) !== tok.v) return send(401, { error: 'Please sign in again.' });
      if (user.email === OWNER_EMAIL) user.role = 'admin';
      me = meOf(user);
    }
    return send(200, await fn(body, me, user));
  } catch (e) {
    if (e instanceof HttpError) return send(e.status, { error: e.message });
    console.error(e);
    return send(500, { error: 'Something went wrong. Please try again.' });
  }
};
