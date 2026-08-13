'use strict';
// Summarize Telemetry perf results across result labels (e.g. Ganesh / Graphite /
// GraphiteNoDelayFlush) with mean, std and delta vs a baseline.
//
// Two input kinds (auto-detected):
//   * a Telemetry results.html (reads the embedded histogram-set JSON), or
//   * a .jsonl metrics store produced by this script's --append-jsonl mode.
//
// Modes:
//   Report (default): print a per-metric / per-story table (mean +/- std) with delta%.
//   Append (--append-jsonl=store.jsonl): extract raw (metric,story,label,unit,values)
//       records from a results.html and append them to the store; use --quiet to skip
//       the table. This is how per-story harness runs accumulate results while the big
//       results.html artifacts are deleted between stories.
//
// Usage:
//   node summarize_results.js <results.html | dir | store.jsonl>
//        [--metric=a,b | --all] [--baseline=<label>] [--stories=<substr>]
//        [--label=<override-label>]
//        [--sort=delta|metric|story] [--append-jsonl=store.jsonl] [--quiet]
//        [--csv-out=out.csv] [--json-out=out.json]

const fs = require('fs');
const path = require('path');

const DEFAULT_METRICS = ['thread_total_all_cpu_time_per_frame', 'thread_raster_cpu_time_per_frame'];

function parseArgs(argv) {
  const o = { metrics: null, all: false, baseline: null, stories: null, sort: 'metric',
    label: null, appendJsonl: null, quiet: false, csvOut: null, jsonOut: null, input: null };
  for (const a of argv) {
    if (a === '--all') o.all = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a.startsWith('--metric=')) o.metrics = a.slice(9).split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--baseline=')) o.baseline = a.slice(11);
    else if (a.startsWith('--stories=')) o.stories = a.slice(10);
    else if (a.startsWith('--label=')) o.label = a.slice(8);
    else if (a.startsWith('--sort=')) o.sort = a.slice(7);
    else if (a.startsWith('--append-jsonl=')) o.appendJsonl = a.slice(15);
    else if (a.startsWith('--csv-out=')) o.csvOut = a.slice(10);
    else if (a.startsWith('--json-out=')) o.jsonOut = a.slice(11);
    else if (!a.startsWith('--')) o.input = a;
  }
  return o;
}

function resolveInput(input) {
  if (!input) throw new Error('Provide a results.html, a directory, or a .jsonl store.');
  let p = path.resolve(input);
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'results.html');
  if (!fs.existsSync(p)) throw new Error('input not found: ' + p);
  return p;
}

// Records: { metric, story, label, unit, values:[...] }
function loadFromResultsHtml(file) {
  const objs = [];
  for (let ln of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    let s = ln.trim();
    if (!s.startsWith('{') && !s.startsWith('<!--{')) continue;
    s = s.replace(/^<!--/, '').replace(/-->.*$/, '').trim();
    if (!s.startsWith('{') || !s.endsWith('}')) continue;
    try { objs.push(JSON.parse(s)); } catch (_) {}
  }
  const diags = new Map();
  const hists = [];
  for (const o of objs) {
    if (o.guid && o.type) diags.set(o.guid, o);
    else if (o.name && o.diagnostics) hists.push(o);
  }
  const firstVal = d => {
    if (d === undefined || d === null) return undefined;
    let v = d;
    if (typeof d === 'string') { const g = diags.get(d); v = g ? g.values : undefined; }
    else if (d.values) v = d.values;
    return Array.isArray(v) && v.length ? v[0] : undefined;
  };
  const recs = [];
  for (const h of hists) {
    const values = Array.isArray(h.sampleValues) ? h.sampleValues
      : (Array.isArray(h.running) ? [h.running[3]] : []);
    if (!values.length) continue;
    recs.push({
      metric: h.name, unit: h.unit,
      label: firstVal(h.diagnostics.labels) ?? '(nolabel)',
      story: firstVal(h.diagnostics.stories) ?? '(all)',
      values,
      source: path.resolve(file)
    });
  }
  return recs;
}

function loadFromStore(file) {
  const recs = [];
  for (const ln of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = ln.trim();
    if (!s.startsWith('{')) continue;
    try {
      const r = JSON.parse(s);
      if (r.metric && Array.isArray(r.values)) recs.push(r);
    } catch (_) {}
  }
  return recs;
}

function mean(a) { return a.reduce((s, x) => s + x, 0) / a.length; }
function std(a) { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1)); }
// Geometric mean / geometric std over positive values (multiplicative spread factor >= 1).
function geoMean(a) { const p = a.filter(x => x > 0); if (!p.length) return null; return Math.exp(p.reduce((s, x) => s + Math.log(x), 0) / p.length); }
function geoStd(a) { const p = a.filter(x => x > 0); if (p.length < 2) return 1; const lm = p.reduce((s, x) => s + Math.log(x), 0) / p.length; return Math.exp(Math.sqrt(p.reduce((s, x) => s + (Math.log(x) - lm) ** 2, 0) / (p.length - 1))); }

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const file = resolveInput(opt.input);
  const isStore = file.toLowerCase().endsWith('.jsonl');
  let records = isStore ? loadFromStore(file) : loadFromResultsHtml(file);
  if (opt.label) {
    records = records.map(record => ({...record, label: opt.label}));
  }

  // Append mode: persist ALL records (unfiltered) to the store, then optionally stop.
  if (opt.appendJsonl) {
    const out = records.map(r => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
    fs.appendFileSync(opt.appendJsonl, out);
    if (!opt.quiet) console.error(`[append] +${records.length} records -> ${opt.appendJsonl}`);
    if (opt.quiet) return;
  }

  // Report mode.
  const metricFilter = opt.all ? null : (opt.metrics || DEFAULT_METRICS);
  const data = new Map();       // metric -> story -> label -> values[]
  const labelSet = new Set();
  const unitOf = new Map();
  for (const r of records) {
    if (metricFilter && !metricFilter.some(m => r.metric.includes(m))) continue;
    if (opt.stories && !String(r.story).includes(opt.stories)) continue;
    labelSet.add(r.label); unitOf.set(r.metric, r.unit);
    if (!data.has(r.metric)) data.set(r.metric, new Map());
    const byStory = data.get(r.metric);
    if (!byStory.has(r.story)) byStory.set(r.story, new Map());
    const byLabel = byStory.get(r.story);
    if (!byLabel.has(r.label)) byLabel.set(r.label, []);
    byLabel.get(r.label).push(...r.values);
  }
  if (!data.size) { console.error('No matching metrics (try --all or --metric=<substr>).'); process.exit(2); }

  const labels = [...labelSet];
  const canonical = ['Ganesh', 'Graphite', 'GraphiteNoDelayFlush'];
  let baseline = opt.baseline || (labels.includes('Ganesh') ? 'Ganesh' : labels[0]);
  if (!labels.includes(baseline)) baseline = labels[0];
  const others = labels.filter(l => l !== baseline)
    .sort((a, b) => (canonical.indexOf(a) + 1 || 99) - (canonical.indexOf(b) + 1 || 99) || a.localeCompare(b));
  const ordered = [baseline, ...others];

  console.log('Source : ' + file);
  console.log('Labels : ' + ordered.join(', ') + '   (baseline: ' + baseline + ')');
  console.log('Cells  : per-story = mean +/- std (n) over repeats.  AVG = GEOMETRIC mean xGSD across');
  console.log('         stories (positive values).  Delta% is candidate vs baseline; interpret direction from the unit.\n');

  const SW = 34, MW = 20, DW = 14;
  const csv = [['metric', 'story', 'label', 'mean', 'std', 'n', 'deltaPctVsBaseline']];
  const jsonOut = [];

  for (const [metric, byStory] of data) {
    console.log('### ' + metric + '  (' + (unitOf.get(metric) || '') + ')');
    console.log('story'.padEnd(SW) + ordered.map(l => l.slice(0, MW - 2).padStart(MW)).join('')
      + others.map(l => (l.slice(0, DW - 4) + ' d%').padStart(DW)).join(''));

    const perLabelStoryMeans = new Map();
    const rows = [...byStory.entries()].map(([story, byLabel]) => {
      const stat = {};
      ordered.forEach(l => { stat[l] = byLabel.has(l) ? { m: mean(byLabel.get(l)), s: std(byLabel.get(l)), n: byLabel.get(l).length } : null; });
      const base = stat[baseline];
      const delta = {};
      others.forEach(l => { delta[l] = (stat[l] && base && base.m !== 0) ? (stat[l].m - base.m) / base.m * 100 : null; });
      ordered.forEach(l => { if (stat[l]) { if (!perLabelStoryMeans.has(l)) perLabelStoryMeans.set(l, []); perLabelStoryMeans.get(l).push(stat[l].m); } });
      return { story, stat, delta };
    });

    if (opt.sort === 'story') rows.sort((a, b) => a.story.localeCompare(b.story));
    else if (opt.sort === 'delta' && others.length) rows.sort((a, b) => (a.delta[others[others.length - 1]] ?? 0) - (b.delta[others[others.length - 1]] ?? 0));

    const cell = st => st == null ? '-'.padStart(MW) : (st.m.toFixed(3) + '\u00B1' + st.s.toFixed(3) + '(' + st.n + ')').padStart(MW);
    const dcell = d => d == null ? '-'.padStart(DW) : ((d >= 0 ? '+' : '') + d.toFixed(1)).padStart(DW);
    for (const r of rows) {
      console.log(r.story.slice(0, SW - 1).padEnd(SW)
        + ordered.map(l => cell(r.stat[l])).join('')
        + others.map(l => dcell(r.delta[l])).join(''));
      ordered.forEach(l => { if (r.stat[l]) { csv.push([metric, r.story, l, r.stat[l].m, r.stat[l].s, r.stat[l].n, l === baseline ? '' : (r.delta[l] ?? '')]); } });
      jsonOut.push({ metric, story: r.story, unit: unitOf.get(metric),
        stats: Object.fromEntries(ordered.filter(l => r.stat[l]).map(l => [l, r.stat[l]])),
        deltaPct: r.delta });
    }
    // AVG across stories: GEOMETRIC mean (xGSD) of the per-story means (positive values only).
    const gcell = a => a == null ? '-'.padStart(MW) : (a.g.toFixed(3) + 'x' + a.gsd.toFixed(2) + '(' + a.n + ')').padStart(MW);
    const avg = {};
    ordered.forEach(l => {
      const sm = (perLabelStoryMeans.get(l) || []).filter(x => x > 0);
      avg[l] = sm.length ? { g: geoMean(sm), gsd: geoStd(sm), n: sm.length } : null;
    });
    const aBase = avg[baseline];
    console.log(('AVG geomean (' + rows.length + ' stories)').slice(0, SW - 1).padEnd(SW)
      + ordered.map(l => gcell(avg[l])).join('')
      + others.map(l => (avg[l] && aBase && aBase.g) ? dcell((avg[l].g - aBase.g) / aBase.g * 100) : '-'.padStart(DW)).join('') + '\n');
    ordered.forEach(l => { if (avg[l]) csv.push([metric, 'AVG(geomean)', l, avg[l].g, avg[l].gsd, avg[l].n, l === baseline ? '' : ((aBase && aBase.g) ? (avg[l].g - aBase.g) / aBase.g * 100 : '')]); });
  }

  if (opt.csvOut) { fs.writeFileSync(opt.csvOut, csv.map(r => r.join(',')).join('\n')); console.log('CSV  -> ' + opt.csvOut); }
  if (opt.jsonOut) { fs.writeFileSync(opt.jsonOut, JSON.stringify(jsonOut, null, 2)); console.log('JSON -> ' + opt.jsonOut); }
}

if (require.main === module) {
  main();
}

module.exports = {
  loadFromResultsHtml,
  loadFromStore,
  parseArgs,
  resolveInput
};
