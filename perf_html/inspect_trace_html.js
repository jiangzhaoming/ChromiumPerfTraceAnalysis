#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {
  decodeTraceHtmlData,
  writeFullTraceJson
} = require('./trace_html');

function usage() {
  console.error([
    'Usage: node inspect_trace_html.js <trace.html | dir>',
    '  [--json]',
    '  [--json-out=<path>]',
    '  [--extract-full-trace=<path>]',
    '',
    'Decodes every viewer-data block and selects the block with the largest',
    'traceEvents array. JSON output includes the selected trace metadata.'
  ].join('\n'));
  process.exit(1);
}

function parseArgs(argv) {
  let input = null;
  const options = {
    json: false,
    jsonOut: null,
    extractFullTrace: null
  };

  for (const arg of argv) {
    if (arg === '--json') {
      options.json = true;
    } else if (arg.startsWith('--json-out=')) {
      options.jsonOut = path.resolve(arg.slice('--json-out='.length));
    } else if (arg.startsWith('--extract-full-trace=')) {
      options.extractFullTrace =
        path.resolve(arg.slice('--extract-full-trace='.length));
    } else if (arg.startsWith('--')) {
      usage();
    } else if (!input) {
      input = arg;
    } else {
      usage();
    }
  }

  if (!input) {
    usage();
  }
  return {input, options};
}

function inspectTraceHtml(input, options = {}) {
  const traceData = decodeTraceHtmlData(input);
  const extraction = options.extractFullTrace
    ? writeFullTraceJson(input, options.extractFullTrace, traceData)
    : null;
  return {
    traceHtmlPath: traceData.traceHtmlPath,
    traceHtmlBytes: traceData.traceHtmlBytes,
    viewerDataBlocks: traceData.blockSummaries,
    selectedBlockIndex: traceData.selectedBlock.index,
    selectedTraceEvents: traceData.selectedBlock.traceEventCount,
    selectedMetadata: traceData.selectedTrace.metadata || {},
    extractedFullTrace: extraction
  };
}

function main() {
  const {input, options} = parseArgs(process.argv.slice(2));
  const report = inspectTraceHtml(input, options);

  if (options.jsonOut) {
    fs.mkdirSync(path.dirname(options.jsonOut), {recursive: true});
    fs.writeFileSync(options.jsonOut, JSON.stringify(report, null, 2));
  }
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`Trace: ${report.traceHtmlPath}`);
  console.log(`HTML bytes: ${report.traceHtmlBytes}`);
  console.log('');
  console.log('viewer-data blocks:');
  for (const block of report.viewerDataBlocks) {
    const selected = block.index === report.selectedBlockIndex ? '  [selected]' : '';
    console.log(
        `  ${block.index}: ${block.traceEvents} events, ` +
        `${block.decodedBytes} decoded bytes, sha256 ${block.sha256}${selected}`);
  }
  console.log('');
  console.log(`Selected trace events: ${report.selectedTraceEvents}`);
  console.log(
      `Metadata keys: ${Object.keys(report.selectedMetadata).sort().join(', ')}`);
  if (report.selectedMetadata.command_line) {
    console.log(`Command line: ${report.selectedMetadata.command_line}`);
  }
  if (report.extractedFullTrace) {
    console.log(`Full trace JSON: ${report.extractedFullTrace.path}`);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  inspectTraceHtml,
  parseArgs
};
