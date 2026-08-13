#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CATEGORY_MATCHERS = {
  total_all: () => true,
  raster: ({threadName}) =>
    threadName === 'ThreadPoolForegroundWorker' ||
    (threadName || '').includes('CompositorTileWorker')
};

const GESTURE_EVENT = 'SyntheticGestureController::running';
const INTERACTION_RECORD_REGEXP = /^Interaction\.([^/]+)(\/[^/]*)?$/;
const MIN_DISPLAY_EVENTS_PER_SEGMENT = 10;

function usage() {
  console.error([
    'Usage: node frame_cpu_workload_report.js <trace-or-dir>',
    '  [--interaction=<name>]',
    '  [--frame-start=0]',
    '  [--frame-limit=<count>]',
    '  [--etl-json=<map-summary.json>]',
    '  [--top-threads=8]',
    '  [--json]',
    '  [--json-out=<path>]',
    '  [--csv-out=<path>]',
    '  [--append-jsonl=<path> --label=<label> --story=<story>]',
    '',
    'The optional --etl-json input should be a cached JSON file produced by',
    'map_trace_html_frames_to_etl.js with etlPerFrameCpuMetrics present.',
    '',
    '--append-jsonl writes one idempotent frames_per_second record per trace.',
    '--label and --story are required with --append-jsonl.'
  ].join('\n'));
  process.exit(1);
}

function parseInteger(value, flagName) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flagName}: ${value}`);
  }
  return parsed;
}

function parseArgs(argv) {
  const positional = [];
  const options = {
    interactionName: null,
    frameStart: 0,
    frameLimit: null,
    etlJsonPath: null,
    topThreads: 8,
    json: false,
    jsonOutPath: null,
    csvOutPath: null,
    appendJsonlPath: null,
    label: null,
    story: null
  };

  for (const arg of argv) {
    if (arg.startsWith('--interaction=')) {
      options.interactionName = arg.substring('--interaction='.length);
    } else if (arg.startsWith('--frame-start=')) {
      options.frameStart = parseInteger(arg.substring('--frame-start='.length), '--frame-start');
    } else if (arg.startsWith('--frame-limit=')) {
      options.frameLimit = parseInteger(arg.substring('--frame-limit='.length), '--frame-limit');
    } else if (arg.startsWith('--etl-json=')) {
      options.etlJsonPath = path.resolve(arg.substring('--etl-json='.length));
    } else if (arg.startsWith('--top-threads=')) {
      const count = parseInteger(arg.substring('--top-threads='.length), '--top-threads');
      options.topThreads = Math.max(1, count);
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--json-out=')) {
      options.jsonOutPath = path.resolve(arg.substring('--json-out='.length));
    } else if (arg.startsWith('--csv-out=')) {
      options.csvOutPath = path.resolve(arg.substring('--csv-out='.length));
    } else if (arg.startsWith('--append-jsonl=')) {
      options.appendJsonlPath = path.resolve(arg.substring('--append-jsonl='.length));
    } else if (arg.startsWith('--label=')) {
      options.label = arg.substring('--label='.length);
    } else if (arg.startsWith('--story=')) {
      options.story = arg.substring('--story='.length);
    } else if (arg.startsWith('--')) {
      usage();
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) {
    usage();
  }
  if (options.appendJsonlPath && (!options.label || !options.story)) {
    throw new Error('--label and --story are required with --append-jsonl');
  }
  if (options.appendJsonlPath && (options.frameStart !== 0 || options.frameLimit !== null)) {
    throw new Error('--append-jsonl records a full test run and cannot be combined with --frame-start/--frame-limit');
  }

  return {
    tracePath: resolveTraceHtml(positional[0]),
    options
  };
}

function resolveTraceHtml(inputPath) {
  const resolved = path.resolve(inputPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    const htmlPath = path.join(resolved, 'trace.html');
    if (!fs.existsSync(htmlPath)) {
      throw new Error(`Directory does not contain trace.html: ${resolved}`);
    }
    return htmlPath;
  }

  if (path.extname(resolved).toLowerCase() !== '.html') {
    throw new Error(`Expected an HTML trace file or a directory containing trace.html: ${resolved}`);
  }

  return resolved;
}

function decodeTraceHtml(traceHtmlPath) {
  const html = fs.readFileSync(traceHtmlPath, 'utf8');
  const viewerDataPattern = /<script id="viewer-data" type=".*?">([\s\S]*?)<\/script>/g;
  const traces = [];
  let match;

  while ((match = viewerDataPattern.exec(html))) {
    let text = match[1];
    while (text[0] === '\n' || text[0] === '\r') {
      text = text.slice(1);
    }
    const zipped = Buffer.from(text.trim(), 'base64');
    const jsonText = zlib.gunzipSync(zipped).toString('utf8');
    traces.push(JSON.parse(jsonText));
  }

  const traceEventsContainer = traces
      .filter(trace => Array.isArray(trace.traceEvents))
      .sort((left, right) => right.traceEvents.length - left.traceEvents.length)[0];
  if (!traceEventsContainer) {
    throw new Error(`Could not find traceEvents in ${traceHtmlPath}`);
  }

  return traceEventsContainer.traceEvents;
}

function buildMetadata(events) {
  const processNames = new Map();
  const threadNames = new Map();

  for (const event of events) {
    if (event.ph !== 'M') {
      continue;
    }
    if (event.name === 'process_name') {
      processNames.set(event.pid, event.args && event.args.name || 'unknown process');
    } else if (event.name === 'thread_name') {
      threadNames.set(`${event.pid}:${event.tid}`, event.args && event.args.name || 'unknown thread');
    }
  }

  return {processNames, threadNames};
}

function getThreadInfo(metadata, pid, tid) {
  return {
    processName: metadata.processNames.get(pid) || 'unknown process',
    threadName: metadata.threadNames.get(`${pid}:${tid}`) || 'unknown thread'
  };
}

function collectEventRanges(events, predicate) {
  const phaseOrder = {b: 0, X: 1, e: 2};
  const matchingEvents = events
      .filter(predicate)
      .sort((left, right) => {
        if (left.ts !== right.ts) {
          return left.ts - right.ts;
        }
        return (phaseOrder[left.ph] || 9) - (phaseOrder[right.ph] || 9);
      });

  const openRanges = new Map();
  const ranges = [];

  for (const event of matchingEvents) {
    const key = `${event.name}|${event.pid}|${event.tid}|${event.cat || ''}`;
    if (event.ph === 'X' && event.dur) {
      ranges.push({
        name: event.name,
        startUs: event.ts,
        endUs: event.ts + event.dur,
        pid: event.pid,
        tid: event.tid
      });
      continue;
    }

    if (event.ph === 'b') {
      if (!openRanges.has(key)) {
        openRanges.set(key, []);
      }
      openRanges.get(key).push(event.ts);
      continue;
    }

    if (event.ph === 'e') {
      const stack = openRanges.get(key);
      if (!stack || stack.length === 0) {
        continue;
      }
      const startUs = stack.pop();
      if (event.ts >= startUs) {
        ranges.push({
          name: event.name,
          startUs,
          endUs: event.ts,
          pid: event.pid,
          tid: event.tid
        });
      }
    }
  }

  return ranges.sort((left, right) => left.startUs - right.startUs || left.endUs - right.endUs);
}

function rangesOverlapInclusive(left, right) {
  return left.endUs >= right.startUs && right.endUs >= left.startUs;
}

function resolveTelemetryInteractionSegments(events, interactionName) {
  const gestureRanges = collectEventRanges(
      events,
      event => event.name === GESTURE_EVENT && (event.ph === 'b' || event.ph === 'e' || event.ph === 'X'));

  const interactionRanges = interactionName
    ? collectEventRanges(
        events,
        event => event.name === interactionName && (event.ph === 'b' || event.ph === 'e' || event.ph === 'X'))
    : collectEventRanges(
        events,
        event => typeof event.name === 'string' && INTERACTION_RECORD_REGEXP.test(event.name) &&
          (event.ph === 'b' || event.ph === 'e' || event.ph === 'X'));

  if (interactionRanges.length === 0) {
    if (interactionName) {
      throw new Error(`Could not find any ranges for ${interactionName}`);
    }
    throw new Error(
        'Could not find Telemetry interaction records in the trace. ' +
        'Catapult would next fall back to animationSegments from the user model, ' +
        'but this raw-trace script does not reconstruct animationSegments. ' +
        'Pass --interaction=<name> to select a specific trace marker.');
  }

  const resolvedRanges = [];
  for (const range of interactionRanges) {
    const parts = INTERACTION_RECORD_REGEXP.exec(range.name);
    let gestureEventFound = false;
    if (parts && parts[1].startsWith('Gesture_')) {
      for (const gestureRange of gestureRanges) {
        if (!rangesOverlapInclusive(range, gestureRange)) {
          continue;
        }
        resolvedRanges.push({
          name: range.name,
          startUs: gestureRange.startUs,
          endUs: gestureRange.endUs,
          source: GESTURE_EVENT
        });
        gestureEventFound = true;
      }
    }
    if (!gestureEventFound) {
      resolvedRanges.push({
        name: range.name,
        startUs: range.startUs,
        endUs: range.endUs,
        source: range.name
      });
    }
  }

  return resolvedRanges.sort((left, right) => left.startUs - right.startUs || left.endUs - right.endUs);
}

function computeFrameSegments(events, metadata, workloadSegments, frameStart, frameLimit) {
  const displayTimestamps = events
      .filter(event => event.name === 'BenchmarkInstrumentation::DisplayRenderingStats')
      .filter(event => metadata.processNames.get(event.pid) === 'GPU Process')
      .filter(event => metadata.threadNames.get(`${event.pid}:${event.tid}`) === 'VizCompositorThread')
      .map(event => event.ts)
      .sort((left, right) => left - right);

  const allFrameSegments = [];
  let eligibleSegmentCount = 0;
  let eligibleDisplayEventCount = 0;

  for (const [segmentIndex, segment] of workloadSegments.entries()) {
    const filteredTimestamps = displayTimestamps.filter(
        ts => ts >= segment.startUs && ts <= segment.endUs);
    if (filteredTimestamps.length < MIN_DISPLAY_EVENTS_PER_SEGMENT) {
      continue;
    }
    eligibleSegmentCount++;
    eligibleDisplayEventCount += filteredTimestamps.length;
    for (let index = 0; index + 1 < filteredTimestamps.length; index++) {
      allFrameSegments.push({
        segmentIndex,
        segmentName: segment.name,
        frameStartUs: filteredTimestamps[index],
        frameEndUs: filteredTimestamps[index + 1],
        frameDurationUs: filteredTimestamps[index + 1] - filteredTimestamps[index]
      });
    }
  }

  if (allFrameSegments.length === 0) {
    throw new Error('Could not build frame segments from DisplayRenderingStats inside the selected workload segments');
  }

  const effectiveLimit = frameLimit === null ? Number.MAX_SAFE_INTEGER : frameLimit;
  const selectedFrameSegments = allFrameSegments
      .slice(frameStart, frameStart + effectiveLimit)
      .map((frame, index) => ({
        frameIndex: frameStart + index,
        segmentIndex: frame.segmentIndex,
        segmentName: frame.segmentName,
        frameStartUs: frame.frameStartUs,
        frameEndUs: frame.frameEndUs,
        frameDurationUs: frame.frameDurationUs
      }));

  return {
    displayEventCount: displayTimestamps.length,
    eligibleDisplayEventCount,
    workloadSegmentCount: workloadSegments.length,
    eligibleSegmentCount,
    totalFrameCount: allFrameSegments.length,
    frameSegments: selectedFrameSegments
  };
}

function groupTopLevelSlices(events) {
  const groups = new Map();

  for (const event of events) {
    if (event.ph !== 'X' || !event.dur) {
      continue;
    }
    const key = `${event.pid}:${event.tid}`;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(event);
  }

  const topLevelSlices = [];
  for (const [key, slices] of groups) {
    slices.sort((left, right) => {
      if (left.ts !== right.ts) {
        return left.ts - right.ts;
      }
      return (right.dur || 0) - (left.dur || 0);
    });

    const stack = [];
    for (const slice of slices) {
      const sliceEnd = slice.ts + slice.dur;
      while (stack.length && slice.ts >= stack[stack.length - 1]) {
        stack.pop();
      }
      if (stack.length === 0) {
        topLevelSlices.push({
          key,
          pid: slice.pid,
          tid: slice.tid,
          name: slice.name,
          ts: slice.ts,
          dur: slice.dur,
          tdur: slice.tdur || 0,
          args: slice.args || {}
        });
      }
      stack.push(sliceEnd);
    }
  }

  return topLevelSlices;
}

function overlap(startA, endA, startB, endB) {
  const start = Math.max(startA, startB);
  const end = Math.min(endA, endB);
  return Math.max(0, end - start);
}

function accumulate(map, key, valueUs) {
  map.set(key, (map.get(key) || 0) + valueUs);
}

function computeExactPerFrame(topLevelSlices, metadata, frameSegments) {
  const frameRows = frameSegments.map(frame => ({
    frameIndex: frame.frameIndex,
    frameStartUs: frame.frameStartUs,
    frameEndUs: frame.frameEndUs,
    frameDurationUs: frame.frameDurationUs,
    totalAllUs: 0,
    rasterUs: 0
  }));

  for (const slice of topLevelSlices) {
    if (!slice.tdur) {
      continue;
    }

    const info = getThreadInfo(metadata, slice.pid, slice.tid);
    const sliceStart = slice.ts;
    const sliceEnd = slice.ts + slice.dur;
    if (sliceEnd <= sliceStart) {
      continue;
    }

    for (const frame of frameRows) {
      const overlapUs = overlap(sliceStart, sliceEnd, frame.frameStartUs, frame.frameEndUs);
      if (!overlapUs) {
        continue;
      }
      const cpuContributionUs = slice.tdur * overlapUs / (sliceEnd - sliceStart);
      frame.totalAllUs += cpuContributionUs;
      if (CATEGORY_MATCHERS.raster(info)) {
        frame.rasterUs += cpuContributionUs;
      }
    }
  }

  return frameRows;
}

function computeExactThreadAverages(topLevelSlices, metadata, frameSegments, topThreadCount) {
  const totalsByCategory = {
    total_all: new Map(),
    raster: new Map()
  };
  const frameCount = frameSegments.length;

  for (const slice of topLevelSlices) {
    if (!slice.tdur) {
      continue;
    }

    const info = getThreadInfo(metadata, slice.pid, slice.tid);
    const label = `${info.processName} / ${info.threadName}`;
    const sliceStart = slice.ts;
    const sliceEnd = slice.ts + slice.dur;
    if (sliceEnd <= sliceStart) {
      continue;
    }

    let totalContributionUs = 0;
    for (const frame of frameSegments) {
      const overlapUs = overlap(sliceStart, sliceEnd, frame.frameStartUs, frame.frameEndUs);
      if (!overlapUs) {
        continue;
      }
      totalContributionUs += slice.tdur * overlapUs / (sliceEnd - sliceStart);
    }

    if (!totalContributionUs) {
      continue;
    }

    accumulate(totalsByCategory.total_all, label, totalContributionUs);
    if (CATEGORY_MATCHERS.raster(info)) {
      accumulate(totalsByCategory.raster, label, totalContributionUs);
    }
  }

  function toRows(map) {
    return [...map.entries()]
        .map(([name, valueUs]) => ({
          name,
          msPerFrame: valueUs / frameCount / 1000
        }))
        .sort((left, right) => right.msPerFrame - left.msPerFrame)
        .slice(0, topThreadCount)
        .map(row => ({
          name: row.name,
          msPerFrame: Number(row.msPerFrame.toFixed(3))
        }));
  }

  return {
    total_all: toRows(totalsByCategory.total_all),
    raster: toRows(totalsByCategory.raster)
  };
}

function loadEtlSummary(etlJsonPath) {
  if (!etlJsonPath) {
    return null;
  }

  if (!fs.existsSync(etlJsonPath)) {
    throw new Error(`ETL JSON path does not exist: ${etlJsonPath}`);
  }

  const parsed = JSON.parse(fs.readFileSync(etlJsonPath, 'utf8'));
  const etlMetrics = parsed && parsed.etlPerFrameCpuMetrics;
  if (!etlMetrics || !Array.isArray(etlMetrics.rows)) {
    throw new Error('ETL JSON does not contain etlPerFrameCpuMetrics.rows');
  }

  return {
    path: etlJsonPath,
    tracePath: parsed.tracePath || null,
    interactionName: parsed.interactionName || null,
    interactionRangeUs: parsed.interactionRangeUs || null,
    frameSelection: parsed.frameSelection || null,
    methodKey: etlMetrics.methodKey,
    uncertaintyUs: etlMetrics.uncertaintyUs,
    tracedThreadCount: etlMetrics.tracedThreadCount,
    rasterThreadCount: etlMetrics.rasterThreadCount,
    rowsByFrameIndex: new Map(etlMetrics.rows.map(row => [row.frameIndex, row]))
  };
}

function normalizePathForCompare(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/').toLowerCase();
}

function buildMergedRows(exactRows, etlSummary) {
  const mismatchFrames = [];

  const rows = exactRows.map(row => {
    const etlRow = etlSummary ? etlSummary.rowsByFrameIndex.get(row.frameIndex) || null : null;
    const traceAligned = !etlRow || (
      Math.abs(etlRow.frameStartTraceUs - row.frameStartUs) <= 1000 &&
      Math.abs(etlRow.frameEndTraceUs - row.frameEndUs) <= 1000);
    if (etlRow && !traceAligned) {
      mismatchFrames.push(row.frameIndex);
    }
    const safeEtlRow = traceAligned ? etlRow : null;

    return {
      frameIndex: row.frameIndex,
      traceFrameStartUs: row.frameStartUs,
      traceFrameEndUs: row.frameEndUs,
      frameDurationMs: Number((row.frameDurationUs / 1000).toFixed(3)),
      exactTotalAllMs: Number((row.totalAllUs / 1000).toFixed(3)),
      exactRasterMs: Number((row.rasterUs / 1000).toFixed(3)),
      etlFrameStartSec: safeEtlRow ? safeEtlRow.frameStartEtlSec : null,
      etlFrameEndSec: safeEtlRow ? safeEtlRow.frameEndEtlSec : null,
      etlTotalAllMs: safeEtlRow ? safeEtlRow.totalAllMs : null,
      etlRasterMs: safeEtlRow ? safeEtlRow.rasterMs : null
    };
  });

  return {
    rows,
    mismatchFrames
  };
}

function computeAverageTable(exactRows, mergedRows) {
  const frameCount = exactRows.length;
  const exactTotalAllUs = exactRows.reduce((sum, row) => sum + row.totalAllUs, 0);
  const exactRasterUs = exactRows.reduce((sum, row) => sum + row.rasterUs, 0);

  const matchedEtlRows = mergedRows.filter(row => row.etlTotalAllMs !== null);
  const etlFrameCount = matchedEtlRows.length;

  return [
    {
      metric: 'thread_total_all_cpu_time_per_frame',
      traceHtmlExactMsPerFrame: Number((exactTotalAllUs / frameCount / 1000).toFixed(3)),
      etlEstimatedMsPerFrame: etlFrameCount
        ? Number((matchedEtlRows.reduce((sum, row) => sum + row.etlTotalAllMs, 0) / etlFrameCount).toFixed(3))
        : null
    },
    {
      metric: 'thread_raster_cpu_time_per_frame',
      traceHtmlExactMsPerFrame: Number((exactRasterUs / frameCount / 1000).toFixed(3)),
      etlEstimatedMsPerFrame: etlFrameCount
        ? Number((matchedEtlRows.reduce((sum, row) => sum + row.etlRasterMs, 0) / etlFrameCount).toFixed(3))
        : null
    }
  ];
}

function computeFrameRate(frameSegments) {
  const frameIntervalCount = frameSegments.length;
  const elapsedUs = frameSegments.reduce((sum, frame) => sum + frame.frameDurationUs, 0);
  if (!frameIntervalCount || !elapsedUs) {
    throw new Error('Cannot compute FPS without non-empty frame intervals');
  }
  return {
    metric: 'frames_per_second',
    unit: 'Hz_biggerIsBetter',
    frameIntervalCount,
    elapsedMs: Number((elapsedUs / 1000).toFixed(3)),
    averageFrameDurationMs: Number((elapsedUs / frameIntervalCount / 1000).toFixed(6)),
    framesPerSecond: Number((frameIntervalCount * 1e6 / elapsedUs).toFixed(6))
  };
}

function buildWarnings(tracePath, mergedRows, etlSummary, mismatchFrames) {
  const warnings = [];
  if (!etlSummary) {
    return warnings;
  }

  if (etlSummary.tracePath && normalizePathForCompare(etlSummary.tracePath) !== normalizePathForCompare(tracePath)) {
    warnings.push(`ETL JSON tracePath differs from the requested trace: ${etlSummary.tracePath}`);
  }

  const missing = mergedRows.filter(row => row.etlTotalAllMs === null).map(row => row.frameIndex);
  if (missing.length > 0) {
    warnings.push(`ETL rows were missing for frame indexes: ${missing.join(', ')}`);
  }

  if (mismatchFrames.length > 0) {
    warnings.push(`ETL rows were not merged for mismatched trace timeranges on frame indexes: ${mismatchFrames.join(', ')}`);
  }

  for (const row of mergedRows) {
    if (row.etlTotalAllMs === null) {
      continue;
    }
    const etlTraceStartUs = Math.round(row.etlFrameStartSec * 1e6);
    const etlTraceEndUs = Math.round(row.etlFrameEndSec * 1e6);
    void etlTraceStartUs;
    void etlTraceEndUs;
  }

  if (etlSummary.uncertaintyUs !== undefined && etlSummary.uncertaintyUs !== null) {
    warnings.push(`ETL mapping uncertainty: ${etlSummary.uncertaintyUs} us`);
  }

  return warnings;
}

function escapeCsvValue(value) {
  if (value === null || value === undefined) {
    return '';
  }
  const text = String(value);
  if (!/[",\n]/.test(text)) {
    return text;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function writeJson(outputPath, value) {
  fs.mkdirSync(path.dirname(outputPath), {recursive: true});
  fs.writeFileSync(outputPath, JSON.stringify(value, null, 2));
}

function writeCsv(outputPath, rows) {
  const headers = Object.keys(rows[0] || {
    frameIndex: '',
    traceFrameStartUs: '',
    traceFrameEndUs: '',
    frameDurationMs: '',
    exactTotalAllMs: '',
    exactRasterMs: '',
    etlFrameStartSec: '',
    etlFrameEndSec: '',
    etlTotalAllMs: '',
    etlRasterMs: ''
  });
  const lines = [headers.join(',')];

  for (const row of rows) {
    lines.push(headers.map(header => escapeCsvValue(row[header])).join(','));
  }

  fs.mkdirSync(path.dirname(outputPath), {recursive: true});
  fs.writeFileSync(outputPath, lines.join('\n'));
}

function appendFrameRateJsonl(outputPath, tracePath, options, frameRate, frameData) {
  const source = normalizePathForCompare(tracePath);
  const record = {
    metric: frameRate.metric,
    story: options.story,
    label: options.label,
    unit: frameRate.unit,
    values: [frameRate.framesPerSecond],
    source,
    frameIntervalCount: frameRate.frameIntervalCount,
    elapsedMs: frameRate.elapsedMs,
    averageFrameDurationMs: frameRate.averageFrameDurationMs,
    displayEventCountInsideEligibleSegments: frameData.eligibleDisplayEventCount
  };

  let existing = [];
  if (fs.existsSync(outputPath)) {
    existing = fs.readFileSync(outputPath, 'utf8').split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
          try {
            return JSON.parse(line);
          } catch (_) {
            return null;
          }
        })
        .filter(Boolean);
  }
  let replaced = false;
  existing = existing.map(item => {
    if (item.metric === record.metric && normalizePathForCompare(item.source || '') === source) {
      replaced = true;
      return record;
    }
    return item;
  });
  if (!replaced) {
    existing.push(record);
  }
  fs.mkdirSync(path.dirname(outputPath), {recursive: true});
  fs.writeFileSync(outputPath, existing.map(item => JSON.stringify(item)).join('\n') + '\n');
}

function printAverageTable(rows) {
  const metricWidth = Math.max(...rows.map(row => row.metric.length), 'metric'.length);
  const exactWidth = Math.max(...rows.map(row => String(row.traceHtmlExactMsPerFrame).length), 'trace.html exact'.length);
  const etlWidth = Math.max(...rows.map(row => String(row.etlEstimatedMsPerFrame === null ? 'n/a' : row.etlEstimatedMsPerFrame).length), 'ETL estimated'.length);

  console.log('Average Table (ms/frame):');
  console.log(
      `${'metric'.padEnd(metricWidth)}  ${'trace.html exact'.padStart(exactWidth)}  ${'ETL estimated'.padStart(etlWidth)}`);
  for (const row of rows) {
    console.log(
        `${row.metric.padEnd(metricWidth)}  ${String(row.traceHtmlExactMsPerFrame).padStart(exactWidth)}  ${String(row.etlEstimatedMsPerFrame === null ? 'n/a' : row.etlEstimatedMsPerFrame).padStart(etlWidth)}`);
  }
  console.log('');
}

function printFrameRate(frameRate, frameData) {
  console.log('Frame Rate:');
  console.log(`  DisplayRenderingStats markers in eligible interaction segments: ${frameData.eligibleDisplayEventCount}`);
  console.log(`  Frame intervals: ${frameRate.frameIntervalCount}`);
  console.log(`  Elapsed frame-range time: ${frameRate.elapsedMs.toFixed(3)} ms`);
  console.log(`  Average frame duration: ${frameRate.averageFrameDurationMs.toFixed(6)} ms`);
  console.log(`  FPS: ${frameRate.framesPerSecond.toFixed(6)}`);
  console.log('');
}

function printThreadRows(title, rows) {
  console.log(`${title}:`);
  if (rows.length === 0) {
    console.log('  (none)');
    console.log('');
    return;
  }
  for (const row of rows) {
    console.log(`  ${row.name}: ${row.msPerFrame.toFixed(3)} ms/frame`);
  }
  console.log('');
}

function printPerFrameRows(rows) {
  console.log('Per-frame workload list:');
  for (const row of rows) {
    const etlWindow = row.etlFrameStartSec === null
      ? 'n/a'
      : `${row.etlFrameStartSec.toFixed(6)}-${row.etlFrameEndSec.toFixed(6)} s`;
    const etlMetrics = row.etlTotalAllMs === null
      ? 'n/a'
      : `total_all ${row.etlTotalAllMs.toFixed(3)} ms, raster ${row.etlRasterMs.toFixed(3)} ms`;
    console.log(
        `  frame ${row.frameIndex}: trace ${row.traceFrameStartUs}-${row.traceFrameEndUs} us, ` +
        `dur ${row.frameDurationMs.toFixed(3)} ms, ` +
        `exact total_all ${row.exactTotalAllMs.toFixed(3)} ms, exact raster ${row.exactRasterMs.toFixed(3)} ms, ` +
        `ETL ${etlWindow}, ${etlMetrics}`);
  }
  console.log('');
}

function main() {
  const {tracePath, options} = parseArgs(process.argv.slice(2));
  const events = decodeTraceHtml(tracePath);
  const metadata = buildMetadata(events);
  const workloadSegments = resolveTelemetryInteractionSegments(events, options.interactionName);
  const frameData = computeFrameSegments(
      events,
      metadata,
      workloadSegments,
      options.frameStart,
      options.frameLimit);
  if (frameData.frameSegments.length === 0) {
    throw new Error('No frame segments selected');
  }

  const topLevelSlices = groupTopLevelSlices(events);
  const exactRows = computeExactPerFrame(topLevelSlices, metadata, frameData.frameSegments);
  const exactThreadAverages = computeExactThreadAverages(
      topLevelSlices,
      metadata,
      frameData.frameSegments,
      options.topThreads);
  const etlSummary = loadEtlSummary(options.etlJsonPath);
  const mergedResult = buildMergedRows(exactRows, etlSummary);
  const mergedRows = mergedResult.rows;
  const averageTable = computeAverageTable(exactRows, mergedRows);
  const frameRate = computeFrameRate(frameData.frameSegments);
  const warnings = buildWarnings(tracePath, mergedRows, etlSummary, mergedResult.mismatchFrames);

  const report = {
    tracePath,
    interactionSelectionMode: options.interactionName ? 'named-marker' : 'telemetry-ir-auto',
    interactionName: options.interactionName,
    interactionRangesUs: workloadSegments.map(segment => [segment.startUs, segment.endUs]),
    frameSelection: {
      startIndex: options.frameStart,
      limit: options.frameLimit === null ? frameData.frameSegments.length : options.frameLimit,
      selectedFrameCount: frameData.frameSegments.length
    },
    displayEventCounts: {
      wholeTrace: frameData.displayEventCount,
      insideEligibleInteractionSegments: frameData.eligibleDisplayEventCount
    },
    frameRate,
    averageTable,
    exactTopThreadsMsPerFrame: exactThreadAverages,
    etlSummary: etlSummary ? {
      path: etlSummary.path,
      tracePath: etlSummary.tracePath,
      methodKey: etlSummary.methodKey,
      uncertaintyUs: etlSummary.uncertaintyUs,
      tracedThreadCount: etlSummary.tracedThreadCount,
      rasterThreadCount: etlSummary.rasterThreadCount
    } : null,
    warnings,
    perFrameRows: mergedRows
  };

  if (options.jsonOutPath) {
    writeJson(options.jsonOutPath, report);
  }
  if (options.csvOutPath) {
    writeCsv(options.csvOutPath, mergedRows);
  }
  if (options.appendJsonlPath) {
    appendFrameRateJsonl(options.appendJsonlPath, tracePath, options, frameRate, frameData);
  }

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Trace: ${tracePath}`);
  console.log(`Interaction selection: ${options.interactionName || 'auto-detected Telemetry interaction records'}`);
  console.log(`Selected workload segments: ${workloadSegments.length}`);
  console.log(`Eligible workload segments with >= ${MIN_DISPLAY_EVENTS_PER_SEGMENT} display markers: ${frameData.eligibleSegmentCount}`);
  console.log(`Selected frames: start ${options.frameStart}, count ${frameData.frameSegments.length} of ${frameData.totalFrameCount}`);
  if (etlSummary) {
    console.log(`ETL summary: ${etlSummary.path}`);
    console.log(`ETL mapping method: ${etlSummary.methodKey}`);
  }
  console.log('');

  if (warnings.length > 0) {
    console.log('Warnings:');
    for (const warning of warnings) {
      console.log(`  ${warning}`);
    }
    console.log('');
  }

  printAverageTable(averageTable);
  printFrameRate(frameRate, frameData);
  printThreadRows('Top exact total_all threads', exactThreadAverages.total_all);
  printThreadRows('Top exact raster threads', exactThreadAverages.raster);
  printPerFrameRows(mergedRows);
}

main();