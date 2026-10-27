// Runs on Netlify before deploy. Arranges the flat files into the folders Netlify expects and
// packs the server code (core + logic + seed accounts) into ONE module so nothing can go missing.
const fs = require('fs'), path = require('path');
const pub = ['index.html', 'app.html', 'terms.html', 'privacy.html', '404.html', 'robots.txt', 'og.jpg', 'logo-zr.webp', 'logo-yalidine.webp', 'logo-noest.webp', 'logo-maystro.webp', 'hero-console-ar.webp', 'hero-console-en.webp'];
fs.mkdirSync('public', { recursive: true }); fs.mkdirSync('netlify/functions/lib', { recursive: true });
pub.forEach(f => fs.copyFileSync(f, path.join('public', f)));
// SYNTAX GUARD: stop the deploy if the landing page script has a typo (a broken script shows a blank page).
(function guard() {
  const h = fs.readFileSync('index.html', 'utf8'), m = [...h.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  m.forEach(x => { try { new Function(x[1]); } catch (e) { console.error('index.html script error: ' + e.message); process.exit(1); } });
})();
// Pre-render every language into its own real URL (/ = Arabic, /fr/, /en/) so search engines and slow phones see the content before any script runs.
const META = {
  ar: { title: null, desc: 'الأمين للتأكيد: مركز اتصال لتأكيد طلبات الدفع عند الاستلام في الجزائر. 100 دج فقط عن كل طلب يتم تسليمه، بدون رسوم اشتراك، وأول 20 طلبًا مجانًا.', ogt: 'الأمين للتأكيد | AL Amine Confirmation', ogd: 'اشحن الطلبات الحقيقية فقط وادفع عند التسليم فقط: 100 دج عن كل طلب مُسلَّم، وأول 20 طلبًا مجانًا.', loc: ['ar_DZ', 'fr_FR', 'en_US'], dir: 'rtl', path: '' },
  fr: { title: 'Confirmation de commandes COD en Algérie | AL Amine Confirmation', desc: 'Centre d\'appels de confirmation des commandes COD en Algérie : moins de refus de colis, 100 DA par commande livrée, sans abonnement. 20 commandes offertes.', ogt: 'Confirmation de commandes COD en Algérie | AL Amine Confirmation', ogd: 'N\'expédiez que de vraies commandes et payez uniquement à la livraison : 100 DA par commande livrée, 20 premières commandes offertes.', loc: ['fr_FR', 'ar_DZ', 'en_US'], dir: 'ltr', path: 'fr/' },
  en: { title: 'COD Order Confirmation Call Center in Algeria | AL Amine Confirmation', desc: 'Call center that confirms cash-on-delivery orders in Algeria: fewer refused parcels, 100 DA per delivered order, no subscription, first 20 orders free.', ogt: 'COD Order Confirmation in Algeria | AL Amine Confirmation', ogd: 'Ship only real orders and pay only on delivery: 100 DA per delivered order, and your first 20 orders are free.', loc: ['en_US', 'ar_DZ', 'fr_FR'], dir: 'ltr', path: 'en/' }
};
const LANGS = ['ar', 'fr', 'en'];
const ARTICLES = require('./articles.cjs');
const attr = x => String(x).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
function renderLang(src, l, TT) {
  const T = TT[l], m = META[l], esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let html = src;
    const faq = Array.from({ length: 10 }, (_, k) => k + 1).map(i => '<details><summary><span data-i18n="q' + i + '"></span><svg class="ic chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><p data-i18n="a' + i + '"></p></details>').join('');
  html = html.replace('<div class="faq" id="faqlist"></div>', '<div class="faq" id="faqlist">' + faq + '</div>');
  let n = 0;
  html = html.replace(/(<(\w+)\b[^>]*\bdata-i18n="(\w+)"[^>]*>)(<\/\2>)/g, (mm, open, tag, key, close) => (typeof T[key] === 'string' ? (n++, open + esc(T[key]).replace(/\{n\}/g, '20') + close) : mm));
  html = html.replace(/(<(\w+)\b[^>]*\bdata-unit[^>]*>)(<\/\2>)/g, (mm, open, tag, close) => (T.u_da ? open + esc(T.u_da) + close : mm));
  html = html.replace('<html lang="ar" dir="rtl">', '<html lang="' + l + '" dir="' + m.dir + '">');
  if (m.title) html = html.replace(/<title>[\s\S]*?<\/title>/, '<title>' + esc(m.title) + '</title>');
  html = html.replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + attr(m.desc) + '">');
  html = html.replace(/<meta property="og:title" content="[^"]*">/, '<meta property="og:title" content="' + attr(m.ogt) + '">');
  html = html.replace(/<meta property="og:description" content="[^"]*">/, '<meta property="og:description" content="' + attr(m.ogd) + '">');
  html = html.replace(/<meta property="og:locale" content="[^"]*"><meta property="og:locale:alternate" content="[^"]*"><meta property="og:locale:alternate" content="[^"]*">/, '<meta property="og:locale" content="' + m.loc[0] + '"><meta property="og:locale:alternate" content="' + m.loc[1] + '"><meta property="og:locale:alternate" content="' + m.loc[2] + '">');
  html = html.replace('<!--__GUIDES__-->', l === 'fr' ? '<nav class="copyr foot-legal" aria-label="Guides" lang="fr">' + ARTICLES.map(a => '<a href="/fr/' + a.slug + '/">' + esc(a.h1) + '</a>').join('') + '</nav>' : '');
  html = html.split('__LP__').join(m.path);
  html = html.replace(/(<button type="button" data-l="(\w+)" aria-pressed=")(\w+)(")/g, (mm, a, k, v, z) => a + (k === l ? 'true' : 'false') + z);
  const alts = LANGS.map(k => '<link rel="alternate" hreflang="' + k + '" href="__SITE__/' + META[k].path + '">').join('') + '<link rel="alternate" hreflang="x-default" href="__SITE__/">';
  html = html.replace('</head>', alts + '\n</head>');
  return { html, n };
}
(function prerender() {
  try {
    const src = fs.readFileSync('index.html', 'utf8');
    const a = src.indexOf('var I=function'), e = src.indexOf('\n  }};', a);
    if (a < 0 || e < 0) throw new Error('dictionary not found');
    const TT = new Function(src.slice(a, e + 5) + '; return T;')();
    LANGS.forEach(l => {
      const r = renderLang(src, l, TT), dir = path.join('public', META[l].path);
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'index.html'), r.html);
      console.log('pre-rendered', l, r.n, 'text elements');
    });
  } catch (err) { console.error('pre-render FAILED:', err.message); process.exit(1); }
})();

// French guides: real pages with breadcrumb and article data, linked from the French home page footer.
(function guides() {
  const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  ARTICLES.forEach(a => {
    const url = '__SITE__/fr/' + a.slug + '/';
    const ld = [{ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Accueil', item: '__SITE__/fr/' }, { '@type': 'ListItem', position: 2, name: a.h1, item: url }] },
      { '@context': 'https://schema.org', '@type': 'Article', headline: a.h1, description: a.desc, inLanguage: 'fr', mainEntityOfPage: url, datePublished: '2026-10-25', publisher: { '@type': 'Organization', name: 'AL Amine Confirmation', url: '__SITE__/' } }];
    const html = '<!doctype html><html lang="fr" dir="ltr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#1F9A5A">' +
      '<title>' + esc(a.title) + '</title><meta name="description" content="' + attr(a.desc) + '"><meta name="robots" content="index,follow,max-image-preview:large"><link rel="canonical" href="' + url + '">' +
      '<meta property="og:type" content="article"><meta property="og:title" content="' + attr(a.title) + '"><meta property="og:description" content="' + attr(a.desc) + '"><meta property="og:url" content="' + url + '"><meta property="og:locale" content="fr_FR"><meta property="og:image" content="__SITE__/og.jpg"><meta name="twitter:card" content="summary_large_image">' +
      '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' viewBox=\'0 0 64 64\'%3E%3Crect width=\'64\' height=\'64\' rx=\'16\' fill=\'%237C5CC4\'/%3E%3Cpath d=\'M17 33l10 10 20-22\' fill=\'none\' stroke=\'white\' stroke-width=\'7\' stroke-linecap=\'round\' stroke-linejoin=\'round\'/%3E%3C/svg%3E">' +
      ld.map(x => '<script type="application/ld+json">' + JSON.stringify(x) + '</script>').join('') +
      '<style>*{box-sizing:border-box}body{margin:0;background:#F6FCF8;color:#10261B;font:400 1.0625rem/1.75 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}header{background:#fff;border-bottom:1px solid #CDE8D8}.in{max-width:760px;margin:0 auto;padding:14px 20px;display:flex;justify-content:space-between;align-items:center;gap:12px}header a{font-weight:700;color:#0F4D32;text-decoration:none}main{max-width:760px;margin:0 auto;padding:28px 20px 64px}nav.bc{font-size:.9rem;color:#4A6357;margin-bottom:18px}nav.bc a{color:#0F4D32}h1{font-size:clamp(1.6rem,4.5vw,2.3rem);line-height:1.25;margin:0 0 14px;color:#10261B}h2{font-size:1.3rem;margin:30px 0 8px;color:#0F4D32}p{margin:0 0 14px}.lead{font-size:1.15rem;color:#10261B}.cta{margin-top:34px;background:#fff;border:2px solid #1A7F4B;border-radius:18px;padding:20px}.cta a.b{display:inline-block;margin-top:8px;background:#1A7F4B;color:#fff;text-decoration:none;font-weight:700;padding:12px 24px;border-radius:999px}a:focus-visible{outline:3px solid #1A7F4B;outline-offset:3px}footer{max-width:760px;margin:0 auto;padding:0 20px 40px;font-size:.9rem;color:#4A6357}footer a{color:#0F4D32;margin-inline-end:14px}</style></head><body>' +
      '<header><div class="in"><a href="/fr/">AL Amine Confirmation</a><a href="/fr/#start">Essai gratuit</a></div></header><main>' +
      '<nav class="bc" aria-label="Fil d\'Ariane"><a href="/fr/">Accueil</a> › <span aria-current="page">' + esc(a.h1) + '</span></nav>' +
      '<article><h1>' + esc(a.h1) + '</h1><p class="lead">' + esc(a.intro) + '</p>' +
      a.sections.map(s => '<h2>' + esc(s[0]) + '</h2>' + s[1].map(p => '<p>' + esc(p) + '</p>').join('')).join('') +
      '<div class="cta"><p>' + esc(a.cta) + '</p><a class="b" href="/fr/#pricing">Voir le tarif : 100 DA par commande livrée</a></div>' +
      '<h2>À lire aussi</h2><ul>' + ARTICLES.filter(o => o.slug !== a.slug).map(o => '<li><a href="/fr/' + o.slug + '/">' + esc(o.h1) + '</a></li>').join('') + '</ul></article></main>' +
      '<footer><a href="/fr/">Accueil</a><a href="/terms.html">Conditions d\'utilisation</a><a href="/privacy.html">Politique de confidentialité</a></footer></body></html>';
    const dir = path.join('public', 'fr', a.slug); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'index.html'), html);
  });
  console.log('guides:', ARTICLES.length);
})();
// Production origin: set SITE_URL in Netlify when a custom domain is connected; otherwise Netlify's own URL variable is used.
const SITE = String(process.env.SITE_URL || process.env.URL || 'https://sparkling-bavarois-d9faac.netlify.app').trim().replace(/\/+$/, '');
['index.html', 'fr/index.html', 'en/index.html', 'terms.html', 'privacy.html', ...ARTICLES.map(a => 'fr/' + a.slug + '/index.html')].forEach(f => { const p = path.join('public', f); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split('__SITE__').join(SITE)); });
const alt = LANGS.map(k => '<xhtml:link rel="alternate" hreflang="' + k + '" href="' + SITE + '/' + META[k].path + '"/>').join('') + '<xhtml:link rel="alternate" hreflang="x-default" href="' + SITE + '/"/>';
const urls = LANGS.map(k => '  <url><loc>' + SITE + '/' + META[k].path + '</loc>' + alt + '</url>').concat(ARTICLES.map(a => '  <url><loc>' + SITE + '/fr/' + a.slug + '/</loc></url>')).concat(['/terms.html', '/privacy.html'].map(u => '  <url><loc>' + SITE + u + '</loc></url>'));
fs.writeFileSync(path.join('public', 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' + urls.join('\n') + '\n</urlset>\n');
fs.writeFileSync(path.join('public', 'robots.txt'), 'User-agent: *\nAllow: /\nDisallow: /app\nDisallow: /merchant\nDisallow: /api/\nDisallow: /f/\nDisallow: /c/\nDisallow: /webhooks/\n\nSitemap: ' + SITE + '/sitemap.xml\n');
console.log('site origin:', SITE);

// Optional measurement: Search Console verification tag and Google Analytics 4 (loaded only after the visitor accepts).
const GA_ID = /^G-[A-Z0-9]{6,14}$/.test(process.env.GA_ID || '') ? process.env.GA_ID : '';
const GSC = /^[\w-]{20,100}$/.test(process.env.GSC_TOKEN || '') ? process.env.GSC_TOKEN : '';
const gaSnippet = GA_ID ? `<script>(function(){var ID=${JSON.stringify(GA_ID)},K='alamine-consent',w=window;w.dataLayer=w.dataLayer||[];function gtag(){w.dataLayer.push(arguments)}w.gtag=gtag;
gtag('consent','default',{analytics_storage:'denied',ad_storage:'denied',ad_user_data:'denied',ad_personalization:'denied'});
var loaded=0;function load(){if(loaded)return;loaded=1;var s=document.createElement('script');s.async=1;s.src='https://www.googletagmanager.com/gtag/js?id='+ID;document.head.appendChild(s);gtag('js',new Date());gtag('config',ID,{allow_google_signals:false,allow_ad_personalization_signals:false});}
function grant(){gtag('consent','update',{analytics_storage:'granted'});load();}
var TX={fr:['Nous utilisons un cookie de mesure d\\'audience (Google Analytics) pour améliorer le site. Vous pouvez refuser.','Accepter','Refuser','Mesure d\\'audience'],ar:['نستخدم ملف تعريف ارتباط لقياس الزيارات (Google Analytics) لتحسين الموقع. يمكنك الرفض.','أوافق','أرفض','قياس الزيارات'],en:['We use an audience-measurement cookie (Google Analytics) to improve the site. You can decline.','Accept','Decline','Audience measurement']};
function banner(){var l=document.documentElement.lang,t=TX[l]||TX.ar,d=document.createElement('div');d.setAttribute('role','dialog');d.setAttribute('aria-label',t[3]);d.style.cssText='position:fixed;inset-inline:12px;bottom:12px;z-index:99999;background:#fff;color:#10261B;border:2px solid #1A7F4B;border-radius:16px;padding:14px 16px;display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;box-shadow:0 12px 32px rgba(0,0,0,.2);font:600 15px/1.5 system-ui,sans-serif';
var p=document.createElement('span');p.textContent=t[0];p.style.flex='1 1 240px';var g=document.createElement('div');g.style.cssText='display:flex;gap:8px';
function btn(txt,yes){var b=document.createElement('button');b.type='button';b.textContent=txt;b.style.cssText='min-height:44px;padding:0 20px;border-radius:999px;font:700 15px system-ui,sans-serif;cursor:pointer;border:2px solid #1A7F4B;background:'+(yes?'#1A7F4B':'#fff')+';color:'+(yes?'#fff':'#0F4D32');b.onclick=function(){try{localStorage.setItem(K,yes?'yes':'no')}catch(e){}d.remove();if(yes)grant();};return b}
g.appendChild(btn(t[2],false));g.appendChild(btn(t[1],true));d.appendChild(p);d.appendChild(g);document.body.appendChild(d)}
var c=null;try{c=localStorage.getItem(K)}catch(e){}
if(c==='yes')grant();else if(c!=='no')document.addEventListener('DOMContentLoaded',banner);
var last={};function ev(n,p){var now=Date.now();if(last[n]&&now-last[n]<1000)return;last[n]=now;gtag('event',n,p||{})}
w.addEventListener('alamine:event',function(e){ev(e.detail.name,e.detail.params)});
document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href*="wa.me"]');if(a)ev('click_whatsapp',{link_location:a.id==='wa-lead'?'lead_form':'page'});if(e.target.closest&&e.target.closest('#wa-lead'))ev('generate_lead',{method:'whatsapp'});},true);
document.addEventListener('focusin',function(e){var f=e.target.closest&&e.target.closest('form');if(f&&!f.__s){f.__s=1;ev('form_start',{form_id:f.id||'form'})}});
})();</script>` : '';
const headExtra = (GSC ? '<meta name="google-site-verification" content="' + GSC + '">' : '') + gaSnippet;
if (headExtra) ['index.html', 'fr/index.html', 'en/index.html', 'terms.html', 'privacy.html', ...ARTICLES.map(a => 'fr/' + a.slug + '/index.html')].forEach(f => { const p = path.join('public', f); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('</head>', headExtra + '\n</head>')); });
console.log('measurement:', GA_ID ? 'GA4 ' + GA_ID : 'GA4 off (set GA_ID)', '|', GSC ? 'Search Console tag on' : 'Search Console tag off (set GSC_TOKEN)');
fs.readdirSync('.').filter(f => /^fn-.+\.mjs$/.test(f)).forEach(f => fs.copyFileSync(f, path.join('netlify/functions', f.slice(3))));
let seed = null; try { seed = JSON.parse(fs.readFileSync('seed-users.json', 'utf8')); } catch (e) {}
const wrap = (name, file) => `  ${JSON.stringify(name)}: function (module, exports, require) {\n${fs.readFileSync(file, 'utf8')}\n  },\n`;
const out = `import { createRequire } from 'node:module';
import pg from 'pg';
const nodeRequire = createRequire(import.meta.url);
const cache = {};
const defs = {
${wrap('./logic.cjs', 'logic.cjs')}${wrap('./core.cjs', 'core.cjs')}};
const seed = ${JSON.stringify(seed)};
function req(name) {
  if (name === 'pg') return pg;
  if (name === './seed-users.json') { if (seed) return seed; const e = new Error('no seed'); e.code = 'ENOENT'; throw e; }
  if (defs[name]) { if (!cache[name]) { const m = { exports: {} }; cache[name] = m; defs[name](m, m.exports, req); } return cache[name].exports; }
  return nodeRequire(name);
}
export default req('./core.cjs');
`;
fs.writeFileSync('netlify/functions/lib/core.mjs', out);
console.log('built:', fs.readdirSync('public').length, 'public files,', fs.readdirSync('netlify/functions').filter(f => f.endsWith('.mjs')).length, 'functions + shared server module');
