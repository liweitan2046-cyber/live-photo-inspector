// live-photo-inspector — inspect (and build) Apple Live Photos and
// Android Motion Photos with zero dependencies.
//
// Main entry: inspect(buffer, filename) -> structured health report.
// The lower-level parsers and writers are re-exported for direct use.

export { inspect, formatReport } from './inspect.js';

export {
  detectKind,
  extractJpegXmp,
  gifDurationSeconds,
  healthCheck,
  inspectMov,
  parseLivePhotoPackage,
  parseMotionPhoto,
  readAssetIdentifier,
  stripXmp,
} from './livephoto-parse.js';

export { readZipEntries } from './zip-read.js';
export { bytes, u16, u32, box, parseBoxes } from './iso-bmff.js';

// Writers (build the metadata that makes a still+video pair a Live Photo
// or a Motion Photo). Same code that powers videotolive.app conversions.
export { buildAppleMakerNote, insertAppleMakerNote } from './jpeg-makernote.js';
export {
  movieMetadataBox,
  patchLivePhoto,
  readMovieHeader,
  shiftChunkOffsets,
  stillImageTimeSample,
} from './mov-livephoto.js';
export {
  CAMERA_NS,
  CONTAINER_NS,
  ITEM_NS,
  MOTION_PHOTO_FILENAME,
  buildMotionPhotoXmp,
  createMotionPhotoJpeg,
  insertXmpApp1,
  inspectMotionPhoto,
  jpegApp1InsertOffset,
  motionPhotoFilename,
  presentationTimestampUs,
} from './motion-photo.js';
