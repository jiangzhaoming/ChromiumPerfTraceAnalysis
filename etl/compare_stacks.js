'use strict';
const fs = require('fs');

function parseReport(file) {
  const html = fs.readFileSync(file, 'utf8');
  const stripTags = s => s.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').trim();
  function section(id) {
    const start = html.indexOf(`<a id='${id}'`);
    if (start < 0) return '';
    let end = html.indexOf(`<a id='Tbl`, start + 5);
    if (end < 0) end = html.length;
    return html.slice(start, end);
  }
  function rows(sec) {
    const out = []; const re = /<tr[^>]*>([\s\S]*?)<\/tr>/g; let m;
    while ((m = re.exec(sec))) {
      const cells = []; const cre = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g; let cm;
      while ((cm = cre.exec(m[1]))) cells.push(stripTags(cm[1]));
      if (cells.length) out.push(cells);
    }
    return out;
  }
  function tableMap(id, nameIdx, numIdx) {
    const m = new Map();
    for (const r of rows(section(id))) {
      if (r.length <= Math.max(nameIdx, numIdx)) continue;
      const n = parseInt(r[numIdx], 10); if (isNaN(n)) continue;
      const name = r[nameIdx]; if (!name || /hits|percent|module name|function name/i.test(name)) continue;
      m.set(name, (m.get(name) || 0) + n);
    }
    return m;
  }
  const procRows = rows(section('TblP'));
  let total = 0; for (const r of procRows) { const n = parseInt(r[r.length - 2], 10); if (!isNaN(n) && n > total) total = n; }
  return {
    total,
    moduleExcl: tableMap('TblME', 0, 1),
    funcExcl: tableMap('TblSE', 0, 1),
    funcIncl: tableMap('TblSI', 0, 1),
  };
}

const g = parseReport(process.argv[2]);   // ganesh
const gr = parseReport(process.argv[3]);  // graphite
console.log(`Ganesh total samples=${g.total}   Graphite total samples=${gr.total}   delta=+${gr.total - g.total}`);

function deltaTable(title, gMap, grMap, topN) {
  const keys = new Set([...gMap.keys(), ...grMap.keys()]);
  const rows = [...keys].map(k => ({ k, g: gMap.get(k) || 0, gr: grMap.get(k) || 0 }));
  rows.forEach(r => r.d = r.gr - r.g);
  rows.sort((a, b) => b.d - a.d);
  console.log(`\n===== ${title}: sorted by (Graphite - Ganesh) =====`);
  console.log('  dGr-Gn   Ganesh  Graphite  name');
  for (const r of rows.slice(0, topN)) console.log(`  ${(r.d >= 0 ? '+' : '') + r.d}`.padEnd(9) + `${String(r.g).padStart(6)}  ${String(r.gr).padStart(7)}  ${r.k}`);
}

deltaTable('MODULE exclusive (self CPU)', g.moduleExcl, gr.moduleExcl, 15);
deltaTable('FUNCTION exclusive (self CPU)', g.funcExcl, gr.funcExcl, 30);

// Key inclusive functions side by side
const keyFns = [
  'SwapBuffersInternal', 'SkiaOutputDevice::Submit', 'PostSubmit', 'ScheduleOverlays',
  'DXGISwapChainImageBacking::Present', 'Present1', 'NDXGI::CDevice::Present', 'FinishPaintRenderPass',
  'NativeQueueSubmit', 'QueueBase::SubmitInternal', 'd3d11::Queue::SubmitImpl', 'CommandBuffer::Execute',
  'DawnQueueManager', 'GraphiteSharedContext', 'FlushAndSubmit', 'GrDrawingManager::flush',
  'GrDirectContext::flush', 'OpsTask::onExecute', 'DComp', 'Reshape', 'updateState'
];
console.log('\n===== KEY functions by UNI-INCLUSIVE (samples) Ganesh vs Graphite =====');
for (const fn of keyFns) {
  let gv = 0, grv = 0;
  for (const [k, v] of g.funcIncl) if (k.includes(fn)) gv = Math.max(gv, v);
  for (const [k, v] of gr.funcIncl) if (k.includes(fn)) grv = Math.max(grv, v);
  if (gv || grv) console.log(`  ${fn.padEnd(38)} Ganesh ${String(gv).padStart(5)}  Graphite ${String(grv).padStart(5)}  d=${(grv - gv >= 0 ? '+' : '') + (grv - gv)}`);
}
