// Soroi Leave Planner - single serverless endpoint.
// POST /api  { action: "...", ...params }
// Storage: Upstash Redis (REST). Falls back to in-memory storage for local testing only.

const crypto = require('crypto');

/* ---------- configuration ---------- */
const norm = (s) => String(s || '').trim().toLowerCase();
const DEFAULT_ADMINS = [
  'michela@soroi.com',
  'leah@soroi.com',
  'sonam@soroi.com',
  'william@soroi.com',
  'khensa@soroi.com',
];
const BUILTIN_ADMINS = (process.env.ADMIN_EMAILS ? process.env.ADMIN_EMAILS.split(',') : DEFAULT_ADMINS)
  .map(norm)
  .filter(Boolean);
const ALLOWED_DOMAIN = norm(process.env.ALLOWED_DOMAIN === undefined ? 'soroi.com' : process.env.ALLOWED_DOMAIN);
const APP_PIN = (process.env.APP_PIN || '').trim();

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
const SECRET = process.env.SESSION_SECRET || REDIS_TOKEN || 'local-dev-secret';
const P = 'soroi:';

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
];
const DEFAULT_SETTINGS = { editMode: 'anyone', start: '2026-12', end: '2027-12', clash: 3 };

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
const db = {
  async hgetall(key) {
    if (!REDIS_URL) return { ...(mem[key] || {}) };
    const [flat] = await pipeline([['HGETALL', P + key]]);
    const o = {};
    for (let i = 0; i < (flat || []).length; i += 2) o[flat[i]] = flat[i + 1];
    return o;
  },
  async hset(key, obj) {
    const entries = Object.entries(obj);
    if (!entries.length) return;
    if (!REDIS_URL) {
      mem[key] = mem[key] || {};
      for (const [k, v] of entries) mem[key][k] = String(v);
      return;
    }
    // chunk to keep requests small
    for (let i = 0; i < entries.length; i += 500) {
      const args = [];
      for (const [k, v] of entries.slice(i, i + 500)) args.push(k, String(v));
      await pipeline([['HSET', P + key, ...args]]);
    }
  },
  async hdel(key, fields) {
    if (!fields.length) return;
    if (!REDIS_URL) {
      for (const f of fields) delete (mem[key] || {})[f];
      return;
    }
    for (let i = 0; i < fields.length; i += 500) await pipeline([['HDEL', P + key, ...fields.slice(i, i + 500)]]);
  },
  async setnx(key, val) {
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
  if (!(await db.setnx('seeded', '1'))) return;
  await db.hset('depts', Object.fromEntries(DEFAULT_DEPTS.map((d) => [d.id, JSON.stringify(d)])));
  await db.hset('types', Object.fromEntries(DEFAULT_TYPES.map((t) => [t.id, JSON.stringify(t)])));
  await db.hset('settings', Object.fromEntries(Object.entries(DEFAULT_SETTINGS).map(([k, v]) => [k, JSON.stringify(v)])));
}

async function getSettings() {
  const raw = await db.hgetall('settings');
  const s = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(raw)) s[k] = JSON.parse(v);
  return s;
}
async function getAdmins() {
  const extra = Object.keys(await db.hgetall('admins'));
  return [...new Set([...BUILTIN_ADMINS, ...extra])];
}

/* ---------- auth ---------- */
const b64 = (b) => Buffer.from(b).toString('base64url');
function sign(email) {
  const payload = b64(JSON.stringify({ e: email, x: Date.now() + 1000 * 60 * 60 * 24 * 60 }));
  const sig = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verify(token) {
  try {
    const [payload, sig] = String(token || '').split('.');
    const good = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
    if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return p.x > Date.now() ? p.e : null;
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
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
const isMonth = (s) => /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isColor = (s) => /^#[0-9a-fA-F]{6}$/.test(s);
const clean = (s, max = 60) => String(s || '').trim().replace(/\s+/g, ' ').slice(0, max);

async function whoAmI(email) {
  const people = parse(await db.hgetall('people'));
  const admins = await getAdmins();
  const person = people.find((p) => norm(p.email) === email);
  const isAdmin = admins.includes(email);
  const name = person ? person.name : email.split('@')[0].replace(/^./, (c) => c.toUpperCase());
  return { email, name, isAdmin, personId: person ? person.id : null };
}

/* ---------- actions ---------- */
const actions = {
  async config() {
    return { pinRequired: !!APP_PIN, domain: ALLOWED_DOMAIN, persistent: !!REDIS_URL };
  },

  async login({ email, pin }) {
    email = norm(email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Please enter a valid email address.');
    if (APP_PIN && String(pin || '').trim() !== APP_PIN) fail(401, 'That team PIN is not correct.');
    const admins = await getAdmins();
    const people = parse(await db.hgetall('people'));
    const known = admins.includes(email) || people.some((p) => norm(p.email) === email);
    if (!known && ALLOWED_DOMAIN && !email.endsWith('@' + ALLOWED_DOMAIN))
      fail(403, `Please sign in with your @${ALLOWED_DOMAIN} email address.`);
    return { token: sign(email), me: await whoAmI(email) };
  },

  async state(_p, me) {
    await ensureSeed();
    const [depts, people, types, leave, settings, admins] = await Promise.all([
      db.hgetall('depts'),
      db.hgetall('people'),
      db.hgetall('types'),
      db.hgetall('leave'),
      getSettings(),
      getAdmins(),
    ]);
    const leaveOut = {};
    for (const [k, v] of Object.entries(leave)) leaveOut[k] = JSON.parse(v);
    return {
      me,
      depts: parse(depts).sort(byOrder),
      people: parse(people).sort(byOrder),
      types: parse(types).sort(byOrder),
      leave: leaveOut,
      settings,
      admins: me.isAdmin ? admins.map((e) => ({ email: e, builtin: BUILTIN_ADMINS.includes(e) })) : [],
      persistent: !!REDIS_URL,
    };
  },

  /* leave entries: set (type) or clear (type = null) a list of dates for a person */
  async 'leave.set'({ personId, dates, type, note }, me) {
    const people = await db.hgetall('people');
    if (!people[personId]) fail(404, 'Person not found.');
    const person = JSON.parse(people[personId]);
    const settings = await getSettings();
    if (!me.isAdmin && settings.editMode === 'own' && norm(person.email) !== me.email)
      fail(403, 'You can only edit your own leave.');
    if (!Array.isArray(dates) || !dates.length || dates.length > 400 || !dates.every(isDate))
      fail(400, 'Invalid dates.');
    if (type) {
      const types = await db.hgetall('types');
      if (!types[type]) fail(400, 'Unknown leave type.');
      const val = JSON.stringify({ t: type, n: clean(note, 140), by: me.email });
      await db.hset('leave', Object.fromEntries(dates.map((d) => [personId + '|' + d, val])));
    } else {
      await db.hdel('leave', dates.map((d) => personId + '|' + d));
    }
    return { ok: true };
  },

  /* ----- admin only below ----- */
  async 'people.add'({ name, dept, email }, me) {
    adminOnly(me);
    const depts = await db.hgetall('depts');
    if (!depts[dept]) fail(400, 'Choose a department.');
    const names = String(name || '').split('\n').map((n) => clean(n)).filter(Boolean);
    if (!names.length) fail(400, 'Enter a name.');
    const existing = parse(await db.hgetall('people'));
    let order = existing.reduce((m, p) => Math.max(m, p.order || 0), 0);
    const add = {};
    for (const n of names) {
      const id = uid();
      add[id] = JSON.stringify({ id, name: n, dept, email: names.length === 1 ? norm(email) : '', order: ++order });
    }
    await db.hset('people', add);
    return { ok: true, added: names.length };
  },
  async 'people.update'({ id, name, dept, email, move }, me) {
    adminOnly(me);
    const all = await db.hgetall('people');
    if (!all[id]) fail(404, 'Person not found.');
    const p = JSON.parse(all[id]);
    if (move === 'up' || move === 'down') {
      const mates = parse(all).filter((x) => x.dept === p.dept).sort(byOrder);
      const i = mates.findIndex((x) => x.id === id);
      const j = move === 'up' ? i - 1 : i + 1;
      if (j >= 0 && j < mates.length) {
        const a = mates[i], b = mates[j];
        const oa = a.order, ob = b.order;
        // ensure distinct order values
        const [na, nb] = oa === ob ? [oa + (move === 'up' ? -0.5 : 0.5), ob] : [ob, oa];
        await db.hset('people', { [a.id]: JSON.stringify({ ...a, order: na }), [b.id]: JSON.stringify({ ...b, order: nb }) });
      }
      return { ok: true };
    }
    if (name !== undefined) p.name = clean(name) || p.name;
    if (email !== undefined) p.email = norm(email);
    if (dept !== undefined) {
      const depts = await db.hgetall('depts');
      if (!depts[dept]) fail(400, 'Unknown department.');
      p.dept = dept;
    }
    await db.hset('people', { [id]: JSON.stringify(p) });
    return { ok: true };
  },
  async 'people.remove'({ id }, me) {
    adminOnly(me);
    await db.hdel('people', [id]);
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
    const people = parse(await db.hgetall('people'));
    if (people.some((p) => p.dept === id)) fail(400, 'Move or remove the people in this department first.');
    await db.hdel('depts', [id]);
    return { ok: true };
  },

  async 'types.save'({ id, name, code, color }, me) {
    adminOnly(me);
    name = clean(name, 30);
    code = clean(code, 2).toUpperCase() || name.slice(0, 1).toUpperCase();
    if (!name) fail(400, 'Enter a leave type name.');
    if (!isColor(color)) fail(400, 'Pick a colour.');
    const all = await db.hgetall('types');
    if (id && all[id]) {
      await db.hset('types', { [id]: JSON.stringify({ ...JSON.parse(all[id]), name, code, color }) });
    } else {
      const nid = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + uid().slice(0, 3);
      const order = parse(all).reduce((m, t) => Math.max(m, t.order || 0), 0) + 1;
      await db.hset('types', { [nid]: JSON.stringify({ id: nid, name, code, color, order }) });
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

  async 'admins.add'({ email }, me) {
    adminOnly(me);
    email = norm(email);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Enter a valid email.');
    await db.hset('admins', { [email]: '1' });
    return { ok: true };
  },
  async 'admins.remove'({ email }, me) {
    adminOnly(me);
    email = norm(email);
    if (BUILTIN_ADMINS.includes(email)) fail(400, 'Built-in admins can only be changed in the Vercel environment settings.');
    if (email === me.email) fail(400, 'You cannot remove yourself.');
    await db.hdel('admins', [email]);
    return { ok: true };
  },

  async 'settings.save'(p, me) {
    adminOnly(me);
    const cur = await getSettings();
    const next = { ...cur };
    if (p.editMode === 'anyone' || p.editMode === 'own') next.editMode = p.editMode;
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
    await db.hset('settings', Object.fromEntries(Object.entries(next).map(([k, v]) => [k, JSON.stringify(v)])));
    return { ok: true };
  },
};
const PUBLIC = new Set(['config', 'login']);
function adminOnly(me) {
  if (!me.isAdmin) fail(403, 'Only admins can do that.');
}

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
    let me = null;
    if (!PUBLIC.has(body.action)) {
      const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
      const email = verify(auth);
      if (!email) return send(401, { error: 'Please sign in again.' });
      me = await whoAmI(email);
    }
    return send(200, await fn(body, me));
  } catch (e) {
    if (e instanceof HttpError) return send(e.status, { error: e.message });
    console.error(e);
    return send(500, { error: 'Something went wrong. Please try again.' });
  }
};
