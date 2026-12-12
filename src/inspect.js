// Structured health report for Live Photo / Motion Photo files.
// inspect(buffer, filename) is synchronous and never throws on malformed
// input: problems land in `checks` / `errors` instead.
import {
  detectKind,
  extractJpegXmp,
  inspectMov,
  parseLivePhotoPackage,
  parseMotionPhoto,
  readAssetIdentifier,
} from './livephoto-parse.js';
import { readZipEntries } from './zip-read.js';

function asBytes(data) {
  if (data instanceof Uint8Array) return data; // Buffer included
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

function xmpVersion(xmp) {
  if (!xmp) return null;
  const m = /GCamera:MotionPhotoVersion\s*=\s*"([^"]*)"/.exec(xmp) ||
    /<GCamera:MotionPhotoVersion>([^<]*)</.exec(xmp);
  return m ? m[1] : null;
}

// Container directory items carry Length/Padding but no absolute offsets:
// items are laid out back to back from the end of the file, and a Primary
// item with Length 0 means "everything before the following items".
function withOffsets(items, fileSize) {
  const tail = items.reduce((n, item) => n + (item.length || 0) + (item.padding || 0), 0);
  let cursor = fileSize - tail;
  return items.map((item) => {
    const length = item.length === 0 && item.semantic === 'Primary' ? cursor : item.length;
    const offset = item.length === 0 && item.semantic === 'Primary' ? 0 : cursor;
    cursor = offset + length + (item.padding || 0);
    return { ...item, offset, effectiveLength: length };
  });
}

function check(id, ok, detail, applicable = true) {
  return { id, ok: applicable ? Boolean(ok) : null, applicable, detail };
}

/**
 * Inspect one file.
 * @param {Uint8Array|Buffer|ArrayBuffer} input file bytes
 * @param {string} [filename] used for kind detection hints and the report
 * @returns {object} structured report (JSON-serializable)
 */
export function inspect(input, filename = '') {
  const bytes = asBytes(input);
  const kind = detectKind(filename, bytes);
  const report = {
    file: filename || null,
    size: bytes.length,
    kind,
    verdict: 'unknown',
    healthy: false,
    apple: {
      assetIdentifier: null,
      contentIdentifier: null,
      identifiersMatch: null,
      hasStillImageTime: false,
    },
    motionPhoto: null,
    package: null,
    video: null,
    checks: [],
    errors: [],
  };

  let stillBytes = null;
  let videoBytes = null;
  let motion = null;

  try {
    if (kind === 'pvt-zip' || kind === 'livp') {
      const entries = readZipEntries(bytes);
      const pkg = parseLivePhotoPackage(entries);
      stillBytes = pkg.still?.data ?? null;
      videoBytes = pkg.video?.data ?? null;
      report.package = {
        entries: entries.map((e) => ({ name: e.name, size: e.data.length })),
        still: pkg.still ? { name: pkg.still.name, size: pkg.still.data.length } : null,
        video: pkg.video ? { name: pkg.video.name, size: pkg.video.data.length } : null,
        hasMetadataPlist: pkg.metadata != null,
      };
      report.verdict = stillBytes && videoBytes ? 'live-photo-package' : 'incomplete-package';
    } else if (kind === 'motion-photo' || kind === 'jpeg') {
      stillBytes = bytes;
      try {
        motion = parseMotionPhoto(bytes);
        if (motion.videoLength > 0) {
          videoBytes = motion.video;
          stillBytes = motion.jpeg;
        } else {
          motion = null;
        }
      } catch (err) {
        if (kind === 'motion-photo') report.errors.push(String(err.message || err));
        motion = null;
      }
      report.verdict = motion ? 'motion-photo' : 'plain-jpeg';
    } else if (kind === 'mov' || kind === 'mp4') {
      videoBytes = bytes;
      report.verdict = 'video-only';
    }
  } catch (err) {
    report.errors.push(String(err.message || err));
  }

  if (stillBytes) {
    report.apple.assetIdentifier = readAssetIdentifier(stillBytes);
  }
  if (videoBytes && videoBytes.length) {
    const mov = inspectMov(videoBytes);
    report.apple.contentIdentifier = mov.contentIdentifier;
    report.apple.hasStillImageTime = mov.hasStillImageTime;
    report.video = {
      size: videoBytes.length,
      durationSeconds: mov.durationSeconds,
      timescale: mov.timescale,
      hasContentIdentifier: mov.hasContentIdentifier,
      hasStillImageTime: mov.hasStillImageTime,
    };
  }
  if (report.apple.assetIdentifier && report.apple.contentIdentifier) {
    report.apple.identifiersMatch =
      report.apple.assetIdentifier === report.apple.contentIdentifier;
  }

  if (motion) {
    const xmp = extractJpegXmp(bytes);
    report.motionPhoto = {
      isMotionPhoto: motion.xmp.motionPhoto,
      version: xmpVersion(xmp),
      presentationTimestampUs: motion.xmp.presentationTimestampUs,
      microVideoOffset: motion.xmp.microVideoOffset,
      jpegEnd: motion.jpegEnd,
      videoOffset: motion.jpegEnd,
      videoLength: motion.videoLength,
      offsetsValid: motion.offsetsValid,
      items: withOffsets(motion.xmp.items, bytes.length),
    };
  }

  const isPackage = kind === 'pvt-zip' || kind === 'livp';
  const isMotion = report.verdict === 'motion-photo';
  const hasVideo = Boolean(videoBytes && videoBytes.length);

  report.checks = [
    check(
      'package-contents',
      Boolean(report.package?.still && report.package?.video),
      isPackage
        ? `Package holds ${report.package?.still ? 'a still (' + report.package.still.name + ')' : 'no still'} and ${report.package?.video ? 'a video (' + report.package.video.name + ')' : 'no video'}.`
        : 'Not a .pvt.zip/.livp package; package contents do not apply.',
      isPackage,
    ),
    check(
      'asset-identifier',
      Boolean(report.apple.assetIdentifier) && report.apple.identifiersMatch !== false,
      report.apple.assetIdentifier
        ? `AssetIdentifier ${report.apple.assetIdentifier} found in the still image MakerNote` +
          (report.apple.identifiersMatch === true
            ? '; it matches the video content identifier.'
            : report.apple.identifiersMatch === false
              ? `; it does NOT match the video content identifier ${report.apple.contentIdentifier}.`
              : '; no video content identifier to compare against.')
        : 'No Apple AssetIdentifier found in the still image MakerNote.',
      // A pure Android Motion Photo has no Apple identifier; only require
      // one for packages/plain stills, or check it when a hybrid file has one.
      Boolean(stillBytes) && (!isMotion || Boolean(report.apple.assetIdentifier)),
    ),
    check(
      'still-image-time',
      report.apple.hasStillImageTime,
      report.apple.hasStillImageTime
        ? 'The video carries a com.apple.quicktime.still-image-time metadata track.'
        : 'No still-image-time metadata track found in the video.',
      hasVideo && !isMotion,
    ),
    check(
      'motion-xmp',
      Boolean(report.motionPhoto?.isMotionPhoto),
      report.motionPhoto?.isMotionPhoto
        ? 'Motion Photo XMP present (GCamera:MotionPhoto=1' +
          (report.motionPhoto.version != null ? `, MotionPhotoVersion=${report.motionPhoto.version}` : '') +
          (report.motionPhoto.presentationTimestampUs != null &&
          report.motionPhoto.presentationTimestampUs >= 0
            ? `, presentationTimestampUs=${report.motionPhoto.presentationTimestampUs}`
            : '') +
          ').'
        : 'No Motion Photo XMP (GCamera:MotionPhoto) found in the still image.',
      isMotion || kind === 'jpeg',
    ),
    check(
      'container-offsets',
      Boolean(report.motionPhoto?.offsetsValid),
      report.motionPhoto
        ? `JPEG ends at byte ${report.motionPhoto.jpegEnd}; appended video is ${report.motionPhoto.videoLength} bytes` +
          (report.motionPhoto.microVideoOffset != null
            ? `; XMP MicroVideoOffset=${report.motionPhoto.microVideoOffset}`
            : '') +
          `; file is ${bytes.length} bytes` +
          (report.motionPhoto.offsetsValid ? ' — offsets line up.' : ' — offsets do NOT line up.')
        : isPackage
          ? 'Still and video are separate package files; Motion Photo container offsets do not apply.'
          : 'No Motion Photo container to check.',
      isMotion,
    ),
  ];

  const applicable = report.checks.filter((c) => c.applicable);
  report.healthy = applicable.length > 0 && applicable.every((c) => c.ok) &&
    report.errors.length === 0 &&
    ['live-photo-package', 'motion-photo'].includes(report.verdict);
  if (report.verdict === 'video-only') {
    // A lone MOV can still be a valid Live Photo video component.
    report.healthy = Boolean(report.apple.contentIdentifier && report.apple.hasStillImageTime);
  }
  return report;
}

/** Render a report from inspect() as plain text (the CLI's default output). */
export function formatReport(report) {
  const lines = [];
  lines.push(`${report.file || '(unnamed)'}  [${report.kind}]  ${report.size} bytes`);
  lines.push(`  verdict: ${report.verdict} — ${report.healthy ? 'healthy' : 'not healthy'}`);
  if (report.package) {
    for (const entry of report.package.entries) {
      lines.push(`  entry: ${entry.name} (${entry.size} bytes)`);
    }
  }
  if (report.apple.assetIdentifier) {
    lines.push(`  AssetIdentifier: ${report.apple.assetIdentifier}`);
  }
  if (report.apple.contentIdentifier) {
    lines.push(`  content identifier: ${report.apple.contentIdentifier}` +
      (report.apple.identifiersMatch == null ? '' : report.apple.identifiersMatch ? ' (match)' : ' (MISMATCH)'));
  }
  if (report.video) {
    lines.push(`  video: ${report.video.size} bytes, duration ${report.video.durationSeconds.toFixed(3)}s` +
      ` (timescale ${report.video.timescale}), still-image-time: ${report.video.hasStillImageTime ? 'yes' : 'no'}`);
  }
  if (report.motionPhoto) {
    const mp = report.motionPhoto;
    lines.push(`  motion photo: version=${mp.version ?? '?'}, presentationTimestampUs=${mp.presentationTimestampUs ?? '?'}`);
    lines.push(`  offsets: jpegEnd=${mp.jpegEnd}, videoOffset=${mp.videoOffset}, videoLength=${mp.videoLength}` +
      `, MicroVideoOffset=${mp.microVideoOffset ?? '?'}, valid=${mp.offsetsValid}`);
    for (const item of mp.items) {
      lines.push(`  container item: ${item.semantic} ${item.mime} offset=${item.offset} length=${item.effectiveLength} padding=${item.padding}`);
    }
  }
  for (const c of report.checks) {
    const mark = !c.applicable ? '–' : c.ok ? '✓' : '✗';
    lines.push(`  ${mark} ${c.id}: ${c.detail}`);
  }
  for (const err of report.errors) {
    lines.push(`  ! error: ${err}`);
  }
  return lines.join('\n');
}
