import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { imageFormatOf } from '../../src/image-codec.ts';
import { decodePng, type RgbaImage } from '../../src/png.ts';

// Stored visuals are WebP (lossy) or PNG. Node has no WebP decoder, so WebP is decoded by Chromium, the same
// engine that encoded it. Each call starts and closes its own browser so test files need no teardown.
export async function decodeVisual(bytes: Buffer): Promise<RgbaImage & { format: 'png' | 'webp' }> {
  const format = imageFormatOf(bytes);
  if (format === 'png') return { ...decodePng(bytes), format };
  assert.equal(format, 'webp', 'a stored visual is PNG or WebP');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const result = await page.evaluate(async (base64) => {
      const blob = new Blob([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], { type: 'image/webp' });
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      let text = '';
      for (let index = 0; index < data.length; index += 0x8000) text += String.fromCharCode(...data.subarray(index, index + 0x8000));
      return { width: bitmap.width, height: bitmap.height, data: btoa(text) };
    }, bytes.toString('base64'));
    return { width: result.width, height: result.height, data: Buffer.from(result.data, 'base64'), format };
  } finally {
    await browser.close();
  }
}

export const pixel = (image: RgbaImage, x: number, y: number) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 3)];

// Lossy WebP moves flat colours by a few levels; this still tells magenta from grey and blue from white.
export function assertColor(actual: number[], expected: number[], message?: string, tolerance = 12): void {
  assert.ok(actual.every((value, index) => Math.abs(value - expected[index]!) <= tolerance), `${message ?? 'pixel'}: ${actual} is not near ${expected}`);
}
