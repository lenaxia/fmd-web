import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findImageFile,
  getImageStreamExt,
  imageMediaTypeForExt,
  saveImageStreamToFile,
} from '../../../src/jobs/download/image-files.js';

/**
 * FMD2 picks a saved page's extension from the image BYTES:
 * SaveImageStreamToFile (uBaseUnit.pas:2411) → GetImageStreamExt →
 * ImgInfos.pas ImageHandlerMgr, first matching check in registration
 * order jpg, png, webp, gif, bmp, tif (:632-639); no match → '' and the
 * save fails (:2440-2443). The response Content-Type plays no part.
 * Before story 44 fmd-web used the Content-Type, so MangaKatana's
 * Server 2 (JPEGs served as application/octet-stream) failed every page
 * with "save failed".
 */

const bytes = (...parts: (number[] | string)[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));

// Real file prefixes.
const JPEG_JFIF = bytes([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0x00, 0x01]);
const JPEG_EXIF = bytes([0xff, 0xd8, 0xff, 0xe1, 0x12, 0x34], 'Exif', [0x00, 0x00]);
const PNG = bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d], 'IHDR');
const WEBP = bytes('RIFF', [0x24, 0x5e, 0x00, 0x00], 'WEBP', 'VP8 ');
const GIF87 = bytes('GIF87a', [0x01, 0x00, 0x01, 0x00]);
const GIF89 = bytes('GIF89a', [0x01, 0x00, 0x01, 0x00]);
const BMP = bytes('BM', [0x36, 0x00, 0x0c, 0x00, 0x00, 0x00]);
const TIFF_LE = bytes('II', [0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
const TIFF_BE = bytes('MM', [0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
// libavif still image / image sequence; a 'mif1'-major AVIF; HEIC; MP4
const AVIF = bytes([0x00, 0x00, 0x00, 0x20], 'ftypavif', [0, 0, 0, 0], 'avifmif1miafMA1B');
const AVIS = bytes([0x00, 0x00, 0x00, 0x20], 'ftypavis', [0, 0, 0, 0], 'avifavismsf1iso8');
const AVIF_MIF1 = bytes([0x00, 0x00, 0x00, 0x1c], 'ftypmif1', [0, 0, 0, 0], 'mif1avifmiaf');
const HEIC = bytes([0x00, 0x00, 0x00, 0x18], 'ftypheic', [0, 0, 0, 0], 'mif1heic');
const MP4 = bytes([0x00, 0x00, 0x00, 0x18], 'ftypisom', [0, 0, 0x02, 0], 'isomiso2');

describe('getImageStreamExt (ImgInfos.pas GetImageStreamExt)', () => {
  it('detects every FMD2 handler from real byte prefixes', () => {
    expect(getImageStreamExt(JPEG_JFIF)).toBe('jpg');
    expect(getImageStreamExt(JPEG_EXIF)).toBe('jpg');
    expect(getImageStreamExt(PNG)).toBe('png');
    expect(getImageStreamExt(WEBP)).toBe('webp');
    expect(getImageStreamExt(GIF87)).toBe('gif');
    expect(getImageStreamExt(GIF89)).toBe('gif');
    expect(getImageStreamExt(BMP)).toBe('bmp');
    expect(getImageStreamExt(TIFF_LE)).toBe('tif');
    expect(getImageStreamExt(TIFF_BE)).toBe('tif');
  });

  it('returns "" for garbage, an HTML error page, empty and truncated streams, and formats FMD2 has no handler for', () => {
    expect(getImageStreamExt(new Uint8Array(0))).toBe('');
    expect(getImageStreamExt(bytes('<html><body>403 Forbidden</body></html>'))).toBe('');
    expect(getImageStreamExt(bytes([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]))).toBe('');
    expect(getImageStreamExt(bytes([0xff]))).toBe('');
    // 'RIFF' + 'WEBP' needs 12 bytes (Seek(4) then Read(4) = 4)
    expect(getImageStreamExt(bytes('RIFF', [0, 0, 0, 0], 'WEB'))).toBe('');
    // a RIFF that is not WebP (WAV)
    expect(getImageStreamExt(bytes('RIFF', [0, 0, 0, 0], 'WAVE'))).toBe('');
    expect(getImageStreamExt(bytes('GIF88a'))).toBe('');
    expect(getImageStreamExt(bytes('II', [0x2b, 0x00]))).toBe('');
    // ISOBMFF that is not AVIF: HEIC, MP4
    expect(getImageStreamExt(HEIC)).toBe('');
    expect(getImageStreamExt(MP4)).toBe('');
  });

  /**
   * fmd-web extension beyond FMD2 (docs/COMPAT.md "AVIF pages"): ImgInfos
   * has no AVIF handler, but sites in FMD2's own tree serve AVIF
   * (InkStory.lua:63 sniffs 'ftypavi', RaijinScans.lua:135 matches
   * `.avif` URLs) and 0.5.x saved them. AVIF is checked AFTER FMD2's six
   * handlers, so FMD2's order and results are unchanged.
   */
  it('detects AVIF by its ftyp box (avif / avis brand) as an extension after FMD2\'s table', () => {
    expect(getImageStreamExt(AVIF)).toBe('avif');
    expect(getImageStreamExt(AVIS)).toBe('avif');
    // brand only in the compatible list (major 'mif1')
    expect(getImageStreamExt(AVIF_MIF1)).toBe('avif');
    expect(imageMediaTypeForExt('avif')).toBe('image/avif');
    // truncated before the major brand / a compatible brand past the box end
    expect(getImageStreamExt(bytes([0, 0, 0, 0x18], 'ftypav'))).toBe('');
    expect(getImageStreamExt(bytes([0, 0, 0, 0x10], 'ftypmif1', [0, 0, 0, 0], 'avif'))).toBe('');
    // FMD2's handlers keep precedence over the extension
    expect(getImageStreamExt(bytes([0xff, 0xd8, 0, 0], 'ftypavif'))).toBe('jpg');
  });

  it('reads the brands of an ftyp box with size 0 (to end of stream) or 1 (64-bit largesize) (story 61)', () => {
    // size 0: the compatible brands run to the end of the stream
    expect(getImageStreamExt(bytes([0, 0, 0, 0], 'ftypmif1', [0, 0, 0, 0], 'mif1avif'))).toBe('avif');
    // size 1: largesize (here 32) sits at 8..15, the major brand at 16
    const large = (major: string, compat: string): Uint8Array =>
      bytes([0, 0, 0, 1], 'ftyp', [0, 0, 0, 0, 0, 0, 0, 0x20], major, [0, 0, 0, 0], compat);
    expect(getImageStreamExt(large('avif', 'mif1miaf'))).toBe('avif');
    expect(getImageStreamExt(large('mif1', 'miafavis'))).toBe('avif');
    expect(getImageStreamExt(large('heic', 'mif1heic'))).toBe('');
    // a brand past a largesize box end is not read
    const short = bytes([0, 0, 0, 1], 'ftyp', [0, 0, 0, 0, 0, 0, 0, 0x18], 'mif1', [0, 0, 0, 0], 'avif');
    expect(getImageStreamExt(short)).toBe('');
  });

  it('first match wins in registration order', () => {
    // 'BM' after a JPEG SOI is still a JPEG (jpg is checked first)
    expect(getImageStreamExt(bytes([0xff, 0xd8], 'BM'))).toBe('jpg');
  });

  it('maps the detected extension to a media type', () => {
    expect(imageMediaTypeForExt('jpg')).toBe('image/jpeg');
    expect(imageMediaTypeForExt('tif')).toBe('image/tiff');
    expect(imageMediaTypeForExt('')).toBe('');
  });
});

describe('saveImageStreamToFile / findImageFile (uBaseUnit.pas:2391-2528)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const workDir = (): string => {
    const d = mkdtempSync(path.join(tmpdir(), 'fmd-image-files-'));
    dirs.push(d);
    return d;
  };

  it('a JPEG served as application/octet-stream saves as .jpg (MangaKatana Server 2)', () => {
    const dir = workDir();
    const saved = saveImageStreamToFile(dir, '001', JPEG_JFIF);
    expect(path.basename(saved)).toBe('001.jpg');
    expect(findImageFile(dir, '001')).toBe(saved);
  });

  it('names each format by its bytes', () => {
    const dir = workDir();
    const cases: [Uint8Array, string][] = [[PNG, 'png'], [WEBP, 'webp'], [GIF89, 'gif'], [BMP, 'bmp'], [TIFF_LE, 'tif'], [AVIF, 'avif']];
    cases.forEach(([b, ext], i) => {
      expect(path.basename(saveImageStreamToFile(dir, `p${String(i)}`, b))).toBe(`p${String(i)}.${ext}`);
    });
  });

  it('an AVIF page saves as .avif and the resume probe finds it', () => {
    const dir = workDir();
    const saved = saveImageStreamToFile(dir, '007', AVIS);
    expect(path.basename(saved)).toBe('007.avif');
    expect(findImageFile(dir, '007')).toBe(saved);
  });

  it('garbage and empty bytes fail the save and write nothing (FMD2 empty Result)', () => {
    const dir = workDir();
    expect(saveImageStreamToFile(dir, '001', bytes('<html>challenge</html>'))).toBe('');
    expect(saveImageStreamToFile(dir, '002', new Uint8Array(0))).toBe('');
    expect(readdirSync(dir)).toEqual([]);
    expect(findImageFile(dir, '001')).toBe('');
  });
});
