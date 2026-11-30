import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import test from 'node:test';
import { imageFormatOf, pixelDigest, smallerEncoding } from '../src/image-codec.ts';
import { decodePng, encodePng } from '../src/png.ts';

const crc32 = (bytes: Buffer) => {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
};
const chunk = (type: string, data: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
};
// An 8-bit RGB (colour type 2) PNG, the layout many tools write for opaque images.
function rgbPng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('the same picture as an RGB PNG and an RGBA PNG has one pixel digest', () => {
  const paint = (x: number, y: number): [number, number, number] => [x * 30, y * 50, 90];
  const rgb = rgbPng(5, 3, paint);
  const rgba = encodePng(decodePng(rgb));
  assert.notDeepEqual(rgb, rgba, 'the files differ');
  assert.equal(pixelDigest(decodePng(rgb)), pixelDigest(decodePng(rgba)));
  assert.match(pixelDigest(decodePng(rgb)), /^[a-f0-9]{64}$/);
  // Same bytes in another shape are another picture.
  const image = decodePng(rgb);
  assert.notEqual(pixelDigest({ width: 3, height: 5, data: image.data }), pixelDigest(image));
  assert.notEqual(pixelDigest(decodePng(rgbPng(5, 3, (x, y) => (x === 4 && y === 2 ? [0, 0, 0] : paint(x, y))))), pixelDigest(image), 'one pixel changes it');
});

test('formats are recognised by signature and the smaller valid encoding is kept', () => {
  const png = encodePng({ width: 2, height: 2, data: Buffer.alloc(16, 255) });
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.from('x')]);
  assert.equal(imageFormatOf(png), 'png');
  assert.equal(imageFormatOf(webp), 'webp');
  assert.equal(imageFormatOf(Buffer.from('GIF89a')), undefined);
  assert.deepEqual(smallerEncoding(png, webp), { bytes: webp, format: 'webp' });
  assert.deepEqual(smallerEncoding(png, undefined), { bytes: png, format: 'png' });
  assert.deepEqual(smallerEncoding(png, Buffer.concat([webp, Buffer.alloc(200)])), { bytes: png, format: 'png' }, 'a larger WebP is not kept');
  assert.deepEqual(smallerEncoding(png, png.subarray(0, 4)), { bytes: png, format: 'png' }, 'anything that is not WebP is not kept');
});
