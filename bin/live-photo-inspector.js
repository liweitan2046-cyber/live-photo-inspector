#!/usr/bin/env node
// CLI: live-photo-inspector [--json] <file...>
// Exit codes: 0 = every file healthy, 1 = some file not healthy,
//             2 = usage / IO error.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { inspect, formatReport } from '../src/index.js';

const USAGE = `Usage: live-photo-inspector [--json] <file...>

Inspect Apple Live Photo packages (.pvt.zip, .livp), Android Motion Photos
(.MP.jpg), plain JPEGs and MOV/MP4 files. Reports the Apple AssetIdentifier,
the still-image-time metadata track, and Motion Photo XMP container offsets.

Options:
  --json      print the structured report(s) as JSON
  -h, --help  show this help

Exit codes: 0 = all healthy, 1 = some file not healthy, 2 = usage/IO error.`;

const args = process.argv.slice(2);
let json = false;
const files = [];
for (const arg of args) {
  if (arg === '--json') json = true;
  else if (arg === '-h' || arg === '--help') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg.startsWith('-')) {
    console.error(`Unknown option: ${arg}\n\n${USAGE}`);
    process.exit(2);
  } else {
    files.push(arg);
  }
}
if (!files.length) {
  console.error(USAGE);
  process.exit(2);
}

const reports = [];
let ioError = false;
for (const file of files) {
  let data;
  try {
    data = readFileSync(file);
  } catch (err) {
    console.error(`Cannot read ${file}: ${err.message}`);
    ioError = true;
    continue;
  }
  reports.push(inspect(data, basename(file)));
}

if (json) {
  console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
} else {
  console.log(reports.map(formatReport).join('\n\n'));
}

if (ioError) process.exit(2);
process.exit(reports.every((r) => r.healthy) ? 0 : 1);
