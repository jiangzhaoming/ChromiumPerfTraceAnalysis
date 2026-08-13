'use strict';

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const test = require('node:test');

const PERF_HTML_DIR = path.resolve(__dirname, '..');
const EXAMPLE_DIR = path.join(PERF_HTML_DIR, 'Example_compositor_heavy_animation');
const EXAMPLE_TRACE = path.join(EXAMPLE_DIR, 'trace.html');
const EXAMPLE_RESULTS = path.join(EXAMPLE_DIR, 'results.html');

const {
  decodeTraceHtmlData,
  resolveTraceHtml,
  writeFullTraceJson
} = require('../trace_html');
const {analyzeTrace} = require('../frame_cpu_workload_report');
const {
  analyzeTraceBatch,
  appendAggregateJsonl
} = require('../batch_frame_cpu_workload_report');

function withTempDir(callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-html-test-'));
  try {
    return callback(tempDir);
  } finally {
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
}

test('shared trace decoder selects the largest viewer-data block', () => {
  assert.equal(resolveTraceHtml(EXAMPLE_DIR), EXAMPLE_TRACE);
  const traceData = decodeTraceHtmlData(EXAMPLE_TRACE);
  assert.equal(traceData.blockSummaries.length, 2);
  assert.equal(traceData.selectedBlock.index, 2);
  assert.equal(traceData.selectedBlock.traceEventCount, 146447);
  assert.equal(traceData.traceEvents.length, 146447);
  assert.ok(traceData.selectedTrace.metadata.command_line.includes('SkiaGraphite'));
});

test('full-trace extraction preserves the selected decoded payload', () => {
  withTempDir(tempDir => {
    const outputPath = path.join(tempDir, 'full-trace.json');
    const traceData = decodeTraceHtmlData(EXAMPLE_TRACE);
    const extraction = writeFullTraceJson(EXAMPLE_TRACE, outputPath);
    assert.equal(extraction.traceEvents, traceData.selectedBlock.traceEventCount);
    assert.equal(extraction.sha256, traceData.selectedBlock.sha256);
    assert.deepEqual(fs.readFileSync(outputPath), traceData.selectedBlock.decoded);
  });
});

test('single-trace report retains known example metrics', () => {
  const report = analyzeTrace(EXAMPLE_TRACE);
  assert.equal(report.frameRate.framesPerSecond, 58.975429);
  assert.deepEqual(report.averageTable, [
    {
      metric: 'thread_total_all_cpu_time_per_frame',
      traceHtmlExactMsPerFrame: 5.196,
      etlEstimatedMsPerFrame: null
    },
    {
      metric: 'thread_raster_cpu_time_per_frame',
      traceHtmlExactMsPerFrame: 0.427,
      etlEstimatedMsPerFrame: null
    }
  ]);
});

test('batch report recursively aggregates traces and updates JSONL idempotently', () => {
  withTempDir(tempDir => {
    const report = analyzeTraceBatch(EXAMPLE_DIR, {
      label: 'Example',
      story: 'compositor_heavy_animation',
      interactionName: null,
      topThreads: 8
    });
    assert.equal(report.traceCount, 1);
    assert.equal(report.aggregates.length, 3);
    assert.ok(Math.abs(
        report.aggregates.find(row => row.metric === 'frames_per_second').mean -
        58.97542874875747) < 1e-12);
    assert.ok(Math.abs(
        report.aggregates.find(
            row => row.metric === 'thread_total_all_cpu_time_per_frame').mean -
        5.196473968247807) < 1e-12);

    const storePath = path.join(tempDir, 'metrics.jsonl');
    appendAggregateJsonl(storePath, report);
    appendAggregateJsonl(storePath, report);
    const rows = fs.readFileSync(storePath, 'utf8').trim().split(/\r?\n/)
        .map(line => JSON.parse(line));
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.label === 'Example'));
    assert.ok(rows.every(row => row.values.length === 1));
  });
});

test('summarize_results label override keeps identical inputs in separate buckets', () => {
  withTempDir(tempDir => {
    const script = path.join(PERF_HTML_DIR, 'summarize_results.js');
    const storePath = path.join(tempDir, 'metrics.jsonl');
    for (const label of ['Graphite', 'Ganesh']) {
      const result = spawnSync(process.execPath, [
        script,
        EXAMPLE_RESULTS,
        `--append-jsonl=${storePath}`,
        `--label=${label}`,
        '--quiet'
      ], {encoding: 'utf8'});
      assert.equal(result.status, 0, result.stderr);
    }

    const records = fs.readFileSync(storePath, 'utf8').trim().split(/\r?\n/)
        .map(line => JSON.parse(line));
    assert.deepEqual(new Set(records.map(record => record.label)),
        new Set(['Graphite', 'Ganesh']));
    assert.ok(records.every(record => record.source === EXAMPLE_RESULTS));

    const outputPath = path.join(tempDir, 'summary.json');
    const summary = spawnSync(process.execPath, [
      script,
      storePath,
      '--metric=thread_total_all_cpu_time_per_frame',
      '--baseline=Graphite',
      `--json-out=${outputPath}`
    ], {encoding: 'utf8'});
    assert.equal(summary.status, 0, summary.stderr);
    const rows = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    assert.ok(rows.length > 0);
    assert.ok(rows.every(row => row.stats.Graphite && row.stats.Ganesh));
  });
});

test('HTML-to-ETL bridge preserves trace identity through the shared decoder', () => {
  const script = path.resolve(
      PERF_HTML_DIR, '..', 'perf_html_to_etl', 'map_trace_html_frames_to_etl.js');
  const result = spawnSync(process.execPath, [
    script,
    EXAMPLE_TRACE,
    '--json'
  ], {encoding: 'utf8', maxBuffer: 20 * 1024 * 1024});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.displayEventCount, 566);
  assert.deepEqual(report.traceIdentity.telemetry.labels, ['Graphite_EdgeCanary']);
  assert.ok(report.traceIdentity.runtime.commandLine.includes('SkiaGraphite'));
});
