import { mkdirSync, readdirSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import * as path from 'node:path';

/**
 * Host-default image save/resume file ops (DESIGN §7.1; FMD2
 * `SaveImageStreamToFile` + `FindImageFile`, uBaseUnit.pas:2391-2528):
 * extension detection from the image BYTES (FMD2 `GetImageStreamExt`,
 * ImgInfos.pas — never the response Content-Type), the write-then-
 * rename atomic save, and the known-extension existence probe the
 * resume path uses (CheckForExists, uDownloadsManager.pas:1040-1063).
 */

type ImageCheck = (bytes: Uint8Array) => boolean;

const ascii = (bytes: Uint8Array, start: number, text: string): boolean => {
  if (bytes.length < start + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[start + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/**
 * ImgInfos.pas `ImageHandlerMgr` (initialization, :632-639): the check
 * functions in REGISTRATION ORDER — GetImageHandlerByStream (:218-238)
 * returns the first match, and `Ext` is the handler's extension.
 */
const IMAGE_HANDLERS: readonly { readonly ext: string; readonly check: ImageCheck }[] = [
  // JPEGCheckImageStream (:350): Word $D8FF read little-endian = FF D8
  { ext: 'jpg', check: (b) => b.length >= 2 && b[0] === 0xff && b[1] === 0xd8 },
  // PNGCheckImageStream (:395): #137'PNG'#13#10#26#10
  {
    ext: 'png',
    check: (b) =>
      b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 'PNG') && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
  // WEBPCheckImageStream (:575): 'RIFF' <4 bytes> 'WEBP'
  { ext: 'webp', check: (b) => ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP') },
  // GIFCheckImageStream (:419): 'GIF87a' | 'GIF89a'
  { ext: 'gif', check: (b) => ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a') },
  // BMPCheckImageStream (:474): Word 19778 little-endian = 'BM'
  { ext: 'bmp', check: (b) => ascii(b, 0, 'BM') },
  // TIFFCheckImageStream (:501): 'II' + 42 LE | 'MM' + 42 BE
  {
    ext: 'tif',
    check: (b) =>
      b.length >= 4 &&
      ((ascii(b, 0, 'II') && b[2] === 42 && b[3] === 0) || (ascii(b, 0, 'MM') && b[2] === 0 && b[3] === 42)),
  },
];

const u32be = (b: Uint8Array, at: number): number =>
  ((b[at] ?? 0) * 0x1000000) + (((b[at + 1] ?? 0) << 16) | ((b[at + 2] ?? 0) << 8) | (b[at + 3] ?? 0));

/**
 * fmd-web extension beyond FMD2 (docs/COMPAT.md "AVIF pages"): ImgInfos
 * has no AVIF handler, yet sites in FMD2's own tree serve AVIF
 * (InkStory.lua:63 sniffs 'ftypavi', RaijinScans.lua:135 matches `.avif`
 * page URLs) and fmd-web 0.5.x saved them. An ISOBMFF `ftyp` box (size,
 * 'ftyp', major brand, minor version, compatible brands) whose major or
 * a compatible brand is 'avif' (still image) or 'avis' (sequence) is an
 * AVIF; brands are read only inside the box. HEIC/MP4 stay unmatched.
 */
const isAvif: ImageCheck = (b) => {
  if (b.length < 12 || !ascii(b, 4, 'ftyp')) return false;
  const brand = (at: number): boolean => ascii(b, at, 'avif') || ascii(b, at, 'avis');
  // ISO/IEC 14496-12 §4.2: size 0 = the box runs to the end of the
  // stream; size 1 = a 64-bit largesize follows the type, so the major
  // brand moves 8 bytes on (story 61, PR #35 review).
  const size = u32be(b, 0);
  const header = size === 1 ? 16 : 8;
  if (brand(header)) return true;
  const declared = size === 0 ? b.length : size === 1 ? u32be(b, 8) * 0x100000000 + u32be(b, 12) : size;
  const boxEnd = Math.min(declared, b.length);
  for (let at = header + 8; at + 4 <= boxEnd; at += 4) {
    if (brand(at)) return true;
  }
  return false;
};

/**
 * The detection table: FMD2's handlers first, unchanged and in their
 * order, then the fmd-web extensions (AVIF) — so every stream FMD2
 * recognizes still gets FMD2's extension.
 */
const DETECTORS: readonly { readonly ext: string; readonly check: ImageCheck }[] = [
  ...IMAGE_HANDLERS,
  { ext: 'avif', check: isAvif },
];

/** The detectable extensions, FMD2's order first (FindImageFile probes these). */
const IMAGE_EXTS: readonly string[] = DETECTORS.map((h) => h.ext);

/**
 * `GetImageStreamExt` (ImgInfos.pas:124/269): the first registered
 * handler whose check matches the bytes, then the AVIF extension; '' for
 * an empty stream or an unknown format (the caller then fails the save —
 * FMD2's empty-Result contract, uBaseUnit.pas:2440-2443).
 */
export function getImageStreamExt(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }
  return DETECTORS.find((h) => h.check(bytes))?.ext ?? '';
}

const EXT_MEDIA_TYPES: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  avif: 'image/avif',
};

/** The media type of a {@link getImageStreamExt} result ('' when unknown). */
export function imageMediaTypeForExt(ext: string): string {
  return EXT_MEDIA_TYPES[ext] ?? '';
}

/**
 * `FindImageFile` (uBaseUnit.pas:2506-2528): the first existing
 * `<dir>/<base>.<handler ext>` in handler order, or '' when none exists
 * (the resume probe — a hit means the slot is already downloaded).
 */
export function findImageFile(dir: string, baseName: string): string {
  for (const ext of IMAGE_EXTS) {
    const candidate = path.join(dir, `${baseName}.${ext}`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return '';
}

/**
 * `SaveImageStreamToFile` (uBaseUnit.pas:2391+): write `<base>.<ext>`
 * with the extension detected from the bytes (:2411); empty or
 * unrecognized bytes → '' (the FMD2 failure contract); the file lands
 * via tmp-write + rename so a crash never leaves a half-written image.
 */
export function saveImageStreamToFile(dir: string, baseName: string, bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }
  const ext = getImageStreamExt(bytes);
  if (ext === '') {
    return '';
  }
  mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${baseName}.${ext}`);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, target);
  return target;
}

/** Directory listing filtered to leftover tmp files (test diagnostics). */
export function leftoverTmpFiles(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.includes('.tmp-'));
  } catch {
    return [];
  }
}
