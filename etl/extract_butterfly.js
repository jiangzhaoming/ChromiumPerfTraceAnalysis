'use strict';
const fs = require('fs');
const html = fs.readFileSync(process.argv[2], 'utf8');
const needle = process.argv[3];
const stripTags = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

const start = html.indexOf("<a id='TblSN'");
let end = html.indexOf("</body>", start); if (end < 0) end = html.length;
const sec = html.slice(start, end);

const frags = sec.split('<tr');
const parsed = [];
for (const f of frags) {
  const clsM = f.match(/^[^>]*class='([^']*)'/);
  const cls = clsM ? clsM[1] : '';
  const cells = []; const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g; let cm;
  while ((cm = cre.exec(f))) cells.push(stripTags(cm[1]));
  if (cells.length) parsed.push({ cls, cells });
}

const blocks = [];
let cur = null;
for (const r of parsed) {
  const c0 = r.cells[0] || '';
  const isArrow = c0.startsWith('-->') || c0.startsWith('<--') || c0.includes('***itself***');
  const isHeader = !isArrow && c0.includes('!') && r.cells.length >= 5;
  if (isHeader) { cur = { header: r, callers: [], callees: [], self: null }; blocks.push(cur); }
  else if (cur) {
    if (c0.startsWith('-->')) cur.callees.push(r);
    else if (c0.startsWith('<--')) cur.callers.push(r);
    else if (c0.includes('***itself***')) cur.self = r;
  }
}

let printed = 0;
for (const b of blocks) {
  if (!b.header.cells[0].includes(needle)) continue;
  const h = b.header.cells;
  console.log(`\n#### ${h[0]}   inclusive=${h[1]} total%=${h[2]} exclusive=${h[4]}`);
  if (b.callers.length) {
    console.log('   CALLERS (<--):');
    for (const r of b.callers) console.log(`     incl=${String(r.cells[1]).padStart(5)} parent%=${String(r.cells[3]).padStart(7)}  ${r.cells[0].replace(/^<--\s*/, '')}`);
  }
  if (b.callees.length) {
    console.log('   CALLEES (-->):');
    for (const r of b.callees) console.log(`     incl=${String(r.cells[1]).padStart(5)} parent%=${String(r.cells[3]).padStart(7)}  ${r.cells[0].replace(/^-->\s*/, '')}`);
  }
  if (++printed >= 8) break;
}
if (!printed) console.log('(no block matched "' + needle + '")');
