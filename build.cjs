// Runs on Netlify before deploy: arranges the flat files into the folders Netlify expects.
const fs = require('fs'), path = require('path');
const pub = ['index.html', 'app.html', 'terms.html', 'privacy.html', '404.html', 'robots.txt'];
fs.mkdirSync('public', { recursive: true }); fs.mkdirSync('netlify/functions', { recursive: true });
pub.forEach(f => fs.copyFileSync(f, path.join('public', f)));
fs.readdirSync('.').filter(f => /^fn-.+\.mjs$/.test(f)).forEach(f => fs.copyFileSync(f, path.join('netlify/functions', f.slice(3))));
console.log('built:', fs.readdirSync('public').length, 'public files,', fs.readdirSync('netlify/functions').length, 'functions');
