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
    // AVIF (ISOBMFF 'ftypavif') — no ImgInfos handler
    expect(getImageStreamExt(bytes([0, 0, 0, 0x1c], 'ftypavif'))).toBe('');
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
    const cases: [Uint8Array, string][] = [[PNG, 'png'], [WEBP, 'webp'], [GIF89, 'gif'], [BMP, 'bmp'], [TIFF_LE, 'tif']];
    cases.forEach(([b, ext], i) => {
      expect(path.basename(saveImageStreamToFile(dir, `p${String(i)}`, b))).toBe(`p${String(i)}.${ext}`);
    });
  });

  it('garbage and empty bytes fail the save and write nothing (FMD2 empty Result)', () => {
    const dir = workDir();
    expect(saveImageStreamToFile(dir, '001', bytes('<html>challenge</html>'))).toBe('');
    expect(saveImageStreamToFile(dir, '002', new Uint8Array(0))).toBe('');
    expect(readdirSync(dir)).toEqual([]);
    expect(findImageFile(dir, '001')).toBe('');
  });
});
