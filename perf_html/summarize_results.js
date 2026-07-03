'use strict';
// Summarize a Telemetry results.html into a per-story / per-metric table across
// result labels (e.g. Ganesh / Graphite / GraphiteNoDelayFlush), with deltas vs a
// baseline label. Reads the histogram-set JSON embedded at the end of results.html.
//
// Usage:
//   node summarize_results.js <results.html | dir> [--metric=a,b] [--all]
//        [--baseline=<label>] [--stories=<substr>] [--sort=delta|metric|story]
//        [--csv-out=out.csv] [--json-out=out.json]
//
// Defaults: metrics = thread_total_all_cpu_time_per_frame, thread_raster_cpu_time_per_frame;
//           baseline = "Graphite" if present else the first label.

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const o = { metrics: ['thread_total_all_cpu_time_per_frame', 'thread_raster_cpu_time_per_frame'],
    all: false, baseline: null, stories: null, sort: 'metric', csvOut: null, jsonOut: null, input: null };
  for (const a of argv) {
    if (a === '--all') o.all = true;
    else if (a.startsWith('--metric=')) o.metrics = a.slice(9).split(',').map(s => s.trim()).filter(Boolean);
    else if (a.startsWith('--baseline=')) o.baseline = a.slice(11);
    else if (a.startsWith('--stories=')) o.stories = a.slice(10);
    else if (a.startsWith('--sort=')) o.sort = a.slice(7);
    else if (a.startsWith('--csv-out=')) o.csvOut = a.slice(10);
    else if (a.startsWith('--json-out=')) o.jsonOut = a.slice(11);
    else if (!a.startsWith('--')) o.input = a;
  }
  return o;
}

function resolveInput(input) {
  if (!input) throw new Error('Provide a results.html path or a directory containing results.html');
  let p = path.resolve(input);
  if (fs.statSync(p).isDirectory()) p = path.join(p, 'results.html');
  if (!fs.existsSync(p)) throw new Error('results.html not found: ' + p);
  return p;
}

// Extract the embedded histogram/diagnostic JSON objects (one per line near the end).
function loadHistograms(file) {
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
  const resolve = d => {
    if (d === undefined || d === null) return undefined;
    if (typeof d === 'string') { const g = diags.get(d); return g ? (g.values || null) : null; }
    if (d.values) return d.values;
    return null;
  };
  const first = d => { const v = resolve(d); return Array.isArray(v) && v.length ? v[0] : undefined; };
  return { hists, first };
}

function mean(a) { return a.reduce((s, x) => s + x, 0) / a.length; }

function main() {
  const opt = parseArgs(process.argv.slice(2));
  const file = resolveInput(opt.input);
  const { hists, first } = loadHistograms(file);

  // rows[metric][story][label] = { values:[], unit }
  const data = new Map();
  const labelSet = new Set();
  const unitOf = new Map();
  for (const h of hists) {
    if (!opt.all && !opt.metrics.some(m => h.name.includes(m))) continue;
    const label = first(h.diagnostics.labels) ?? '(nolabel)';
    const story = first(h.diagnostics.stories) ?? '(all)';
    if (opt.stories && !String(story).includes(opt.stories)) continue;
    const vals = Array.isArray(h.sampleValues) ? h.sampleValues
      : (Array.isArray(h.running) ? [h.running[3]] : []);
    if (!vals.length) continue;
    labelSet.add(label);
    unitOf.set(h.name, h.unit);
    if (!data.has(h.name)) data.set(h.name, new Map());
    const byStory = data.get(h.name);
    if (!byStory.has(story)) byStory.set(story, new Map());
    const byLabel = byStory.get(story);
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(...vals);
  }

  if (!data.size) { console.error('No matching metrics found. Try --all or --metric=<substr>.'); process.exit(2); }

  // Label ordering: baseline first, then a canonical order, then the rest.
  const labels = [...labelSet];
  const canonical = ['Ganesh', 'Graphite', 'GraphiteNoDelayFlush'];
  let baseline = opt.baseline || (labels.includes('Graphite') ? 'Graphite' : labels[0]);
  if (!labels.includes(baseline)) baseline = labels[0];
  const ordered = [baseline, ...labels.filter(l => l !== baseline)
    .sort((a, b) => (canonical.indexOf(a) + 1 || 99) - (canonical.indexOf(b) + 1 || 99) || a.localeCompare(b))];

  console.log('Results: ' + file);
  console.log('Labels : ' + ordered.join(', ') + '   (baseline: ' + baseline + ')');
  console.log('Note   : units are *_smallerIsBetter for these metrics -> negative Delta% = improvement.\n');

  const csvRows = [['metric', 'story', ...ordered.map(l => l + '_mean'),
    ...ordered.filter(l => l !== baseline).map(l => l + '_deltaPct')]];
  const jsonOut = [];

  for (const [metric, byStory] of data) {
    console.log('### ' + metric + '  (' + (unitOf.get(metric) || '') + ')');
    const others = ordered.filter(l => l !== baseline);
    const head = ['story'.padEnd(38)]
      .concat(ordered.map(l => l.slice(0, 12).padStart(13)))
      .concat(others.map(l => (l.slice(0, 9) + ' Δ%').padStart(14)));
    console.log(head.join(''));

    const storyMeans = new Map(); // label -> [means across stories]
    const rows = [...byStory.entries()].map(([story, byLabel]) => {
      const means = {}; ordered.forEach(l => { means[l] = byLabel.has(l) ? mean(byLabel.get(l)) : null; });
      const base = means[baseline];
      const deltas = {}; others.forEach(l => {
        deltas[l] = (means[l] != null && base != null && base !== 0) ? (means[l] - base) / base * 100 : null;
      });
      ordered.forEach(l => { if (means[l] != null) { if (!storyMeans.has(l)) storyMeans.set(l, []); storyMeans.get(l).push(means[l]); } });
      return { story, means, deltas };
    });

    if (opt.sort === 'story') rows.sort((a, b) => a.story.localeCompare(b.story));
    else if (opt.sort === 'delta') rows.sort((a, b) => (a.deltas[others[others.length - 1]] ?? 0) - (b.deltas[others[others.length - 1]] ?? 0));

    const fmt = v => v == null ? '-'.padStart(13) : v.toFixed(3).padStart(13);
    const fmtd = v => v == null ? '-'.padStart(14) : ((v >= 0 ? '+' : '') + v.toFixed(1) + '%').padStart(14);
    for (const r of rows) {
      console.log([r.story.slice(0, 37).padEnd(38)]
        .concat(ordered.map(l => fmt(r.means[l])))
        .concat(others.map(l => fmtd(r.deltas[l]))).join(''));
      csvRows.push([metric, r.story, ...ordered.map(l => r.means[l] ?? ''), ...others.map(l => r.deltas[l] ?? '')]);
      jsonOut.push({ metric, story: r.story, unit: unitOf.get(metric), means: r.means, deltaPct: r.deltas });
    }
    // Aggregate row: unweighted mean of per-story means.
    const aggMeans = {}; ordered.forEach(l => { aggMeans[l] = storyMeans.has(l) ? mean(storyMeans.get(l)) : null; });
    const aggBase = aggMeans[baseline];
    console.log(('AVG (' + rows.length + ' stories)').slice(0, 37).padEnd(38)
      + ordered.map(l => fmt(aggMeans[l])).join('')
      + others.map(l => fmtd((aggMeans[l] != null && aggBase) ? (aggMeans[l] - aggBase) / aggBase * 100 : null)).join(''));
    console.log('');
    csvRows.push([metric, 'AVG', ...ordered.map(l => aggMeans[l] ?? ''),
      ...others.map(l => (aggMeans[l] != null && aggBase) ? (aggMeans[l] - aggBase) / aggBase * 100 : '')]);
  }

  if (opt.csvOut) { fs.writeFileSync(opt.csvOut, csvRows.map(r => r.join(',')).join('\n')); console.log('CSV  -> ' + opt.csvOut); }
  if (opt.jsonOut) { fs.writeFileSync(opt.jsonOut, JSON.stringify(jsonOut, null, 2)); console.log('JSON -> ' + opt.jsonOut); }
}

main();
