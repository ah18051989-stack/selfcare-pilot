// Static guard for the Arabic interface: the stylesheet must keep the mixed-content rules
// (unicode-bidi: plaintext for text blocks, LTR isolation for numbers/codes) and the
// language switch must set dir on the document. Run: node scripts/rtl-check.mjs
import fs from 'node:fs';

const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const header = fs.readFileSync(new URL('../src/views/partials/header.ejs', import.meta.url), 'utf8');
const login = fs.readFileSync(new URL('../src/views/login.ejs', import.meta.url), 'utf8');
const settings = fs.readFileSync(new URL('../src/views/settings.ejs', import.meta.url), 'utf8');

const checks = [
  ['text blocks take their own direction', /\[dir="rtl"\][\s\S]{0,400}unicode-bidi:\s*plaintext/.test(css)],
  ['numbers, dates and codes stay LTR', /unicode-bidi:\s*isolate/.test(css)],
  ['the document carries lang and dir', /<html lang="<%= locale %>" dir="<%= dir %>">/.test(header)],
  ['login fields take the direction of what is typed', (login.match(/dir="auto"/g) || []).length >= 2],
  ['settings fields take the direction of what is typed', (settings.match(/dir="auto"/g) || []).length >= 3],
];

let bad = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) bad += 1;
}
console.log(bad ? `FAILED: ${bad} check(s)` : 'CLEAN: Arabic mixed-content rules in place');
process.exit(bad ? 1 : 0);
