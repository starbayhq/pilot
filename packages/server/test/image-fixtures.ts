import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { compileImages, openImageJob } from '@earendil-works/pi-images';

type Color = [red: number, green: number, blue: number, alpha: number];
const images = compileImages(readFileSync(createRequire(import.meta.url).resolve('@earendil-works/pi-images/pi-images.wasm')) as Uint8Array<ArrayBuffer>);

/** A PNG in one color, or in the color that `paint` gives each pixel. */
export function png(width: number, height: number, paint: Color | (() => Color) = [0, 0, 0, 255]) {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0, at = 0; y < height; y++) {
    at++; // No row filter.
    for (let x = 0; x < width; x++, at += 4) rows.set(typeof paint === 'function' ? paint() : paint, at);
  }
  const header = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 8, 6, 0, 0, 0]);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  const chunks = ([['IHDR', header], ['IDAT', deflateSync(rows)], ['IEND', Buffer.alloc(0)]] as const).map(([type, data]) => {
    const chunk = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
    chunk.writeUInt32BE(data.length);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return chunk;
  });
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), ...chunks]);
}

export async function jpeg(width: number, height: number) {
  const job = await openImageJob(await images);
  job.fit(png(width, height), width, height, 1);
  return Buffer.from(job.jpeg(90)!);
}

/** Any image's size and pixels. */
export async function decodeImage(data: string) {
  const job = await openImageJob(await images);
  const size = job.fit(Buffer.from(data, 'base64'), 65_535, 65_535, 1);
  if (!size) throw new Error('The image could not be decoded.');
  const file = Buffer.from(job.png()!), channels = file[25] === 6 ? 4 : 3, stride = size.width * channels;
  const parts: Buffer[] = [];
  for (let at = 8; at < file.length; at += 12 + file.readUInt32BE(at)) {
    if (file.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(file.subarray(at + 8, at + 8 + file.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(parts)), pixels = Buffer.alloc(stride * size.height);
  for (let i = 0; i < pixels.length; i++) {
    const y = Math.floor(i / stride), x = i % stride, filter = rows[y * (stride + 1)];
    const left = x < channels ? 0 : pixels[i - channels], up = y ? pixels[i - stride] : 0, corner = y && x >= channels ? pixels[i - stride - channels] : 0;
    const nearest = [left, up, corner].reduce((a, b) => Math.abs(left + up - corner - b) < Math.abs(left + up - corner - a) ? b : a);
    pixels[i] = rows[y * (stride + 1) + 1 + x] + [0, left, up, left + up >> 1, nearest][filter];
  }
  return { ...size, pixel: (x: number, y: number) => {
    const at = y * stride + x * channels;
    return [...pixels.subarray(at, at + 3), channels === 4 ? pixels[at + 3] : 255];
  } };
}

// Each 2×2 animation has a red first frame and a blue second frame.
export const animations = [
  ['gif', 'image/gif', 'R0lGODlhAgACAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAACAoRRACH5BAAKAAAALAAAAAACAAIAgAAA/wAAAAIChFEAOw=='],
  ['webp', 'image/webp', 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA='],
  ['png', 'image/png', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAIYWNUTAAAAAIAAAAA842TcAAAABpmY1RMAAAAAAAAAAIAAAACAAAAAAAAAAAAAQACAADmR424AAAAE0lEQVR4nGP8z8AARAwMLAxQAAAfKQIESEBLNwAAABpmY1RMAAAAAQAAAAIAAAACAAAAAAAAAAAAAQACAAB9NGdsAAAAF2ZkQVQAAAACeJxjZGD4/58BCFgYoAAAHSsCBHay9EoAAAAASUVORK5CYII=']
] as const;

export const redBmp = Buffer.from('Qk1GAAAAAAAAADYAAAAoAAAAAgAAAAIAAAABABgAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAAAAP8AAP8AAA==', 'base64');

export async function firstPixel(data: string) {
  return (await decodeImage(data)).pixel(0, 0);
}

/** A small JPEG that takes a decoder minutes: each of its many scans refines nothing but walks every block. */
export function slowJpeg(scans: number) {
  const width = 8000, height = 4000;
  const segment = (marker: number, body: number[]) => Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]);
  // The two codes are 0 for a run of 16,384 blocks or more, whose 14 low bits follow, and 10 for one empty block.
  const pack = (bits: string) => Buffer.from(bits.match(/.{1,8}/g)!.flatMap(byte => {
    const value = parseInt(byte.padEnd(8, '1'), 2);
    return value === 0xff ? [value, 0] : [value];
  }));
  const blocks = width / 8 * height / 8, longest = 32_767, runs = Math.floor(blocks / longest);
  const empty = pack(('0' + '1'.repeat(14)).repeat(runs) + '10'.repeat(blocks % longest));
  const scan = Buffer.concat([segment(0xda, [1, 1, 0, 1, 63, 0x10]), empty]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), segment(0xdb, [0, ...Array<number>(64).fill(1)]),
    segment(0xc2, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0]),
    segment(0xc4, [0x00, 1, ...Array<number>(15).fill(0), 0]),
    segment(0xc4, [0x10, 1, 1, ...Array<number>(14).fill(0), 0xe0, 0x00]),
    segment(0xda, [1, 1, 0, 0, 0, 0]), pack('0'.repeat(blocks)),
    segment(0xda, [1, 1, 0, 1, 63, 0x01]), empty,
    ...Array<Buffer>(scans).fill(scan), Buffer.from([0xff, 0xd9])
  ]);
}
