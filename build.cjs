// Runs on Netlify before deploy. Arranges the flat files into the folders Netlify expects and
// packs the server code (core + logic + seed accounts) into ONE module so nothing can go missing.
const fs = require('fs'), path = require('path');
const pub = ['index.html', 'app.html', 'terms.html', 'privacy.html', '404.html', 'robots.txt'];
fs.mkdirSync('public', { recursive: true }); fs.mkdirSync('netlify/functions/lib', { recursive: true });
pub.forEach(f => fs.copyFileSync(f, path.join('public', f)));
// Pre-render the Arabic text into index.html so search engines, link previews and slow phones see real content before any script runs.
(function prerender() {
  try {
    let html = fs.readFileSync('index.html', 'utf8');
    const a = html.indexOf('var I=function'), e = html.indexOf('\n  }};', a);
    if (a < 0 || e < 0) return;
    const T = new Function(html.slice(a, e + 5) + '; return T;')().ar, esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const faq = Array.from({ length: 10 }, (_, k) => k + 1).map(i => '<details><summary><span data-i18n="q' + i + '"></span><svg class="ic chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><p data-i18n="a' + i + '"></p></details>').join('');
    html = html.replace('<div class="faq" id="faqlist"></div>', '<div class="faq" id="faqlist">' + faq + '</div>');
    let n = 0;
    html = html.replace(/(<(\w+)\b[^>]*\bdata-i18n="(\w+)"[^>]*>)(<\/\2>)/g, (m, open, tag, key, close) => (typeof T[key] === 'string' ? (n++, open + esc(T[key]).replace('{n}', '20') + close) : m));
    html = html.replace(/(<(\w+)\b[^>]*\bdata-unit[^>]*>)(<\/\2>)/g, (m, open, tag, close) => (T.u_da ? open + esc(T.u_da) + close : m));
    fs.writeFileSync(path.join('public', 'index.html'), html); console.log('pre-rendered', n, 'text elements');
  } catch (err) { console.log('pre-render skipped:', err.message); }
})();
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
