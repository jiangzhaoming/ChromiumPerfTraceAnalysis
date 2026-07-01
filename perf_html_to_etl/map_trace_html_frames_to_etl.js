#!/usr/bin/env node

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

function usage() {
  console.error([
    'Usage: node map_trace_html_frames_to_etl.js <trace-html>',
    '  [--interaction=Interaction.ToughAnimation]',
    '  [--etl=<etl-path>]',
    '  [--etl-cpu]',
    '  [--pair-index=<1-based-index>]',
    '  [--xperf=<xperf-path>]',
    '  [--browser-etl-start-sec=<seconds>]',
    '  [--gpu-etl-start-sec=<seconds>]',
    '  [--etl-cpu-jobs=<count>]',
    '  [--frame-start=<index>]',
    '  [--frame-limit=<count>]',
    '  [--json]',
    '',
    'The script parses a Catapult trace HTML, finds produced GPU frames',
    'on GPU Process / VizCompositorThread, and emits candidate ETL mappings',
    'for several trace-origin anchors. This is intended as a helper, not a',
    'single-source-of-truth automatic aligner.'
  ].join('\n'));
  process.exit(1);
}

function parseArgs(argv) {
  let tracePath = null;
  const options = {
    interactionName: 'Interaction.ToughAnimation',
    etlPath: null,
    etlCpu: false,
    pairIndex: null,
    xperfPath: null,
    browserEtlStartSec: null,
    gpuEtlStartSec: null,
    etlCpuJobs: 1,
    frameStart: 0,
    frameLimit: 8,
    json: false
  };

  for (const arg of argv) {
    if (arg.startsWith('--interaction=')) {
      options.interactionName = arg.substring('--interaction='.length);
    } else if (arg.startsWith('--etl=')) {
      options.etlPath = path.resolve(arg.substring('--etl='.length));
    } else if (arg === '--etl-cpu') {
      options.etlCpu = true;
    } else if (arg.startsWith('--pair-index=')) {
      options.pairIndex = parseInt(arg.substring('--pair-index='.length), 10);
    } else if (arg.startsWith('--xperf=')) {
      options.xperfPath = path.resolve(arg.substring('--xperf='.length));
    } else if (arg.startsWith('--browser-etl-start-sec=')) {
      options.browserEtlStartSec = parseFloat(arg.substring('--browser-etl-start-sec='.length));
    } else if (arg.startsWith('--gpu-etl-start-sec=')) {
      options.gpuEtlStartSec = parseFloat(arg.substring('--gpu-etl-start-sec='.length));
    } else if (arg.startsWith('--etl-cpu-jobs=')) {
      options.etlCpuJobs = parseInt(arg.substring('--etl-cpu-jobs='.length), 10);
    } else if (arg.startsWith('--frame-start=')) {
      options.frameStart = parseInt(arg.substring('--frame-start='.length), 10);
    } else if (arg.startsWith('--frame-limit=')) {
      options.frameLimit = parseInt(arg.substring('--frame-limit='.length), 10);
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--')) {
      usage();
    } else if (!tracePath) {
      tracePath = path.resolve(arg);
    } else {
      usage();
    }
  }

  if (!tracePath || !Number.isFinite(options.frameLimit) || options.frameLimit <= 0) {
    usage();
  }
  if (options.browserEtlStartSec !== null && !Number.isFinite(options.browserEtlStartSec)) {
    usage();
  }
  if (options.gpuEtlStartSec !== null && !Number.isFinite(options.gpuEtlStartSec)) {
    usage();
  }
  if (!Number.isInteger(options.etlCpuJobs) || options.etlCpuJobs <= 0) {
    usage();
  }
  if (!Number.isInteger(options.frameStart) || options.frameStart < 0) {
    usage();
  }
  if (options.pairIndex !== null && (!Number.isInteger(options.pairIndex) || options.pairIndex <= 0)) {
    usage();
  }

  if (!fs.existsSync(tracePath)) {
    throw new Error(`Path does not exist: ${tracePath}`);
  }
  if (options.etlPath && !fs.existsSync(options.etlPath)) {
    throw new Error(`ETL path does not exist: ${options.etlPath}`);
  }
  if (options.xperfPath && !fs.existsSync(options.xperfPath)) {
    throw new Error(`xperf path does not exist: ${options.xperfPath}`);
  }

  return {tracePath, options};
}

function resolveXperfPath(explicitPath) {
  if (explicitPath) {
    return explicitPath;
  }

  const candidates = [
    process.env.WPT_XPERF_PATH,
    'C:\\Program Files\\WPTInternal\\xperf.exe',
    'C:\\Program Files (x86)\\Windows Kits\\10\\Windows Performance Toolkit\\xperf.exe',
    'xperf.exe'
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.toLowerCase() === 'xperf.exe' || fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return 'xperf.exe';
}

function parseUserDataDir(commandLine) {
  if (!commandLine) {
    return null;
  }

  const quotedMatch = /--user-data-dir="([^"]+)"/.exec(commandLine);
  if (quotedMatch) {
    return quotedMatch[1];
  }

  const unquotedMatch = /--user-data-dir=([^\s"]+)/.exec(commandLine);
  return unquotedMatch ? unquotedMatch[1] : null;
}

function parseNumericSwitch(commandLine, switchName) {
  if (!commandLine || !switchName) {
    return null;
  }

  const pattern = new RegExp(`(?:^|\\s)--${switchName}=(-?\\d+)`);
  const match = pattern.exec(commandLine);
  if (!match) {
    return null;
  }

  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function runXperfProcessList(etlPath, xperfPath) {
  console.error(`[xperf] process:start ${xperfPath}`);
  try {
  return childProcess.execFileSync(
      xperfPath,
      ['-i', etlPath, '-a', 'process', '-withcmdline'],
      {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  } finally {
    console.error('[xperf] process:done');
  }
}

function runXperfTraceStats(etlPath, xperfPath) {
  console.error(`[xperf] tracestats:start ${xperfPath}`);
  try {
  return childProcess.execFileSync(
      xperfPath,
      ['-i', etlPath, '-a', 'tracestats'],
      {encoding: 'utf8', maxBuffer: 4 * 1024 * 1024});
  } finally {
    console.error('[xperf] tracestats:done');
  }
}

function runXperfDumpRange(etlPath, xperfPath, startUs, endUs) {
  const boundedStartUs = Math.max(0, Math.floor(startUs));
  const boundedEndUs = Math.max(boundedStartUs + 1, Math.floor(endUs));
  console.error(`[xperf] dumper:start ${boundedStartUs}-${boundedEndUs}`);
  try {
  return childProcess.execFileSync(
      xperfPath,
      ['-i', etlPath, '-a', 'dumper', '-range', String(boundedStartUs), String(boundedEndUs)],
  {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});
  } finally {
    console.error(`[xperf] dumper:done ${boundedStartUs}-${boundedEndUs}`);
  }
}

function runXperfDumpRangeFiltered(etlPath, xperfPath, startUs, endUs, filterStrings) {
  const boundedStartUs = Math.max(0, Math.floor(startUs));
  const boundedEndUs = Math.max(boundedStartUs + 1, Math.floor(endUs));
  const filters = filterStrings.map(filter => new RegExp(filter, 'i'));
  const tempPath = path.join(
      os.tmpdir(),
      `map-trace-html-frames-to-etl-${process.pid}-${boundedStartUs}-${boundedEndUs}-${Date.now()}.txt`);

  try {
    console.error(`[xperf] dumper-filtered:start ${boundedStartUs}-${boundedEndUs}`);
    const tempFd = fs.openSync(tempPath, 'w');
    const result = childProcess.spawnSync(
        xperfPath,
        ['-i', etlPath, '-a', 'dumper', '-range', String(boundedStartUs), String(boundedEndUs)],
        {
          stdio: ['ignore', tempFd, 'pipe'],
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true
        });
    fs.closeSync(tempFd);
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0 && result.status !== 1) {
      const stderrText = result.stderr || '';
      throw new Error(`xperf dumper exited with code ${result.status}${stderrText ? `: ${stderrText}` : ''}`);
    }
    const output = fs.readFileSync(tempPath, 'utf8');
    return output
        .split(/\r?\n/)
        .filter(line => filters.some(filter => filter.test(line)))
        .join('\n');
  } catch (error) {
    throw error;
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.error(`[xperf] temp-cleanup:error ${error.message || error}`);
      }
    }
    console.error(`[xperf] dumper-filtered:done ${boundedStartUs}-${boundedEndUs}`);
  }
}

function parseXperfDateTime(dateText) {
  if (!dateText) {
    return null;
  }

  const match = /^(\d{4})\/(\d{2})\/(\d{2}):(\d{2}):(\d{2}):(\d{2})(\.\d+)?$/.exec(dateText.trim());
  if (!match) {
    return null;
  }

  const [, year, month, day, hour, minute, second, fraction = ''] = match;
  const millisText = (fraction.slice(1, 4) || '0').padEnd(3, '0');
  return new Date(Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second),
      Number(millisText)));
}

function parseTraceStats(outputText) {
  const clockTypeMatch = /^Clock type\s*:\s*(.+)$/m.exec(outputText);
  const bootTimeMatch = /^Boot time\s*:\s*(\d{4}\/\d{2}\/\d{2}:\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/m.exec(outputText);
  const startTimeMatch = /^Start time \(UTC\)\s*:\s*(\d{4}\/\d{2}\/\d{2}:\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/m.exec(outputText);
  const endTimeMatch = /^End time \(UTC\)\s*:\s*(\d{4}\/\d{2}\/\d{2}:\d{2}:\d{2}:\d{2}(?:\.\d+)?)/m.exec(outputText);
  const bootTime = bootTimeMatch ? bootTimeMatch[1].trim() : null;
  const startTimeUtc = startTimeMatch ? startTimeMatch[1].trim() : null;
  const endTimeUtc = endTimeMatch ? endTimeMatch[1].trim() : null;
  const bootTimeDate = parseXperfDateTime(bootTime);
  const startTimeDate = parseXperfDateTime(startTimeUtc);
  const endTimeDate = parseXperfDateTime(endTimeUtc);

  return {
    clockType: clockTypeMatch ? clockTypeMatch[1].trim() : null,
    bootTimeUtcText: bootTime,
    bootTimeUtcIso: bootTimeDate ? bootTimeDate.toISOString() : null,
    startTimeUtcText: startTimeUtc,
    startTimeUtcIso: startTimeDate ? startTimeDate.toISOString() : null,
    endTimeUtcText: endTimeUtc,
    endTimeUtcIso: endTimeDate ? endTimeDate.toISOString() : null
  };
}

function createDumpRangeReader(etlPath, xperfPath) {
  const cache = new Map();
  return (startUs, endUs, filterStrings) => {
    const filterKey = filterStrings && filterStrings.length > 0 ? filterStrings.join('|') : '*';
    const key = `${Math.floor(startUs)}:${Math.floor(endUs)}:${filterKey}`;
    if (!cache.has(key)) {
      cache.set(
          key,
          filterStrings && filterStrings.length > 0
            ? runXperfDumpRangeFiltered(etlPath, xperfPath, startUs, endUs, filterStrings)
            : runXperfDumpRange(etlPath, xperfPath, startUs, endUs));
    }
    return cache.get(key);
  };
}

function runXperfCswitchThreadRange(etlPath, xperfPath, startUs, endUs) {
  const boundedStartUs = Math.max(0, Math.floor(startUs));
  const boundedEndUs = Math.max(boundedStartUs + 1, Math.floor(endUs));
  console.error(`[xperf] cswitch-thread:start ${boundedStartUs}-${boundedEndUs}`);
  try {
  return childProcess.execFileSync(
      xperfPath,
      ['-i', etlPath, '-a', 'cswitch', '-thread', '-range', String(boundedStartUs), String(boundedEndUs)],
      {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024});
  } finally {
    console.error(`[xperf] cswitch-thread:done ${boundedStartUs}-${boundedEndUs}`);
  }
}

function runXperfCswitchThreadRangeAsync(etlPath, xperfPath, startUs, endUs) {
  const boundedStartUs = Math.max(0, Math.floor(startUs));
  const boundedEndUs = Math.max(boundedStartUs + 1, Math.floor(endUs));
  console.error(`[xperf] cswitch-thread:start ${boundedStartUs}-${boundedEndUs}`);
  return new Promise((resolve, reject) => {
    childProcess.execFile(
        xperfPath,
        ['-i', etlPath, '-a', 'cswitch', '-thread', '-range', String(boundedStartUs), String(boundedEndUs)],
        {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true},
        (error, stdout) => {
          console.error(`[xperf] cswitch-thread:done ${boundedStartUs}-${boundedEndUs}`);
          if (error) {
            reject(error);
            return;
          }
          resolve(stdout);
        });
  });
}

function createCswitchRangeReader(etlPath, xperfPath) {
  const cache = new Map();
  return (startUs, endUs) => {
    const key = `${Math.floor(startUs)}:${Math.floor(endUs)}`;
    if (!cache.has(key)) {
      cache.set(key, runXperfCswitchThreadRange(etlPath, xperfPath, startUs, endUs));
    }
    return cache.get(key);
  };
}

function createCswitchRangeReaderAsync(etlPath, xperfPath) {
  const cache = new Map();
  return (startUs, endUs) => {
    const key = `${Math.floor(startUs)}:${Math.floor(endUs)}`;
    if (!cache.has(key)) {
      cache.set(key, runXperfCswitchThreadRangeAsync(etlPath, xperfPath, startUs, endUs));
    }
    return cache.get(key);
  };
}

function dedupeBy(items, keyFn) {
  const seen = new Set();
  const result = [];

  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(item);
  }

  return result;
}

function detectMsEdgeProcessType(commandLine) {
  const match = /(?:^|\s)--type=([^\s"]+)/.exec(commandLine);
  return match ? match[1] : 'browser';
}

function parseProcessList(outputText) {
  const rows = [];
  const pattern = /^\s*(\d+),\s*(\d+),\s*Process,.*?,\s*msedge\.exe \((\d+)\),\s*(\d+),\s*\d+,\s*0x[0-9A-Fa-f]+,\s*(.*)$/;

  for (const line of outputText.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (!match) {
      continue;
    }

    const startSec = Number((Number(match[1]) / 1e6).toFixed(6));
    const endSec = Number((Number(match[2]) / 1e6).toFixed(6));
    const pid = Number(match[3]);
    const parentPid = Number(match[4]);
    const commandLine = match[5].trim();
    rows.push({
      pid,
      parentPid,
      startSec,
      endSec,
      commandLine,
      userDataDir: parseUserDataDir(commandLine),
      processType: detectMsEdgeProcessType(commandLine)
    });
  }

  return rows;
}

function classifyChildProcesses(processRows, browserPid) {
  const children = processRows
      .filter(row => row.parentPid === browserPid)
      .sort((left, right) => left.startSec - right.startSec);

  return {
    gpu: children.filter(row => row.processType === 'gpu-process'),
    renderers: children.filter(row => row.processType === 'renderer'),
    utilities: children.filter(row => !['gpu-process', 'renderer'].includes(row.processType))
  };
}

function deriveEtlProcessPairs(etlPath, xperfPath) {
  const processRows = parseProcessList(runXperfProcessList(etlPath, xperfPath));
  const browsers = processRows
      .filter(row => row.processType === 'browser')
      .sort((left, right) => left.startSec - right.startSec);

  return browsers
      .map((browser, index) => {
        const children = classifyChildProcesses(processRows, browser.pid);
        if (children.gpu.length === 0) {
          return null;
        }
        const browserUserDataDir = browser.userDataDir ||
          children.gpu.find(row => row.userDataDir) && children.gpu.find(row => row.userDataDir).userDataDir ||
          children.renderers.find(row => row.userDataDir) && children.renderers.find(row => row.userDataDir).userDataDir ||
          children.utilities.find(row => row.userDataDir) && children.utilities.find(row => row.userDataDir).userDataDir ||
          null;
        return {
          index: index + 1,
          browser: {
            pid: browser.pid,
            startSec: browser.startSec,
            endSec: browser.endSec,
            commandLine: browser.commandLine,
            userDataDir: browserUserDataDir
          },
          gpu: {
            pid: children.gpu[0].pid,
            startSec: children.gpu[0].startSec,
            endSec: children.gpu[0].endSec,
            commandLine: children.gpu[0].commandLine,
            userDataDir: children.gpu[0].userDataDir
          },
          renderers: children.renderers.map(row => ({
            pid: row.pid,
            startSec: row.startSec,
            endSec: row.endSec,
            commandLine: row.commandLine,
            userDataDir: row.userDataDir
          })),
          utilities: children.utilities.map(row => ({
            pid: row.pid,
            processType: row.processType,
            startSec: row.startSec,
            endSec: row.endSec,
            userDataDir: row.userDataDir
          }))
        };
      })
      .filter(Boolean);
}

function selectEtlPair(processPairs, pairIndex, traceIdentity) {
  const traceUserDataDir = traceIdentity && traceIdentity.runtime
    ? traceIdentity.runtime.userDataDir
    : null;
  const userDataDirMatches = traceUserDataDir
    ? processPairs.filter(pair => pair.browser.userDataDir === traceUserDataDir)
    : [];

  if (processPairs.length === 0) {
    return {
      pair: null,
      reason: null,
      matchingPairIndexesByUserDataDir: []
    };
  }

  if (pairIndex !== null) {
    const selected = processPairs.find(pair => pair.index === pairIndex);
    if (!selected) {
      throw new Error(`Pair index ${pairIndex} is out of range; found ${processPairs.length} candidate pair(s)`);
    }
    return {
      pair: selected,
      reason: 'explicit pair-index',
      matchingPairIndexesByUserDataDir: userDataDirMatches.map(pair => pair.index)
    };
  }

  if (userDataDirMatches.length === 1) {
    return {
      pair: userDataDirMatches[0],
      reason: 'trace user-data-dir match',
      matchingPairIndexesByUserDataDir: userDataDirMatches.map(pair => pair.index)
    };
  }

  if (processPairs.length === 1) {
    return {
      pair: processPairs[0],
      reason: 'single ETL pair available',
      matchingPairIndexesByUserDataDir: userDataDirMatches.map(pair => pair.index)
    };
  }

  return {
    pair: null,
    reason: null,
    matchingPairIndexesByUserDataDir: userDataDirMatches.map(pair => pair.index)
  };
}

function decodeTraceHtmlData(traceHtmlPath) {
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

  return {
    traces,
    traceEvents: traceEventsContainer.traceEvents
  };
}

function formatUnixMsToIso(unixMs) {
  if (!Number.isFinite(unixMs)) {
    return null;
  }

  return new Date(Math.round(unixMs)).toISOString();
}

function extractTraceIdentity(traces) {
  const telemetryMetadata = traces
      .map(trace => trace.metadata || {})
      .find(metadata => metadata.telemetry);
  const runtimeMetadata = traces
      .map(trace => trace.metadata || {})
      .find(metadata => metadata.command_line);

  return {
    clockDomains: [...new Set(
        traces
            .map(trace => trace.metadata && trace.metadata['clock-domain'])
            .filter(Boolean))],
    telemetry: telemetryMetadata ? {
      benchmarkStartMs: Number.isFinite(telemetryMetadata.telemetry.benchmarkStart)
        ? telemetryMetadata.telemetry.benchmarkStart
        : null,
      benchmarkStartUtcIso: formatUnixMsToIso(telemetryMetadata.telemetry.benchmarkStart),
      traceStartMs: Number.isFinite(telemetryMetadata.telemetry.traceStart)
        ? telemetryMetadata.telemetry.traceStart
        : null,
      traceStartUtcIso: formatUnixMsToIso(telemetryMetadata.telemetry.traceStart),
      labels: telemetryMetadata.telemetry.labels || [],
      benchmarks: telemetryMetadata.telemetry.benchmarks || [],
      stories: telemetryMetadata.telemetry.stories || []
    } : null,
    runtime: runtimeMetadata ? {
      clockDomain: runtimeMetadata['clock-domain'] || null,
      commandLine: runtimeMetadata.command_line,
      userDataDir: parseUserDataDir(runtimeMetadata.command_line)
    } : null
  };
}

function evaluatePairValidation(traceIdentity, etlTraceStats, processPairs, selectedPair, matchingPairIndexesByUserDataDir) {
  const traceUserDataDir = traceIdentity && traceIdentity.runtime
    ? traceIdentity.runtime.userDataDir
    : null;
  const traceStartMs = traceIdentity && traceIdentity.telemetry && Number.isFinite(traceIdentity.telemetry.traceStartMs)
    ? Math.round(traceIdentity.telemetry.traceStartMs)
    : null;
  const etlStartMs = etlTraceStats && etlTraceStats.startTimeUtcIso
    ? Date.parse(etlTraceStats.startTimeUtcIso)
    : null;
  const etlEndMs = etlTraceStats && etlTraceStats.endTimeUtcIso
    ? Date.parse(etlTraceStats.endTimeUtcIso)
    : null;
  const telemetryTraceStartWithinEtlCapture =
      traceStartMs === null || etlStartMs === null || etlEndMs === null
        ? null
        : (traceStartMs >= etlStartMs && traceStartMs <= etlEndMs);
  const selectedPairUserDataDirMatch = traceUserDataDir && selectedPair
    ? selectedPair.browser.userDataDir === traceUserDataDir
    : null;
  const evidence = [];
  const issues = [];

  if (matchingPairIndexesByUserDataDir.length > 0) {
    evidence.push(
        `Trace user-data-dir matches ETL pair(s): ${matchingPairIndexesByUserDataDir.join(', ')}`);
  } else if (traceUserDataDir) {
    issues.push(`Trace user-data-dir does not appear in the ETL process list: ${traceUserDataDir}`);
  }

  if (selectedPair && traceUserDataDir && !selectedPairUserDataDirMatch) {
    issues.push(
        `Selected ETL pair ${selectedPair.index} uses user-data-dir ${selectedPair.browser.userDataDir}, not ${traceUserDataDir}`);
  }

  if (telemetryTraceStartWithinEtlCapture === true) {
    evidence.push(
        `Trace telemetry traceStart falls inside the ETL capture window: ${traceIdentity.telemetry.traceStartUtcIso}`);
  } else if (telemetryTraceStartWithinEtlCapture === false) {
    issues.push(
        `Trace telemetry traceStart ${traceIdentity.telemetry.traceStartUtcIso} falls outside ETL capture window ${etlTraceStats.startTimeUtcIso} - ${etlTraceStats.endTimeUtcIso}`);
  }

  let verdict = 'unknown';
  if (issues.length > 0 && (traceUserDataDir || telemetryTraceStartWithinEtlCapture === false)) {
    verdict = 'unlikely-same-run';
  } else if ((selectedPairUserDataDirMatch === true || matchingPairIndexesByUserDataDir.length === 1) &&
      telemetryTraceStartWithinEtlCapture !== false) {
    verdict = 'likely-same-run';
  }

  return {
    verdict,
    traceUserDataDir,
    selectedPairUserDataDir: selectedPair ? selectedPair.browser.userDataDir : null,
    matchingPairIndexesByUserDataDir,
    telemetryTraceStartUtcIso: traceIdentity && traceIdentity.telemetry
      ? traceIdentity.telemetry.traceStartUtcIso
      : null,
    telemetryTraceStartWithinEtlCapture,
    etlCaptureStartUtcIso: etlTraceStats ? etlTraceStats.startTimeUtcIso : null,
    etlCaptureEndUtcIso: etlTraceStats ? etlTraceStats.endTimeUtcIso : null,
    evidence,
    issues,
    canSafelyMap: verdict === 'likely-same-run' && !!selectedPair
  };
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

function findInteractionRange(events, interactionName) {
  const begin = events.find(event => event.name === interactionName && event.ph === 'b');
  const end = events.find(event => event.name === interactionName && event.ph === 'e' && event.ts >= (begin && begin.ts || 0));

  if (!begin || !end) {
    throw new Error(`Could not find begin/end pair for ${interactionName}`);
  }

  return [begin.ts, end.ts];
}

function firstXEvent(events, metadata, processName, excludePerfettoTrace) {
  const candidates = events
      .filter(event => event.ph === 'X')
      .map(event => ({event, info: getThreadInfo(metadata, event.pid, event.tid)}))
      .filter(row => row.info.processName === processName)
      .filter(row => !excludePerfettoTrace || row.info.threadName !== 'PerfettoTrace')
      .sort((left, right) => left.event.ts - right.event.ts);

  if (candidates.length === 0) {
    return null;
  }

  return {
    traceUs: candidates[0].event.ts,
    processName: candidates[0].info.processName,
    threadName: candidates[0].info.threadName,
    eventName: candidates[0].event.name
  };
}

function collectOriginCandidates(events, metadata) {
  const xEvents = events.filter(event => event.ph === 'X').sort((left, right) => left.ts - right.ts);
  const globalFirst = xEvents[0];
  const globalFirstNonPerfetto = xEvents
      .map(event => ({event, info: getThreadInfo(metadata, event.pid, event.tid)}))
      .find(row => row.info.threadName !== 'PerfettoTrace');

  const origins = [];
  if (globalFirst) {
    const info = getThreadInfo(metadata, globalFirst.pid, globalFirst.tid);
    origins.push({
      key: 'global:first_x',
      traceUs: globalFirst.ts,
      processName: info.processName,
      threadName: info.threadName,
      eventName: globalFirst.name
    });
  }
  if (globalFirstNonPerfetto) {
    origins.push({
      key: 'global:first_non_perfetto_x',
      traceUs: globalFirstNonPerfetto.event.ts,
      processName: globalFirstNonPerfetto.info.processName,
      threadName: globalFirstNonPerfetto.info.threadName,
      eventName: globalFirstNonPerfetto.event.name
    });
  }

  for (const processName of ['Browser', 'GPU Process', 'Renderer']) {
    const first = firstXEvent(events, metadata, processName, false);
    if (first) {
      origins.push({
        key: `${processName.toLowerCase().replace(/\s+/g, '_')}:first_x`,
        ...first
      });
    }
    const firstNonPerfetto = firstXEvent(events, metadata, processName, true);
    if (firstNonPerfetto) {
      origins.push({
        key: `${processName.toLowerCase().replace(/\s+/g, '_')}:first_non_perfetto_x`,
        ...firstNonPerfetto
      });
    }
  }

  return origins;
}

function findWrapperEvent(gpuThreadEvents, drawEvent) {
  const overlappingCandidates = gpuThreadEvents
      .filter(event => event.name === 'Graphics.Pipeline')
      .filter(event => event.ts <= drawEvent.ts)
      .filter(event => drawEvent.ts + drawEvent.dur <= event.ts + event.dur)
      .sort((left, right) => {
        if ((right.dur || 0) !== (left.dur || 0)) {
          return (right.dur || 0) - (left.dur || 0);
        }
        return left.ts - right.ts;
      });

  if (overlappingCandidates.length > 0) {
    return overlappingCandidates[0];
  }

  const predecessorCandidates = gpuThreadEvents
      .filter(event => event.name === 'Graphics.Pipeline')
      .filter(event => event.ts <= drawEvent.ts)
      .filter(event => drawEvent.ts <= event.ts + event.dur + 5000)
      .sort((left, right) => {
        const leftDistance = drawEvent.ts - left.ts;
        const rightDistance = drawEvent.ts - right.ts;
        if (leftDistance !== rightDistance) {
          return leftDistance - rightDistance;
        }
        return (right.dur || 0) - (left.dur || 0);
      });

  return predecessorCandidates[0] || null;
}

function findSwapEvent(gpuThreadEvents, drawEvent) {
  return gpuThreadEvents.find(event =>
    event.name === 'SkiaRenderer::SwapBuffers' &&
    event.ts >= drawEvent.ts &&
    event.ts <= drawEvent.ts + 20000) || null;
}

function collectProducedFrames(events, metadata, interactionRange, frameStart, frameLimit) {
  const [interactionStart] = interactionRange;
  const gpuThreadEvents = events
      .filter(event => event.ph === 'X' && event.dur)
      .map(event => ({event, info: getThreadInfo(metadata, event.pid, event.tid)}))
      .filter(row => row.info.processName === 'GPU Process' && row.info.threadName === 'VizCompositorThread')
      .map(row => row.event)
      .sort((left, right) => left.ts - right.ts);

  return gpuThreadEvents
      .filter(event => event.name === 'DirectRenderer::DrawFrame' && event.ts >= interactionStart)
      .slice(frameStart, frameStart + frameLimit)
      .map((drawEvent, index) => ({
        index: frameStart + index + 1,
        draw: drawEvent,
        wrapper: findWrapperEvent(gpuThreadEvents, drawEvent),
        swap: findSwapEvent(gpuThreadEvents, drawEvent)
      }));
}

function collectDisplayFrameSegments(events, metadata, interactionRange, frameStart, frameLimit) {
  const [interactionStart, interactionEnd] = interactionRange;
  const displayTimestamps = events
      .filter(event => event.name === 'BenchmarkInstrumentation::DisplayRenderingStats')
      .filter(event => metadata.processNames.get(event.pid) === 'GPU Process')
      .filter(event => metadata.threadNames.get(`${event.pid}:${event.tid}`) === 'VizCompositorThread')
      .map(event => event.ts)
      .filter(ts => ts >= interactionStart && ts <= interactionEnd)
      .sort((left, right) => left - right);

  const frameSegments = [];
  for (let index = frameStart; index + 1 < displayTimestamps.length && frameSegments.length < frameLimit; index++) {
    frameSegments.push({
      index,
      startUs: displayTimestamps[index],
      endUs: displayTimestamps[index + 1],
      durMs: Number(((displayTimestamps[index + 1] - displayTimestamps[index]) / 1000).toFixed(3))
    });
  }

  return {
    displayEventCount: displayTimestamps.length,
    frameSegments
  };
}

function collectTraceRendererStartMsgLoopAnchors(events, metadata, selectedEtlPair) {
  const allAnchors = events
      .filter(event => event.name === 'RendererMain.START_MSG_LOOP')
      .map(event => ({
        pid: event.pid,
        tid: event.tid,
        traceUs: event.ts,
        ...getThreadInfo(metadata, event.pid, event.tid)
      }))
      .filter(anchor => anchor.processName === 'Renderer')
      .sort((left, right) => left.traceUs - right.traceUs);

  if (!selectedEtlPair || selectedEtlPair.renderers.length === 0) {
    return allAnchors;
  }

  const rendererPidSet = new Set(selectedEtlPair.renderers.map(renderer => renderer.pid));
  const pidMatchedAnchors = allAnchors.filter(anchor => rendererPidSet.has(anchor.pid));
  if (pidMatchedAnchors.length >= Math.min(allAnchors.length, selectedEtlPair.renderers.length, 2)) {
    return pidMatchedAnchors;
  }

  return allAnchors;
}

function isRasterThreadName(threadName) {
  return threadName === 'ThreadPoolForegroundWorker' || threadName.includes('CompositorTileWorker');
}

function buildTraceThreadScope(metadata, selectedEtlPair) {
  if (!selectedEtlPair) {
    return null;
  }

  const selectedPids = new Set([
    selectedEtlPair.browser.pid,
    selectedEtlPair.gpu.pid,
    ...selectedEtlPair.renderers.map(renderer => renderer.pid)
  ]);
  const tracedThreadNames = new Map();
  const rasterThreadKeys = new Set();

  for (const [key, threadName] of metadata.threadNames.entries()) {
    const [pidText, tidText] = key.split(':');
    const pid = Number(pidText);
    if (!selectedPids.has(pid)) {
      continue;
    }
    tracedThreadNames.set(key, threadName);
    if (isRasterThreadName(threadName)) {
      rasterThreadKeys.add(key);
    }
  }

  return {
    selectedPids,
    tracedThreadNames,
    rasterThreadKeys
  };
}

function parseCswitchThreadRows(outputText) {
  return outputText
      .split(/\r?\n/)
      .map(line => {
        const match = /^\s*(\d+),\s+(.+?) \((\d+)\),\s+(\d+)\s*$/.exec(line);
        if (!match) {
          return null;
        }
        return {
          timeUs: Number(match[1]),
          processName: match[2],
          pid: Number(match[3]),
          tid: Number(match[4])
        };
      })
      .filter(Boolean);
}

function computeEtlPerFrameCpuMetrics(displayFrames, preferredMethod, traceThreadScope, readCswitchRange) {
  if (!preferredMethod || !traceThreadScope || !readCswitchRange) {
    return null;
  }

  const rows = displayFrames.map(frame => {
    const frameStartEtlUs = frame.startUs - preferredMethod.offsetUs;
    const frameEndEtlUs = frame.endUs - preferredMethod.offsetUs;
    const cswitchRows = parseCswitchThreadRows(readCswitchRange(frameStartEtlUs, frameEndEtlUs));
    let totalAllUs = 0;
    let rasterUs = 0;

    for (const row of cswitchRows) {
      const threadKey = `${row.pid}:${row.tid}`;
      if (!traceThreadScope.tracedThreadNames.has(threadKey)) {
        continue;
      }

      totalAllUs += row.timeUs;
      if (traceThreadScope.rasterThreadKeys.has(threadKey)) {
        rasterUs += row.timeUs;
      }
    }

    return {
      frameIndex: frame.index,
      frameStartTraceUs: frame.startUs,
      frameEndTraceUs: frame.endUs,
      frameDurationMs: frame.durMs,
      frameStartEtlSec: mapTraceUsWithOffset(preferredMethod.offsetUs, frame.startUs),
      frameEndEtlSec: mapTraceUsWithOffset(preferredMethod.offsetUs, frame.endUs),
      totalAllMs: Number((totalAllUs / 1000).toFixed(3)),
      rasterMs: Number((rasterUs / 1000).toFixed(3))
    };
  });

  return {
    methodKey: preferredMethod.key,
    offsetUs: preferredMethod.offsetUs,
    uncertaintyUs: preferredMethod.uncertaintyUs,
    tracedThreadCount: traceThreadScope.tracedThreadNames.size,
    rasterThreadCount: traceThreadScope.rasterThreadKeys.size,
    rows
  };
}

async function computeEtlPerFrameCpuMetricsParallel(displayFrames, preferredMethod, traceThreadScope, readCswitchRangeAsync, jobs) {
  if (!preferredMethod || !traceThreadScope || !readCswitchRangeAsync) {
    return null;
  }

  const rows = new Array(displayFrames.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= displayFrames.length) {
        return;
      }

      const frame = displayFrames[index];
      const frameStartEtlUs = frame.startUs - preferredMethod.offsetUs;
      const frameEndEtlUs = frame.endUs - preferredMethod.offsetUs;
      const cswitchRows = parseCswitchThreadRows(await readCswitchRangeAsync(frameStartEtlUs, frameEndEtlUs));
      let totalAllUs = 0;
      let rasterUs = 0;

      for (const row of cswitchRows) {
        const threadKey = `${row.pid}:${row.tid}`;
        if (!traceThreadScope.tracedThreadNames.has(threadKey)) {
          continue;
        }

        totalAllUs += row.timeUs;
        if (traceThreadScope.rasterThreadKeys.has(threadKey)) {
          rasterUs += row.timeUs;
        }
      }

      rows[index] = {
        frameIndex: frame.index,
        frameStartTraceUs: frame.startUs,
        frameEndTraceUs: frame.endUs,
        frameDurationMs: frame.durMs,
        frameStartEtlSec: mapTraceUsWithOffset(preferredMethod.offsetUs, frame.startUs),
        frameEndEtlSec: mapTraceUsWithOffset(preferredMethod.offsetUs, frame.endUs),
        totalAllMs: Number((totalAllUs / 1000).toFixed(3)),
        rasterMs: Number((rasterUs / 1000).toFixed(3))
      };
    }
  }

  const workerCount = Math.min(Math.max(1, jobs), displayFrames.length);
  await Promise.all(Array.from({length: workerCount}, () => worker()));

  return {
    methodKey: preferredMethod.key,
    offsetUs: preferredMethod.offsetUs,
    uncertaintyUs: preferredMethod.uncertaintyUs,
    tracedThreadCount: traceThreadScope.tracedThreadNames.size,
    rasterThreadCount: traceThreadScope.rasterThreadKeys.size,
    rows
  };
}

function parseRendererStartRunLoopEvents(outputText, rendererPidSet) {
  const anchors = [];
  const pattern = /^Microsoft\.MSEdge\/Startup\.Renderer\.LoadTime\.ChromeMainToRendererStartRunLoop\/,\s+(\d+),\s+msedge\.exe \((\d+)\),\s+(\d+),.*?"(Begin|End)",\s+([^,]+),\s+(\d+)(?:,\s+(\d+))?/;

  for (const line of outputText.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (!match) {
      continue;
    }

    const pid = Number(match[2]);
    if (rendererPidSet && !rendererPidSet.has(pid)) {
      continue;
    }

    anchors.push({
      family: 'renderer-start-run-loop',
      etlUs: Number(match[1]),
      pid,
      tid: Number(match[3]),
      phase: match[4],
      id: match[5],
      traceUs: Number(match[6]),
      durationUs: match[7] ? Number(match[7]) : null
    });
  }

  return anchors;
}

function parseStartProcessAnchorEvents(outputText, browserPid) {
  const anchors = [];
  const startTypedPattern = /^Microsoft\.MSEdge\/StartProcessWithAccess\/,\s+(\d+),\s+msedge\.exe \((\d+)\),\s+(\d+),.*?"(Begin|End)",\s+(\d+),\s+([^,]+),\s+"([^"]+)",\s+"([^"]+)"/;
  const startDurationPattern = /^Microsoft\.MSEdge\/StartProcessWithAccess\/,\s+(\d+),\s+msedge\.exe \((\d+)\),\s+(\d+),.*?"(Begin|End)",\s+([^,]+),\s+(\d+),\s+(\d+)/;
  const launchPattern = /^Microsoft\.MSEdge\/StartProcessWithAccess::LAUNCHPROCESS\/,\s+(\d+),\s+msedge\.exe \((\d+)\),\s+(\d+),.*?"(Begin|End)",\s+([^,]+),\s+(\d+)(?:,\s+(\d+))?/;

  for (const line of outputText.split(/\r?\n/)) {
    let match = startTypedPattern.exec(line);
    if (match) {
      const pid = Number(match[2]);
      if (pid !== browserPid) {
        continue;
      }
      anchors.push({
        family: 'start-process-with-access',
        etlUs: Number(match[1]),
        pid,
        tid: Number(match[3]),
        phase: match[4],
        traceUs: Number(match[5]),
        id: match[6],
        processType: match[7],
        tag: match[8],
        durationUs: null
      });
      continue;
    }

    match = startDurationPattern.exec(line);
    if (match) {
      const pid = Number(match[2]);
      if (pid !== browserPid) {
        continue;
      }
      anchors.push({
        family: 'start-process-with-access',
        etlUs: Number(match[1]),
        pid,
        tid: Number(match[3]),
        phase: match[4],
        id: match[5],
        traceUs: Number(match[6]),
        durationUs: Number(match[7]),
        processType: null,
        tag: null
      });
      continue;
    }

    match = launchPattern.exec(line);
    if (!match) {
      continue;
    }

    const pid = Number(match[2]);
    if (pid !== browserPid) {
      continue;
    }
    anchors.push({
      family: 'start-process-launch',
      etlUs: Number(match[1]),
      pid,
      tid: Number(match[3]),
      phase: match[4],
      id: match[5],
      traceUs: Number(match[6]),
      durationUs: match[7] ? Number(match[7]) : null,
      processType: null,
      tag: null
    });
  }

  return anchors;
}

function collectEtlRendererStartRunLoopAnchors(selectedEtlPair, readDumpRange) {
  if (!selectedEtlPair || selectedEtlPair.renderers.length === 0) {
    return [];
  }

  const rendererPidSet = new Set(selectedEtlPair.renderers.map(renderer => renderer.pid));
  const anchors = [];
  for (const renderer of selectedEtlPair.renderers) {
    const startUs = renderer.startSec * 1e6;
    const dumpText = readDumpRange(
        startUs - 10000,
        startUs + 120000,
        ['Microsoft.MSEdge/Startup.Renderer.LoadTime.ChromeMainToRendererStartRunLoop/']);
    anchors.push(...parseRendererStartRunLoopEvents(dumpText, rendererPidSet));
  }

  return dedupeBy(
      anchors,
      anchor => `${anchor.pid}|${anchor.phase}|${anchor.etlUs}|${anchor.traceUs}|${anchor.id}`)
      .sort((left, right) => left.traceUs - right.traceUs);
}

function collectEtlStartProcessAnchors(selectedEtlPair, readDumpRange) {
  if (!selectedEtlPair || selectedEtlPair.renderers.length === 0) {
    return [];
  }

  const anchors = [];
  for (const renderer of selectedEtlPair.renderers) {
    const startUs = renderer.startSec * 1e6;
    const dumpText = readDumpRange(
        startUs - 10000,
        startUs + 10000,
        [
          'Microsoft.MSEdge/StartProcessWithAccess/',
          'Microsoft.MSEdge/StartProcessWithAccess::LAUNCHPROCESS/'
        ]);
    anchors.push(...parseStartProcessAnchorEvents(dumpText, selectedEtlPair.browser.pid));
  }

  return dedupeBy(
      anchors,
      anchor => `${anchor.family}|${anchor.phase}|${anchor.etlUs}|${anchor.traceUs}|${anchor.id}`)
      .sort((left, right) => left.traceUs - right.traceUs);
}

function collectRendererCommandLineClockAnchors(selectedEtlPair) {
  if (!selectedEtlPair || selectedEtlPair.renderers.length === 0) {
    return [];
  }

  const anchors = selectedEtlPair.renderers
      .map(renderer => {
        const launchTimeTicks = parseNumericSwitch(renderer.commandLine, 'launch-time-ticks');
        const timeTicksAtUnixEpoch = parseNumericSwitch(renderer.commandLine, 'time-ticks-at-unix-epoch');
        if (!Number.isFinite(launchTimeTicks) || !Number.isFinite(timeTicksAtUnixEpoch)) {
          return null;
        }

        return {
          family: 'renderer-launch-time-ticks',
          pid: renderer.pid,
          tid: null,
          traceUs: launchTimeTicks,
          etlUs: Math.round(renderer.startSec * 1e6),
          offsetUs: launchTimeTicks - Math.round(renderer.startSec * 1e6),
          phase: 'ProcessStart',
          processType: 'renderer',
          tag: 'command-line',
          launchTimeTicks,
          timeTicksAtUnixEpoch
        };
      })
      .filter(Boolean);

  return dedupeBy(anchors, anchor => `${anchor.pid}|${anchor.launchTimeTicks}|${anchor.etlUs}`)
      .sort((left, right) => left.traceUs - right.traceUs);
}

function pairRendererAnchors(traceAnchors, etlAnchors) {
  if (traceAnchors.length === 0 || etlAnchors.length === 0) {
    return [];
  }

  const etlByPid = new Map(etlAnchors.map(anchor => [anchor.pid, anchor]));
  const pidPairs = traceAnchors
      .filter(anchor => etlByPid.has(anchor.pid))
      .map(anchor => ({
        matchKind: 'pid',
        trace: anchor,
        etl: etlByPid.get(anchor.pid)
      }))
      .sort((left, right) => left.trace.traceUs - right.trace.traceUs);

  if (pidPairs.length >= Math.min(traceAnchors.length, etlAnchors.length, 2)) {
    return pidPairs;
  }

  const sortedTraceAnchors = [...traceAnchors].sort((left, right) => left.traceUs - right.traceUs);
  const sortedEtlAnchors = [...etlAnchors].sort((left, right) => left.traceUs - right.traceUs);
  return Array.from({length: Math.min(sortedTraceAnchors.length, sortedEtlAnchors.length)}, (_, index) => ({
    matchKind: 'ordinal',
    trace: sortedTraceAnchors[index],
    etl: sortedEtlAnchors[index]
  }));
}

function mapTraceUsWithOffset(offsetUs, traceUs) {
  return Number(((traceUs - offsetUs) / 1e6).toFixed(6));
}

function mapWindowWithOffset(offsetUs, startUs, endUs) {
  return {
    startEtlSec: mapTraceUsWithOffset(offsetUs, startUs),
    endEtlSec: mapTraceUsWithOffset(offsetUs, endUs)
  };
}

function buildOffsetMappedFrames(offsetUs, interactionRange, producedFrames, displayFrameSegments) {
  return {
    startupWindow: mapWindowWithOffset(offsetUs, interactionRange[0], producedFrames[0].draw.ts),
    startupThroughFirstSwap: producedFrames[0].swap
      ? mapWindowWithOffset(offsetUs, interactionRange[0], producedFrames[0].swap.ts + producedFrames[0].swap.dur)
      : null,
    displayFrames: displayFrameSegments.map(frame => ({
      index: frame.index,
      frame: mapWindowWithOffset(offsetUs, frame.startUs, frame.endUs)
    })),
    frames: producedFrames.map(frame => ({
      index: frame.index,
      draw: mapWindowWithOffset(offsetUs, frame.draw.ts, frame.draw.ts + frame.draw.dur),
      wrapper: frame.wrapper
        ? mapWindowWithOffset(offsetUs, frame.wrapper.ts, frame.wrapper.ts + frame.wrapper.dur)
        : null,
      swap: frame.swap
        ? mapWindowWithOffset(offsetUs, frame.swap.ts, frame.swap.ts + frame.swap.dur)
        : null
    }))
  };
}

function buildSamplePoints(interactionRange, producedFrames) {
  const points = [
    {key: 'interaction-start', label: 'interaction start', traceUs: interactionRange[0]},
    {key: 'first-draw-start', label: 'first produced draw start', traceUs: producedFrames[0].draw.ts}
  ];

  if (producedFrames[0].swap) {
    points.push({
      key: 'first-swap-end',
      label: 'first swap end',
      traceUs: producedFrames[0].swap.ts + producedFrames[0].swap.dur
    });
  }

  return points;
}

function buildSampleMappingsWithOffset(offsetUs, samplePoints) {
  return samplePoints.map(point => ({
    key: point.key,
    label: point.label,
    traceUs: point.traceUs,
    etlSec: mapTraceUsWithOffset(offsetUs, point.traceUs)
  }));
}

function buildLegacySampleMappings(anchorEtlStartSec, origin, samplePoints) {
  return samplePoints.map(point => ({
    key: point.key,
    label: point.label,
    traceUs: point.traceUs,
    etlSec: Number(mapTraceUsToEtlSec(anchorEtlStartSec, origin.traceUs, point.traceUs).toFixed(6))
  }));
}

function buildOffsetMethodFromPairs(key, label, anchorPairs, interactionRange, producedFrames, displayFrameSegments, options = {}) {
  if (anchorPairs.length === 0) {
    return null;
  }

  const offsetsUs = anchorPairs.map(pair => pair.trace.traceUs - pair.etl.etlUs);
  const offsetUs = Math.round(offsetsUs.reduce((sum, value) => sum + value, 0) / offsetsUs.length);
  const uncertaintyUs = Math.max(...offsetsUs.map(value => Math.abs(value - offsetUs)));
  const payloadAgreementMaxAbsUs = Math.max(...anchorPairs.map(pair => Math.abs(pair.etl.traceUs - pair.trace.traceUs)));

  return {
    key,
    label,
    recommendedForFrameMapping: options.recommendedForFrameMapping !== false,
    familySpecific: !!options.familySpecific,
    note: options.note || null,
    offsetUs,
    uncertaintyUs,
    anchorCount: anchorPairs.length,
    payloadAgreementMaxAbsUs,
    anchors: anchorPairs.map(pair => ({
      matchKind: pair.matchKind,
      tracePid: pair.trace.pid,
      traceTid: pair.trace.tid,
      traceUs: pair.trace.traceUs,
      etlPid: pair.etl.pid,
      etlTid: pair.etl.tid,
      etlUs: pair.etl.etlUs,
      etlPhase: pair.etl.phase,
      payloadTraceUs: pair.etl.traceUs,
      payloadVsTraceDeltaUs: pair.etl.traceUs - pair.trace.traceUs,
      directOffsetUs: pair.trace.traceUs - pair.etl.etlUs,
      directErrorUs: pair.trace.traceUs - offsetUs - pair.etl.etlUs,
      durationUs: pair.etl.durationUs || null
    })),
    mappedFrames: buildOffsetMappedFrames(offsetUs, interactionRange, producedFrames, displayFrameSegments)
  };
}

function findTightOffsetCluster(anchors, maxWidthUs) {
  if (anchors.length === 0) {
    return [];
  }

  const sortedAnchors = anchors
      .map(anchor => ({...anchor, offsetUs: anchor.traceUs - anchor.etlUs}))
      .sort((left, right) => left.offsetUs - right.offsetUs);

  let bestWindow = {start: 0, end: 0, count: 1, widthUs: 0};
  let start = 0;
  for (let end = 0; end < sortedAnchors.length; end++) {
    while (sortedAnchors[end].offsetUs - sortedAnchors[start].offsetUs > maxWidthUs) {
      start += 1;
    }
    const count = end - start + 1;
    const widthUs = sortedAnchors[end].offsetUs - sortedAnchors[start].offsetUs;
    if (count > bestWindow.count || (count === bestWindow.count && widthUs < bestWindow.widthUs)) {
      bestWindow = {start, end, count, widthUs};
    }
  }

  return sortedAnchors.slice(bestWindow.start, bestWindow.end + 1);
}

function buildOffsetMethodFromAnchors(key, label, anchors, interactionRange, producedFrames, displayFrameSegments, options = {}) {
  if (anchors.length === 0) {
    return null;
  }

  const cluster = findTightOffsetCluster(anchors, options.maxClusterWidthUs || 100);
  if (cluster.length === 0) {
    return null;
  }

  const offsetUsValues = cluster.map(anchor => anchor.offsetUs !== undefined ? anchor.offsetUs : anchor.traceUs - anchor.etlUs);
  const offsetUs = Math.round(offsetUsValues.reduce((sum, value) => sum + value, 0) / offsetUsValues.length);
  const uncertaintyUs = Math.max(...offsetUsValues.map(value => Math.abs(value - offsetUs)));

  return {
    key,
    label,
    recommendedForFrameMapping: options.recommendedForFrameMapping !== false,
    familySpecific: !!options.familySpecific,
    note: options.note || null,
    offsetUs,
    uncertaintyUs,
    anchorCount: cluster.length,
    candidateAnchorCount: anchors.length,
    payloadAgreementMaxAbsUs: null,
    anchors: cluster.map(anchor => ({
      matchKind: 'payload',
      tracePid: null,
      traceTid: null,
      traceUs: anchor.traceUs,
      etlPid: anchor.pid,
      etlTid: anchor.tid,
      etlUs: anchor.etlUs,
      etlPhase: anchor.phase,
      payloadTraceUs: anchor.traceUs,
      payloadVsTraceDeltaUs: 0,
      directOffsetUs: anchor.traceUs - anchor.etlUs,
      directErrorUs: anchor.traceUs - offsetUs - anchor.etlUs,
      durationUs: anchor.durationUs || null,
      processType: anchor.processType || null,
      tag: anchor.tag || null,
      family: anchor.family
    })),
    mappedFrames: buildOffsetMappedFrames(offsetUs, interactionRange, producedFrames, displayFrameSegments)
  };
}

function pickOrigin(origins, preferredKeys) {
  for (const key of preferredKeys) {
    const origin = origins.find(candidate => candidate.key === key);
    if (origin) {
      return origin;
    }
  }
  return null;
}

function buildLegacyComparisons(origins, resolvedEtlStartsSec, samplePoints, preferredMethod) {
  if (!preferredMethod) {
    return [];
  }

  const preferredSamplesByKey = new Map(
      preferredMethod.sampleMappings.map(sample => [sample.key, sample.etlSec]));
  const comparisons = [];
  const comparisonConfigs = [
    {
      key: 'legacy-browser-start',
      label: 'Legacy browser process start',
      anchorSec: resolvedEtlStartsSec.browser,
      origin: pickOrigin(origins, ['browser:first_non_perfetto_x', 'browser:first_x'])
    },
    {
      key: 'legacy-gpu-start',
      label: 'Legacy GPU process start',
      anchorSec: resolvedEtlStartsSec.gpu,
      origin: pickOrigin(origins, ['gpu_process:first_non_perfetto_x', 'gpu_process:first_x'])
    }
  ];

  for (const config of comparisonConfigs) {
    if (config.anchorSec === null || !config.origin) {
      continue;
    }
    const sampleMappings = buildLegacySampleMappings(config.anchorSec, config.origin, samplePoints)
        .map(sample => ({
          ...sample,
          deltaVsPreferredUs: preferredSamplesByKey.has(sample.key)
            ? Math.round((sample.etlSec - preferredSamplesByKey.get(sample.key)) * 1e6)
            : null
        }));
    comparisons.push({
      key: config.key,
      label: config.label,
      originKey: config.origin.key,
      anchorSec: config.anchorSec,
      sampleMappings
    });
  }

  return comparisons;
}

function buildTimeAlignment(events, metadata, interactionRange, producedFrames, displayFrameSegments, origins, selectedEtlPair, etlPath, xperfPath, resolvedEtlStartsSec) {
  if (!etlPath || !xperfPath || !selectedEtlPair) {
    return null;
  }

  const readDumpRange = createDumpRangeReader(etlPath, xperfPath);
  const samplePoints = buildSamplePoints(interactionRange, producedFrames);
  const traceRendererAnchors = collectTraceRendererStartMsgLoopAnchors(events, metadata, selectedEtlPair);
  const etlRendererAnchors = collectEtlRendererStartRunLoopAnchors(selectedEtlPair, readDumpRange)
      .filter(anchor => anchor.phase === 'End');
  const rendererMethod = buildOffsetMethodFromPairs(
      'renderer-start-msg-loop',
      'Renderer start message loop',
      pairRendererAnchors(traceRendererAnchors, etlRendererAnchors),
      interactionRange,
      producedFrames,
      displayFrameSegments,
      {
        recommendedForFrameMapping: true,
        note: 'Preferred generic frame-mapping anchor. ETL renderer-start payload timestamps match HTML RendererMain.START_MSG_LOOP markers.'
      });

  const startProcessMethod = buildOffsetMethodFromAnchors(
      'start-process-with-access',
      'StartProcessWithAccess payload cluster',
      collectEtlStartProcessAnchors(selectedEtlPair, readDumpRange),
      interactionRange,
      producedFrames,
      displayFrameSegments,
      {
        recommendedForFrameMapping: false,
        familySpecific: true,
        maxClusterWidthUs: 100,
        note: 'Useful diagnostic anchor family, but not used for generic frame mapping because its family-specific write lag differs from renderer-start anchors.'
      });

  const commandLineClockMethod = buildOffsetMethodFromAnchors(
      'renderer-launch-time-ticks',
      'Renderer launch time ticks',
      collectRendererCommandLineClockAnchors(selectedEtlPair),
      interactionRange,
      producedFrames,
      displayFrameSegments,
      {
        recommendedForFrameMapping: true,
        familySpecific: false,
        maxClusterWidthUs: 5000,
        note: 'Fallback generic frame-mapping anchor. Uses renderer --launch-time-ticks from ETL process command lines when renderer-start ETW events are missing.'
      });

  const methods = [rendererMethod, commandLineClockMethod, startProcessMethod].filter(Boolean);
  const preferredMethod = methods.find(method => method.recommendedForFrameMapping) || null;
  const preferredSamplesByKey = preferredMethod
    ? new Map(preferredMethod.sampleMappings = buildSampleMappingsWithOffset(preferredMethod.offsetUs, samplePoints)
        .map(sample => [sample.key, sample.etlSec]))
    : null;

  for (const method of methods) {
    if (method === preferredMethod) {
      method.sampleMappings = buildSampleMappingsWithOffset(method.offsetUs, samplePoints).map(sample => ({
        ...sample,
        deltaVsPreferredUs: 0
      }));
      continue;
    }

    method.sampleMappings = buildSampleMappingsWithOffset(method.offsetUs, samplePoints).map(sample => ({
      ...sample,
      deltaVsPreferredUs: preferredSamplesByKey && preferredSamplesByKey.has(sample.key)
        ? Math.round((sample.etlSec - preferredSamplesByKey.get(sample.key)) * 1e6)
        : null
    }));
  }

  return {
    preferredMethodKey: preferredMethod ? preferredMethod.key : null,
    methods,
    legacyComparisons: buildLegacyComparisons(origins, resolvedEtlStartsSec, samplePoints, preferredMethod)
  };
}

function mapTraceUsToEtlSec(anchorEtlStartSec, originTraceUs, traceUs) {
  return anchorEtlStartSec + (traceUs - originTraceUs) / 1e6;
}

function mapWindow(anchorEtlStartSec, originTraceUs, startUs, endUs) {
  return {
    startEtlSec: Number(mapTraceUsToEtlSec(anchorEtlStartSec, originTraceUs, startUs).toFixed(6)),
    endEtlSec: Number(mapTraceUsToEtlSec(anchorEtlStartSec, originTraceUs, endUs).toFixed(6))
  };
}

function buildMappedFrames(anchorLabel, anchorEtlStartSec, origins, interactionRange, producedFrames) {
  return origins.map(origin => ({
    origin,
    startupWindow: mapWindow(anchorEtlStartSec, origin.traceUs, interactionRange[0], producedFrames[0].draw.ts),
    startupThroughFirstSwap: producedFrames[0].swap
        ? mapWindow(anchorEtlStartSec, origin.traceUs, interactionRange[0], producedFrames[0].swap.ts + producedFrames[0].swap.dur)
        : null,
    frames: producedFrames.map(frame => ({
      index: frame.index,
      draw: mapWindow(anchorEtlStartSec, origin.traceUs, frame.draw.ts, frame.draw.ts + frame.draw.dur),
      wrapper: frame.wrapper
          ? mapWindow(anchorEtlStartSec, origin.traceUs, frame.wrapper.ts, frame.wrapper.ts + frame.wrapper.dur)
          : null,
      swap: frame.swap
          ? mapWindow(anchorEtlStartSec, origin.traceUs, frame.swap.ts, frame.swap.ts + frame.swap.dur)
          : null
    }))
  }));
}

async function summarizeTrace(tracePath, options) {
  const traceData = decodeTraceHtmlData(tracePath);
  const events = traceData.traceEvents;
  const metadata = buildMetadata(events);
  const traceIdentity = extractTraceIdentity(traceData.traces);
  const interactionRange = findInteractionRange(events, options.interactionName);
  const origins = collectOriginCandidates(events, metadata);
    const producedFrames = collectProducedFrames(
      events, metadata, interactionRange, options.frameStart, options.frameLimit);
    const displayFrameData = collectDisplayFrameSegments(
      events, metadata, interactionRange, options.frameStart, options.frameLimit);
  const xperfPath = options.etlPath ? resolveXperfPath(options.xperfPath) : null;
  const etlProcessCandidates = options.etlPath ? deriveEtlProcessPairs(options.etlPath, xperfPath) : [];
  const etlTraceStats = options.etlPath ? parseTraceStats(runXperfTraceStats(options.etlPath, xperfPath)) : null;
  const pairSelection = selectEtlPair(etlProcessCandidates, options.pairIndex, traceIdentity);
  const selectedEtlPair = pairSelection.pair;
  const resolvedBrowserEtlStartSec = options.browserEtlStartSec !== null
    ? options.browserEtlStartSec
    : selectedEtlPair
      ? selectedEtlPair.browser.startSec
      : null;
  const resolvedGpuEtlStartSec = options.gpuEtlStartSec !== null
    ? options.gpuEtlStartSec
    : selectedEtlPair
      ? selectedEtlPair.gpu.startSec
      : null;
  const pairValidation = options.etlPath
    ? evaluatePairValidation(
        traceIdentity,
        etlTraceStats,
        etlProcessCandidates,
        selectedEtlPair,
        pairSelection.matchingPairIndexesByUserDataDir)
    : null;

  if (producedFrames.length === 0) {
    throw new Error('Could not find produced GPU frames on GPU Process / VizCompositorThread');
  }

  const timeAlignment = buildTimeAlignment(
      events,
      metadata,
      interactionRange,
      producedFrames,
      displayFrameData.frameSegments,
      origins,
      selectedEtlPair,
      options.etlPath,
      xperfPath,
      {
        browser: resolvedBrowserEtlStartSec,
        gpu: resolvedGpuEtlStartSec
      });
  const traceThreadScope = options.etlCpu && selectedEtlPair
    ? buildTraceThreadScope(metadata, selectedEtlPair)
    : null;
  const preferredMethod = timeAlignment && timeAlignment.preferredMethodKey
    ? timeAlignment.methods.find(method => method.key === timeAlignment.preferredMethodKey)
    : null;
  let etlPerFrameCpuMetrics = null;
  if (options.etlCpu && options.etlPath && xperfPath && preferredMethod && traceThreadScope) {
    if (options.etlCpuJobs > 1) {
      etlPerFrameCpuMetrics = await computeEtlPerFrameCpuMetricsParallel(
          displayFrameData.frameSegments,
          preferredMethod,
          traceThreadScope,
          createCswitchRangeReaderAsync(options.etlPath, xperfPath),
          options.etlCpuJobs);
    } else {
      etlPerFrameCpuMetrics = computeEtlPerFrameCpuMetrics(
          displayFrameData.frameSegments,
          preferredMethod,
          traceThreadScope,
          createCswitchRangeReader(options.etlPath, xperfPath));
    }
  }

  return {
    tracePath,
    interactionName: options.interactionName,
    interactionRangeUs: interactionRange,
    frameSelection: {
      startIndex: options.frameStart,
      limit: options.frameLimit
    },
    startupGapMs: Number(((producedFrames[0].draw.ts - interactionRange[0]) / 1000).toFixed(3)),
    etlPath: options.etlPath,
    xperfPath,
    traceIdentity,
    etlTraceStats,
    etlProcessCandidates,
    selectedEtlPair,
    selectedEtlPairReason: pairSelection.reason,
    pairValidation,
    timeAlignment,
    etlPerFrameCpuMetrics,
    displayEventCount: displayFrameData.displayEventCount,
    displayFrames: displayFrameData.frameSegments,
    resolvedEtlStartsSec: {
      browser: resolvedBrowserEtlStartSec,
      gpu: resolvedGpuEtlStartSec
    },
    originCandidates: origins,
    producedFrames: producedFrames.map(frame => ({
      index: frame.index,
      draw: {
        name: frame.draw.name,
        startUs: frame.draw.ts,
        endUs: frame.draw.ts + frame.draw.dur,
        durMs: Number((frame.draw.dur / 1000).toFixed(3))
      },
      wrapper: frame.wrapper ? {
        name: frame.wrapper.name,
        startUs: frame.wrapper.ts,
        endUs: frame.wrapper.ts + frame.wrapper.dur,
        durMs: Number((frame.wrapper.dur / 1000).toFixed(3))
      } : null,
      swap: frame.swap ? {
        name: frame.swap.name,
        startUs: frame.swap.ts,
        endUs: frame.swap.ts + frame.swap.dur,
        durMs: Number((frame.swap.dur / 1000).toFixed(3))
      } : null
    })),
    etlMappings: {
      browser: resolvedBrowserEtlStartSec === null ? null : buildMappedFrames(
          'browser', resolvedBrowserEtlStartSec, origins, interactionRange, producedFrames),
      gpu: resolvedGpuEtlStartSec === null ? null : buildMappedFrames(
          'gpu', resolvedGpuEtlStartSec, origins, interactionRange, producedFrames)
    }
  };
}

function printTimeAlignment(summary) {
  if (!summary.timeAlignment || summary.timeAlignment.methods.length === 0) {
    return;
  }

  console.log('Time alignment methods:');
  if (summary.timeAlignment.preferredMethodKey) {
    console.log(`  preferred method: ${summary.timeAlignment.preferredMethodKey}`);
  }
  for (const method of summary.timeAlignment.methods) {
    const tags = [];
    if (method.recommendedForFrameMapping) {
      tags.push('preferred');
    }
    if (method.familySpecific) {
      tags.push('family-specific');
    }
    const tagText = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    const payloadAgreementText = method.payloadAgreementMaxAbsUs === null
      ? ''
      : `, payload/html max abs ${method.payloadAgreementMaxAbsUs} us`;
    console.log(`  ${method.key}${tagText}: offset ${method.offsetUs} us +/- ${method.uncertaintyUs} us from ${method.anchorCount} anchor(s)${payloadAgreementText}`);
    if (method.candidateAnchorCount && method.candidateAnchorCount !== method.anchorCount) {
      console.log(`    retained ${method.anchorCount} of ${method.candidateAnchorCount} candidate anchors in the tightest offset cluster`);
    }
    if (method.note) {
      console.log(`    note: ${method.note}`);
    }
    for (const sample of method.sampleMappings) {
      const deltaText = sample.deltaVsPreferredUs === null || sample.deltaVsPreferredUs === 0
        ? ''
        : ` (delta vs preferred ${sample.deltaVsPreferredUs >= 0 ? '+' : ''}${sample.deltaVsPreferredUs} us)`;
      console.log(`    ${sample.label}: ${sample.etlSec.toFixed(6)} s${deltaText}`);
    }
  }
  console.log('');
}

function printLegacyComparisons(summary) {
  if (!summary.timeAlignment || summary.timeAlignment.legacyComparisons.length === 0) {
    return;
  }

  console.log('Legacy method comparisons:');
  for (const comparison of summary.timeAlignment.legacyComparisons) {
    console.log(`  ${comparison.label}: ${comparison.originKey} anchored at ${comparison.anchorSec.toFixed(6)} s`);
    for (const sample of comparison.sampleMappings) {
      const deltaText = sample.deltaVsPreferredUs === null
        ? ''
        : ` (delta vs preferred ${sample.deltaVsPreferredUs >= 0 ? '+' : ''}${sample.deltaVsPreferredUs} us)`;
      console.log(`    ${sample.label}: ${sample.etlSec.toFixed(6)} s${deltaText}`);
    }
  }
  console.log('');
}

function printEtlProcessCandidates(summary) {
  if (!summary.etlPath) {
    return;
  }

  console.log(`ETL: ${summary.etlPath}`);
  console.log(`xperf: ${summary.xperfPath}`);
  console.log('ETL browser/GPU candidates:');
  if (summary.etlProcessCandidates.length === 0) {
    console.log('  (no browser/GPU pairs found)');
    console.log('');
    return;
  }

  for (const pair of summary.etlProcessCandidates) {
    const selectedMarker = summary.selectedEtlPair && summary.selectedEtlPair.index === pair.index ? ' [selected]' : '';
    const userDataDirText = pair.browser.userDataDir ? `, user-data-dir ${pair.browser.userDataDir}` : '';
    console.log(`  pair ${pair.index}${selectedMarker}: browser pid ${pair.browser.pid} ${pair.browser.startSec.toFixed(6)}-${pair.browser.endSec.toFixed(6)} s, gpu pid ${pair.gpu.pid} ${pair.gpu.startSec.toFixed(6)}-${pair.gpu.endSec.toFixed(6)} s${userDataDirText}`);
  }
  console.log('');

  if (summary.selectedEtlPairReason) {
    console.log(`Selected ETL pair reason: ${summary.selectedEtlPairReason}`);
    console.log('');
  }

  if (!summary.selectedEtlPair && summary.etlProcessCandidates.length > 1 &&
      summary.resolvedEtlStartsSec.browser === null && summary.resolvedEtlStartsSec.gpu === null) {
    console.log('Multiple ETL pairs found. Re-run with --pair-index=<n> to auto-fill browser/gpu ETL start seconds for one pair.');
    console.log('');
  }
}

function printTraceIdentity(summary) {
  if (!summary.traceIdentity) {
    return;
  }

  console.log('Trace identity:');
  if (summary.traceIdentity.runtime) {
    console.log(`  runtime clock-domain: ${summary.traceIdentity.runtime.clockDomain || 'unknown'}`);
    console.log(`  runtime user-data-dir: ${summary.traceIdentity.runtime.userDataDir || 'unknown'}`);
  }
  if (summary.traceIdentity.telemetry) {
    console.log(`  telemetry traceStart UTC: ${summary.traceIdentity.telemetry.traceStartUtcIso || 'unknown'}`);
    console.log(`  telemetry benchmarkStart UTC: ${summary.traceIdentity.telemetry.benchmarkStartUtcIso || 'unknown'}`);
  }
  console.log('');
}

function printPairValidation(summary) {
  if (!summary.pairValidation) {
    return;
  }

  console.log('Trace vs ETL validation:');
  console.log(`  verdict: ${summary.pairValidation.verdict}`);
  if (summary.etlTraceStats) {
    console.log(`  ETL clock type: ${summary.etlTraceStats.clockType || 'unknown'}`);
    console.log(`  ETL capture UTC: ${summary.etlTraceStats.startTimeUtcIso || 'unknown'} - ${summary.etlTraceStats.endTimeUtcIso || 'unknown'}`);
  }
  for (const evidence of summary.pairValidation.evidence) {
    console.log(`  evidence: ${evidence}`);
  }
  for (const issue of summary.pairValidation.issues) {
    console.log(`  issue: ${issue}`);
  }
  if (!summary.pairValidation.canSafelyMap) {
    console.log('  warning: mapping output below is low-confidence until the trace and ETL are shown to be the same run.');
  }
  console.log('');
}

function printOrigins(origins) {
  console.log('Origin candidates:');
  for (const origin of origins) {
    console.log(`  ${origin.key}: ${origin.traceUs} us (${origin.processName} / ${origin.threadName} / ${origin.eventName})`);
  }
  console.log('');
}

function printFrames(summary) {
  console.log(`Interaction ${summary.interactionName}: ${summary.interactionRangeUs[0]}-${summary.interactionRangeUs[1]} us`);
  console.log(`Interaction gap to first produced draw: ${summary.startupGapMs.toFixed(3)} ms`);
  console.log(`DisplayRenderingStats events in interaction: ${summary.displayEventCount}`);
  console.log('Display frame segments:');
  for (const frame of summary.displayFrames) {
    console.log(`  frame ${frame.index}: ${frame.startUs}-${frame.endUs} us (${frame.durMs.toFixed(3)} ms)`);
  }
  console.log('');
  console.log('Produced frames:');
  for (const frame of summary.producedFrames) {
    console.log(`  frame ${frame.index}: draw ${frame.draw.startUs}-${frame.draw.endUs} us (${frame.draw.durMs.toFixed(3)} ms)`);
    if (frame.wrapper) {
      console.log(`    wrapper ${frame.wrapper.name}: ${frame.wrapper.startUs}-${frame.wrapper.endUs} us (${frame.wrapper.durMs.toFixed(3)} ms)`);
    }
    if (frame.swap) {
      console.log(`    swap ${frame.swap.name}: ${frame.swap.startUs}-${frame.swap.endUs} us (${frame.swap.durMs.toFixed(3)} ms)`);
    }
  }
  console.log('');
}

function printMappedFrames(label, mappedFrames) {
  if (!mappedFrames) {
    return;
  }

  console.log(`${label} ETL anchor models:`);
  for (const model of mappedFrames) {
    console.log(`  ${model.origin.key}: interaction->first-draw ${model.startupWindow.startEtlSec.toFixed(6)}-${model.startupWindow.endEtlSec.toFixed(6)} s`);
    if (model.startupThroughFirstSwap) {
      console.log(`    interaction->first-swap: ${model.startupThroughFirstSwap.startEtlSec.toFixed(6)}-${model.startupThroughFirstSwap.endEtlSec.toFixed(6)} s`);
    }
    for (const frame of model.frames) {
      console.log(`    frame ${frame.index} draw: ${frame.draw.startEtlSec.toFixed(6)}-${frame.draw.endEtlSec.toFixed(6)} s`);
      if (frame.wrapper) {
        console.log(`      wrapper: ${frame.wrapper.startEtlSec.toFixed(6)}-${frame.wrapper.endEtlSec.toFixed(6)} s`);
      }
      if (frame.swap) {
        console.log(`      swap: ${frame.swap.startEtlSec.toFixed(6)}-${frame.swap.endEtlSec.toFixed(6)} s`);
      }
    }
  }
  console.log('');
}

function printPreferredDisplayFrameMappings(summary) {
  if (!summary.timeAlignment || !summary.timeAlignment.preferredMethodKey) {
    return;
  }

  const preferredMethod = summary.timeAlignment.methods.find(
      method => method.key === summary.timeAlignment.preferredMethodKey);
  if (!preferredMethod || !preferredMethod.mappedFrames || preferredMethod.mappedFrames.displayFrames.length === 0) {
    return;
  }

  console.log(`Preferred mapped display frame windows (${preferredMethod.key}):`);
  for (const frame of preferredMethod.mappedFrames.displayFrames) {
    console.log(`  frame ${frame.index}: ${frame.frame.startEtlSec.toFixed(6)}-${frame.frame.endEtlSec.toFixed(6)} s`);
  }
  console.log('');
}

function printEtlPerFrameCpuMetrics(summary) {
  if (!summary.etlPerFrameCpuMetrics) {
    return;
  }

  console.log(`ETL per-frame CPU metrics (${summary.etlPerFrameCpuMetrics.methodKey}):`);
  console.log(`  traced thread count: ${summary.etlPerFrameCpuMetrics.tracedThreadCount}`);
  console.log(`  raster thread count: ${summary.etlPerFrameCpuMetrics.rasterThreadCount}`);
  for (const row of summary.etlPerFrameCpuMetrics.rows) {
    console.log(`  frame ${row.frameIndex}: ${row.frameStartEtlSec.toFixed(6)}-${row.frameEndEtlSec.toFixed(6)} s, total_all ${row.totalAllMs.toFixed(3)} ms, raster ${row.rasterMs.toFixed(3)} ms`);
  }
  console.log('');
}

function printSemanticsNote(summary) {
  if (!summary.etlPath) {
    return;
  }

  console.log('Note: these mapped ETL windows come from HTML interaction/frame timing.');
  console.log('They are not ETL-only GPU startup or shader-compilation windows.');
  console.log('Early GPU bring-up can occur before the mapped interaction->first-draw interval.');
  console.log('');
}

async function main() {
  const {tracePath, options} = parseArgs(process.argv.slice(2));
  const summary = await summarizeTrace(tracePath, options);

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`Trace: ${summary.tracePath}`);
  console.log('');
  printTraceIdentity(summary);
  printEtlProcessCandidates(summary);
  printPairValidation(summary);
  printTimeAlignment(summary);
  printLegacyComparisons(summary);
  printSemanticsNote(summary);
  printOrigins(summary.originCandidates);
  printFrames(summary);
  printPreferredDisplayFrameMappings(summary);
  printEtlPerFrameCpuMetrics(summary);
  printMappedFrames('Browser-start', summary.etlMappings.browser);
  printMappedFrames('GPU-start', summary.etlMappings.gpu);
}

main().catch(error => {
  console.error(error.message || error);
  process.exit(1);
});