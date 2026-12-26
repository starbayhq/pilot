import { createCanvas, loadImage } from '@napi-rs/canvas';

// Each 2×2 animation has a red first frame and a blue second frame.
export const animations = [
  ['gif', 'image/gif', 'R0lGODlhAgACAPAAAP8AAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAgACAAACAoRRACH5BAAKAAAALAAAAAACAAIAgAAA/wAAAAIChFEAOw=='],
  ['webp', 'image/webp', 'UklGRoQAAABXRUJQVlA4WAoAAAACAAAAAQAAAQAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAAJWUDhMDwAAAC8BQAAABxD9j/4HIqL/AQBBTk1GKAAAAAAAAAAAAAEAAAEAAGQAAABWUDhMDwAAAC8BQAAABxDR//4HIqL/AQA='],
  ['png', 'image/png', 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAIYWNUTAAAAAIAAAAA842TcAAAABpmY1RMAAAAAAAAAAIAAAACAAAAAAAAAAAAAQACAADmR424AAAAE0lEQVR4nGP8z8AARAwMLAxQAAAfKQIESEBLNwAAABpmY1RMAAAAAQAAAAIAAAACAAAAAAAAAAAAAQACAAB9NGdsAAAAF2ZkQVQAAAACeJxjZGD4/58BCFgYoAAAHSsCBHay9EoAAAAASUVORK5CYII=']
] as const;

export const redBmp = Buffer.from('Qk1GAAAAAAAAADYAAAAoAAAAAgAAAAIAAAABABgAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAAAAP8AAP8AAA==', 'base64');

export async function firstPixel(data: string) {
  const decoded = await loadImage(Buffer.from(data, 'base64'));
  const ctx = createCanvas(1, 1).getContext('2d');
  ctx.drawImage(decoded, 0, 0);
  return [...ctx.getImageData(0, 0, 1, 1).data];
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
