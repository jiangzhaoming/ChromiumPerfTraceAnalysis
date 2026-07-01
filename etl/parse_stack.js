'use strict';
const fs = require('fs');

const html = fs.readFileSync(process.argv[2], 'utf8');
const label = process.argv[3] || process.argv[2];

function stripTags(s) {
  return s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').trim();
}

// Extract a table section by its anchor id (e.g., 'TblSE'). Section runs from <a id='TblSE' to next <a id='Tbl or end.
function section(id) {
  const start = html.indexOf(`<a id='${id}'`);
  if (start < 0) return '';
  let end = html.indexOf(`<a id='Tbl`, start + 5);
  if (end < 0) end = html.length;
  return html.slice(start, end);
}

function rows(sec) {
  const out = [];
  const re = /<tr[^>]*>([\s\S]*?)<\/tr>/g; let m;
  while ((m = re.exec(sec))) {
    const cells = [];
    const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g; let cm;
    while ((cm = cre.exec(m[1]))) cells.push(stripTags(cm[1]));
    if (cells.length) out.push(cells);
  }
  return out;
}

console.log('############ ' + label + ' ############');

// Total samples: from process table (TblP) root row exclusive hits, or sum. Use TblP.
const procRows = rows(section('TblP'));
let total = 0;
for (const r of procRows) { const n = parseInt(r[r.length - 2], 10); if (!isNaN(n) && n > total) total = n; }
console.log('Approx total samples (thread, ~=CPU ms @1kHz):', total);

function printTable(id, title, nameIdx, numIdx, pctIdx, topN) {
  const rs = rows(section(id)).filter(r => r.length > Math.max(nameIdx, numIdx));
  // skip header row (contains 'hits' or 'percent')
  const data = rs.filter(r => !/hit|percent|module name|function name/i.test(r.join(' ')));
  console.log('\n=== ' + title + ' (top ' + topN + ') ===');
  for (const r of data.slice(0, topN)) {
    console.log(`  ${String(r[numIdx]).padStart(5)}  ${String(r[pctIdx]).padStart(7)}  ${r[nameIdx]}`);
  }
}

// TblME: Modules by Exclusive Hits: [module, hits, percent, size, timestamp]
printTable('TblME', 'Modules by EXCLUSIVE hits', 0, 1, 2, 15);
// TblSE: Functions by Exclusive Hits: [function, excl hits, percent, ...]
printTable('TblSE', 'Functions by EXCLUSIVE hits (self CPU)', 0, 1, 2, 30);
// TblSI: Functions by UniInclusive Hits: [function, incl hits, total percent, excl hits, ...]
printTable('TblSI', 'Functions by UNI-INCLUSIVE hits', 0, 1, 2, 40);
