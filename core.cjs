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
  const url = process.env.DATABASE_URL || process.env.NETLIFY_DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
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
const COLS = ['merchants', 'orders', 'invoices', 'payments', 'disputes', 'staff', 'config'];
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
const WINDOW_DAYS = () => +process.env.WINDOW_DAYS || 30;
const PAGE = () => +process.env.PAGE_SIZE || 1500;
/* Working set loaded on a first sync: everything except old, finished orders. Orders still open, in delivery, or delivered but not invoiced are always included. */
const WINDOW_SQL = "(col<>'orders' OR (data->>'createdAt')::bigint > $CUT OR COALESCE(data->>'invoiceId','')='' AND (data->>'dstat' IN ('shipped','delivered') OR data->>'conf' IN ('new','calling','noanswer','postponed')))";
async function syncPage(u, cols, since, cursor, limit) {
  const cur = await scopeRev(u), own = u.role === 'merchant';
  const out = { rev: cur, cols: {}, del: {} };
  if (u.role !== 'merchant' && cols.includes('staff')) out.staff = (await listFor(u, 'staff')).map(d => ({ id: d.id, data: d.data }));
  const dataCols = cols.filter(c => c !== 'staff' && (u.role === 'owner' || c !== 'secrets'));
  if (since && !cursor && since >= cur) return Object.assign(out, { same: true });
  const params = [dataCols, cursor || Math.max(0, since - 50), limit + 1]; let where = 'col = ANY($1::text[]) AND rev > $2';
  if (own) { params.push(u.mid); where += " AND (mid=$4 OR col='config')"; }
  if (!since) { params.push(Date.now() - WINDOW_DAYS() * 864e5); where += ' AND ' + WINDOW_SQL.replace('$CUT', '$' + params.length); }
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
async function buildOrder(f, mid, source, by, poolList) {
  const now = Date.now(), cfg = await cfgOf();
  const o = L.newOrder(f, mid, now, cfg, by, source);
  o.flags = L.computeFlags(o, poolList || await recentOrders(), now);
  return o;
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
async function write(u, op, col, id, body) {
  if (!COLS.concat(['secrets']).includes(col) || col === 'staff' || !ID_RE.test(id)) throw httpErr(400, 'bad_path');
  const cur = await getDoc(col, id);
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
  const seen = new Set((await Q("SELECT data->>'ref' AS ref FROM docs WHERE col='orders' AND mid=$1", [mid])).map(x => x.ref).filter(Boolean));
  const pool = await recentOrders(); let added = 0, bad = 0;
  for (let i = start; i < data.length; i++) {
    const x = L.rowToFields(data[i], map);
    if (x.err.length) { bad++; continue; }
    if (!x.f.ref) x.f.ref = 'gs-' + sha(data[i].join('|')).slice(0, 10);
    if (seen.has(x.f.ref)) continue; seen.add(x.f.ref);
    const o = await buildOrder(x.f, mid, 'sheet', 'sheets', pool); pool.push(o);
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
<style>:root{--g:#0F7A3D;--ink:#10231A;--m:#4B6355}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#F4F7F5;font-family:Cairo,system-ui,sans-serif;color:var(--ink);padding:16px}main{background:#fff;border:1px solid #D5E5DA;border-radius:20px;padding:24px;max-width:420px;width:100%;text-align:center}h1{font-size:1.25rem;margin:0 0 4px}p{color:var(--m);margin:6px 0}.box{background:#EAF5EE;border-radius:14px;padding:12px;margin:14px 0}.box b{display:block;font-size:1.05rem;color:var(--ink)}button{display:block;width:100%;min-height:48px;margin-top:10px;border-radius:999px;border:2px solid var(--g);background:#fff;color:var(--g);font:700 1rem inherit;font-family:inherit;cursor:pointer}button.p{background:var(--g);color:#fff}button:disabled{opacity:.5}.lang{position:fixed;top:12px;inset-inline-end:12px}.lang button{width:auto;min-height:36px;padding:0 14px;margin:0}.ok{color:var(--g);font-weight:700;font-size:1.1rem}</style></head>
<body><div class="lang"><button id="lg" type="button">EN</button></div><main><h1 id="h"></h1><p id="s"></p><div class="box" id="box"></div><div id="act"></div><p id="msg" class="ok"></p></main>
<script>(function(){var T={ar:{h:'تأكيد طلبك',s:'هل تؤكد هذا الطلب؟',c:'نعم، أؤكد الطلب',x:'إلغاء الطلب',p:'اتصلوا بي',okc:'تم تأكيد طلبك. شكرًا لك!',okx:'تم إلغاء الطلب.',okp:'سنتصل بك قريبًا خلال أوقات العمل.',done:'تمت معالجة هذا الطلب مسبقًا.',nf:'الرابط غير صالح.',tot:'المبلغ عند الاستلام',da:'دج',lg:'EN'},en:{h:'Confirm your order',s:'Do you confirm this order?',c:'Yes, confirm my order',x:'Cancel the order',p:'Call me',okc:'Your order is confirmed. Thank you!',okx:'The order was cancelled.',okp:'We will call you soon during working hours.',done:'This order was already handled.',nf:'This link is not valid.',tot:'Cash to pay on delivery',da:'DA',lg:'AR'}};var L=localStorage.getItem('l')||'ar',tk=location.pathname.split('/').pop(),V=null;function $(i){return document.getElementById(i)}function esc(x){return String(x).replace(/[&<>"]/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function api(m,u,b){return fetch(u,{method:m,headers:{'Content-Type':'application/json','X-Requested-With':'amc'},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok)throw j;return j})})}
function draw(){var t=T[L];document.documentElement.lang=L;document.documentElement.dir=L==='ar'?'rtl':'ltr';$('lg').textContent=t.lg;$('h').textContent=t.h;$('s').textContent='';$('act').innerHTML='';$('msg').textContent='';if(!V){$('box').style.display='none';$('msg').textContent=t.nf;return}
$('box').style.display='';$('box').innerHTML=(V.store?'<p>'+esc(V.store)+'</p>':'')+'<b>'+esc(V.product)+(V.qty>1?' ×'+V.qty:'')+'</b><p>'+t.tot+': <b style="display:inline">'+V.total+' '+t.da+'</b></p>';
if(V.state==='open'&&!V.callback){$('s').textContent=t.s;$('act').innerHTML='<button class="p" data-a="confirm">'+t.c+'</button><button data-a="call">'+t.p+'</button><button data-a="cancel">'+t.x+'</button>'}
else $('msg').textContent=V.callback?t.okp:V.state==='confirmed'?t.okc:V.state==='canceled'?t.okx:t.done}
document.addEventListener('click',function(e){var a=e.target.getAttribute&&e.target.getAttribute('data-a');if(!a)return;[].forEach.call(document.querySelectorAll('button'),function(b){b.disabled=true});api('POST','/api/public/confirm',{token:tk,action:a}).then(function(v){V=v;draw()},function(){V=null;draw()})});
$('lg').onclick=function(){L=L==='ar'?'en':'ar';try{localStorage.setItem('l',L)}catch(e){}draw()};
api('GET','/api/public/order/'+tk).then(function(v){V=v;draw()},function(){V=null;draw()})})();</script></body></html>`;

/* ---------- request handler ---------- */
const J = (status, body, headers) => ({ status, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, headers), body: JSON.stringify(body) });
const readJson = s => { try { return s ? JSON.parse(s) : {}; } catch (e) { throw httpErr(400, 'bad_json'); } };
/* req: {method, path, query:URLSearchParams, headers (lowercase keys), body:string, ip} */
async function handle(req) {
  try { await ready(); return await route(req); }
  catch (e) {
    if (e.status) return J(e.status, { error: e.message });
    if (req.path === '/api/health') { // readable diagnosis for the owner; never echoes the connection string
      const msg = String(e && e.message || e).replace(/postgres(ql)?:\/\/\S+/gi, '[hidden]').slice(0, 200);
      const hint = /DATABASE_URL is not set/.test(msg) ? 'Add DATABASE_URL in Netlify > Site configuration > Environment variables, then redeploy.'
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
  if (m === 'GET' && p.startsWith('/c/')) return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" }, body: CONFIRM_PAGE };
  if (!p.startsWith('/api/')) throw httpErr(404, 'not_found');
  if (m === 'GET' && (mm = p.match(/^\/api\/public\/order\/([\w.-]+)$/))) return J(200, (await publicOrder(mm[1])).view);
  if (p === '/api/health') { const n = (await Q('SELECT COUNT(*)::int AS n FROM users'))[0].n; return J(200, { ok: true, users: n }); }
  if (m !== 'GET' && req.headers['x-requested-with'] !== 'amc') throw httpErr(403, 'csrf');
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
    if (!u || u.disabled || !checkPw(String(b.password || ''), u.hash)) {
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
  if (p === '/api/all' && m === 'GET') {
    const cols = (req.query.get('cols') || '').split(',').filter(c => COLS.concat(['secrets']).includes(c));
    return J(200, await syncPage(u, cols, Math.max(0, parseInt(req.query.get('since') || '0', 10) || 0), Math.max(0, parseInt(req.query.get('cursor') || '0', 10) || 0), PAGE()));
  }
  if ((mm = p.match(/^\/api\/doc\/(\w+)\/([\w-]+)$/))) {
    const [, col, id] = mm;
    if (m === 'GET') { const d = (await listFor(u, col)).find(x => x.id === id); return J(200, { data: d ? d.data : null }); }
    const op = m === 'PUT' ? 'set' : m === 'PATCH' ? 'update' : m === 'DELETE' ? 'delete' : null; if (!op) throw httpErr(405, 'method');
    if ((req.body || '').length > 80000) throw httpErr(413, 'too_large');
    await write(u, op, col, id, op === 'delete' ? null : readJson(req.body)); return J(200, { ok: true });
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

module.exports = { handle, setDb, ready, fetcher, syncSheet, runSheets, pollCarriers, handleShopify, putDoc, getDoc, Q };
