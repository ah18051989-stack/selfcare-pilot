// بيلفّ النصوص الثابتة في قالب EJS بـ t() ويزوّد المفاتيح الجديدة على en.js
// الاستخدام: node scripts/i18n-wrap.mjs src/views/x.ejs --prefix x [--dry]
import fs from 'node:fs';

const file = process.argv[2];
const prefix = (process.argv.includes('--prefix') ? process.argv[process.argv.indexOf('--prefix') + 1] : null) || 'ui';
const dry = process.argv.includes('--dry');

const enPath = 'src/i18n/en.js';
const enSrc = fs.readFileSync(enPath, 'utf8');
const en = (await import('../src/i18n/en.js?t=' + Date.now())).default;
const byValue = new Map(Object.entries(en).map(([k, v]) => [v, k]));

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'text';

let src = fs.readFileSync(file, 'utf8');
// نكمّم مناطق الكود والـ attributes عشان اللف ما يدخلش جواها
const masked = src.replace(/<%[\s\S]*?%>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, (m) => '\u0000'.repeat(m.length));
if (masked.length !== src.length) throw new Error('mask length mismatch');

const pieces = [];
const re = />([^<>\u0000]+)</g;
let m;
while ((m = re.exec(masked))) {
  const text = m[1];
  const raw = text.trim();
  if (!raw) continue;
  if (!/[A-Za-z]{3}/.test(raw)) continue;
  if (/[%{}=]/.test(raw)) continue;
  if (raw.length > 260) continue;
  pieces.push({ start: m.index + 1, end: m.index + 1 + text.length, raw, lead: text.match(/^\s*/)[0], trail: text.match(/\s*$/)[0] });
}

const added = [];
let out = '';
let i = 0;
for (const p of pieces) {
  let key = byValue.get(p.raw);
  if (!key) {
    key = `${prefix}.${slug(p.raw)}`;
    let n = 2;
    while (en[key] && en[key] !== p.raw) key = `${prefix}.${slug(p.raw)}_${n++}`;
    if (!en[key]) { en[key] = p.raw; byValue.set(p.raw, key); added.push([key, p.raw]); }
  }
  out += src.slice(i, p.start) + p.lead + `<%= t('${key}') %>` + p.trail;
  i = p.end;
}
out += src.slice(i);

if (!dry) {
  if (added.length) {
    const trimmed = enSrc.trimEnd();
    const cut = trimmed.lastIndexOf('}');
    const body = added.map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n');
    fs.writeFileSync(enPath, trimmed.slice(0, cut) + body + '\n' + trimmed.slice(cut) + '\n');
  }
  fs.writeFileSync(file, out);
}
console.log(JSON.stringify({ file, wrapped: pieces.length, added: added.length, addedKeys: added.map(([k]) => k) }, null, 1));
