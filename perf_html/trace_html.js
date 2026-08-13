'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const VIEWER_DATA_PATTERN =
  /<script id="viewer-data" type=".*?">([\s\S]*?)<\/script>/g;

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
    throw new Error(
        `Expected an HTML trace file or a directory containing trace.html: ${resolved}`);
  }
  return resolved;
}

function decodeViewerDataBlocks(inputPath) {
  const traceHtmlPath = resolveTraceHtml(inputPath);
  const html = fs.readFileSync(traceHtmlPath, 'utf8');
  const blocks = [];
  let match;

  VIEWER_DATA_PATTERN.lastIndex = 0;
  while ((match = VIEWER_DATA_PATTERN.exec(html))) {
    const compressed = Buffer.from(match[1].trim(), 'base64');
    const decoded = zlib.gunzipSync(compressed);
    const data = JSON.parse(decoded.toString('utf8'));
    blocks.push({
      index: blocks.length + 1,
      compressedBytes: compressed.length,
      decodedBytes: decoded.length,
      sha256: crypto.createHash('sha256').update(decoded).digest('hex'),
      traceEventCount: Array.isArray(data.traceEvents) ? data.traceEvents.length : 0,
      topLevelKeys: data && typeof data === 'object' ? Object.keys(data).sort() : [],
      decoded,
      data
    });
  }

  if (blocks.length === 0) {
    throw new Error(`Could not find viewer-data blocks in ${traceHtmlPath}`);
  }
  return {traceHtmlPath, blocks};
}

function selectTraceEventsBlock(blocks, traceHtmlPath = 'trace.html') {
  const selected = blocks
      .filter(block => Array.isArray(block.data.traceEvents))
      .sort((left, right) =>
        right.traceEventCount - left.traceEventCount || left.index - right.index)[0];
  if (!selected) {
    throw new Error(`Could not find traceEvents in ${traceHtmlPath}`);
  }
  return selected;
}

function summarizeBlock(block) {
  return {
    index: block.index,
    compressedBytes: block.compressedBytes,
    decodedBytes: block.decodedBytes,
    sha256: block.sha256,
    traceEvents: block.traceEventCount,
    topLevelKeys: block.topLevelKeys
  };
}

function decodeTraceHtmlData(inputPath) {
  const {traceHtmlPath, blocks} = decodeViewerDataBlocks(inputPath);
  const selectedBlock = selectTraceEventsBlock(blocks, traceHtmlPath);
  return {
    traceHtmlPath,
    traceHtmlBytes: fs.statSync(traceHtmlPath).size,
    traces: blocks.map(block => block.data),
    traceEvents: selectedBlock.data.traceEvents,
    selectedTrace: selectedBlock.data,
    selectedBlock,
    blockSummaries: blocks.map(summarizeBlock)
  };
}

function writeFullTraceJson(inputPath, outputPath, existingTraceData = null) {
  const traceData = existingTraceData || decodeTraceHtmlData(inputPath);
  const resolvedOutput = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolvedOutput), {recursive: true});
  fs.writeFileSync(resolvedOutput, traceData.selectedBlock.decoded);
  return {
    path: resolvedOutput,
    bytes: traceData.selectedBlock.decodedBytes,
    sha256: traceData.selectedBlock.sha256,
    traceEvents: traceData.selectedBlock.traceEventCount
  };
}

module.exports = {
  decodeTraceHtmlData,
  decodeViewerDataBlocks,
  resolveTraceHtml,
  selectTraceEventsBlock,
  summarizeBlock,
  writeFullTraceJson
};
