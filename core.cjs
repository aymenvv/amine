'use strict';
/* AL Amine Confirmation - core (transport-agnostic, async, Postgres). Used by the Netlify functions and the local test server. */
const crypto = require('crypto'), https = require('https'), fs = require('fs'), path = require('path');
const L = require('./logic.cjs');

/* ---------- database adapter ---------- */
let DB = null;
function setDb(adapter) { DB = adapter; schemaReady = null; }
async function getDb() {
  if (DB) return DB;
  const { Pool } = require('pg');
  const raw = process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  // tolerate common paste mistakes: quotes, spaces, "DATABASE_URL=" or the whole `psql '...'` command
  const m = String(raw).match(/postgres(?:ql)?:\/\/[^\s'"]+/i);
  if (!m) throw new Error('DATABASE_URL does not start with postgresql://');
  const url = m[0];
  // Neon strings carry ?sslmode=require&channel_binding=require; pass SSL explicitly instead so driver versions cannot disagree about them.
  let cs = url.trim(); try { const u = new URL(cs); ['sslmode', 'channel_binding', 'sslrootcert'].forEach(k => u.searchParams.delete(k)); cs = u.toString(); } catch (e) {}
  const pool = new Pool({ connectionString: cs, max: 1, connectionTimeoutMillis: 8000, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
  DB = { q: async (sql, p) => (await pool.query(sql, p)).rows };
  return DB;
}
let schemaReady = null;
function ready() {
  if (!schemaReady) schemaReady = (async () => {
    const db = await getDb();
    const stmts = [
      'CREATE SEQUENCE IF NOT EXISTS rev_seq',
      'CREATE TABLE IF NOT EXISTS docs(col TEXT NOT NULL, id TEXT NOT NULL, mid TEXT, rev BIGINT NOT NULL DEFAULT 0, data JSONB NOT NULL, PRIMARY KEY(col,id))',
      'CREATE INDEX IF NOT EXISTS docs_mid ON docs(col, mid)',
      'CREATE INDEX IF NOT EXISTS docs_rev ON docs(rev)',
      'CREATE INDEX IF NOT EXISTS docs_mid_rev ON docs(mid, rev)',
      "CREATE INDEX IF NOT EXISTS docs_orders_created ON docs(((data->>'createdAt')::bigint)) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_dstat ON docs((data->>'dstat')) WHERE col='orders'",
      'CREATE TABLE IF NOT EXISTS tombs(col TEXT NOT NULL, id TEXT NOT NULL, mid TEXT, rev BIGINT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS tombs_rev ON tombs(rev)',
      'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL, mid TEXT, hash TEXT NOT NULL, disabled BOOLEAN DEFAULT FALSE, created BIGINT)',
      'CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp BIGINT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v BIGINT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS attempts(ip TEXT NOT NULL, t BIGINT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS attempts_ip ON attempts(ip, t)',
      "INSERT INTO meta(k,v) VALUES('rev',1) ON CONFLICT DO NOTHING",
      'ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change BOOLEAN DEFAULT FALSE',
      "CREATE INDEX IF NOT EXISTS docs_orders_phone ON docs((data->>'phone')) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_mid_created ON docs(mid, ((data->>'createdAt')::bigint)) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_ref ON docs((data->>'ref')) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_track ON docs((data->>'tracking')) WHERE col='orders' AND COALESCE(data->>'tracking','')<>''",
      "CREATE INDEX IF NOT EXISTS docs_orders_conf ON docs((data->>'conf'), rev) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_cust ON docs((lower(data->>'customer')) text_pattern_ops) WHERE col='orders'",
      "CREATE INDEX IF NOT EXISTS docs_orders_unbilled ON docs(mid) WHERE col='orders' AND data->>'dstat'='delivered' AND COALESCE(data->>'invoiceId','')=''",
      'CREATE TABLE IF NOT EXISTS backups(day TEXT PRIMARY KEY, t BIGINT NOT NULL, n INT NOT NULL, data BYTEA NOT NULL)',
    ];
    for (const s of stmts) await db.q(s);
    const n = (await db.q('SELECT COUNT(*)::int AS n FROM users'))[0].n;
    if (!n) {
      try { // accounts prepared with tools/make-seed.cjs (password hashes only); everyone must choose a new password at first sign-in
        const seed = process.env.SEED_FILE ? JSON.parse(fs.readFileSync(path.resolve(process.env.SEED_FILE), 'utf8')) : require('./seed-users.json');
        for (const x of seed.users || []) await db.q('INSERT INTO users(id,email,name,role,mid,hash,disabled,created,must_change) VALUES($1,$2,$3,$4,NULL,$5,FALSE,$6,TRUE) ON CONFLICT DO NOTHING', [uid(), String(x.login).toLowerCase(), x.name || '', x.role === 'owner' ? 'owner' : 'staff', x.hash, Date.now()]);
      } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'MODULE_NOT_FOUND') console.error('seed', e.message); }
    }
    if (!(await db.q('SELECT COUNT(*)::int AS n FROM users'))[0].n) {
      const email = (process.env.OWNER_EMAIL || '').trim().toLowerCase(), pw = process.env.OWNER_PASSWORD || '';
      if (email && pw.length >= 10) await db.q('INSERT INTO users(id,email,name,role,mid,hash,created) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING', [uid(), email, 'Owner', 'owner', null, hashPw(pw), Date.now()]);
    }
  })().catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}
const Q = async (sql, p) => (await getDb()).q(sql, p);
const num = x => (x == null ? 0 : Number(x));
async function getDoc(c, id) { const r = await Q('SELECT data FROM docs WHERE col=$1 AND id=$2', [c, id]); return r.length ? r[0].data : null; }
const midOf = (c, id, d) => (c === 'merchants' || c === 'secrets' ? id : (d && d.merchantId) || null);
async function putDoc(c, id, d) { await Q("INSERT INTO docs(col,id,mid,rev,data) VALUES($1,$2,$3,nextval('rev_seq'),$4::jsonb) ON CONFLICT(col,id) DO UPDATE SET mid=EXCLUDED.mid, rev=EXCLUDED.rev, data=EXCLUDED.data", [c, id, midOf(c, id, d), JSON.stringify(d)]); }
/* atomic shallow merge; {__delete__:true} removes a key. quiet=true keeps the revision, so clients are not told (internal bookkeeping only). */
async function patchDoc(c, id, d, quiet) {
  const del = [], set = {};
  Object.keys(d).forEach(k => { if (d[k] && typeof d[k] === 'object' && d[k].__delete__ === true) del.push(k); else set[k] = d[k]; });
  const r = await Q('UPDATE docs SET data = (data || $3::jsonb) - $4::text[]' + (quiet ? '' : ", rev = nextval('rev_seq')") + ' WHERE col=$1 AND id=$2 RETURNING id', [c, id, JSON.stringify(set), del]);
  if (!r.length) throw httpErr(404, 'missing');
}
async function delDoc(c, id) {
  const r = await Q('DELETE FROM docs WHERE col=$1 AND id=$2 RETURNING mid', [c, id]);
  if (r.length) await Q("INSERT INTO tombs(col,id,mid,rev) VALUES($1,$2,$3,nextval('rev_seq'))", [c, id, r[0].mid]);
}
const rowsToDocs = rows => rows.map(r => ({ id: r.id, data: r.data }));

/* ---------- helpers ---------- */
const uid = () => 'u' + crypto.randomBytes(9).toString('base64url');
function httpErr(code, msg) { const e = new Error(msg); e.status = code; return e; }
function hashPw(pw) { const salt = crypto.randomBytes(16); return 's1$' + salt.toString('base64') + '$' + crypto.scryptSync(pw, salt, 64).toString('base64'); }
function checkPw(pw, h) {
  const p = String(h).split('$'); if (p[0] !== 's1') return false;
  const a = crypto.scryptSync(pw, Buffer.from(p[1], 'base64'), 64), b = Buffer.from(p[2], 'base64');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const SESSION_MS = 14 * 864e5;
function cookies(h) { const o = {}; String(h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) o[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }); return o; }
async function userOf(headers) {
  const t = cookies(headers.cookie).amc_sid; if (!t) return null;
  const s = await Q('SELECT uid,exp FROM sessions WHERE token=$1', [sha(t)]);
  if (!s.length || Number(s[0].exp) < Date.now()) return null;
  const u = (await Q('SELECT * FROM users WHERE id=$1', [s[0].uid]))[0];
  return u && !u.disabled ? u : null;
}
const meOf = u => ({ id: u.id, email: u.email, name: u.name, role: u.role, merchantId: u.mid || null, mustChange: !!u.must_change });
const LOGIN_RE = /^[a-z0-9][a-z0-9._@+-]{2,79}$/;
const setCookie = (token, maxAge) => 'amc_sid=' + encodeURIComponent(token) + '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=' + maxAge;

/* ---------- permissions ---------- */
const OWNER_ONLY_WRITE = ['merchants', 'invoices', 'payments', 'config', 'secrets'];
const COLS = ['merchants', 'orders', 'invoices', 'payments', 'disputes', 'products', 'staff', 'config'];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/* highest revision visible to this user (cheap: index lookups) */
async function scopeRev(u) {
  if (u.role === 'merchant') {
    const a = await Q('SELECT COALESCE(MAX(rev),0) AS r FROM docs WHERE mid=$1', [u.mid]), b = await Q("SELECT COALESCE(MAX(rev),0) AS r FROM docs WHERE col='config'"), c = await Q('SELECT COALESCE(MAX(rev),0) AS r FROM tombs WHERE mid=$1', [u.mid]);
    return Math.max(num(a[0].r), num(b[0].r), num(c[0].r));
  }
  const a = await Q('SELECT COALESCE(MAX(rev),0) AS r FROM docs'), c = await Q('SELECT COALESCE(MAX(rev),0) AS r FROM tombs');
  return Math.max(num(a[0].r), num(c[0].r));
}
const STATS_CACHE = {};
const WINDOW_DAYS = (u) => +process.env.WINDOW_DAYS || (u && u.role === 'merchant' ? 14 : u && u.role === 'staff' ? 2 : 3);
const PAGE = () => +process.env.PAGE_SIZE || 1500;
/* Working set loaded on a first sync: everything except old, finished orders. Orders still open, in delivery, or delivered but not invoiced are always included. */
const WINDOW_SQL = "(col<>'orders' OR (data->>'createdAt')::bigint > $CUT OR COALESCE(data->>'invoiceId','')='' AND (data->>'dstat' IN ('shipped','delivered') OR data->>'conf' IN ('new','calling','noanswer','postponed')) OR (data->>'dstat'='returned' AND COALESCE(data->>'invoiceId','')<>'' AND COALESCE(data->>'creditedIn','')='') OR (data->>'conf'='confirmed' AND COALESCE(data->>'dstat','none') IN ('none','') AND (data->>'createdAt')::bigint > $CUT - 3283200000))";
const WINDOW_SQL_STAFF = "(col<>'orders' OR (data->>'createdAt')::bigint > $CUT OR data->>'conf' IN ('new','calling','noanswer','postponed') OR data->>'dstat' IN ('shipped','ready') OR (data->>'dstat'='delivered' AND COALESCE(data->>'verified','false')<>'true' AND COALESCE(data->>'invoiceId','')='') OR (data->>'conf'='confirmed' AND COALESCE(data->>'dstat','none') IN ('none','') AND (data->>'createdAt')::bigint > $CUT - 3283200000))";
async function syncPage(u, cols, since, cursor, limit) {
  const cur = await scopeRev(u), own = u.role === 'merchant';
  const out = { rev: cur, cols: {}, del: {} };
  if (u.role !== 'merchant' && cols.includes('staff')) out.staff = (await listFor(u, 'staff')).map(d => ({ id: d.id, data: d.data }));
  const dataCols = cols.filter(c => c !== 'staff' && (u.role === 'owner' || c !== 'secrets'));
  if (since && !cursor && since >= cur) return Object.assign(out, { same: true });
  const params = [dataCols, cursor || Math.max(0, since - 50), limit + 1]; let where = 'col = ANY($1::text[]) AND rev > $2';
  if (own) { params.push(u.mid); where += " AND (mid=$4 OR col='config')"; }
  if (!since) { params.push(Date.now() - WINDOW_DAYS(u) * 864e5); where += ' AND ' + (u.role === 'staff' ? WINDOW_SQL_STAFF : WINDOW_SQL).split('$CUT').join('$' + params.length); }
  const rows = await Q('SELECT col,id,rev,data FROM docs WHERE ' + where + ' ORDER BY rev LIMIT $3', params);
  const more = rows.length > limit; if (more) rows.pop();
  dataCols.forEach(c => { out.cols[c] = []; });
  rows.forEach(r => out.cols[r.col].push({ id: r.id, data: redact(u, r.col, r.data) }));
  out.next = more ? num(rows[rows.length - 1].rev) : cur; out.more = more;
  if (since && !more) {
    const tp = [dataCols, Math.max(0, since - 50)]; let tw = 'col = ANY($1::text[]) AND rev > $2'; if (own) { tp.push(u.mid); tw += ' AND mid=$3'; }
    (await Q('SELECT col,id FROM tombs WHERE ' + tw, tp)).forEach(t => { (out.del[t.col] = out.del[t.col] || []).push(t.id); });
  }
  out.full = !since;
  return out;
}
const cfgOf = async () => Object.assign({}, L.DEFAULT_CFG, (await getDoc('config', 'settings')) || {});

/* merchants read the shared settings but never the cross-merchant blocklist */
function redact(u, col, d) { if (u.role === 'merchant' && col === 'config' && d && d.blacklist) { d = Object.assign({}, d); delete d.blacklist; } return d; }
async function listFor(u, col) {
  if (col !== 'staff' && col !== 'secrets' && !COLS.includes(col)) return []; // internal collections (e.g. sys) are never readable through the API
  if (col === 'staff') {
    if (u.role === 'merchant') return [];
    return (await Q("SELECT id,name FROM users WHERE role IN ('owner','staff') AND NOT disabled")).map(r => ({ id: r.id, data: { name: r.name || '' } }));
  }
  if (col === 'secrets') return u.role === 'owner' ? rowsToDocs(await Q('SELECT id,data FROM docs WHERE col=$1', [col])) : [];
  if (u.role === 'merchant' && col !== 'config') return rowsToDocs(await Q('SELECT id,data FROM docs WHERE col=$1 AND mid=$2', [col, u.mid]));
  return rowsToDocs(await Q('SELECT id,data FROM docs WHERE col=$1', [col])).map(x => ({ id: x.id, data: redact(u, col, x.data) }));
}
function clean(o) { const s = JSON.stringify(o); if (s.length > 60000) throw httpErr(413, 'too_large'); return JSON.parse(s); }

async function recentOrders() { return (await Q("SELECT id,data FROM docs WHERE col='orders' AND (data->>'createdAt')::bigint > $1", [Date.now() - 90 * 864e5])).map(r => Object.assign({ id: r.id }, r.data)); }
async function ordersByPhone(phone) { return (await Q("SELECT id,data FROM docs WHERE col='orders' AND data->>'phone'=$1 ORDER BY (data->>'createdAt')::bigint DESC LIMIT 200", [phone])).map(r => Object.assign({ id: r.id }, r.data)); }
async function buildOrder(f, mid, source, by, poolList) {
  const now = Date.now(), cfg = await cfgOf();
  const o = L.newOrder(f, mid, now, cfg, by, source);
  const pool = poolList || await ordersByPhone(o.phone);
  o.flags = L.computeFlags(o, pool, now);
  return o;
}

/* Server-side statement: works from the database, so it does not depend on what a browser has loaded. Invoices are cut at 500 lines so each stays small. */
const INV_CHUNK = 500;
async function statementFor(mid, now) {
  const m = await getDoc('merchants', mid); if (!m) throw httpErr(404, 'not_found');
  m.id = mid; const cfg = await cfgOf();
  const rowsO = r => r.map(x => Object.assign({ id: x.id, merchantId: mid }, x.data));
  const cand = rowsO(await Q("SELECT id,data FROM docs WHERE col='orders' AND mid=$1 AND ((data->>'dstat'='delivered' AND COALESCE(data->>'invoiceId','')='') OR (data->>'dstat'='returned' AND COALESCE(data->>'invoiceId','')<>'' AND COALESCE(data->>'creditedIn','')=''))", [mid]));
  const nfree = (+m.freeOrders || 0) + (+m.bonusFree || 0);
  const firstN = nfree > 0 ? rowsO(await Q("SELECT id,data FROM docs WHERE col='orders' AND mid=$1 AND data->>'dstat'='delivered' AND data->>'verified'='true' AND (data->>'deliveredAt') IS NOT NULL ORDER BY (data->>'deliveredAt')::bigint LIMIT $2", [mid, nfree])) : [];
  const seen = new Set(cand.map(o => o.id)); firstN.forEach(o => { if (!seen.has(o.id)) cand.push(o); });
  const invs = (await Q("SELECT id,data FROM docs WHERE col='invoices' AND mid=$1", [mid])).map(r => Object.assign({ id: r.id }, r.data));
  const creditInvIds = [...new Set(cand.filter(o => o.invoiceId && o.dstat === 'returned' && !o.creditedIn).map(o => o.invoiceId))];
  const allInvs = Array.from(new Map(invs.concat(
    (await Q("SELECT id,data FROM docs WHERE col='invoices' AND id = ANY($1::text[])", [creditInvIds])).map(r => Object.assign({ id: r.id }, r.data))).map(i => [i.id, i])).values());
  const ym = L.dayKey(now).slice(2, 4) + L.dayKey(now).slice(5, 7);
  const sameCount = (await Q("SELECT COUNT(*)::int AS n FROM docs WHERE col='invoices' AND data->>'number' LIKE $1", ['AMC-' + ym + '%']))[0].n;
  const disputes = (await Q("SELECT data FROM docs WHERE col='disputes' AND mid=$1 AND data->>'status'='open'", [mid])).map(r => r.data);
  const st = L.buildStatement(m, cand, allInvs.map(i => Object.assign({ items: [] }, i)), disputes, cfg, now, 'system');
  if (!st) return null;
  const items = st.inv.items, parts = [];
  for (let i = 0; i < items.length; i += INV_CHUNK) parts.push(items.slice(i, i + INV_CHUNK));
  const lineIds = [], creditIds = [];
  const res = parts.map((its, k) => {
    let tot = 0, ch = 0, cr = 0; its.forEach(x => { tot += x.amount; if (x.amount > 0) ch += x.amount; else cr += x.amount; });
    const inv = Object.assign({}, st.inv, { items: its, total: tot, charges: ch, credits: cr, number: 'AMC-' + ym + '-' + ('00' + (sameCount + k + 1)).slice(-3) });
    its.forEach(x => (x.type === 'credit' ? creditIds : lineIds).push([x.orderId, k]));
    return inv;
  });
  return { invoices: res, lineIds, creditIds, total: res.reduce((a, b) => a + b.total, 0), count: items.length };
}
async function issueStatement(mid, by) {
  const now = Date.now(), st = await statementFor(mid, now); if (!st) return null;
  const ids = st.invoices.map(() => 'i' + crypto.randomBytes(8).toString('hex'));
  for (let k = 0; k < st.invoices.length; k++) await putDoc('invoices', ids[k], Object.assign({}, st.invoices[k], { by, merchantId: mid }));
  const mark = async (pairs, field, type) => {
    for (let k = 0; k < st.invoices.length; k++) {
      const oids = pairs.filter(p => p[1] === k).map(p => p[0]); if (!oids.length) continue;
      const ev = JSON.stringify([{ t: now, by, type, a: st.invoices[k].number }]);
      for (let i = 0; i < oids.length; i += 1000)
        await Q("UPDATE docs SET data = jsonb_set(data || jsonb_build_object($2::text, $3::text), '{events}', COALESCE(data->'events','[]'::jsonb) || $4::jsonb), rev = nextval('rev_seq') WHERE col='orders' AND id = ANY($1::text[])", [oids.slice(i, i + 1000), field, ids[k], ev]);
    }
  };
  await mark(st.lineIds, 'invoiceId', 'invoice'); await mark(st.creditIds, 'creditedIn', 'credit');
  return { ids, numbers: st.invoices.map(i => i.number), total: st.total, count: st.count };
}
async function merchantOrderFromInput(u, inp) {
  const m = await getDoc('merchants', u.mid);
  if (!m || m.status !== 'active') throw httpErr(403, 'merchant_inactive');
  const f = {
    customer: String(inp.customer || '').trim(), phone: L.normPhone(inp.phone || ''), wilaya: +inp.wilaya, commune: String(inp.commune || '').trim(),
    address: String(inp.address || '').trim(), product: String(inp.product || '').trim(), qty: parseInt(inp.qty, 10), total: Math.round(+inp.total),
    dtype: inp.dtype === 'stopdesk' ? 'stopdesk' : 'home', notes: String(inp.notes || '').trim(), ref: String(inp.ref || '').trim().slice(0, 60)
  };
  if (f.customer.length < 2 || !L.validPhone(f.phone) || !L.WBYCODE[f.wilaya] || !f.product || !(f.qty >= 1) || !(f.total >= 0)) throw httpErr(400, 'invalid_order');
  return buildOrder(f, u.mid, inp.source === 'csv' ? 'csv' : 'manual', u.id);
}
/* product knowledge sheets: free text written by merchants, read by confirmers. Only known fields are kept, each with a length cap. */
const PRODUCT_FIELDS = { name: 120, aliases: 300, price: 40, summary: 1500, benefits: 1500, variants: 800, usage: 1200, policy: 800, faq: 4000, dont: 800 };
function productClean(body, mid, partial) {
  const d = clean(body), out = {};
  Object.keys(PRODUCT_FIELDS).forEach(k => { if (d[k] != null) out[k] = String(d[k]).slice(0, PRODUCT_FIELDS[k]).trim(); else if (!partial) out[k] = ''; });
  if (!partial || d.active != null) out.active = d.active !== false;
  if (!partial && !out.name) throw httpErr(400, 'invalid_product');
  if (partial && out.name === '') throw httpErr(400, 'invalid_product');
  if (!partial) out.merchantId = mid;
  return out;
}
async function writeProduct(u, op, id, cur, body) {
  if (op === 'delete') { if (!cur || (u.role === 'merchant' && cur.merchantId !== u.mid)) throw httpErr(u.role === 'merchant' ? 403 : 404, 'forbidden'); return delDoc('products', id); }
  const now = Date.now();
  if (op === 'update') {
    if (!cur || (u.role === 'merchant' && cur.merchantId !== u.mid)) throw httpErr(403, 'forbidden');
    return patchDoc('products', id, Object.assign(productClean(body, cur.merchantId, true), { updatedAt: now, updatedBy: u.id }));
  }
  const mid = u.role === 'merchant' ? u.mid : String((body && body.merchantId) || '');
  if (cur && cur.merchantId !== mid) throw httpErr(403, 'forbidden');
  if (!(await getDoc('merchants', mid))) throw httpErr(400, 'bad_merchant');
  if (!cur && Number((await Q("SELECT COUNT(*)::int AS n FROM docs WHERE col='products' AND mid=$1", [mid]))[0].n) >= 300) throw httpErr(409, 'too_many_products');
  return putDoc('products', id, Object.assign(productClean(body, mid, false), { createdAt: cur ? cur.createdAt || now : now, updatedAt: now, updatedBy: u.id }));
}
async function write(u, op, col, id, body) {
  if (!COLS.concat(['secrets']).includes(col) || col === 'staff' || !ID_RE.test(id)) throw httpErr(400, 'bad_path');
  const cur = await getDoc(col, id);
  if (col === 'products') { if (u.role === 'staff') throw httpErr(403, 'forbidden'); return writeProduct(u, op, id, cur, body); }
  if (u.role === 'owner') {
    if (op === 'delete') return delDoc(col, id);
    const d = clean(body);
    if (op === 'update') { if (!cur) throw httpErr(404, 'missing'); return patchDoc(col, id, d); }
    return putDoc(col, id, d);
  }
  if (OWNER_ONLY_WRITE.includes(col)) throw httpErr(403, 'owner_only');
  if (u.role === 'staff') {
    if (col === 'orders') {
      if (op === 'delete') throw httpErr(403, 'owner_only');
      const d = clean(body);
      if (op === 'update') { if (!cur) throw httpErr(404, 'missing'); delete d.merchantId; return patchDoc(col, id, d); }
      if (cur) throw httpErr(409, 'exists');
      if (!(await getDoc('merchants', d.merchantId))) throw httpErr(400, 'bad_merchant');
      return putDoc(col, id, d);
    }
    if (col === 'disputes') {
      if (op !== 'set' || cur) throw httpErr(403, 'owner_only');
      return putDoc(col, id, clean(body));
    }
    throw httpErr(403, 'forbidden');
  }
  if (col === 'orders' && op === 'set' && !cur) return putDoc('orders', id, await merchantOrderFromInput(u, clean(body)));
  if (col === 'disputes' && op === 'set' && !cur) {
    const d = clean(body), inv = await getDoc('invoices', d.invoiceId);
    if (!inv || inv.merchantId !== u.mid) throw httpErr(403, 'forbidden');
    const ord = await getDoc('orders', d.orderId); if (!ord || ord.merchantId !== u.mid) throw httpErr(403, 'forbidden');
    const all = (await Q("SELECT id,data FROM docs WHERE col='disputes' AND mid=$1", [u.mid])).map(r => Object.assign({ id: r.id }, r.data));
    if (L.canDispute(Object.assign({ id: d.invoiceId }, inv), d.orderId, all, await cfgOf(), Date.now())) throw httpErr(409, 'not_allowed');
    return putDoc('disputes', id, { orderId: d.orderId, merchantId: u.mid, invoiceId: d.invoiceId, reason: String(d.reason || '').slice(0, 1000), status: 'open', createdAt: Date.now(), createdBy: u.id });
  }
  throw httpErr(403, 'forbidden');
}

/* ---------- integrations ---------- */
const fetcher = {
  fetch: (url, opts) => new Promise((resolve, reject) => {
    const req = https.request(url, { method: (opts && opts.method) || 'GET', headers: (opts && opts.headers) || {}, timeout: 12000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && !(opts && opts._r > 3)) {
        res.resume(); return fetcher.fetch(new URL(res.headers.location, url).toString(), Object.assign({}, opts, { _r: ((opts && opts._r) || 0) + 1 })).then(resolve, reject);
      }
      let n = 0; const ch = [];
      res.on('data', c => { n += c.length; if (n > 5e6) { req.destroy(); reject(new Error('too_big')); } else ch.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(ch).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end(opts && opts.body);
  })
};
function sheetCsvUrl(u) {
  let x; try { x = new URL(u); } catch (e) { return null; }
  if (x.protocol !== 'https:' || x.hostname !== 'docs.google.com') return null;
  const m = x.pathname.match(/\/spreadsheets\/d\/([\w-]+)/); if (!m) return null;
  const gid = (x.hash.match(/gid=(\d+)/) || x.search.match(/gid=(\d+)/) || [])[1];
  return 'https://docs.google.com/spreadsheets/d/' + m[1] + '/export?format=csv' + (gid ? '&gid=' + gid : '');
}
async function syncSheet(mid) {
  const m = await getDoc('merchants', mid); if (!m || !m.sheetUrl) return { ok: false, error: 'no_sheet' };
  if (m.status !== 'active') return { ok: false, error: 'inactive' };
  const url = sheetCsvUrl(m.sheetUrl); if (!url) return { ok: false, error: 'bad_url' };
  const r = await fetcher.fetch(url);
  if (r.status !== 200 || /^\s*<(!doctype|html)/i.test(r.text)) { await patchDoc('merchants', mid, { lastSync: { t: Date.now(), ok: false, error: 'not_public' } }); return { ok: false, error: 'not_public' }; }
  const rows = L.parseCSV(r.text).filter(x => x.some(c => String(c).trim()));
  if (rows.length < 1) return { ok: true, added: 0, bad: 0 };
  const data = rows.slice(1), map = L.guessMap(rows[0]);
  let start = Number.isInteger(m.sheetRows) ? m.sheetRows : (m.sheetImportExisting ? 0 : data.length);
  if (start > data.length) start = 0;
  const refs = data.slice(start).map(r => { const x = L.rowToFields(r, map); return x.f && x.f.ref ? x.f.ref : 'gs-' + sha(r.join('|')).slice(0, 10); });
  const seen = new Set((await Q("SELECT data->>'ref' AS ref FROM docs WHERE col='orders' AND mid=$1 AND data->>'ref' = ANY($2::text[])", [mid, refs])).map(x => x.ref).filter(Boolean));
  const pool = []; let added = 0, bad = 0;
  for (let i = start; i < data.length; i++) {
    const x = L.rowToFields(data[i], map);
    if (x.err.length) { bad++; continue; }
    if (!x.f.ref) x.f.ref = 'gs-' + sha(data[i].join('|')).slice(0, 10);
    if (seen.has(x.f.ref)) continue; seen.add(x.f.ref);
    const o = await buildOrder(x.f, mid, 'sheet', 'sheets', pool);
    await putDoc('orders', 'o' + crypto.randomBytes(8).toString('hex'), o); added++;
  }
  await patchDoc('merchants', mid, { sheetRows: data.length, lastSync: { t: Date.now(), ok: true, added, bad } });
  return { ok: true, added, bad };
}
/* Run fn over items with limited concurrency, stop starting new work after the deadline (scheduled functions have ~30 s). */
async function budgeted(items, fn, conc, ms) {
  const end = Date.now() + ms; let i = 0, done = 0;
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < items.length && Date.now() < end) { const it = items[i++]; try { await fn(it); } catch (e) { console.error('job', e.message); } done++; }
  }));
  return done;
}
async function runSheets(ms) {
  const rows = await Q("SELECT id FROM docs WHERE col='merchants' AND COALESCE(data->>'sheetUrl','')<>'' AND data->>'status'='active' ORDER BY COALESCE((data->'lastSync'->>'t')::bigint,0) ASC LIMIT 400");
  const out = []; await budgeted(rows, async r => { out.push([r.id, await syncSheet(r.id)]); }, 6, ms || 22000);
  return out;
}
function shopifyFields(p) {
  const a = p.shipping_address || p.billing_address || {}, c = p.customer || {}, items = p.line_items || [];
  return {
    customer: String(a.name || [c.first_name, c.last_name].filter(Boolean).join(' ') || '').trim(),
    phone: L.normPhone(a.phone || p.phone || c.phone || ''), wilaya: L.wilayaFrom(a.province || a.city || ''),
    commune: String(a.city || '').trim(), address: [a.address1, a.address2].filter(Boolean).join(' ').trim(),
    product: items.map(i => i.title + (i.variant_title ? ' (' + i.variant_title + ')' : '')).join(', ').slice(0, 200),
    qty: items.reduce((s, i) => s + (i.quantity || 0), 0) || 1, total: Math.round(parseFloat(p.total_price || '0')),
    ref: String(p.name || p.order_number || p.id || ''), notes: String(p.note || '').slice(0, 300), dtype: 'home'
  };
}
async function handleShopify(mid, raw, hmacHeader) {
  const sec = (await getDoc('secrets', mid)) || {}, m = await getDoc('merchants', mid);
  if (!m || !sec.shopifySecret) throw httpErr(404, 'not_configured');
  const a = Buffer.from(crypto.createHmac('sha256', sec.shopifySecret).update(raw).digest('base64')), b = Buffer.from(String(hmacHeader || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw httpErr(401, 'bad_signature');
  if (m.status !== 'active') return { skipped: 'inactive' };
  const p = JSON.parse(raw), f = shopifyFields(p), gw = (p.payment_gateway_names || []).join(' ').toLowerCase();
  if (!(p.financial_status === 'pending' || /cod|cash|delivery|livraison/.test(gw))) return { skipped: 'not_cod' };
  if (!f.wilaya) f.wilaya = 16;
  if (f.ref && (await Q("SELECT 1 FROM docs WHERE col='orders' AND mid=$1 AND data->>'ref'=$2 LIMIT 1", [mid, f.ref])).length) return { skipped: 'duplicate' };
  await putDoc('orders', 'o' + crypto.randomBytes(8).toString('hex'), await buildOrder(f, mid, 'shopify', 'shopify'));
  return { ok: true };
}
const dig = (o, p) => String(p).split('.').reduce((a, k) => (a == null ? a : a[k]), o);
/* Status word from a carrier record: preferred key first, then any key that looks like a status. */
function pickStatus(o, pref) {
  if (!o || typeof o !== 'object') return null;
  if (pref && o[pref]) return String(o[pref]);
  const keys = Object.keys(o);
  for (const re of [/^(situation|statut|status|etat|last_status)$/i, /situ|stat|etat/i]) {
    const k = keys.find(x => re.test(x) && typeof o[x] === 'string' && o[x].trim());
    if (k) return o[k];
  }
  return null;
}
/* Returns { status, record, http } ; Yalidine: GET api.yalidine.app/v1/parcels/{tracking} (X-API-ID, X-API-TOKEN) -> data[0].last_status.
   ZR Express (Procolis): POST procolis.com/api_v1/lire (headers token, key; body {Colis:[{Tracking}]}) -> Colis[0].
   Both request shapes match the open-source CourierDZ client; the ZR status field name is unconfirmed, so it is discovered by pickStatus and can be checked with /api/carrier/test. */
async function carrierLookup(kind, cfg, tracking) {
  let url, opts = { headers: {} }, rec = null, word = null;
  if (kind === 'yalidine') { url = 'https://api.yalidine.app/v1/parcels/' + encodeURIComponent(tracking); opts.headers = { 'X-API-ID': cfg.id, 'X-API-TOKEN': cfg.token }; }
  else if (kind === 'zr') { url = 'https://procolis.com/api_v1/lire'; opts = { method: 'POST', headers: { token: cfg.token, key: cfg.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ Colis: [{ Tracking: tracking }] }) }; }
  else if (cfg && cfg.url) { url = cfg.url.replace('{tracking}', encodeURIComponent(tracking)); opts.headers = cfg.headers || {}; }
  else return null;
  if (!/^https:\/\//.test(url)) return null;
  const r = await fetcher.fetch(url, opts);
  let j = null; try { j = JSON.parse(r.text); } catch (e) {}
  if (r.status === 200 && j) {
    if (kind === 'yalidine') { rec = j.data && j.data[0]; word = pickStatus(rec, 'last_status'); }
    else if (kind === 'zr') { rec = j.Colis && j.Colis[0]; word = pickStatus(rec); }
    else word = dig(j, cfg.statusPath || 'status');
  }
  return { status: word ? String(word) : null, record: rec, http: r.status };
}
const carrierKind = (carrier, cfg) => carrier === 'yalidine' ? 'yalidine' : (carrier === 'zr' && cfg && cfg.token && cfg.key ? 'zr' : 'custom');
async function pollCarriers(ms) {
  const list = await Q("SELECT id,mid,data FROM docs WHERE col='orders' AND data->>'dstat'='shipped' AND COALESCE(data->>'tracking','')<>'' AND COALESCE(data->>'carrier','')<>'' ORDER BY COALESCE((data->>'lcc')::bigint,0) ASC LIMIT 600");
  let changed = 0; const secs = {};
  await budgeted(list, async row => {
    const o = row.data; if (!(row.mid in secs)) secs[row.mid] = ((await getDoc('secrets', row.mid)) || {}).carriers || {};
    const cfg = secs[row.mid][o.carrier], kind = carrierKind(o.carrier, cfg);
    if (!cfg) { await patchDoc('orders', row.id, { lcc: Date.now() }, true); return; }
    let lk = null; try { lk = await carrierLookup(kind, cfg, o.tracking); } catch (e) {}
    const st = L.carrierStatus(lk && lk.status);
    if (st === 'delivered' || st === 'returned') {
      const cur = await getDoc('orders', row.id), r = L.deliveryPatch(cur, { dstat: st, source: 'carrier' }, Date.now());
      if (r.patch) {
        const events = (cur.events || []).concat([{ t: Date.now(), by: 'carrier', type: 'delivery', a: 'shipped', b: st }]).slice(-60);
        await patchDoc('orders', row.id, Object.assign({}, r.patch, { updatedAt: Date.now(), events, lcc: Date.now() })); changed++; return;
      }
    }
    await patchDoc('orders', row.id, { lcc: Date.now() }, true);
  }, 8, ms || 22000);
  return changed;
}


/* ---------- customer confirmation links (WhatsApp one-tap) ---------- */
let linkSecretCache = null;
async function linkSecret() {
  if (linkSecretCache) return linkSecretCache;
  let d = await getDoc('sys', 'link');
  if (!d) { d = { secret: crypto.randomBytes(32).toString('hex') }; await Q("INSERT INTO docs(col,id,mid,rev,data) VALUES('sys','link',NULL,0,$1::jsonb) ON CONFLICT DO NOTHING", [JSON.stringify(d)]); d = await getDoc('sys', 'link'); }
  return (linkSecretCache = d.secret);
}
async function signLink(orderId) { const sig = crypto.createHmac('sha256', await linkSecret()).update('c:' + orderId).digest('base64url').slice(0, 22); return Buffer.from(orderId).toString('base64url') + '.' + sig; }
async function verifyLink(token) {
  const [a, sig] = String(token || '').split('.'); if (!a || !sig) return null;
  let id; try { id = Buffer.from(a, 'base64url').toString(); } catch (e) { return null; }
  const want = crypto.createHmac('sha256', await linkSecret()).update('c:' + id).digest('base64url').slice(0, 22);
  const x = Buffer.from(sig), y = Buffer.from(want);
  return x.length === y.length && crypto.timingSafeEqual(x, y) ? id : null;
}
async function publicOrder(token) {
  const id = await verifyLink(token); if (!id) throw httpErr(404, 'not_found');
  const o = await getDoc('orders', id); if (!o) throw httpErr(404, 'not_found');
  const mer = (await getDoc('merchants', o.merchantId)) || {};
  const open = L.OPEN_CONF.includes(o.conf);
  return { o, id, view: { store: mer.store || mer.businessName || '', product: o.product || '', total: o.total || 0, qty: o.qty || 1, state: open ? 'open' : (o.conf === 'confirmed' ? 'confirmed' : o.conf === 'canceled' ? 'canceled' : 'closed') } };
}
async function publicAct(token, action) {
  const { o, id, view } = await publicOrder(token);
  if (view.state !== 'open') return view;
  const now = Date.now(), calls = (o.calls || []).concat([{ t: now, by: 'customer', attempt: (o.attempts || 0) + 1, outcome: action === 'confirm' ? 'confirmed' : action === 'cancel' ? 'canceled' : 'callback', note: 'link' }]).slice(-30);
  let patch;
  if (action === 'confirm') patch = { conf: 'confirmed', nextCall: null };
  else if (action === 'cancel') patch = { conf: 'canceled', cancelReason: 'changed', nextCall: null };
  else if (action === 'call') patch = { callback: true, nextCall: now };
  else throw httpErr(400, 'bad_action');
  const events = (o.events || []).concat([{ t: now, by: 'customer', type: 'status', a: o.conf, b: patch.conf || o.conf, x: action === 'call' ? 'callback' : 'link' }]).slice(-60);
  await patchDoc('orders', id, Object.assign(patch, { calls, events, updatedAt: now }));
  return Object.assign({}, view, { state: action === 'confirm' ? 'confirmed' : action === 'cancel' ? 'canceled' : 'open', callback: action === 'call' });
}
const CONFIRM_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>تأكيد الطلب · Confirm order</title>
<style>:root{--g:#1F9A5A;--ink:#10261B;--m:#4A6357}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#FAF8FE;font-family:Cairo,system-ui,sans-serif;color:var(--ink);padding:16px}main{background:#fff;border:1px solid #CDE8D8;border-radius:20px;padding:24px;max-width:420px;width:100%;text-align:center}h1{font-size:1.25rem;margin:0 0 4px}p{color:var(--m);margin:6px 0}.box{background:#F3EEFC;border-radius:14px;padding:12px;margin:14px 0}.box b{display:block;font-size:1.05rem;color:var(--ink)}button{display:block;width:100%;min-height:48px;margin-top:10px;border-radius:999px;border:2px solid var(--g);background:#fff;color:var(--g);font:700 1rem inherit;font-family:inherit;cursor:pointer}button.p{background:var(--g);color:#fff}button:disabled{opacity:.5}.lang{position:fixed;top:12px;inset-inline-end:12px}.lang button{width:auto;min-height:36px;padding:0 14px;margin:0}.ok{color:var(--g);font-weight:700;font-size:1.1rem}</style></head>
<body><div class="lang"><button id="lg" type="button">EN</button></div><main><h1 id="h"></h1><p id="s"></p><div class="box" id="box"></div><div id="act"></div><p id="msg" class="ok"></p></main>
<script>(function(){var T={ar:{h:'تأكيد طلبك',s:'هل تؤكد هذا الطلب؟',c:'نعم، أؤكد الطلب',x:'إلغاء الطلب',p:'اتصلوا بي',okc:'تم تأكيد طلبك. شكرًا لك!',okx:'تم إلغاء الطلب.',okp:'سنتصل بك قريبًا خلال أوقات العمل.',done:'تمت معالجة هذا الطلب مسبقًا.',nf:'الرابط غير صالح.',tot:'المبلغ عند الاستلام',da:'دج',lg:'FR'},fr:{h:'Confirmez votre commande',s:'Confirmez-vous cette commande ?',c:'Oui, je confirme ma commande',x:'Annuler la commande',p:'Appelez-moi',okc:'Votre commande est confirmée. Merci !',okx:'La commande a été annulée.',okp:'Nous vous appellerons bientôt pendant les heures de travail.',done:'Cette commande a déjà été traitée.',nf:'Ce lien n\'est pas valide.',tot:'Montant à payer à la livraison',da:'DA',lg:'EN'},en:{h:'Confirm your order',s:'Do you confirm this order?',c:'Yes, confirm my order',x:'Cancel the order',p:'Call me',okc:'Your order is confirmed. Thank you!',okx:'The order was cancelled.',okp:'We will call you soon during working hours.',done:'This order was already handled.',nf:'This link is not valid.',tot:'Cash to pay on delivery',da:'DA',lg:'AR'}};var L='ar',tk=location.pathname.split('/').pop(),V=null;try{L=localStorage.getItem('l')||'ar'}catch(e){}if(!T[L])L='ar';function $(i){return document.getElementById(i)}function esc(x){return String(x).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(m,u,b){return fetch(u,{method:m,headers:{'Content-Type':'application/json','X-Requested-With':'amc'},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok)throw j;return j})})}
function draw(){var t=T[L];document.documentElement.lang=L;document.documentElement.dir=L==='ar'?'rtl':'ltr';$('lg').textContent=t.lg;$('h').textContent=t.h;$('s').textContent='';$('act').innerHTML='';$('msg').textContent='';if(!V){$('box').style.display='none';$('msg').textContent=t.nf;return}
$('box').style.display='';$('box').innerHTML=(V.store?'<p>'+esc(V.store)+'</p>':'')+'<b>'+esc(V.product)+(V.qty>1?' ×'+V.qty:'')+'</b><p>'+t.tot+': <b style="display:inline">'+V.total+' '+t.da+'</b></p>';
if(V.state==='open'&&!V.callback){$('s').textContent=t.s;$('act').innerHTML='<button class="p" data-a="confirm">'+t.c+'</button><button data-a="call">'+t.p+'</button><button data-a="cancel">'+t.x+'</button>'}
else $('msg').textContent=V.callback?t.okp:V.state==='confirmed'?t.okc:V.state==='canceled'?t.okx:t.done}
document.addEventListener('click',function(e){var a=e.target.getAttribute&&e.target.getAttribute('data-a');if(!a)return;[].forEach.call(document.querySelectorAll('button'),function(b){b.disabled=true});api('POST','/api/public/confirm',{token:tk,action:a}).then(function(v){V=v;draw()},function(){V=null;draw()})});
$('lg').onclick=function(){L=L==='ar'?'fr':L==='fr'?'en':'ar';try{localStorage.setItem('l',L)}catch(e){}draw()};
api('GET','/api/public/order/'+tk).then(function(v){V=v;draw()},function(){V=null;draw()})})();</script></body></html>`;


/* ---------- merchant channels: public order form, generic webhook, signup, stats, backups ---------- */
async function signFor(kind, mid) { const sig = crypto.createHmac('sha256', await linkSecret()).update(kind + ':' + mid).digest('base64url').slice(0, 22); return Buffer.from(mid).toString('base64url') + '.' + sig; }
async function verifyFor(kind, token) {
  const [a, sig] = String(token || '').split('.'); if (!a || !sig) return null;
  let id; try { id = Buffer.from(a, 'base64url').toString(); } catch (e) { return null; }
  const want = crypto.createHmac('sha256', await linkSecret()).update(kind + ':' + id).digest('base64url').slice(0, 22), x = Buffer.from(sig), y = Buffer.from(want);
  return x.length === y.length && crypto.timingSafeEqual(x, y) ? id : null;
}
async function throttle(key, max, ms) {
  const recent = Number((await Q('SELECT COUNT(*)::int AS n FROM attempts WHERE ip=$1 AND t>$2', [key, Date.now() - ms]))[0].n);
  if (recent >= max) throw httpErr(429, 'too_many');
  await Q('INSERT INTO attempts(ip,t) VALUES($1,$2)', [key, Date.now()]);
}
async function channelsFor(mid) {
  const m = await getDoc('merchants', mid); if (!m) throw httpErr(404, 'no_merchant');
  return { form: '/f/' + await signFor('f', mid), webhook: '/webhooks/generic/' + await signFor('w', mid), refCode: m.refCode || '', store: m.store || m.businessName || '' };
}
async function createFromForm(token, b) {
  const mid = await verifyFor('f', token); if (!mid) throw httpErr(404, 'not_found');
  const m = await getDoc('merchants', mid); if (!m || m.status !== 'active') throw httpErr(404, 'not_found');
  if (b.website) return { ok: true }; // honeypot
  const f = {
    customer: String(b.customer || '').trim().slice(0, 80), phone: L.normPhone(b.phone || ''), wilaya: +b.wilaya, commune: String(b.commune || '').trim().slice(0, 60),
    address: String(b.address || '').trim().slice(0, 200), product: String(b.product || '').trim().slice(0, 200), qty: Math.max(1, Math.min(99, parseInt(b.qty, 10) || 1)),
    total: Math.max(0, Math.round(+b.total || 0)), dtype: b.dtype === 'stopdesk' ? 'stopdesk' : 'home', notes: String(b.notes || '').trim().slice(0, 300), ref: ''
  };
  if (f.customer.length < 2 || !L.validPhone(f.phone) || !L.WBYCODE[f.wilaya] || !f.product) throw httpErr(400, 'invalid_order');
  if ((await Q("SELECT 1 FROM docs WHERE col='orders' AND mid=$1 AND data->>'phone'=$2 AND data->>'product'=$3 AND (data->>'createdAt')::bigint>$4 LIMIT 1", [mid, f.phone, f.product, Date.now() - 10 * 60e3])).length) return { ok: true, dup: true };
  await putDoc('orders', 'o' + crypto.randomBytes(8).toString('hex'), await buildOrder(f, mid, 'form', 'form'));
  return { ok: true };
}
const pick = (o, paths) => { for (const p of paths) { const v = dig(o, p); if (v != null && v !== '' && typeof v !== 'object') return v; } return ''; };
function genericFields(p) {
  const bl = p.billing || {}, sh = p.shipping || {}, cu = p.customer || {}, ad = (sh.address && typeof sh.address === 'object' ? sh.address : sh), items = p.line_items || p.items || p.order_items || [];
  const name = pick(p, ['customer_name', 'customer', 'name', 'full_name', 'customer.full_name', 'customer.name']) || [sh.first_name || bl.first_name || cu.first_name, sh.last_name || bl.last_name || cu.last_name].filter(Boolean).join(' ');
  const state = pick(p, ['wilaya', 'state', 'province']) || sh.state || bl.state || ad.state || ad.province || cu.state || '';
  const wv = pick(p, ['wilaya_id', 'wilaya_code']) || state;
  let product = pick(p, ['product', 'product_name', 'title']);
  if (!product && Array.isArray(items)) product = items.map(i => (i.name || i.title || i.product_name || '') + (i.variant ? ' (' + i.variant + ')' : '')).filter(Boolean).join(', ');
  const f = {
    customer: String(name || '').trim().slice(0, 80), phone: L.normPhone(pick(p, ['phone', 'customer_phone', 'mobile', 'customer.phone']) || bl.phone || sh.phone || cu.phone || ad.phone || ''),
    wilaya: /^\d+$/.test(String(wv)) ? +wv : L.wilayaFrom(String(wv)), commune: String(pick(p, ['commune', 'city', 'town']) || sh.city || bl.city || ad.city || '').trim().slice(0, 60),
    address: String(pick(p, ['address', 'address1']) || sh.address_1 || bl.address_1 || ad.address1 || ad.street || ad.line1 || '').trim().slice(0, 200), product: String(product || '').slice(0, 200),
    qty: Math.max(1, parseInt(pick(p, ['qty', 'quantity']), 10) || (Array.isArray(items) ? items.reduce((s, i) => s + (+i.quantity || +i.qty || 0), 0) : 0) || 1),
    total: Math.round(parseFloat(pick(p, ['total', 'total_price', 'amount', 'order_total'])) || 0), ref: String(pick(p, ['ref', 'number', 'order_number', 'order_id', 'id'])).slice(0, 60),
    notes: String(pick(p, ['notes', 'note', 'customer_note']) || '').slice(0, 300), dtype: /stop|desk|bureau|agence/i.test(String(pick(p, ['delivery_type', 'dtype', 'shipping_type']))) ? 'stopdesk' : 'home'
  };
  return f;
}
async function handleGeneric(token, raw) {
  const mid = await verifyFor('w', token); if (!mid) throw httpErr(401, 'bad_key');
  const m = await getDoc('merchants', mid); if (!m) throw httpErr(404, 'not_found');
  if (m.status !== 'active') return { skipped: 'inactive' };
  await throttle('hook:' + mid, 600, 3600e3);
  let p; try { p = JSON.parse(raw || '{}'); } catch (e) { try { p = Object.fromEntries(new URLSearchParams(raw)); } catch (e2) { throw httpErr(400, 'bad_json'); } }
  const pm = String(p.payment_method || p.payment_method_title || '').toLowerCase();
  if (pm && !/cod|cash|delivery|livraison|collect|dom/.test(pm)) return { skipped: 'not_cod' };
  const f = genericFields(p);
  if (f.customer.length < 2 || !L.validPhone(f.phone) || !f.product) throw httpErr(400, 'invalid_order');
  if (!f.wilaya) f.wilaya = 16;
  if (f.ref && (await Q("SELECT 1 FROM docs WHERE col='orders' AND mid=$1 AND data->>'ref'=$2 LIMIT 1", [mid, f.ref])).length) return { skipped: 'duplicate' };
  await putDoc('orders', 'o' + crypto.randomBytes(8).toString('hex'), await buildOrder(f, mid, 'webhook', 'webhook'));
  return { ok: true };
}
async function signup(b, ip) {
  await throttle('signup:' + ip, 5, 3600e3);
  const login = String(b.login || '').trim().toLowerCase(), pw = String(b.password || ''), phone = L.normPhone(b.phone || '');
  const biz = String(b.business || '').trim().slice(0, 80), owner = String(b.name || '').trim().slice(0, 80);
  if (b.website) return { ok: true };
  if (biz.length < 2 || owner.length < 2 || !L.validPhone(phone) || !LOGIN_RE.test(login) || pw.length < 10) throw httpErr(400, 'invalid_signup');
  if ((await Q('SELECT 1 FROM users WHERE email=$1', [login])).length) throw httpErr(409, 'exists');
  const cfg = await cfgOf(), mid = 'm' + crypto.randomBytes(6).toString('hex'), code = 'R' + crypto.randomBytes(4).toString('hex').toUpperCase();
  let refBy = '';
  const rc = String(b.ref || '').trim().toUpperCase();
  if (/^R[0-9A-F]{8}$/.test(rc)) { const r = await Q("SELECT id FROM docs WHERE col='merchants' AND data->>'refCode'=$1 LIMIT 1", [rc]); if (r.length) refBy = r[0].id; }
  await putDoc('merchants', mid, { id: mid, businessName: biz, ownerName: owner, phone, email: login.includes('@') ? login : '', store: String(b.store || '').trim().slice(0, 120), fee: cfg.defaultFee, billingUnit: 'order', creditLimit: 0, lang: 'ar', status: 'active', scripts: { ar: '', en: '' }, upsell: '', freeOrders: cfg.trialOrders == null ? 20 : cfg.trialOrders, refCode: code, refBy, source: 'signup', createdAt: Date.now() });
  const id = uid();
  await Q('INSERT INTO users(id,email,name,role,mid,hash,disabled,created,must_change) VALUES($1,$2,$3,$4,$5,$6,FALSE,$7,FALSE)', [id, login, owner, 'merchant', mid, hashPw(pw), Date.now()]);
  const token = crypto.randomBytes(32).toString('base64url');
  await Q('INSERT INTO sessions(token,uid,exp) VALUES($1,$2,$3)', [sha(token), id, Date.now() + SESSION_MS]);
  return { me: { id, email: login, name: owner, role: 'merchant', merchantId: mid, mustChange: false }, cookie: setCookie(token, SESSION_MS / 1000) };
}
let statsCache = null;
async function publicStats() {
  if (statsCache && Date.now() - statsCache.t < 600e3) return statsCache.v;
  const r = (await Q("SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE data->>'conf'='confirmed')::int AS conf, COUNT(*) FILTER (WHERE data->>'dstat'='delivered')::int AS del FROM docs WHERE col='orders'"))[0];
  const ms = (await Q("SELECT COUNT(*)::int AS n FROM docs WHERE col='merchants' AND data->>'status'='active'"))[0].n, cfg = await cfgOf();
  const v = { orders: r.total, confirmed: r.conf, delivered: r.del, merchants: ms, confRate: r.total ? Math.round(r.conf / r.total * 100) : 0, testimonials: (cfg.testimonials || []).slice(0, 6), trialOrders: cfg.trialOrders == null ? 20 : cfg.trialOrders };
  statsCache = { t: Date.now(), v }; return v;
}
const BACKUP_COLS = ['merchants', 'orders', 'invoices', 'payments', 'disputes', 'products', 'config', 'secrets', 'sys'];
async function runBackup() {
  const day = L.dayKey(Date.now()), docs = [];
  for (const col of BACKUP_COLS) for (const r of await Q('SELECT id,mid,data FROM docs WHERE col=$1', [col])) docs.push([col, r.id, r.mid, r.data]);
  const users = await Q('SELECT id,email,name,role,mid,hash,disabled,created,must_change FROM users');
  const buf = require('zlib').gzipSync(Buffer.from(JSON.stringify({ v: 1, day, docs, users })));
  if (buf.length > 60e6) { console.error('backup too large', buf.length); return { skipped: 'too_large' }; }
  await Q('INSERT INTO backups(day,t,n,data) VALUES($1,$2,$3,$4) ON CONFLICT(day) DO UPDATE SET t=$2,n=$3,data=$4', [day, Date.now(), docs.length, buf]);
  await Q("DELETE FROM backups WHERE day NOT IN (SELECT day FROM backups ORDER BY day DESC LIMIT 7)");
  return { day, n: docs.length, bytes: buf.length };
}
async function restoreBackup(day) {
  const r = await Q('SELECT data FROM backups WHERE day=$1', [day]); if (!r.length) throw httpErr(404, 'no_backup');
  const snap = JSON.parse(require('zlib').gunzipSync(r[0].data).toString());
  for (const [col, id, , data] of snap.docs) await putDoc(col, id, data);
  for (const u of snap.users || []) await Q('INSERT INTO users(id,email,name,role,mid,hash,disabled,created,must_change) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(id) DO NOTHING', [u.id, u.email, u.name, u.role, u.mid, u.hash, u.disabled, u.created, u.must_change]);
  return { restored: snap.docs.length };
}
const FORM_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>اطلب الآن · Order</title>
<style>:root{--g:#1F9A5A;--ink:#10261B;--m:#4A6357}*{box-sizing:border-box}body{margin:0;background:#FAF8FE;font-family:Cairo,system-ui,sans-serif;color:var(--ink);padding:16px}main{background:#fff;border:1px solid #CDE8D8;border-radius:20px;padding:22px;max-width:480px;margin:0 auto}h1{font-size:1.25rem;margin:0 0 4px}p{color:var(--m);margin:0 0 14px}label{display:block;font-weight:700;font-size:.88rem;margin:10px 0 4px}input,select,textarea{width:100%;font:inherit;padding:11px 12px;border:1.5px solid #CDE8D8;border-radius:12px;background:#fff}button{width:100%;margin-top:16px;font:inherit;font-weight:800;padding:13px;border:0;border-radius:12px;background:var(--g);color:#fff;cursor:pointer}button:disabled{opacity:.6}.ok{color:var(--g);font-weight:800;text-align:center;padding:20px 0}.err{color:#B42318;font-weight:700;margin-top:10px}.hp{position:absolute;opacity:0;width:0;height:0;min-height:0;border:0;padding:0;margin:0;pointer-events:none}.lang{max-width:480px;margin:0 auto 8px;text-align:end}.lang button{width:auto;margin:0;padding:4px 12px;background:#fff;color:var(--g);border:1px solid var(--g)}</style></head>
<body><div class="lang"><button id="lg" type="button">EN</button></div><main><h1 id="h"></h1><p id="s"></p><form id="f" novalidate></form><div id="done" class="ok" style="display:none"></div></main>
<script>(function(){var W=__WILAYAS__,tk=location.pathname.split('/').pop(),L='ar',S='';try{L=localStorage.getItem('l')||'ar'}catch(e){}
var T={ar:{h:'اطلب الآن',s:'الدفع عند الاستلام. سنتصل بك لتأكيد طلبك.',n:'الاسم الكامل',p:'رقم الهاتف',w:'الولاية',c:'البلدية',a:'العنوان',pr:'المنتج',q:'الكمية',t:'المبلغ (دج)',dt:'التوصيل',home:'إلى المنزل',desk:'إلى المكتب',go:'إرسال الطلب',ok:'تم استلام طلبك. سنتصل بك قريبًا لتأكيده. شكرًا!',bad:'تأكد من الاسم ورقم الهاتف والولاية والمنتج.',sel:'اختر',lg:'FR'},
fr:{h:'Commander maintenant',s:'Paiement à la livraison. Nous vous appellerons pour confirmer votre commande.',n:'Nom complet',p:'Numéro de téléphone',w:'Wilaya',c:'Commune',a:'Adresse',pr:'Produit',q:'Quantité',t:'Montant (DA)',dt:'Livraison',home:'À domicile',desk:'Au bureau de retrait',go:'Envoyer la commande',ok:'Votre commande a bien été reçue. Nous vous appellerons bientôt pour la confirmer. Merci !',bad:'Vérifiez le nom, le téléphone, la wilaya et le produit.',sel:'Choisir',lg:'EN'},
en:{h:'Order now',s:'Cash on delivery. We will call you to confirm your order.',n:'Full name',p:'Phone number',w:'Wilaya',c:'Commune',a:'Address',pr:'Product',q:'Quantity',t:'Amount (DA)',dt:'Delivery',home:'To home',desk:'To pickup office',go:'Send order',ok:'Your order was received. We will call you shortly to confirm it. Thank you!',bad:'Please check name, phone, wilaya and product.',sel:'Select',lg:'AR'}};if(!T[L])L='ar';
function e(s){return String(s).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function draw(){var t=T[L],v={};[].forEach.call(document.querySelectorAll('#f [name]'),function(x){v[x.name]=x.value});document.documentElement.lang=L;document.documentElement.dir=L==='ar'?'rtl':'ltr';document.getElementById('lg').textContent=t.lg;document.getElementById('h').textContent=(S?S+' · ':'')+t.h;document.getElementById('s').textContent=t.s;
var o='<option value="">'+t.sel+'</option>'+W.map(function(w){return'<option value="'+w[0]+'">'+w[0]+' - '+e(L==='ar'?w[2]:w[1])+'</option>'}).join('');
document.getElementById('f').innerHTML='<label>'+t.n+'</label><input name="customer" autocomplete="name"><label>'+t.p+'</label><input name="phone" inputmode="tel" dir="ltr" autocomplete="tel"><label>'+t.w+'</label><select name="wilaya">'+o+'</select><label>'+t.c+'</label><input name="commune"><label>'+t.a+'</label><input name="address"><label>'+t.pr+'</label><input name="product"><label>'+t.q+'</label><input name="qty" type="number" min="1" value="1" dir="ltr"><label>'+t.t+'</label><input name="total" type="number" min="0" dir="ltr"><label>'+t.dt+'</label><select name="dtype"><option value="home">'+t.home+'</option><option value="stopdesk">'+t.desk+'</option></select><input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"><button type="submit">'+t.go+'</button><div class="err" id="er" role="alert"></div>';
[].forEach.call(document.querySelectorAll('#f label'),function(l,i){var c=l.nextElementSibling;if(c){c.id='fld'+i;l.htmlFor=c.id}});
[].forEach.call(document.querySelectorAll('#f [name]'),function(x){if(v[x.name]!=null)x.value=v[x.name]})}
document.getElementById('f').addEventListener('submit',function(ev){ev.preventDefault();var b={token:tk};[].forEach.call(ev.target.querySelectorAll('[name]'),function(x){b[x.name]=x.value});ev.target.querySelector('button').disabled=true;
fetch('/api/public/form',{method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'amc'},body:JSON.stringify(b)}).then(function(r){if(!r.ok)throw 0;ev.target.style.display='none';var d=document.getElementById('done');d.style.display='';d.textContent=T[L].ok},function(){ev.target.querySelector('button').disabled=false;document.getElementById('er').textContent=T[L].bad})});
document.getElementById('lg').onclick=function(){L=L==='ar'?'fr':L==='fr'?'en':'ar';try{localStorage.setItem('l',L)}catch(e){}draw()};
fetch('/api/public/form/'+tk).then(function(r){return r.json()}).then(function(j){S=j.store||''}).catch(function(){}).then(draw)})();</script></body></html>`.replace('__WILAYAS__', JSON.stringify(L.WILAYAS));

/* ---------- request handler ---------- */
const J = (status, body, headers) => ({ status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow' }, headers), body: JSON.stringify(body) });
const readJson = s => { try { return s ? JSON.parse(s) : {}; } catch (e) { throw httpErr(400, 'bad_json'); } };
/* req: {method, path, query:URLSearchParams, headers (lowercase keys), body:string, ip} */
async function handle(req) {
  try { await ready(); return await route(req); }
  catch (e) {
    if (e.status) return J(e.status, { error: e.message });
    if (req.path === '/api/health') { // readable diagnosis for the owner; never echoes the connection string
      const msg = String(e && e.message || e).replace(/postgres(ql)?:\/\/\S+/gi, '[hidden]').slice(0, 200);
      const hint = /does not start with postgresql/.test(msg) ? 'DATABASE_URL must be the whole Neon connection string starting with postgresql:// (not only the password). Copy it again from Neon > Connect with Show password on.'
        : /ENOTFOUND base/.test(msg) ? 'DATABASE_URL has no database address. It looks like only part of the Neon string was saved. Copy the whole string starting with postgresql://.'
        : /DATABASE_URL is not set/.test(msg) ? 'Add DATABASE_URL in Netlify > Site configuration > Environment variables, then redeploy.'
        : /password authentication|auth/i.test(msg) ? 'The database password in DATABASE_URL is wrong. Copy a fresh connection string from Neon.'
        : /ENOTFOUND|getaddrinfo|ECONNREFUSED|timeout/i.test(msg) ? 'The database address in DATABASE_URL cannot be reached. Copy the connection string again from Neon.'
        : /SSL|TLS/i.test(msg) ? 'SSL problem: use the Neon string ending in ?sslmode=require.' : 'Unknown database problem.';
      return J(500, { ok: false, error: msg, hint });
    }
    console.error(e); return J(500, { error: 'server' });
  }
}
async function route(req) {
  const p = req.path, m = req.method;
  let mm;
  if (m === 'POST' && (mm = p.match(/^\/webhooks\/shopify\/([\w-]+)$/))) return J(200, await handleShopify(mm[1], req.body, req.headers['x-shopify-hmac-sha256']));
  if (m === 'POST' && (mm = p.match(/^\/webhooks\/generic\/([\w.-]+)$/))) return J(200, await handleGeneric(mm[1], req.body));
  if (m === 'GET' && p.startsWith('/f/')) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" }, body: FORM_PAGE };
  if (m === 'GET' && p.startsWith('/c/')) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" }, body: CONFIRM_PAGE };
  if (!p.startsWith('/api/')) throw httpErr(404, 'not_found');
  if (m === 'GET' && (mm = p.match(/^\/api\/public\/order\/([\w.-]+)$/))) return J(200, (await publicOrder(mm[1])).view);
  if (p === '/api/health') { const n = (await Q('SELECT COUNT(*)::int AS n FROM users'))[0].n; return J(200, { ok: true, users: n }); }
  if (m !== 'GET' && req.headers['x-requested-with'] !== 'amc') throw httpErr(403, 'csrf');
  if (m === 'GET' && (mm = p.match(/^\/api\/public\/form\/([\w.-]+)$/))) { const mid = await verifyFor('f', mm[1]); const mer = mid && await getDoc('merchants', mid); if (!mer) throw httpErr(404, 'not_found'); return J(200, { store: mer.store || mer.businessName || '' }); }
  if (p === '/api/public/form' && m === 'POST') { await throttle('form:' + (req.ip || 'x'), 20, 15 * 60e3); const b = readJson(req.body); return J(200, await createFromForm(String(b.token || ''), b)); }
  if (p === '/api/public/signup' && m === 'POST') { const r = await signup(readJson(req.body), req.ip || 'x'); return r.me ? J(200, r.me, { 'Set-Cookie': r.cookie }) : J(200, r); }
  if (p === '/api/public/stats' && m === 'GET') return J(200, await publicStats());
  if (p === '/api/public/confirm' && m === 'POST') {
    const ip = 'pub:' + (req.ip || 'x'), recent = Number((await Q('SELECT COUNT(*)::int AS n FROM attempts WHERE ip=$1 AND t>$2', [ip, Date.now() - 15 * 60e3]))[0].n);
    if (recent >= 30) throw httpErr(429, 'too_many');
    await Q('INSERT INTO attempts(ip,t) VALUES($1,$2)', [ip, Date.now()]);
    const b = readJson(req.body); return J(200, await publicAct(String(b.token || ''), String(b.action || '')));
  }
  if (p === '/api/login' && m === 'POST') {
    const ip = req.ip || 'x', recent = Number((await Q('SELECT COUNT(*)::int AS n FROM attempts WHERE ip=$1 AND t>$2', [ip, Date.now() - 15 * 60e3]))[0].n);
    if (recent >= 10) throw httpErr(429, 'too_many');
    const b = readJson(req.body), u = (await Q('SELECT * FROM users WHERE email=$1', [String(b.email || '').trim().toLowerCase()]))[0];
    const portalOk = !b.portal || (b.portal === 'merchant') === (u && u.role === 'merchant');
    if (!u || u.disabled || !portalOk || !checkPw(String(b.password || ''), u.hash)) {
      await Q('INSERT INTO attempts(ip,t) VALUES($1,$2)', [ip, Date.now()]); await Q('DELETE FROM attempts WHERE t<$1', [Date.now() - 864e5]);
      throw httpErr(401, 'bad_credentials');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    await Q('INSERT INTO sessions(token,uid,exp) VALUES($1,$2,$3)', [sha(token), u.id, Date.now() + SESSION_MS]);
    await Q('DELETE FROM sessions WHERE exp<$1', [Date.now()]);
    return J(200, meOf(u), { 'Set-Cookie': setCookie(token, SESSION_MS / 1000) });
  }
  if (p === '/api/logout' && m === 'POST') {
    const t = cookies(req.headers.cookie).amc_sid; if (t) await Q('DELETE FROM sessions WHERE token=$1', [sha(t)]);
    return J(200, { ok: true }, { 'Set-Cookie': setCookie('', 0) });
  }
  const u = await userOf(req.headers); if (!u) throw httpErr(401, 'auth');
  if (p === '/api/me') return J(200, meOf(u));
  if (u.must_change && p !== '/api/password') throw httpErr(403, 'must_change');
  if (p === '/api/channels' && m === 'GET') { const mid = u.role === 'merchant' ? u.mid : String(req.query.get('mid') || ''); if (u.role === 'staff') throw httpErr(403, 'forbidden'); return J(200, await channelsFor(mid)); }
  if (p === '/api/backup' && m === 'GET') {
    if (u.role !== 'owner') throw httpErr(403, 'forbidden');
    if (req.query.get('list')) return J(200, (await Q('SELECT day,t,n,octet_length(data)::int AS bytes FROM backups ORDER BY day DESC')).map(r => ({ day: r.day, t: Number(r.t), n: r.n, bytes: r.bytes })));
    const col = String(req.query.get('col') || ''), after = String(req.query.get('after') || '');
    if (!BACKUP_COLS.includes(col) && col !== 'users') throw httpErr(400, 'bad_col');
    const rows = col === 'users' ? await Q('SELECT id,email,name,role,mid,disabled,created FROM users WHERE id>$1 ORDER BY id LIMIT 1000', [after]).then(r => r.map(x => ({ id: x.id, data: x })))
      : await Q('SELECT id,data FROM docs WHERE col=$1 AND id>$2 ORDER BY id LIMIT 1000', [col, after]);
    return J(200, { docs: rows.map(r => ({ id: r.id, data: r.data })), next: rows.length === 1000 ? rows[rows.length - 1].id : null });
  }
  if (p === '/api/backup/run' && m === 'POST') { if (u.role !== 'owner') throw httpErr(403, 'forbidden'); return J(200, await runBackup()); }
  if (p === '/api/backup/restore' && m === 'POST') { if (u.role !== 'owner') throw httpErr(403, 'forbidden'); return J(200, await restoreBackup(String(readJson(req.body).day || ''))); }
  if (p === '/api/password' && m === 'POST') {
    const b = readJson(req.body);
    if (!checkPw(String(b.current || ''), u.hash) || String(b.next || '').length < 10) throw httpErr(400, 'bad_password');
    await Q('UPDATE users SET hash=$1, must_change=FALSE WHERE id=$2', [hashPw(b.next), u.id]);
    await Q('DELETE FROM sessions WHERE uid=$1 AND token<>$2', [u.id, sha(cookies(req.headers.cookie).amc_sid)]); return J(200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/col\/(\w+)$/)) && m === 'GET') { // small collections / debugging
    const col = mm[1]; if (!COLS.concat(['secrets']).includes(col)) throw httpErr(404, 'no_col');
    return J(200, { rev: await scopeRev(u), docs: (await listFor(u, col)).slice(0, 2000) });
  }
  if (p === '/api/billing/statement' && m === 'POST') { // owner: preview or issue a merchant's statement from the database
    if (u.role !== 'owner') throw httpErr(403, 'forbidden');
    const b = readJson(req.body), mid = String(b.merchantId || '');
    if (!ID_RE.test(mid)) throw httpErr(400, 'bad_id');
    if (b.issue) { const r = await issueStatement(mid, u.id); return J(200, r ? Object.assign({ ok: true }, r) : { ok: true, none: true }); }
    const st = await statementFor(mid, Date.now());
    return J(200, st ? { count: st.count, total: st.total, invoices: st.invoices.length, sample: st.invoices[0].items.slice(0, 40) } : { none: true });
  }
  if (p === '/api/orders/search' && m === 'GET') { // history search + paging, any age
    const qs = req.query, own = u.role === 'merchant', params = [], w = ["col='orders'"];
    const add = (v) => { params.push(v); return '$' + params.length; };
    if (own) w.push('mid=' + add(u.mid)); else if (qs.get('mid')) w.push('mid=' + add(String(qs.get('mid'))));
    const q = String(qs.get('q') || '').trim().slice(0, 60);
    if (q) {
      const ph = L.normPhone(q);
      if (ph && /^0\d{8,9}$/.test(ph)) w.push("data->>'phone'=" + add(ph));
      else { const a = add(q), b = add(q.toLowerCase() + '%'); w.push("(data->>'ref'=" + a + " OR data->>'tracking'=" + a + " OR lower(data->>'customer') LIKE " + b + ')'); }
    }
    for (const [k, f] of [['conf', 'conf'], ['dstat', 'dstat']]) if (qs.get(k)) w.push("data->>'" + f + "'=" + add(String(qs.get(k))));
    const from = +qs.get('from') || 0, to = +qs.get('to') || 0;
    if (from) w.push("(data->>'createdAt')::bigint>=" + add(from)); if (to) w.push("(data->>'createdAt')::bigint<" + add(to));
    const off = Math.max(0, parseInt(qs.get('offset') || '0', 10) || 0), lim = Math.min(200, Math.max(1, parseInt(qs.get('limit') || '50', 10) || 50));
    const rows = await Q('SELECT id,data FROM docs WHERE ' + w.join(' AND ') + " ORDER BY (data->>'createdAt')::bigint DESC LIMIT " + (lim + 1) + ' OFFSET ' + off, params);
    const more = rows.length > lim; if (more) rows.pop();
    return J(200, { orders: rows.map(r => ({ id: r.id, data: r.data })), more, next: off + rows.length });
  }
  if (p === '/api/stats' && m === 'GET') { // aggregates computed in the database: any range, any volume
    const own = u.role === 'merchant', mid = own ? u.mid : (req.query.get('mid') || ''), days = Math.min(400, Math.max(1, parseInt(req.query.get('days') || '30', 10) || 30));
    const key = 'stats|' + mid + '|' + days, hit = STATS_CACHE[key]; if (hit && Date.now() - hit.t < 20000) return J(200, hit.v);
    const cut = L.dayStart(Date.now()) - (days - 1) * 864e5, params = [cut], mw = mid ? ' AND mid=$2' : ''; if (mid) params.push(mid);
    const base = "FROM docs WHERE col='orders' AND (data->>'createdAt')::bigint>=$1" + mw;
    const [byDay, conf, dst, wil, tot] = await Promise.all([
      Q("SELECT to_char(to_timestamp(((data->>'createdAt')::bigint+3600000)/1000.0) AT TIME ZONE 'UTC','YYYY-MM-DD') AS d, COUNT(*)::int AS n, COUNT(*) FILTER (WHERE data->>'conf'='confirmed')::int AS c, COUNT(*) FILTER (WHERE data->>'dstat'='delivered')::int AS dl " + base + ' GROUP BY 1 ORDER BY 1', params),
      Q("SELECT data->>'conf' AS k, COUNT(*)::int AS n " + base + ' GROUP BY 1', params),
      Q("SELECT data->>'dstat' AS k, COUNT(*)::int AS n " + base + ' GROUP BY 1', params),
      Q("SELECT data->>'wilaya' AS k, COUNT(*)::int AS n " + base + ' GROUP BY 1 ORDER BY 2 DESC LIMIT 10', params),
      Q("SELECT COUNT(*)::int AS n, COALESCE(SUM((data->>'total')::numeric) FILTER (WHERE data->>'dstat'='delivered'),0)::float AS cod " + base, params)
    ]);
    const v = { days, total: tot[0].n, codDelivered: tot[0].cod, perDay: byDay, conf: Object.fromEntries(conf.map(r => [r.k, r.n])), dstat: Object.fromEntries(dst.map(r => [r.k, r.n])), wilayas: wil };
    STATS_CACHE[key] = { t: Date.now(), v }; return J(200, v);
  }
  if (p === '/api/all' && m === 'GET') {
    const cols = (req.query.get('cols') || '').split(',').filter(c => COLS.concat(['secrets']).includes(c));
    return J(200, await syncPage(u, cols, Math.max(0, parseInt(req.query.get('since') || '0', 10) || 0), Math.max(0, parseInt(req.query.get('cursor') || '0', 10) || 0), PAGE()));
  }
  if ((mm = p.match(/^\/api\/doc\/(\w+)\/([\w-]+)$/))) {
    const [, col, id] = mm;
    if (m === 'GET') {
      if (col === 'orders' || col === 'invoices' || col === 'payments' || col === 'disputes') {
        const r = await Q('SELECT data,mid FROM docs WHERE col=$1 AND id=$2', [col, id]);
        return J(200, { data: r[0] && (u.role !== 'merchant' || r[0].mid === u.mid) ? r[0].data : null });
      }
      const d = (await listFor(u, col)).find(x => x.id === id); return J(200, { data: d ? d.data : null });
    }
    const op = m === 'PUT' ? 'set' : m === 'PATCH' ? 'update' : m === 'DELETE' ? 'delete' : null; if (!op) throw httpErr(405, 'method');
    if ((req.body || '').length > 80000) throw httpErr(413, 'too_large');
    await write(u, op, col, id, op === 'delete' ? null : readJson(req.body)); return J(200, { ok: true });
  }
  if (p === '/api/merchant/sheet' && m === 'POST') { // merchant self-service: link/update their OWN Google Sheet only, never any other merchant field
    if (u.role !== 'merchant') throw httpErr(403, 'forbidden');
    const b = readJson(req.body), sheet = String(b.sheetUrl || '').trim().slice(0, 500), existing = !!b.sheetImportExisting;
    const cur = (await getDoc('merchants', u.mid)) || {};
    const upd = { sheetUrl: sheet, sheetImportExisting: existing };
    if (sheet !== (cur.sheetUrl || '')) upd.sheetRows = { __delete__: true };
    await patchDoc('merchants', u.mid, upd);
    return J(200, { ok: true });
  }
  if ((mm = p.match(/^\/api\/sync\/sheet\/([\w-]+)$/)) && m === 'POST') {
    if (u.role === 'merchant' && u.mid !== mm[1]) throw httpErr(403, 'forbidden');
    return J(200, await syncSheet(mm[1]));
  }
  if ((mm = p.match(/^\/api\/link\/([\w-]+)$/)) && m === 'POST') { // staff/owner: customer confirmation link for one order
    if (u.role === 'merchant') throw httpErr(403, 'forbidden');
    const o = await getDoc('orders', mm[1]); if (!o) throw httpErr(404, 'not_found');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/[^\w.:-]/g, '');
    return J(200, { url: (host ? 'https://' + host : '') + '/c/' + await signLink(mm[1]) });
  }
  if (p === '/api/carrier/test' && m === 'POST') { // owner: try one tracking number against a merchant's saved carrier keys
    if (u.role !== 'owner') throw httpErr(403, 'forbidden');
    const b = readJson(req.body), cfg = (((await getDoc('secrets', String(b.merchantId || ''))) || {}).carriers || {})[b.carrier];
    if (!cfg) throw httpErr(400, 'no_keys');
    const lk = await carrierLookup(carrierKind(b.carrier, cfg), cfg, String(b.tracking || ''));
    return J(200, { http: lk && lk.http, status: lk && lk.status, mapped: L.carrierStatus(lk && lk.status), fields: lk && lk.record ? Object.keys(lk.record) : [] });
  }
  if (p === '/api/sync/carriers' && m === 'POST') { if (u.role === 'merchant') throw httpErr(403, 'forbidden'); return J(200, { changed: await pollCarriers(20000) }); }
  if (p === '/api/users') {
    if (u.role !== 'owner') throw httpErr(403, 'owner_only');
    if (m === 'GET') return J(200, await Q('SELECT id,email,name,role,mid,disabled FROM users ORDER BY created'));
    if (m === 'POST') {
      const b = readJson(req.body), email = String(b.email || '').trim().toLowerCase();
      if (!LOGIN_RE.test(email) || String(b.password || '').length < 10 || !['staff', 'merchant'].includes(b.role)) throw httpErr(400, 'invalid');
      if (b.role === 'merchant' && !(await getDoc('merchants', b.merchantId))) throw httpErr(400, 'bad_merchant');
      const ins = await Q('INSERT INTO users(id,email,name,role,mid,hash,created,must_change) VALUES($1,$2,$3,$4,$5,$6,$7,TRUE) ON CONFLICT DO NOTHING RETURNING id', [uid(), email, String(b.name || '').slice(0, 80), b.role, b.role === 'merchant' ? b.merchantId : null, hashPw(b.password), Date.now()]);
      if (!ins.length) throw httpErr(409, 'email_taken');
      await putDoc('config', '_users', { t: Date.now() });
      return J(200, { ok: true });
    }
  }
  if ((mm = p.match(/^\/api\/users\/([\w-]+)$/)) && m === 'PATCH') {
    if (u.role !== 'owner') throw httpErr(403, 'owner_only');
    const b = readJson(req.body), t = (await Q('SELECT * FROM users WHERE id=$1', [mm[1]]))[0]; if (!t) throw httpErr(404, 'missing');
    if (t.role === 'owner' && b.disabled) throw httpErr(400, 'cannot_disable_owner');
    if (b.password) { if (String(b.password).length < 10) throw httpErr(400, 'invalid'); await Q('UPDATE users SET hash=$1, must_change=TRUE WHERE id=$2', [hashPw(b.password), t.id]); await Q('DELETE FROM sessions WHERE uid=$1', [t.id]); }
    if (typeof b.disabled === 'boolean') {
      await putDoc('config', '_users', { t: Date.now() }); await Q('UPDATE users SET disabled=$1 WHERE id=$2', [b.disabled, t.id]); if (b.disabled) await Q('DELETE FROM sessions WHERE uid=$1', [t.id]); }
    return J(200, { ok: true });
  }
  throw httpErr(404, 'not_found');
}

module.exports = {
  runBackup, handle, setDb, ready, fetcher, syncSheet, runSheets, pollCarriers, handleShopify, putDoc, getDoc, Q };
