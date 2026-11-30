import { createHash } from 'node:crypto';

export type ImageFormat = 'png' | 'webp';

// Dedup keys on what the user sees, not on how the file was encoded, so re-encoding (PNG to WebP, a new encoder
// version) never turns an unchanged frame into a "change". `decodePng` always yields 8-bit RGBA, so an RGB PNG
// and an RGBA PNG of the same picture hash the same.
export function pixelDigest(image: { width: number; height: number; data: Uint8Array }): string {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  return createHash('sha256').update(header).update(image.data).digest('hex');
}

export const WEBP_QUALITY = 0.8;

const WEBP = Buffer.from('WEBP');
const RIFF = Buffer.from('RIFF');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function imageFormatOf(bytes: Buffer): ImageFormat | undefined {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return 'png';
  if (bytes.subarray(0, 4).equals(RIFF) && bytes.subarray(8, 12).equals(WEBP)) return 'webp';
  return undefined;
}

// Runs in the capture browser, which already ships a WebP encoder; Rewindry adds no native image dependency.
// Input: base64 PNGs. Output: base64 WebPs in the same order. Throws if the browser hands back anything but WebP.
export const ENCODE_WEBP_SCRIPT = `async ({ pngs, quality }) => {
  const out = [];
  for (const png of pngs) {
    const blob = new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' });
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    const encoded = await canvas.convertToBlob({ type: 'image/webp', quality });
    if (encoded.type !== 'image/webp') throw new Error('WebP encoding unavailable');
    const bytes = new Uint8Array(await encoded.arrayBuffer());
    let text = '';
    for (let index = 0; index < bytes.length; index += 0x8000) text += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    out.push(btoa(text));
  }
  return out;
}`;

// Picks the stored bytes for one image: the WebP when there is one and it is smaller, otherwise the PNG.
// Tiny flat crops can come out larger as WebP; storing the PNG then costs nothing in fidelity.
export function smallerEncoding(png: Buffer, webp: Buffer | undefined): { bytes: Buffer; format: ImageFormat } {
  return webp && imageFormatOf(webp) === 'webp' && webp.length < png.length ? { bytes: webp, format: 'webp' } : { bytes: png, format: 'png' };
}
