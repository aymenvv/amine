/* Pure business logic for AL Amine Console. No DOM access, testable in Node. */
(function (root) {
'use strict';
var DAY = 864e5, TZ = 60; /* Algiers is UTC+1 all year */

var CONF = ['new','calling','confirmed','noanswer','postponed','canceled','wrong','duplicate','unreachable'];
var OPEN_CONF = ['new','calling','noanswer','postponed'];
var DSTAT = ['none','ready','shipped','delivered','returned'];
var CANCEL_REASONS = ['refused','changed','fake','price','unavailable','other'];
var CARRIERS = ['zr','yalidine','other'];
var DEFAULT_CFG = {
  open: '08:00', close: '17:00', days: [6,0,1,2,3,4],
  returnDays: 7, disputeDays: 5, dueDays: 10, suspendDays: 15,
  gap1: 30, gap2: 180, maxAttempts: 3, defaultFee: 100, retentionMonths: 12,
  wa: '213796810558', payInfo: '', blacklist: [], capacity: 100, slaMin: 120, trialOrders: 20, referralBonus: 20
};

/* code, English/Latin name, Arabic name. Codes 59-69 are the 11 wilayas announced in Nov 2025 (numbering as reported). */
var WILAYAS = [
[1,'Adrar','أدرار'],[2,'Chlef','الشلف'],[3,'Laghouat','الأغواط'],[4,'Oum El Bouaghi','أم البواقي'],[5,'Batna','باتنة'],
[6,'Béjaïa','بجاية'],[7,'Biskra','بسكرة'],[8,'Béchar','بشار'],[9,'Blida','البليدة'],[10,'Bouira','البويرة'],
[11,'Tamanrasset','تمنراست'],[12,'Tébessa','تبسة'],[13,'Tlemcen','تلمسان'],[14,'Tiaret','تيارت'],[15,'Tizi Ouzou','تيزي وزو'],
[16,'Algiers','الجزائر'],[17,'Djelfa','الجلفة'],[18,'Jijel','جيجل'],[19,'Sétif','سطيف'],[20,'Saïda','سعيدة'],
[21,'Skikda','سكيكدة'],[22,'Sidi Bel Abbès','سيدي بلعباس'],[23,'Annaba','عنابة'],[24,'Guelma','قالمة'],[25,'Constantine','قسنطينة'],
[26,'Médéa','المدية'],[27,'Mostaganem','مستغانم'],[28,"M'Sila",'المسيلة'],[29,'Mascara','معسكر'],[30,'Ouargla','ورقلة'],
[31,'Oran','وهران'],[32,'El Bayadh','البيض'],[33,'Illizi','إليزي'],[34,'Bordj Bou Arréridj','برج بوعريريج'],[35,'Boumerdès','بومرداس'],
[36,'El Tarf','الطارف'],[37,'Tindouf','تندوف'],[38,'Tissemsilt','تيسمسيلت'],[39,'El Oued','الوادي'],[40,'Khenchela','خنشلة'],
[41,'Souk Ahras','سوق أهراس'],[42,'Tipaza','تيبازة'],[43,'Mila','ميلة'],[44,'Aïn Defla','عين الدفلى'],[45,'Naâma','النعامة'],
[46,'Aïn Témouchent','عين تموشنت'],[47,'Ghardaïa','غرداية'],[48,'Relizane','غليزان'],[49,'Timimoun','تيميمون'],[50,'Bordj Badji Mokhtar','برج باجي مختار'],
[51,'Ouled Djellal','أولاد جلال'],[52,'Béni Abbès','بني عباس'],[53,'In Salah','عين صالح'],[54,'In Guezzam','عين قزام'],[55,'Touggourt','تقرت'],
[56,'Djanet','جانت'],[57,"El M'Ghair",'المغير'],[58,'El Meniaa','المنيعة'],
[59,'Aflou','أفلو'],[60,'El Abiodh Sidi Cheikh','الأبيض سيدي الشيخ'],[61,'El Aricha','العريشة'],[62,'El Kantara','القنطرة'],
[63,'Barika','بريكة'],[64,'Bou Saâda','بوسعادة'],[65,'Bir El Ater','بئر العاتر'],[66,'Ksar El Boukhari','قصر البخاري'],
[67,'Ksar Chellala','قصر الشلالة'],[68,'Aïn Oussara','عين وسارة'],[69,'Messaad','مسعد']
];
var WBYCODE = {};
WILAYAS.forEach(function (w) { WBYCODE[w[0]] = w; });

/* ---------- text helpers ---------- */
function latin(s) {
  return String(s == null ? '' : s)
    .replace(/[٠-٩]/g, function (d) { return d.charCodeAt(0) - 1632; })
    .replace(/[۰-۹]/g, function (d) { return d.charCodeAt(0) - 1776; });
}
function fold(s) {
  s = String(s == null ? '' : s);
  try { s = s.normalize('NFD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
  s = s.toLowerCase().replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي');
  return s.replace(/[^a-z0-9؀-ۿ]+/g, ' ').trim();
}
var WIDX = null;
function widx() {
  if (WIDX) return WIDX;
  WIDX = {};
  WILAYAS.forEach(function (w) { WIDX[fold(w[1])] = w[0]; WIDX[fold(w[2])] = w[0]; });
  var al = { algiers: 16, alger: 16, msila: 28, bba: 34, 'sidi bel abbes': 22 };
  Object.keys(al).forEach(function (k) { WIDX[fold(k)] = al[k]; });
  return WIDX;
}
function wilayaFrom(v) {
  var s = latin(v).trim();
  if (!s) return null;
  if (/^\d{1,2}$/.test(s)) { var c = +s; return WBYCODE[c] ? c : null; }
  var f = fold(s).replace(/^(wilaya de |wilaya d |wilaya |ولايه )/, '');
  var ix = widx();
  if (ix[f]) return ix[f];
  var pad = ' ' + f + ' ', best = null, bl = 0;
  Object.keys(ix).forEach(function (n) {
    if (n.length >= 4 && pad.indexOf(' ' + n + ' ') >= 0 && n.length > bl) { best = ix[n]; bl = n.length; }
  });
  return best;
}
function normPhone(s) {
  s = latin(s).replace(/[\s.\-()‎‏]/g, '').replace(/^(\+|00)213/, '0');
  if (/^[567]\d{8}$/.test(s)) s = '0' + s;
  return s;
}
function validPhone(p) { return /^0[567]\d{8}$/.test(p); }
function fmtPhone(p) { return /^\d{10}$/.test(p) ? p.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})$/, '$1 $2 $3 $4') : p; }
function maskPhone(p) { return /^\d{10}$/.test(p) ? p.slice(0, 4) + ' ** ** ' + p.slice(8) : '****'; }

/* ---------- time ---------- */
function lt(ts) { return new Date(ts + TZ * 60000); }
function mins(s) { var p = String(s).split(':'); return (+p[0]) * 60 + (+p[1] || 0); }
function dayStart(ts) { var d = lt(ts); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - TZ * 60000; }
function dayKey(ts) {
  var d = lt(ts);
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
function isOpen(ts, c) {
  var d = lt(ts), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return c.days.indexOf(d.getUTCDay()) >= 0 && m >= mins(c.open) && m < mins(c.close);
}
function nextOpen(ts, c) {
  if (isOpen(ts, c)) return ts;
  var ds = dayStart(ts), d = lt(ts), wd = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  if (c.days.indexOf(wd) >= 0 && m < mins(c.open)) return ds + mins(c.open) * 60000;
  for (var i = 1; i <= 8; i++) {
    if (c.days.indexOf((wd + i) % 7) >= 0) return ds + i * DAY + mins(c.open) * 60000;
  }
  return ts;
}
function retryAt(now, attemptsMade, c) {
  var g = attemptsMade <= 1 ? c.gap1 : c.gap2;
  return nextOpen(now + g * 60000, c);
}
/* 'YYYY-MM-DDTHH:mm' typed as Algiers local time to epoch ms, and back */
function fromLocalInput(v) {
  var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(v || ''));
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - TZ * 60000;
}
function toLocalInput(ts) {
  var d = lt(ts), p = function (n) { return ('0' + n).slice(-2); };
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + 'T' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

/* ---------- CSV ---------- */
function parseCSV(text) {
  text = String(text || '').replace(/^﻿/, '');
  var first = text.split(/\r?\n/)[0] || '';
  var delim = [',', ';', '\t'].map(function (d) { return [d, first.split(d).length]; })
    .sort(function (a, b) { return b[1] - a[1]; })[0][0];
  var rows = [], row = [], cur = '', q = false, i, ch;
  for (i = 0; i < text.length; i++) {
    ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = ''; rows.push(row); row = [];
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(function (r) { return r.some(function (c) { return String(c).trim() !== ''; }); });
}
function toCSV(rows) {
  return '﻿' + rows.map(function (r) {
    return r.map(function (c) {
      if (c == null) c = '';
      if (typeof c === 'string' && /^[=+\-@\t\r]/.test(c)) c = "'" + c;
      c = String(c);
      return /[",;\n\r]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c;
    }).join(',');
  }).join('\r\n');
}
var SYN = {
  product: ['=product','produit','article','item','المنتج','منتج','السلعه','=designation'],
  name: ['customer name','full name','client name','=name','=nom','=client','=customer','الاسم','اسم','العميل','الزبون','nom et prenom','nom client'],
  phone: ['phone','telephone','=tel','mobile','portable','الهاتف','رقم الهاتف','جوال','=gsm','=هاتف'],
  wilaya: ['wilaya','ولاي','province','=state','=willaya'],
  commune: ['commune','بلدي','=city','=ville'],
  address: ['address','adresse','عنوان'],
  qty: ['=qty','quantity','quantite','=qte','الكمي','كمي'],
  total: ['=total','=price','prix','montant','=amount','=cod','السعر','المبلغ','الثمن','=prix total'],
  ref: ['reference','=ref','order id','order number','n commande','numero commande','رقم الطلب','=id','=numero'],
  delivery: ['delivery','livraison','التوصيل','=type'],
  notes: ['notes','note','remarque','comment','ملاحظ']
};
var FIELD_ORDER = ['product','qty','total','phone','wilaya','commune','address','ref','delivery','notes','name'];
function guessMap(headers) {
  var map = {}, used = {}, pass, f, i, k;
  FIELD_ORDER.forEach(function (fld) { map[fld] = -1; });
  var folded = headers.map(fold);
  for (pass = 0; pass < 2; pass++) {
    FIELD_ORDER.forEach(function (fld) {
      if (map[fld] >= 0) return;
      for (i = 0; i < folded.length; i++) {
        if (used[i]) continue;
        f = folded[i];
        for (k = 0; k < SYN[fld].length; k++) {
          var s = SYN[fld][k], exact = s.charAt(0) === '=';
          if (exact) s = s.slice(1);
          s = fold(s);
          if (pass === 0 ? f === s : (!exact && f.indexOf(s) >= 0)) { map[fld] = i; used[i] = 1; return; }
        }
      }
    });
  }
  return map;
}
function rowToFields(r, map) {
  function g(f) { return map[f] >= 0 ? String(r[map[f]] == null ? '' : r[map[f]]).trim() : ''; }
  var err = [];
  var name = g('name'); if (name.length < 2) err.push('name');
  var phone = normPhone(g('phone')); if (!validPhone(phone)) err.push('phone');
  var w = wilayaFrom(g('wilaya')); if (!w) err.push('wilaya');
  var product = g('product'); if (!product) err.push('product');
  var qraw = latin(g('qty')), qty = 1;
  if (qraw !== '') { qty = parseInt(qraw, 10); if (!(qty >= 1)) err.push('qty'); }
  var traw = latin(g('total')).replace(/[^\d.,]/g, '').replace(',', '.'), total = parseFloat(traw);
  if (isNaN(total) || total < 0) err.push('total');
  var dt = /stop|desk|bureau|مكتب/i.test(g('delivery')) ? 'stopdesk' : 'home';
  return {
    err: err,
    f: { customer: name, phone: phone, wilaya: w, commune: g('commune'), address: g('address'), product: product,
      qty: qty >= 1 ? qty : 1, total: isNaN(total) ? 0 : Math.round(total), dtype: dt, notes: g('notes'), ref: g('ref') }
  };
}
/* carrier export status words to internal delivery status */
function carrierStatus(word) {
  var f = fold(word);
  if (!f) return null;
  if (/(retour|return|rtn|مرتجع|راجع|annul)/.test(f)) return 'returned';
  if (/(livre|deliver|تم التسليم|مسلم|مستلم)/.test(f) && !/(en cours|out for|قيد)/.test(f)) return 'delivered';
  if (/(expedi|shipped|en cours|en livraison|out for|transit|قيد|في الطريق|تم الشحن)/.test(f)) return 'shipped';
  return null;
}

/* ---------- orders ---------- */
function newOrder(f, merchantId, now, cfg, by, source) {
  return {
    merchantId: merchantId, ref: f.ref || '', source: source || 'manual',
    customer: f.customer, phone: f.phone, wilaya: f.wilaya, commune: f.commune || '', address: f.address || '',
    product: f.product, qty: f.qty || 1, total: f.total || 0, dtype: f.dtype || 'home', notes: f.notes || '',
    conf: 'new', attempts: 0, nextCall: null, assignedTo: null,
    dstat: 'none', carrier: '', tracking: '', verified: false, dsource: '', deliveredAt: null, returnedAt: null,
    invoiceId: null, creditedIn: null, overnight: !isOpen(now, cfg), flags: [],
    createdAt: now, updatedAt: now,
    events: [{ t: now, by: by || 'system', type: 'created' }], calls: []
  };
}
var BLOCK = {};
function setBlocklist(list) { BLOCK = {}; (list || []).forEach(function (p) { var n = normPhone(String(p)); if (n) BLOCK[n] = 1; }); }
function computeFlags(o, all, now) {
  var flags = [];
  if (BLOCK[normPhone(String(o.phone || ''))]) flags.push('blocked');
  if (!validPhone(o.phone)) flags.push('badphone');
  var p = fold(o.product), dup = false, rets = 0, cans = 0;
  all.forEach(function (x) {
    if (x.id === o.id || x.phone !== o.phone) return;
    if (fold(x.product) === p && Math.abs((o.createdAt || now) - x.createdAt) < DAY) dup = true;
    if (x.dstat === 'returned') rets++;
    if (x.conf === 'canceled') cans++;
  });
  if (dup) flags.push('dup24');
  if (rets >= 2) flags.push('returner');
  if (cans >= 2) flags.push('cancelhist');
  if (o.dtype !== 'stopdesk' && String(o.address || '').trim().length < 10) flags.push('shortaddr');
  if ((o.qty | 0) >= 5) flags.push('bulk');
  var nm = String(o.customer || '').trim();
  if (nm.length < 3 || /\d/.test(nm) || /(.)\1{3,}/.test(nm) || /^(test|aaa|xxx|asdf|qwerty)/i.test(nm)) flags.push('fakename');
  if (/^0[567](\d)\1{7}$/.test(String(o.phone || '')) || /0123456|1234567|0000000/.test(String(o.phone || ''))) flags.push('fakephone');
  return flags;
}
var TAGS = [{"k": "phone_off", "g": "contact", "sev": "wait"}, {"k": "busy_line", "g": "contact", "sev": "info"}, {"k": "voicemail", "g": "contact", "sev": "info"}, {"k": "third_party", "g": "contact", "sev": "info"}, {"k": "callback_asked", "g": "contact", "sev": "info"}, {"k": "whatsapp_only", "g": "contact", "sev": "info"}, {"k": "foreign_lang", "g": "contact", "sev": "info"}, {"k": "chg_address", "g": "order", "sev": "wait"}, {"k": "addr_incomplete", "g": "order", "sev": "wait"}, {"k": "chg_product", "g": "order", "sev": "wait"}, {"k": "chg_qty", "g": "order", "sev": "wait"}, {"k": "chg_price", "g": "order", "sev": "wait"}, {"k": "out_of_zone", "g": "order", "sev": "no"}, {"k": "wants_stopdesk", "g": "order", "sev": "info"}, {"k": "other_recipient", "g": "order", "sev": "info"}, {"k": "wants_inspect", "g": "order", "sev": "wait"}, {"k": "never_ordered", "g": "customer", "sev": "no"}, {"k": "prank", "g": "customer", "sev": "no"}, {"k": "abusive", "g": "customer", "sev": "no"}, {"k": "undecided", "g": "customer", "sev": "wait"}, {"k": "price_complaint", "g": "customer", "sev": "wait"}, {"k": "wants_card", "g": "customer", "sev": "wait"}, {"k": "delivery_time", "g": "customer", "sev": "wait"}, {"k": "vip", "g": "customer", "sev": "ok"}, {"k": "suspect_fraud", "g": "risk", "sev": "no"}, {"k": "repeat_cancel", "g": "risk", "sev": "no"}, {"k": "test_order", "g": "risk", "sev": "no"}, {"k": "need_supervisor", "g": "ops", "sev": "wait"}, {"k": "ask_merchant", "g": "ops", "sev": "wait"}, {"k": "stock_issue", "g": "ops", "sev": "no"}, {"k": "urgent", "g": "ops", "sev": "wait"}];
var TAG_INTERNAL = {abusive:1,need_supervisor:1,test_order:1};
var TAG_W = { never_ordered: 40, prank: 60, abusive: 15, suspect_fraud: 60, repeat_cancel: 30, test_order: 60, out_of_zone: 20, stock_issue: 10, bulk: 15, fakename: 25, fakephone: 40 };
var RISK_W = { blocked: 100, returner: 50, badphone: 40, dup24: 30, cancelhist: 25, shortaddr: 15 };
function riskScore(flags) { var n = 0; (flags || []).forEach(function (f) { n += RISK_W[f] || TAG_W[f] || 0; }); return Math.min(100, n); }
function riskLevel(flags) { var n = riskScore(flags); return n >= 50 ? 'high' : n >= 25 ? 'mid' : n > 0 ? 'low' : 'none'; }
function deliveryPatch(o, inp, now) {
  var carrier = inp.carrier != null ? inp.carrier : (o.carrier || '');
  var tracking = String(inp.tracking != null ? inp.tracking : (o.tracking || '')).trim();
  var ds = inp.dstat != null ? inp.dstat : o.dstat;
  if (ds !== 'none' && o.conf !== 'confirmed') return { err: 'needconfirmed' };
  if ((ds === 'shipped' || ds === 'delivered' || ds === 'returned') && (!carrier || !tracking)) return { err: 'needtracking' };
  var p = { carrier: carrier, tracking: tracking, dstat: ds };
  if (ds === 'delivered') {
    var src = inp.source || o.dsource || 'merchant';
    p.deliveredAt = o.deliveredAt || now;
    p.dsource = src;
    p.verified = (src === 'carrier' || src === 'admin');
  } else if (ds === 'returned') {
    p.returnedAt = now;
  } else {
    p.deliveredAt = null; p.verified = false; p.dsource = '';
  }
  return { patch: p };
}

/* ---------- stats ---------- */
function kpis(orders) {
  var c = { received: orders.length, confirmed: 0, canceled: 0, noanswer: 0, unreachable: 0, wrong: 0, duplicate: 0, pending: 0, shipped: 0, delivered: 0, returned: 0 };
  orders.forEach(function (o) {
    if (o.conf === 'confirmed') c.confirmed++;
    else if (o.conf === 'canceled') c.canceled++;
    else if (o.conf === 'unreachable') c.unreachable++;
    else if (o.conf === 'wrong') c.wrong++;
    else if (o.conf === 'duplicate') c.duplicate++;
    else if (o.conf === 'noanswer') c.noanswer++;
    else c.pending++;
    if (o.dstat === 'shipped' || o.dstat === 'ready') c.shipped++;
    if (o.dstat === 'delivered') c.delivered++;
    if (o.dstat === 'returned') c.returned++;
  });
  c.confRate = c.received ? c.confirmed / c.received : 0;
  c.delRate = c.confirmed ? c.delivered / c.confirmed : 0;
  return c;
}

function confirmerStats(orders, from) {
  var by = {};
  orders.forEach(function (o) {
    var lastConf = null;
    (o.calls || []).forEach(function (c) {
      if (c.by === 'customer' || c.t < from) return;
      var x = by[c.by] || (by[c.by] = { id: c.by, calls: 0, confirmed: 0, canceled: 0, noanswer: 0, days: {}, returned: 0, delivered: 0, upsold: 0, totalSec: 0, timed: 0 });
      x.calls++; x.days[dayKey(c.t)] = 1;
      if (c.outcome === 'confirmed') { x.confirmed++; lastConf = c.by; }
      else if (c.outcome === 'canceled' || c.outcome === 'wrong' || c.outcome === 'duplicate') x.canceled++;
      else if (c.outcome === 'noanswer') x.noanswer++;
      if (c.sec) { x.totalSec += c.sec; x.timed++; }
    });
    if (lastConf && by[lastConf] && o.conf === 'confirmed') {
      if (o.dstat === 'returned') by[lastConf].returned++;
      if (o.dstat === 'delivered') by[lastConf].delivered++;
      if (o.upsold) by[lastConf].upsold++;
    }
  });
  return Object.keys(by).map(function (k) {
    var x = by[k], nd = Math.max(1, Object.keys(x.days).length), decided = x.confirmed + x.canceled, settled = x.returned + x.delivered;
    return { id: x.id, calls: x.calls, perDay: Math.round(x.calls / nd), confirmed: x.confirmed, confRate: decided ? x.confirmed / decided : 0,
      noanswer: x.noanswer, returnRate: settled ? x.returned / settled : 0, settled: settled, upsold: x.upsold,
      score: Math.round(Math.max(0, Math.min(100, (decided ? x.confirmed / decided : 0) * 60 + (1 - (settled ? x.returned / settled : 0)) * 40))) };
  }).sort(function (a, b) { return b.calls - a.calls; });
}
function slaStats(orders, now, target) {
  var n = 0, sum = 0, within = 0, waiting = 0;
  orders.forEach(function (o) {
    if (o.overnight) return;
    var firstT = null;
    (o.calls || []).forEach(function (c) { if (c.by !== 'customer' && (firstT == null || c.t < firstT)) firstT = c.t; });
    if (firstT != null) { var m = Math.max(0, (firstT - o.createdAt) / 60000); n++; sum += m; if (m <= target) within++; }
    else if (L_OPEN(o) && isOpen(now, DEFAULT_CFG) && now - o.createdAt > target * 60000) waiting++;
  });
  return { n: n, avg: n ? Math.round(sum / n) : 0, pct: n ? within / n : 0, waiting: waiting, target: target };
}
function L_OPEN(o) { return o.conf === 'new'; }
function weekReport(orders, now) {
  var W = 7 * DAY, cur = orders.filter(function (o) { return o.createdAt >= now - W; }), prev = orders.filter(function (o) { return o.createdAt < now - W && o.createdAt >= now - 2 * W; });
  return { cur: kpis(cur), prev: kpis(prev), reasons: countBy(cur.filter(function (o) { return o.conf === 'canceled'; }), function (o) { return o.cancelReason || 'other'; }).slice(0, 3), orders: cur };
}
function perDay(orders, days, now) {
  var out = [], map = {}, i;
  for (i = days - 1; i >= 0; i--) { var k = dayKey(now - i * DAY); map[k] = { k: k, n: 0, c: 0 }; out.push(map[k]); }
  orders.forEach(function (o) { var x = map[dayKey(o.createdAt)]; if (x) { x.n++; if (o.conf === 'confirmed') x.c++; } });
  return out;
}
function countBy(list, fn) {
  var m = {};
  list.forEach(function (x) { var k = fn(x); if (k != null && k !== '') m[k] = (m[k] || 0) + 1; });
  return Object.keys(m).map(function (k) { return { k: k, n: m[k] }; }).sort(function (a, b) { return b.n - a.n; });
}

/* ---------- billing ---------- */
function freeIds(m, orders) {
  var n = (+m.freeOrders || 0) + (+m.bonusFree || 0), set = {};
  if (n <= 0) return set;
  orders.filter(function (o) { return o.merchantId === m.id && o.dstat === 'delivered' && o.verified && o.deliveredAt; })
    .sort(function (a, b) { return a.deliveredAt - b.deliveredAt; }).slice(0, n).forEach(function (o) { set[o.id] = 1; });
  return set;
}
function feeFor(o, m) {
  var units = m.billingUnit === 'unit' ? Math.max(1, o.qty | 0) : 1;
  return units * (m.fee == null ? 100 : m.fee);
}
function openDisputeIds(disputes) {
  var s = {};
  disputes.forEach(function (d) { if (d.status === 'open') s[d.orderId] = 1; });
  return s;
}
function isBillable(o, cfg, now, openD) {
  return o.dstat === 'delivered' && !!o.verified && !o.invoiceId && !!o.deliveredAt &&
    now >= o.deliveredAt + cfg.returnDays * DAY && !openD[o.id];
}
function invSummary(inv, disputes, payments, now) {
  var dmap = {};
  disputes.forEach(function (d) { if (d.invoiceId === inv.id) dmap[d.orderId] = d.status; });
  var gross = 0, credits = 0, excluded = 0, disputedOpen = 0;
  inv.items.forEach(function (it) {
    if (it.type === 'credit') { credits += it.amount; return; }
    gross += it.amount;
    var st = dmap[it.orderId];
    if (st === 'open') { excluded += it.amount; disputedOpen += it.amount; }
    else if (st === 'accepted') excluded += it.amount;
  });
  var net = gross + credits, due = net - excluded, paid = 0;
  payments.forEach(function (p) { if (p.invoiceId === inv.id) paid += p.amount; });
  var balance = Math.max(0, due - paid);
  var overdueDays = (balance > 0 && now > inv.dueAt) ? Math.floor((now - inv.dueAt) / DAY) : 0;
  var status = due <= 0 ? 'settled' : (balance <= 0 ? 'paid' : (paid > 0 ? 'partial' : 'unpaid'));
  return { gross: gross, credits: credits, excluded: excluded, disputedOpen: disputedOpen, net: net, due: due, paid: paid,
    balance: balance, overdueDays: overdueDays, overdue: overdueDays > 0, status: status };
}
function merchantBilling(m, orders, invoices, payments, disputes, cfg, now) {
  var od = openDisputeIds(disputes), invById = {};
  invoices.forEach(function (i) { invById[i.id] = i; });
  var mine = orders.filter(function (o) { return o.merchantId === m.id; });
  var billable = mine.filter(function (o) { return isBillable(o, cfg, now, od); });
  var credits = mine.filter(function (o) { return o.invoiceId && o.dstat === 'returned' && !o.creditedIn; });
  var billableAmount = 0, creditAmount = 0;
  var free = freeIds(m, mine);
  billable.forEach(function (o) { billableAmount += free[o.id] ? 0 : feeFor(o, m); });
  credits.forEach(function (o) {
    var inv = invById[o.invoiceId], amt = feeFor(o, m);
    if (inv) inv.items.forEach(function (it) { if (it.orderId === o.id && it.type === 'charge') amt = it.amount; });
    creditAmount += amt;
  });
  var balance = 0, maxOverdue = 0, invs = invoices.filter(function (i) { return i.merchantId === m.id; });
  invs.forEach(function (i) {
    var s = invSummary(i, disputes, payments, now);
    balance += s.balance; if (s.overdueDays > maxOverdue) maxOverdue = s.overdueDays;
  });
  return {
    billable: billable, billableAmount: billableAmount, credits: credits, creditAmount: creditAmount,
    balance: balance, maxOverdue: maxOverdue, invoices: invs,
    suggestSuspend: m.status === 'active' && maxOverdue >= cfg.suspendDays && balance > 0,
    overLimit: !!(m.creditLimit > 0 && balance + billableAmount - creditAmount > m.creditLimit)
  };
}
function buildStatement(m, orders, invoices, disputes, cfg, now, by) {
  var od = openDisputeIds(disputes), invById = {};
  invoices.forEach(function (i) { invById[i.id] = i; });
  var items = [], orderIds = [], creditIds = [], free = freeIds(m, orders);
  orders.filter(function (o) { return o.merchantId === m.id; }).forEach(function (o) {
    if (isBillable(o, cfg, now, od)) {
      items.push({ orderId: o.id, ref: o.ref || '', customer: o.customer, amount: free[o.id] ? 0 : feeFor(o, m), type: 'charge', free: !!free[o.id] });
      orderIds.push(o.id);
    } else if (o.invoiceId && o.dstat === 'returned' && !o.creditedIn) {
      var amt = feeFor(o, m), inv = invById[o.invoiceId];
      if (inv) inv.items.forEach(function (it) { if (it.orderId === o.id && it.type === 'charge') amt = it.amount; });
      items.push({ orderId: o.id, ref: o.ref || '', customer: o.customer, amount: -amt, type: 'credit' });
      creditIds.push(o.id);
    }
  });
  if (!items.length) return null;
  var total = 0, charges = 0, credits = 0;
  items.forEach(function (i) { total += i.amount; if (i.amount > 0) charges += i.amount; else credits += i.amount; });
  var d = lt(now), ym = String(d.getUTCFullYear()).slice(2) + ('0' + (d.getUTCMonth() + 1)).slice(-2);
  var same = invoices.filter(function (i) { return i.number && i.number.indexOf('AMC-' + ym) === 0; }).length;
  return {
    inv: {
      number: 'AMC-' + ym + '-' + ('00' + (same + 1)).slice(-3), merchantId: m.id, issuedAt: now,
      dueAt: now + cfg.dueDays * DAY, unitFee: m.fee == null ? 100 : m.fee, billingUnit: m.billingUnit || 'order',
      lang: m.lang || 'ar', items: items, total: total, charges: charges, credits: credits, by: by || 'system',
      demo: !!m.demo
    },
    orderIds: orderIds, creditIds: creditIds
  };
}
function canDispute(inv, orderId, disputes, cfg, now) {
  if (now > inv.issuedAt + cfg.disputeDays * DAY) return 'late';
  if (disputes.some(function (d) { return d.orderId === orderId; })) return 'exists';
  return null;
}

/* ---------- demo data ---------- */
function rng(seed) { var s = seed >>> 0; return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }
function makeDemo(now, cfg) {
  var r = rng(20261009);
  function pick(a) { return a[Math.floor(r() * a.length)]; }
  function pad(n, k) { return ('00000' + n).slice(-k); }
  var NAMES = ['Amine Boudjemaa','Sarah Benali','Yacine Hamidi','Nour El Houda Saidi','Karim Mebarki','Lilia Cherif','Fares Zerrouki','Imane Belkacem','Walid Meziane','Rania Haddad','Mounir Khelifi','Meriem Ouali','Oussama Bensalem','Asma Taleb','Bilal Ferhat','Hiba Rahmani'];
  var STREETS = ['Cité 200 logements','Rue Didouche Mourad','Quartier El Wiam','Cité des Frères Abbas',"Boulevard de l'ALN",'Cité Bouchaoui','Rue des Martyrs','Lotissement Ben Omar'];
  var WIL = [16,31,19,25,6,5,23,9,15,13,35,42,17,28,34];
  var merchants = [
    { id: 'demo_m1', businessName: 'Nour Home', ownerName: 'Nour Haddad', phone: '0550123456', email: '', store: 'instagram.com/nourhome', fee: 100, billingUnit: 'order', creditLimit: 20000, lang: 'ar', status: 'active', scripts: { ar: '', en: '' }, demo: true, createdAt: now - 60 * DAY },
    { id: 'demo_m2', businessName: 'Atlas Gadgets', ownerName: 'Karim Atlas', phone: '0661234567', email: '', store: 'facebook.com/atlasgadgets', fee: 100, billingUnit: 'order', creditLimit: 0, lang: 'en', status: 'active', scripts: { ar: '', en: '' }, demo: true, createdAt: now - 80 * DAY },
    { id: 'demo_m3', businessName: 'Dar El Hana', ownerName: 'Hana Mansouri', phone: '0770123456', email: '', store: 'instagram.com/darelhana', fee: 100, billingUnit: 'order', creditLimit: 0, lang: 'ar', status: 'active', scripts: { ar: '', en: '' }, demo: true, createdAt: now - 70 * DAY }
  ];
  var plan = [
    { m: merchants[0], n: 16, span: 20, products: [['Electric kettle', 3200], ['Kitchen scale', 1800], ['Blender 600W', 4500], ['Lunch box set', 2200]] },
    { m: merchants[1], n: 16, span: 46, products: [['Phone stand', 1200], ['Wireless earbuds', 3900], ['Smart watch', 5200], ['Power bank 20000mAh', 3500]] },
    { m: merchants[2], n: 12, span: 32, products: [['Argan oil 100ml', 2400], ['Hair mask', 1900], ['Face cream', 2800]] }
  ];
  var AG = ['demo_ag1', 'demo_ag2', 'demo_ag3'];
  var orders = [], seq = 0;
  plan.forEach(function (pl) {
    for (var i = 0; i < pl.n; i++) {
      var age = (pl.n - 1 - i) / (pl.n - 1) * pl.span + r() * 0.4 + 0.1;
      var at = now - age * DAY;
      var hour = r() < 0.14 ? 18 + Math.floor(r() * 5) : 8 + Math.floor(r() * 8);
      var created = dayStart(at) + hour * 3600000 + Math.floor(r() * 50) * 60000;
      if (created > now - 20 * 60000) created -= DAY;
      var a = (now - created) / DAY, prod = pick(pl.products), qty = r() < 0.2 ? 2 : 1;
      var pool = a > 12 ? ['delivered','delivered','delivered','delivered','returned','canceled','unreachable','delivered','wrong','delivered']
        : a > 5 ? ['delivered','delivered','shipped','shipped','ready','canceled','noanswer','delivered','duplicate']
        : a > 1.5 ? ['confirmed','shipped','ready','noanswer','postponed','canceled','new','confirmed']
        : ['new','new','new','calling','noanswer','confirmed','new','postponed'];
      var outcome = pick(pool), ag = pick(AG), car = pick(CARRIERS), w = pick(WIL);
      var o = newOrder({
        customer: pick(NAMES), phone: '0' + pick(['5','6','7']) + pad(Math.floor(r() * 1e8), 8), wilaya: w, commune: '',
        address: pick(STREETS) + ' n°' + (1 + Math.floor(r() * 90)), product: prod[0], qty: qty, total: prod[1] * qty,
        dtype: r() < 0.25 ? 'stopdesk' : 'home', notes: '', ref: pl.m.id.slice(-2).toUpperCase() + '-' + (1000 + (++seq))
      }, pl.m.id, created, cfg, 'import', 'csv');
      o.id = 'demo_o' + seq; o.demo = true;
      o.overnight = !isOpen(created, cfg);
      var ev = o.events, calls = o.calls;
      function status(t, to) { ev.push({ t: t, by: ag, type: 'status', a: 'new', b: to }); }
      function call(t, at2, oc) { calls.push({ t: t, by: ag, attempt: at2, outcome: oc, note: '' }); }
      var t1 = created + 25 * 60000;
      if (outcome === 'new') { /* untouched */ }
      else if (outcome === 'calling') { o.conf = 'calling'; o.assignedTo = ag; ev.push({ t: t1, by: ag, type: 'callstart' }); }
      else if (outcome === 'noanswer') { o.conf = 'noanswer'; o.attempts = 1 + Math.floor(r() * 2); o.assignedTo = ag; o.nextCall = Math.min(now - 5 * 60000, retryAt(t1, o.attempts, cfg)); for (var k = 1; k <= o.attempts; k++) call(t1 + (k - 1) * 3 * 3600000, k, 'noanswer'); status(t1, 'noanswer'); }
      else if (outcome === 'unreachable') { o.conf = 'unreachable'; o.attempts = 3; o.assignedTo = ag; for (var k2 = 1; k2 <= 3; k2++) call(t1 + (k2 - 1) * 4 * 3600000, k2, 'noanswer'); status(t1 + 9 * 3600000, 'unreachable'); }
      else if (outcome === 'postponed') { o.conf = 'postponed'; o.assignedTo = ag; o.postponeUntil = now + (r() < 0.5 ? -2 : 20) * 3600000; o.nextCall = nextOpen(o.postponeUntil, cfg); call(t1, 1, 'postponed'); status(t1, 'postponed'); }
      else if (outcome === 'canceled') { o.conf = 'canceled'; o.assignedTo = ag; o.cancelReason = pick(CANCEL_REASONS); call(t1, 1, 'canceled'); status(t1, 'canceled'); }
      else if (outcome === 'wrong') { o.conf = 'wrong'; o.assignedTo = ag; call(t1, 1, 'wrong'); status(t1, 'wrong'); }
      else if (outcome === 'duplicate') { o.conf = 'duplicate'; o.assignedTo = ag; status(t1, 'duplicate'); }
      else {
        o.conf = 'confirmed'; o.assignedTo = ag; call(t1, 1, 'confirmed'); status(t1, 'confirmed');
        if (outcome !== 'confirmed') {
          o.carrier = car;
          if (outcome !== 'ready') {
            o.tracking = (car === 'zr' ? 'ZR' : car === 'yalidine' ? 'YAL-' : 'TRK') + pad(Math.floor(r() * 1e8), 8);
          }
          o.dstat = outcome === 'delivered' ? 'delivered' : outcome;
          if (outcome === 'delivered') {
            o.deliveredAt = created + (2.5 + r() * 2) * DAY;
            if (o.deliveredAt > now - 3600000) o.deliveredAt = now - 3600000;
            var unver = (now - o.deliveredAt) / DAY < 9 && r() < 0.4;
            o.dsource = unver ? 'merchant' : 'carrier'; o.verified = !unver;
          }
          if (outcome === 'returned') o.returnedAt = created + 4.5 * DAY;
        }
      }
      orders.push(o);
    }
  });
  orders.forEach(function (o) { o.flags = computeFlags(o, orders, o.createdAt); });
  /* invoices */
  var invoices = [], payments = [], disputes = [];
  function mkInvoice(mi, issuedAgo, minAge, max, id) {
    var m = merchants[mi], list = orders.filter(function (o) {
      return o.merchantId === m.id && o.dstat === 'delivered' && o.verified && o.deliveredAt <= now - minAge * DAY && !o.invoiceId;
    }).slice(0, max);
    if (!list.length) return null;
    var issued = now - issuedAgo * DAY, items = list.map(function (o) { return { orderId: o.id, ref: o.ref, customer: o.customer, amount: feeFor(o, m), type: 'charge' }; });
    var total = 0; items.forEach(function (i) { total += i.amount; });
    var inv = { id: id, number: 'AMC-' + pad(lt(issued).getUTCFullYear() % 100, 2) + pad(lt(issued).getUTCMonth() + 1, 2) + '-001', merchantId: m.id,
      issuedAt: issued, dueAt: issued + cfg.dueDays * DAY, unitFee: m.fee, billingUnit: 'order', lang: m.lang, items: items,
      total: total, charges: total, credits: 0, by: 'demo', demo: true };
    list.forEach(function (o) { o.invoiceId = id; o.events.push({ t: issued, by: 'demo', type: 'invoice', a: inv.number }); });
    invoices.push(inv);
    return { inv: inv, list: list };
  }
  var i1 = mkInvoice(0, 3, 10, 5, 'demo_i1');
  if (i1) {
    var last = i1.list[i1.list.length - 1];
    if (i1.list.length > 2) { last.dstat = 'returned'; last.returnedAt = now - DAY; }
    disputes.push({ id: 'demo_d1', orderId: i1.list[0].id, merchantId: 'demo_m1', invoiceId: 'demo_i1', reason: 'Customer says the parcel arrived damaged', status: 'open', createdAt: now - DAY, createdBy: 'demo_ag1', demo: true });
    payments.push({ id: 'demo_p1', invoiceId: 'demo_i1', merchantId: 'demo_m1', amount: 200, method: 'cash', receivedAt: now - 2 * DAY, by: 'demo', demo: true });
  }
  var i2 = mkInvoice(1, 28, 36, 3, 'demo_i2');
  var i3 = mkInvoice(2, 20, 28, 3, 'demo_i3');
  if (i3) payments.push({ id: 'demo_p3', invoiceId: 'demo_i3', merchantId: 'demo_m3', amount: i3.inv.total, method: 'transfer', receivedAt: now - 6 * DAY, by: 'demo', demo: true });
  var staff = [{ id: 'demo_ag1', joinedAt: now - 30 * DAY, demo: true, name: 'Samira' }, { id: 'demo_ag2', joinedAt: now - 30 * DAY, demo: true, name: 'Yacine' }, { id: 'demo_ag3', joinedAt: now - 30 * DAY, demo: true, name: 'Karima' }];
  return { merchants: merchants, orders: orders, invoices: invoices, payments: payments, disputes: disputes, staff: staff };
}

root.L = {
  DAY: DAY, CONF: CONF, OPEN_CONF: OPEN_CONF, DSTAT: DSTAT, CANCEL_REASONS: CANCEL_REASONS, CARRIERS: CARRIERS,
  DEFAULT_CFG: DEFAULT_CFG, WILAYAS: WILAYAS, WBYCODE: WBYCODE,
  latin: latin, fold: fold, wilayaFrom: wilayaFrom, normPhone: normPhone, validPhone: validPhone, fmtPhone: fmtPhone, maskPhone: maskPhone,
  lt: lt, dayStart: dayStart, dayKey: dayKey, isOpen: isOpen, nextOpen: nextOpen, retryAt: retryAt, fromLocalInput: fromLocalInput, toLocalInput: toLocalInput,
  parseCSV: parseCSV, toCSV: toCSV, guessMap: guessMap, rowToFields: rowToFields, carrierStatus: carrierStatus,
  newOrder: newOrder, TAGS: TAGS, TAG_INTERNAL: TAG_INTERNAL, computeFlags: computeFlags, riskScore: riskScore, riskLevel: riskLevel, freeIds: freeIds, confirmerStats: confirmerStats, slaStats: slaStats, weekReport: weekReport, setBlocklist: setBlocklist, deliveryPatch: deliveryPatch,
  kpis: kpis, perDay: perDay, countBy: countBy,
  feeFor: feeFor, openDisputeIds: openDisputeIds, isBillable: isBillable, invSummary: invSummary, merchantBilling: merchantBilling,
  buildStatement: buildStatement, canDispute: canDispute, makeDemo: makeDemo
};
if (typeof module !== 'undefined' && module.exports) module.exports = root.L;
})(typeof window !== 'undefined' ? window : globalThis);
