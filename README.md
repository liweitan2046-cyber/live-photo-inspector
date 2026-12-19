# live-photo-inspector

Part of [VideoToLive](https://videotolive.app/) — Free browser-local converter to turn videos into iPhone Live Photos (.pvt.zip) and Android Motion Photos (.MP.jpg). No app, no upload, no watermark.

Zero-dependency Node.js inspector for **Apple Live Photos** (`.pvt.zip`, `.livp`)
and **Android Motion Photos** (`.MP.jpg`). It answers, from the bytes alone:

- Does the still carry an Apple **AssetIdentifier** (EXIF MakerNote tag `0x0011`),
  and does it match the video's `com.apple.quicktime.content.identifier`?
- Does the video carry a **`still-image-time`** metadata track (the key frame marker)?
- For Motion Photos, do the **XMP container offsets** (`GCamera:MicroVideoOffset`
  and the `Container:Directory` items) line up with the actual JPEG end and the
  appended MP4?

## Online browser tools (100% local, free for single files, no upload)

- [Video to Live Photo & Android Motion Photo converter](https://videotolive.app/)
- [Browser-based Frame Extractor & Format Health Checker](https://videotolive.app/live-photo-frame-extractor/)
- [iOS Live Photo Wallpaper Compatibility Guide & Public Test Method](https://videotolive.app/guides/ios-live-wallpaper-compatibility/)
- [How to import `.pvt.zip` on iPhone](https://videotolive.app/answers/import-pvt-zip/)

Format background: [Apple Live Photo format](https://videotolive.app/specs/apple-live-photo-format/)
· [Motion Photo vs Live Photo](https://videotolive.app/specs/motion-photo-vs-live-photo/)

This is the same parsing code that powers [videotolive.app](https://videotolive.app/)
conversions, extracted as a standalone MIT package. No site/business code, no
dependencies — just `Uint8Array`/`Buffer` in, structured report out.

## How it works

**Apple Live Photo** is a *pair* of files glued together by a shared UUID:

```
still.jpg ── EXIF APP1 ── MakerNote "Apple iOS\0" ── tag 0x0011 ── AssetIdentifier (UUID)
video.mov ── moov/meta/keys+ilst ── com.apple.quicktime.content.identifier ── same UUID
          └─ trak (mebx) ── com.apple.quicktime.still-image-time ── key-frame marker
```

A `.pvt.zip` / `.livp` is simply a ZIP holding that still + video (plus an
optional `metadata.plist`). If the two UUIDs differ, iOS treats the pair as
unrelated files — the classic "my Live Photo stopped moving" bug. The
inspector reads the MakerNote IFD (offsets relative to the note start, as
ExifTool does), walks the QuickTime `meta/keys/ilst` and the `mebx` sample
entry, and compares.

**Android Motion Photo** is a *single* JPEG with an MP4 appended after the
JPEG EOI marker (`FF D9`), described by XMP in an APP1 segment:

```
[ JPEG still ][ XMP: GCamera:MotionPhoto=1, MicroVideoOffset=N,
               MotionPhotoPresentationTimestampUs=T,
               Container:Directory → Primary (len 0) + MotionPhoto (len N) ]
[ MP4 video, N bytes ]
```

`MicroVideoOffset` counts back from end-of-file; the container directory
lists each item's length/padding. The inspector cross-checks all three
sources of truth — XMP offset, container item lengths, and the real
EOI/`ftyp` boundary — and reports the computed absolute offset of every item.

## Install & CLI

> Not yet published to npm. Until then, clone this repo and run the CLI
> directly with Node ≥ 18 — there is nothing to install (zero dependencies).

```bash
node bin/live-photo-inspector.js samples/LivePhoto-SAMPLE.pvt.zip samples/PXL_SAMPLE.MP.jpg
node bin/live-photo-inspector.js --json photo.MP.jpg
# after npm publish:
npx live-photo-inspector IMG_1234.pvt.zip
```

Exit codes: `0` = every file healthy, `1` = some file not healthy,
`2` = usage/IO error — so it drops into CI checks for media pipelines.

Real output on the bundled samples (the project's own sample files, in
`samples/`):

```text
$ node bin/live-photo-inspector.js samples/LivePhoto-SAMPLE.pvt.zip samples/PXL_SAMPLE.MP.jpg
LivePhoto-SAMPLE.pvt.zip  [pvt-zip]  71223 bytes
  verdict: live-photo-package — healthy
  entry: LivePhoto-SAMPLE.pvt/LivePhoto-SAMPLE.JPG (9641 bytes)
  entry: LivePhoto-SAMPLE.pvt/LivePhoto-SAMPLE.MOV (60820 bytes)
  entry: LivePhoto-SAMPLE.pvt/metadata.plist (278 bytes)
  AssetIdentifier: F1E4C291-8B58-4D6A-9F10-8E2C1A0B4D7F
  content identifier: F1E4C291-8B58-4D6A-9F10-8E2C1A0B4D7F (match)
  video: 60820 bytes, duration 2.000s (timescale 1000), still-image-time: yes
  ✓ package-contents: Package holds a still (LivePhoto-SAMPLE.pvt/LivePhoto-SAMPLE.JPG) and a video (LivePhoto-SAMPLE.pvt/LivePhoto-SAMPLE.MOV).
  ✓ asset-identifier: AssetIdentifier F1E4C291-8B58-4D6A-9F10-8E2C1A0B4D7F found in the still image MakerNote; it matches the video content identifier.
  ✓ still-image-time: The video carries a com.apple.quicktime.still-image-time metadata track.
  – motion-xmp: No Motion Photo XMP (GCamera:MotionPhoto) found in the still image.
  – container-offsets: Still and video are separate package files; Motion Photo container offsets do not apply.

PXL_SAMPLE.MP.jpg  [motion-photo]  66712 bytes
  verdict: motion-photo — healthy
  video: 56088 bytes, duration 2.000s (timescale 1000), still-image-time: no
  motion photo: version=1, presentationTimestampUs=1000000
  offsets: jpegEnd=10624, videoOffset=10624, videoLength=56088, MicroVideoOffset=56088, valid=true
  container item: Primary image/jpeg offset=0 length=10624 padding=0
  container item: MotionPhoto video/mp4 offset=10624 length=56088 padding=0
  – package-contents: Not a .pvt.zip/.livp package; package contents do not apply.
  – asset-identifier: No Apple AssetIdentifier found in the still image MakerNote.
  – still-image-time: No still-image-time metadata track found in the video.
  ✓ motion-xmp: Motion Photo XMP present (GCamera:MotionPhoto=1, MotionPhotoVersion=1, presentationTimestampUs=1000000).
  ✓ container-offsets: JPEG ends at byte 10624; appended video is 56088 bytes; XMP MicroVideoOffset=56088; file is 66712 bytes — offsets line up.
```

Checks marked `–` don't apply to that format (a pure Android Motion Photo has
no Apple identifier, and vice versa).

## Public Test Samples (`samples/`)

Seven synthetic fixtures (ffmpeg `testsrc2` — no real photos, faces, location
or private EXIF) cover each signal and its failure mode. The `bad-*` files are
deliberately broken controls, not corrupt downloads.

| File | Type | Expected verdict | Real-world cause it reproduces |
|---|---|---|---|
| `good-live-photo-480x640.pvt.zip` | Apple Live Photo (`.pvt.zip`) | healthy — matched UUID pair + `still-image-time`, 480×640 | compliant baseline |
| `good-live-photo-720x1280.pvt.zip` | Apple Live Photo (`.pvt.zip`) | healthy — matched UUID pair + `still-image-time`, 720×1280 | compliant baseline at a second resolution |
| `good-motion-photo.MP.jpg` | Android Motion Photo V2 | healthy — XMP offsets match the appended MP4 | compliant baseline |
| `bad-uuid-mismatch.pvt.zip` | Apple Live Photo (`.pvt.zip`) | unhealthy — `asset-identifier` fails | JPG and MOV edited separately, UUIDs no longer match; iOS shows a photo plus a video |
| `bad-missing-sit.pvt.zip` | Apple Live Photo (`.pvt.zip`) | unhealthy — `still-image-time` fails | a generic editor/transcoder dropped the `mebx` metadata track while UUIDs still match |
| `bad-xmp-offset.MP.jpg` | Android Motion Photo V2 | unhealthy — `container-offsets` fails | trailing MP4 truncated by 2,048 bytes while XMP still declares 199,406 |
| `bad-plain-still.jpg` | plain JPEG | unhealthy — `motion-xmp` and `asset-identifier` fail | a messaging app stripped the motion data; a static image only |

Reproduce all seven, or inspect one directly:

```bash
npm run test:samples
node bin/live-photo-inspector.js --json samples/bad-uuid-mismatch.pvt.zip
```

`npm run test:samples` expects exit code `0` overall; a lone bad file exits `1`,
which is the correct "not healthy" result, not a crash.

**Boundary.** These are file-structure checks, not playback tests. A healthy
report does not prove the Lock Screen animates on your device; an unhealthy
one does not predict how a particular gallery app behaves. The hands-on device
record table lives in the
[iOS Live Photo Wallpaper Compatibility Guide & Public Test Method](https://videotolive.app/guides/ios-live-wallpaper-compatibility/);
one dated row (iPhone X — iOS 16.7.16, Photos press-and-hold, 2026-12-15) is recorded; its Lock Screen column and the iPhone iOS 17.x, iPhone iOS 18.x and Android rows remain pending hands-on runs.

## Node API

```js
import { readFileSync } from 'node:fs';
import { inspect } from 'live-photo-inspector';

const report = inspect(readFileSync('IMG_1234.pvt.zip'), 'IMG_1234.pvt.zip');
report.kind;                      // 'pvt-zip' | 'livp' | 'motion-photo' | 'jpeg' | 'mov' | 'mp4' | 'gif' | 'unknown'
report.verdict;                   // 'live-photo-package' | 'motion-photo' | 'plain-jpeg' | 'video-only' | ...
report.healthy;                   // boolean
report.apple.assetIdentifier;     // UUID from the still's MakerNote, or null
report.apple.contentIdentifier;   // UUID from the video metadata, or null
report.apple.identifiersMatch;    // true | false | null (nothing to compare)
report.apple.hasStillImageTime;   // boolean
report.motionPhoto;               // null, or { version, presentationTimestampUs,
                                  //   microVideoOffset, jpegEnd, videoOffset,
                                  //   videoLength, offsetsValid, items[] }
report.package;                   // null, or { entries[], still, video, hasMetadataPlist }
report.checks;                    // [{ id, ok, applicable, detail }]
```

`inspect(buffer, filename)` is synchronous, accepts `Buffer`/`Uint8Array`/
`ArrayBuffer`, and never throws on malformed input — problems land in
`checks`/`errors`. The report is JSON-serializable (that's what `--json` prints).

Lower-level pieces are exported too:

- Parsers: `detectKind`, `readAssetIdentifier`, `inspectMov`, `parseMotionPhoto`,
  `extractJpegXmp`, `parseLivePhotoPackage`, `readZipEntries`, `healthCheck`,
  `gifDurationSeconds`, `parseBoxes`.
- Writers (build the metadata that makes a still+video pair playable):
  `insertAppleMakerNote`, `patchLivePhoto` (adds content identifier +
  still-image-time track to a MOV), `createMotionPhotoJpeg`,
  `buildMotionPhotoXmp`.

## Scope & limits

- ZIP entries: store + deflate only (what `.pvt.zip`/`.livp` use).
- AssetIdentifier is read from JPEG MakerNotes; a HEIC still inside a package
  is listed, but its identifier is not parsed.
- Inspection and metadata writing only — no transcoding, no frame extraction.
  For that, use the [online extractor](https://videotolive.app/live-photo-frame-extractor/).

## Tests

```bash
npm test              # full suite, including all seven public samples
npm run test:samples  # sample checks only (7/7)
node --test           # same as npm test, without npm
```

---

# 中文说明

零依赖 Node.js 工具，体检 **Apple Live Photo**（`.pvt.zip`、`.livp`）与
**Android Motion Photo**（`.MP.jpg`），只看字节就能回答：

- 静图有没有 Apple **AssetIdentifier**（EXIF MakerNote 标签 `0x0011`），
  与视频的 `com.apple.quicktime.content.identifier` 是否一致？
- 视频有没有 **`still-image-time`** 元数据轨（关键帧标记）？
- Motion Photo 的 **XMP 容器偏移量**（`GCamera:MicroVideoOffset` 与
  `Container:Directory` 条目）与 JPEG 实际结束位置、尾部 MP4 是否对齐？

> **在线试用：** [Live Photo 抽帧工具](https://videotolive.app/live-photo-frame-extractor/)
> · 格式详解：[Apple Live Photo 格式](https://videotolive.app/specs/apple-live-photo-format/)
> · [Motion Photo 与 Live Photo 对比](https://videotolive.app/specs/motion-photo-vs-live-photo/)

本包抽离自 [videotolive.app](https://videotolive.app/live-photo-frame-extractor/)
线上转换所用的同一套解析代码，独立成 MIT 开源包：不带站点业务代码、
零依赖，输入 `Uint8Array`/`Buffer`，输出结构化体检报告。

## 技术原理

**Apple Live Photo** 是靠同一个 UUID 配对的两个文件：静图 EXIF MakerNote
（`Apple iOS\0` 头、标签 `0x0011`）里存 AssetIdentifier，MOV 的
`moov/meta/keys+ilst` 里存同值的 content identifier，另有一条 `mebx`
元数据轨声明 `com.apple.quicktime.still-image-time` 标记关键帧。
`.pvt.zip` / `.livp` 本质是把静图+视频（可选 `metadata.plist`）打成的 ZIP。
两个 UUID 对不上，iOS 就把它们当无关文件——这正是「Live Photo 不动了」
的常见根因。本工具按 ExifTool 的口径读 MakerNote IFD（偏移相对 note 起点），
走 QuickTime box 树读 `meta/keys/ilst` 与 `mebx`，逐项比对。

**Android Motion Photo** 是单文件：JPEG 的 EOI（`FF D9`）之后直接拼一段 MP4，
靠 APP1 里的 XMP 描述——`GCamera:MotionPhoto=1`、`MicroVideoOffset`
（从文件尾倒数的视频长度）、`MotionPhotoPresentationTimestampUs`
（封面帧时间戳），以及 `Container:Directory` 列出 Primary/MotionPhoto
两条目的长度与填充。本工具把 XMP 偏移、容器条目长度、真实的 EOI/`ftyp`
边界三方交叉验证，并算出每个条目的绝对偏移。

## 安装与用法

> 尚未发布到 npm。此前克隆本仓库用 Node ≥ 18 直接运行即可，零依赖、无需安装。

```bash
node bin/live-photo-inspector.js samples/LivePhoto-SAMPLE.pvt.zip samples/PXL_SAMPLE.MP.jpg
node bin/live-photo-inspector.js --json photo.MP.jpg
# 发布到 npm 后：
npx live-photo-inspector IMG_1234.pvt.zip
```

退出码：`0` 全部健康，`1` 有文件不健康，`2` 用法/IO 错误，可直接进 CI。
样本实测输出见上方英文部分（`samples/` 为项目自带样本，输出为真实运行结果）；
标 `–` 的检查项对该格式不适用（纯 Android Motion Photo 本就没有 Apple 标识，反之亦然）。

Node API：`inspect(buffer, filename)` 同步返回结构化报告（字段见上方英文
示例），接受 `Buffer`/`Uint8Array`/`ArrayBuffer`，畸形输入不抛错、
问题记入 `checks`/`errors`，报告可直接 JSON 序列化。底层解析器
（`readAssetIdentifier`、`inspectMov`、`parseMotionPhoto`、`readZipEntries` 等）
与写入器（`insertAppleMakerNote`、`patchLivePhoto`、`createMotionPhotoJpeg`）
也一并导出。

## 范围与限制

- ZIP 仅支持 store + deflate（`.pvt.zip`/`.livp` 实际所用）。
- AssetIdentifier 只从 JPEG MakerNote 读取；包内 HEIC 静图会列出但不解析其标识。
- 只做体检与元数据写入，不转码、不抽帧；抽帧请用
  [在线工具](https://videotolive.app/live-photo-frame-extractor/)。

## 测试

```bash
npm test              # 全量测试，含 7 份公开对照样本
npm run test:samples  # 只跑样本校验（7/7）
```

3 份合规 + 4 份故障样本的逐项预期判定、故障成因与复现命令见上方
「Public Test Samples」一节；不要把文件结构检查等同于真机锁屏播放。

## License

MIT © VideoToLive Dev
