import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createMotionPhotoJpeg,
  inspect,
  insertAppleMakerNote,
  parseLivePhotoPackage,
  parseMotionPhoto,
  patchLivePhoto,
  readAssetIdentifier,
  readZipEntries,
} from '../src/index.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pvt = readFileSync(join(root, 'samples/LivePhoto-SAMPLE.pvt.zip'));
const mp = readFileSync(join(root, 'samples/PXL_SAMPLE.MP.jpg'));
const UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;

test('inspect .pvt.zip sample: identifiers match, still-image-time present', () => {
  const report = inspect(pvt, 'LivePhoto-SAMPLE.pvt.zip');
  assert.equal(report.kind, 'pvt-zip');
  assert.equal(report.verdict, 'live-photo-package');
  assert.equal(report.healthy, true);
  assert.match(report.apple.assetIdentifier, UUID_RE);
  assert.equal(report.apple.contentIdentifier, report.apple.assetIdentifier);
  assert.equal(report.apple.identifiersMatch, true);
  assert.equal(report.apple.hasStillImageTime, true);
  assert.equal(report.package.hasMetadataPlist, true);
  assert.ok(report.package.still.name.endsWith('.JPG'));
  assert.ok(report.package.video.name.endsWith('.MOV'));
  assert.ok(report.video.durationSeconds > 0);
  for (const c of report.checks.filter((x) => x.applicable)) {
    assert.equal(c.ok, true, c.id);
  }
});

test('inspect .MP.jpg sample: Motion Photo XMP offsets line up', () => {
  const report = inspect(mp, 'PXL_SAMPLE.MP.jpg');
  assert.equal(report.kind, 'motion-photo');
  assert.equal(report.verdict, 'motion-photo');
  assert.equal(report.healthy, true);
  const m = report.motionPhoto;
  assert.equal(m.isMotionPhoto, true);
  assert.equal(m.offsetsValid, true);
  assert.equal(m.microVideoOffset, m.videoLength);
  assert.equal(m.jpegEnd + m.videoLength, report.size);
  assert.equal(m.videoOffset, m.jpegEnd);
  assert.ok(m.presentationTimestampUs >= 0);
  const motionItem = m.items.find((i) => i.semantic === 'MotionPhoto');
  assert.equal(motionItem.offset, m.videoOffset);
  assert.equal(motionItem.effectiveLength, m.videoLength);
  const primary = m.items.find((i) => i.semantic === 'Primary');
  assert.equal(primary.offset, 0);
  assert.equal(primary.effectiveLength, m.jpegEnd);
});

test('inspect accepts Uint8Array views with a byte offset (Buffer slices)', () => {
  const padded = Buffer.concat([Buffer.from([0, 1, 2]), mp]);
  const view = padded.subarray(3);
  const report = inspect(view, 'PXL_SAMPLE.MP.jpg');
  assert.equal(report.healthy, true);
  assert.equal(report.size, mp.length);
});

test('inspect unknown / plain data does not throw', () => {
  const report = inspect(Buffer.from('not a photo at all'), 'x.bin');
  assert.equal(report.kind, 'unknown');
  assert.equal(report.healthy, false);
});

test('writers round-trip: MakerNote + MOV patch + Motion Photo assembly', () => {
  const pkg = parseLivePhotoPackage(readZipEntries(pvt));
  const uuid = '123E4567-E89B-12D3-A456-426614174000';

  const still = insertAppleMakerNote(pkg.still.data, uuid);
  assert.equal(readAssetIdentifier(still), uuid);

  const mov = patchLivePhoto(pkg.video.data, uuid, 1);
  const movReport = inspect(mov, 'patched.MOV');
  assert.equal(movReport.apple.contentIdentifier, uuid);
  assert.equal(movReport.apple.hasStillImageTime, true);
  assert.equal(movReport.healthy, true);

  const parsed = parseMotionPhoto(mp);
  const rebuilt = createMotionPhotoJpeg(parsed.jpeg, parsed.video, {
    presentationTimestampUs: 1000000,
  });
  const rebuiltReport = inspect(rebuilt, 'rebuilt.MP.jpg');
  assert.equal(rebuiltReport.healthy, true);
  assert.equal(rebuiltReport.motionPhoto.videoLength, parsed.videoLength);
  assert.equal(rebuiltReport.motionPhoto.presentationTimestampUs, 1000000);
});

test('CLI: human output, --json, exit codes', () => {
  const bin = join(root, 'bin/live-photo-inspector.js');
  const human = execFileSync(process.execPath, [
    bin,
    join(root, 'samples/LivePhoto-SAMPLE.pvt.zip'),
    join(root, 'samples/PXL_SAMPLE.MP.jpg'),
  ], { encoding: 'utf8' });
  assert.match(human, /live-photo-package — healthy/);
  assert.match(human, /motion-photo — healthy/);
  assert.match(human, /AssetIdentifier: [0-9A-F-]{36}/);
  assert.match(human, /MicroVideoOffset=\d+/);

  const json = execFileSync(process.execPath, [
    bin, '--json', join(root, 'samples/PXL_SAMPLE.MP.jpg'),
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(json);
  assert.equal(parsed.healthy, true);
  assert.equal(parsed.motionPhoto.offsetsValid, true);

  // Missing file -> exit 2; --help -> exit 0.
  assert.throws(
    () => execFileSync(process.execPath, [bin, join(root, 'samples/nope.jpg')], { encoding: 'utf8' }),
    (err) => err.status === 2,
  );
  const help = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.match(help, /Usage: live-photo-inspector/);
});
