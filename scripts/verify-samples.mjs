// Verify every public test sample through the repository's own CLI.
//
// Run directly:  node scripts/verify-samples.mjs        (npm run test:samples)
// Import in tests: verifySamples() -> { results, failures, total }
//
// Each case pins three things: the exact SHA-256 of the fixture, the CLI exit
// code, and the precise failure reason reported in the structured JSON. A
// fixture drifting out of sync with the parser fails loudly instead of
// quietly producing a nice-looking report.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'bin', 'live-photo-inspector.js');

const CASES = [
  {
    file: 'good-live-photo-480x640.pvt.zip',
    sha256: 'a05f9508f1c01b54e5c57b2937e3fabf71ce2bc50058f3f4ec25bb9df6c2c413',
    healthy: true,
    exitCode: 0,
    verdict: 'live-photo-package',
    fault: null,
  },
  {
    file: 'good-live-photo-720x1280.pvt.zip',
    sha256: '7bbb6208052b0fd54bbfdea64fb348500753f6b64fd22191722508d977d496dd',
    healthy: true,
    exitCode: 0,
    verdict: 'live-photo-package',
    fault: null,
  },
  {
    file: 'good-motion-photo.MP.jpg',
    sha256: 'fca786e2fbaf5e7e826d6f1a06b496fae7ac9e2297f6b06428824517e52caed9',
    healthy: true,
    exitCode: 0,
    verdict: 'motion-photo',
    fault: null,
  },
  {
    file: 'bad-uuid-mismatch.pvt.zip',
    sha256: '5175d0bc5a4984b1c2fecd598bddd23758614f04cbe9c5546f28cb57a93f91e1',
    healthy: false,
    exitCode: 1,
    verdict: 'live-photo-package',
    fault: 'uuid-mismatch',
  },
  {
    file: 'bad-missing-sit.pvt.zip',
    sha256: 'f4fd30ee5d359ace483625b95005153507b6ae6ff210328c38a0ecc4f4de2982',
    healthy: false,
    exitCode: 1,
    verdict: 'live-photo-package',
    fault: 'missing-still-image-time',
  },
  {
    file: 'bad-xmp-offset.MP.jpg',
    sha256: '29da9c35722b093c1f1e3fea2e8084442fe9e97e05acfb6e378ae63d863df6d8',
    healthy: false,
    exitCode: 1,
    verdict: 'motion-photo',
    fault: 'xmp-offset-truncated',
  },
  {
    file: 'bad-plain-still.jpg',
    sha256: '1e73cc12443fc1c82e11db977d30e8caca453d7f0a43111ad62078174012f715',
    healthy: false,
    exitCode: 1,
    verdict: 'plain-jpeg',
    fault: 'plain-still',
  },
];

function checkById(report, id) {
  const found = report.checks.find((c) => c.id === id);
  assert.ok(found, `report is missing check "${id}"`);
  return found;
}

// Pin the designed fault: everything else must still pass, otherwise the
// sample could be healthy/failing for the wrong reason.
function assertOnlyFault(report, faultId) {
  for (const c of report.checks.filter((c) => c.applicable && c.id !== faultId)) {
    assert.equal(c.ok, true, `${c.id} unexpectedly failed: ${c.detail}`);
  }
}

function assertReport(spec, report) {
  assert.equal(report.file, spec.file, 'report.file');
  assert.equal(report.verdict, spec.verdict, 'report.verdict');
  assert.equal(report.healthy, spec.healthy, 'report.healthy');
  assert.deepEqual(report.errors, [], 'report.errors must be empty');

  if (spec.fault === null) {
    for (const c of report.checks.filter((c) => c.applicable)) {
      assert.equal(c.ok, true, `${c.id}: ${c.detail}`);
    }
    if (spec.verdict === 'live-photo-package') {
      assert.equal(report.apple.identifiersMatch, true, 'UUIDs must match');
      assert.equal(report.apple.hasStillImageTime, true, 'still-image-time must be present');
      assert.equal(report.package.hasMetadataPlist, true, 'metadata.plist must exist');
    } else {
      assert.equal(report.motionPhoto.isMotionPhoto, true, 'Motion XMP must be present');
      assert.equal(report.motionPhoto.offsetsValid, true, 'container offsets must line up');
      assert.equal(report.motionPhoto.microVideoOffset, report.motionPhoto.videoLength);
    }
    return;
  }

  switch (spec.fault) {
    case 'uuid-mismatch': {
      assert.equal(report.apple.identifiersMatch, false, 'UUIDs must mismatch');
      assert.ok(report.apple.assetIdentifier && report.apple.contentIdentifier);
      assert.notEqual(report.apple.assetIdentifier, report.apple.contentIdentifier);
      const c = checkById(report, 'asset-identifier');
      assert.equal(c.ok, false, 'asset-identifier check must fail');
      assert.match(c.detail, /does NOT match the video content identifier/);
      assert.equal(report.apple.hasStillImageTime, true, 'SIT must be intact in this control');
      assertOnlyFault(report, 'asset-identifier');
      break;
    }
    case 'missing-still-image-time': {
      assert.equal(report.apple.hasStillImageTime, false, 'SIT track must be gone');
      assert.equal(report.video.hasStillImageTime, false, 'video report must reflect the missing track');
      assert.equal(report.apple.identifiersMatch, true, 'UUIDs must still match in this control');
      const c = checkById(report, 'still-image-time');
      assert.equal(c.ok, false, 'still-image-time check must fail');
      assert.match(c.detail, /No still-image-time metadata track/);
      assertOnlyFault(report, 'still-image-time');
      break;
    }
    case 'xmp-offset-truncated': {
      const mp = report.motionPhoto;
      assert.ok(mp, 'Motion Photo metadata must still be readable');
      assert.equal(mp.isMotionPhoto, true, 'XMP must be intact in this control');
      assert.equal(mp.offsetsValid, false, 'container offsets must be invalid');
      assert.equal(mp.microVideoOffset, 199406, 'XMP still declares 199406 bytes');
      assert.equal(mp.videoLength, 197358, 'appended MP4 is truncated to 197358 bytes');
      assert.equal(mp.microVideoOffset - mp.videoLength, 2048, 'exact 2048-byte truncation');
      const c = checkById(report, 'container-offsets');
      assert.equal(c.ok, false, 'container-offsets check must fail');
      assert.match(c.detail, /offsets do NOT line up/);
      assertOnlyFault(report, 'container-offsets');
      break;
    }
    case 'plain-still': {
      assert.equal(report.motionPhoto, null, 'no Motion Photo metadata');
      assert.equal(report.video, null, 'no embedded video');
      assert.equal(checkById(report, 'motion-xmp').ok, false, 'motion-xmp must fail');
      assert.equal(checkById(report, 'asset-identifier').ok, false, 'asset-identifier must fail');
      for (const c of report.checks.filter((c) => c.applicable)) {
        assert.equal(c.ok, false, `${c.id} must fail on a plain still`);
      }
      break;
    }
    default:
      throw new Error(`unknown fault: ${spec.fault}`);
  }
}

export function verifySamples() {
  const results = [];
  const failures = [];

  for (const spec of CASES) {
    const path = join(root, 'samples', spec.file);
    try {
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
      assert.equal(sha256, spec.sha256, 'SHA-256 drift');

      const run = spawnSync(process.execPath, [cli, '--json', path], {
        cwd: root,
        encoding: 'utf8',
      });
      assert.ifError(run.error);
      assert.equal(run.status, spec.exitCode, `CLI exit ${run.status} (stderr: ${run.stderr})`);
      const report = JSON.parse(run.stdout);
      assertReport(spec, report);

      const failed = report.checks.filter((c) => c.applicable && !c.ok).map((c) => c.id);
      results.push({ ...spec, sha256, report, stdout: run.stdout, stderr: run.stderr });
      console.log(
        `PASS  ${spec.file}  sha256=${sha256.slice(0, 12)}…  ` +
        `verdict=${report.verdict}  healthy=${report.healthy}  exit=${run.status}  ` +
        `failed-checks=[${failed.join(',') || 'none'}]`,
      );
    } catch (err) {
      failures.push({ file: spec.file, message: err.message });
      console.error(`FAIL  ${spec.file}  ${err.message}`);
    }
  }

  const passed = CASES.length - failures.length;
  console.log(`samples: ${passed}/${CASES.length} passed`);
  return { results, failures, total: CASES.length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = verifySamples().failures.length ? 1 : 0;
}
