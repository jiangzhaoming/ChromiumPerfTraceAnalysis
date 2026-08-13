#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {
  DEFAULT_ANALYSIS_OPTIONS,
  analyzeTraceDetails
} = require('./frame_cpu_workload_report');

const METRIC_UNITS = {
  frames_per_second: 'Hz_biggerIsBetter',
  thread_total_all_cpu_time_per_frame: 'unitless_smallerIsBetter',
  thread_raster_cpu_time_per_frame: 'unitless_smallerIsBetter'
};

function usage() {
  console.error([
    'Usage: node batch_frame_cpu_workload_report.js <trace-root | trace.html>',
    '  --label=<label>',
    '  --story=<story>',
    '  [--interaction=<name>]',
    '  [--top-threads=8]',
    '  [--json]',
    '  [--json-out=<path>]',
    '  [--append-jsonl=<path>]',
    '',
    'Recursively analyzes every trace.html below the input root and aggregates',
    'frames_per_second, thread_total_all_cpu_time_per_frame, and',
    'thread_raster_cpu_time_per_frame across runs.'
  ].join('\n'));
  process.exit(1);
}

function parsePositiveInteger(value, flagName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flagName}: ${value}`);
  }
  return parsed;
}

function parseArgs(argv) {
  let input = null;
  const options = {
    label: null,
    story: null,
    interactionName: null,
    topThreads: DEFAULT_ANALYSIS_OPTIONS.topThreads,
    json: false,
    jsonOut: null,
    appendJsonl: null
  };

  for (const arg of argv) {
    if (arg.startsWith('--label=')) {
      options.label = arg.slice('--label='.length);
    } else if (arg.startsWith('--story=')) {
      options.story = arg.slice('--story='.length);
    } else if (arg.startsWith('--interaction=')) {
      options.interactionName = arg.slice('--interaction='.length);
    } else if (arg.startsWith('--top-threads=')) {
      options.topThreads = parsePositiveInteger(
          arg.slice('--top-threads='.length), '--top-threads');
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--json-out=')) {
      options.jsonOut = path.resolve(arg.slice('--json-out='.length));
    } else if (arg.startsWith('--append-jsonl=')) {
      options.appendJsonl = path.resolve(arg.slice('--append-jsonl='.length));
    } else if (arg.startsWith('--')) {
      usage();
    } else if (!input) {
      input = path.resolve(arg);
    } else {
      usage();
    }
  }

  if (!input || !options.label || !options.story) {
    usage();
  }
  return {input, options};
}

function findTraceHtmlFiles(inputPath) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Path does not exist: ${inputPath}`);
  }
  const stat = fs.statSync(inputPath);
  if (stat.isFile()) {
    if (path.basename(inputPath).toLowerCase() !== 'trace.html') {
      throw new Error(`Expected trace.html, got: ${inputPath}`);
    }
    return [path.resolve(inputPath)];
  }

  const found = [];
  const pending = [path.resolve(inputPath)];
  while (pending.length) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase() === 'trace.html') {
        found.push(entryPath);
      }
    }
  }
  return found.sort((left, right) => left.localeCompare(right));
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function std(values) {
  if (values.length < 2) {
    return 0;
  }
  const average = mean(values);
  return Math.sqrt(values.reduce(
      (sum, value) => sum + (value - average) ** 2, 0) / (values.length - 1));
}

function metricsFromAnalysis(analysis) {
  const {exactRows, frameData} = analysis;
  const frameCount = exactRows.length;
  const elapsedUs = frameData.frameSegments.reduce(
      (sum, frame) => sum + frame.frameDurationUs, 0);
  const metrics = [{
    metric: 'frames_per_second',
    unit: METRIC_UNITS.frames_per_second,
    value: frameCount * 1e6 / elapsedUs
  }, {
    metric: 'thread_total_all_cpu_time_per_frame',
    unit: METRIC_UNITS.thread_total_all_cpu_time_per_frame,
    value: exactRows.reduce((sum, row) => sum + row.totalAllUs, 0) /
      frameCount / 1000
  }, {
    metric: 'thread_raster_cpu_time_per_frame',
    unit: METRIC_UNITS.thread_raster_cpu_time_per_frame,
    value: exactRows.reduce((sum, row) => sum + row.rasterUs, 0) /
      frameCount / 1000
  }];
  return metrics;
}

function analyzeTraceBatch(inputPath, options) {
  const tracePaths = findTraceHtmlFiles(inputPath);
  if (tracePaths.length === 0) {
    throw new Error(`No trace.html files found below: ${inputPath}`);
  }

  const runs = [];
  const valuesByMetric = new Map();
  for (const tracePath of tracePaths) {
    const analysis = analyzeTraceDetails(tracePath, {
      interactionName: options.interactionName,
      topThreads: options.topThreads
    });
    const {report} = analysis;
    const metrics = metricsFromAnalysis(analysis);
    for (const metric of metrics) {
      if (!valuesByMetric.has(metric.metric)) {
        valuesByMetric.set(metric.metric, {
          metric: metric.metric,
          unit: metric.unit,
          values: []
        });
      }
      valuesByMetric.get(metric.metric).values.push(metric.value);
    }
    runs.push({
      tracePath,
      selectedFrameCount: report.frameSelection.selectedFrameCount,
      warnings: report.warnings,
      metrics: Object.fromEntries(
          metrics.map(metric => [metric.metric, metric.value]))
    });
  }

  const aggregates = [...valuesByMetric.values()].map(metric => ({
    metric: metric.metric,
    unit: metric.unit,
    mean: mean(metric.values),
    std: std(metric.values),
    n: metric.values.length,
    values: metric.values
  }));

  return {
    rootPath: path.resolve(inputPath),
    label: options.label,
    story: options.story,
    traceCount: runs.length,
    runs,
    aggregates
  };
}

function normalizePathForCompare(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/').toLowerCase();
}

function appendAggregateJsonl(outputPath, report) {
  const sourceRoot = normalizePathForCompare(report.rootPath);
  const records = report.aggregates.map(aggregate => ({
    metric: aggregate.metric,
    story: report.story,
    label: report.label,
    unit: aggregate.unit,
    values: aggregate.values,
    sourceRoot,
    sources: report.runs.map(run => normalizePathForCompare(run.tracePath))
  }));

  let existing = [];
  if (fs.existsSync(outputPath)) {
    existing = fs.readFileSync(outputPath, 'utf8').split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));
  }

  const replacementKeys = new Set(records.map(record =>
    `${record.metric}\0${record.story}\0${record.label}\0${record.sourceRoot}`));
  existing = existing.filter(record => {
    const key =
      `${record.metric}\0${record.story}\0${record.label}\0${record.sourceRoot || ''}`;
    return !replacementKeys.has(key);
  });

  const combined = [...existing, ...records];
  fs.mkdirSync(path.dirname(outputPath), {recursive: true});
  fs.writeFileSync(
      outputPath, combined.map(record => JSON.stringify(record)).join('\n') + '\n');
}

function printReport(report) {
  console.log(`Trace root: ${report.rootPath}`);
  console.log(`Label: ${report.label}`);
  console.log(`Story: ${report.story}`);
  console.log(`Runs: ${report.traceCount}`);
  console.log('');
  console.log('metric'.padEnd(42) + 'mean'.padStart(14) +
    'std'.padStart(14) + 'n'.padStart(6));
  for (const aggregate of report.aggregates) {
    console.log(
        aggregate.metric.padEnd(42) +
        aggregate.mean.toFixed(6).padStart(14) +
        aggregate.std.toFixed(6).padStart(14) +
        String(aggregate.n).padStart(6));
  }
}

function main() {
  const {input, options} = parseArgs(process.argv.slice(2));
  const report = analyzeTraceBatch(input, options);
  if (options.jsonOut) {
    fs.mkdirSync(path.dirname(options.jsonOut), {recursive: true});
    fs.writeFileSync(options.jsonOut, JSON.stringify(report, null, 2));
  }
  if (options.appendJsonl) {
    appendAggregateJsonl(options.appendJsonl, report);
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printReport(report);
}

if (require.main === module) {
  main();
}

module.exports = {
  analyzeTraceBatch,
  appendAggregateJsonl,
  findTraceHtmlFiles,
  metricsFromAnalysis,
  parseArgs
};
