import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { locks } from 'node:worker_threads';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { approvalOrIdle } from '../../../tests/faux.ts';
import { createProjectReadExtension } from '../src/coding.ts';
import { attachmentReader, createUploads } from '../src/uploads.ts';
import { animation, decodeImage, firstPixel, jpeg, png, slowJpeg } from './image-fixtures.ts';

let uploads: ReturnType<typeof createUploads>, dataDir: string;
beforeEach(async ({ onTestFinished }) => {
  const dir = await mkdtempDisposable(join(tmpdir(), 'pilot-uploads-'));
  onTestFinished(dir.remove);
  uploads = createUploads(dataDir = dir.path);
});

async function prepareImage(id: string, label?: string, mode?: string) {
  const [attachment] = await uploads.prepare([id], true);
  expect(attachment.mode).toBe(mode);
  if (label !== undefined) expect(attachment.parts[0]).toEqual({ type: 'text', text: label });
  const image = attachment.parts[1];
  if (image?.type !== 'image') throw new Error('Expected an image attachment.');
  return image;
}

it('stops an image that keeps the decoder busy, then prepares the next ones', async () => {
  const good = await uploads.save('dot.png', 'image/png', png(2, 2));
  const slow = await uploads.save('slow.jpg', 'image/jpeg', slowJpeg(500));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const waiting = uploads.prepare([slow.id], true);
    waiting.catch(() => {});
    while (!vi.getTimerCount()) await new Promise(setImmediate);
    const next = uploads.prepare([good.id], true);
    vi.advanceTimersByTime(20_000);
    await expect(waiting).rejects.toMatchObject({ status: 400, message: 'slow.jpg: This image took too long to prepare. Try a smaller or simpler image.' });
    expect((await next)[0].mode).toBeUndefined();
  } finally { vi.useRealTimers(); }
  // Both preparation slots are free again.
  await Promise.all([prepareImage(good.id), prepareImage(good.id)]);
}, 15_000);

it('releases a stopped project read of an image that keeps the decoder busy', async () => {
  const files = new Map([['slow.jpg', slowJpeg(500)], ['dot.png', png(2, 2)]]);
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-read-'));
  const storage = join(root.path, 'store');
  await mkdir(storage);
  for (const [name, bytes] of files) await writeFile(join(root.path, name), bytes);
  const coding = await createProjectReadExtension(root.path, storage);
  const tool = coding.tools!.find(tool => tool.name === 'read')!;
  const read = (path: string, abortSignal?: AbortSignal) =>
    tool.execute({ path } as never, { agent: async () => ({}) } as never, { abortSignal } as never);
  await read('dot.png'); // The thread is ready.
  const stop = new AbortController();
  const running = read('slow.jpg', stop.signal), queued = read('slow.jpg', stop.signal);
  for (const result of [running, queued]) result.catch(() => {});
  await vi.waitFor(async () => expect((await locks.query()).pending).toHaveLength(1), 5000);
  const next = read('dot.png');
  await vi.waitFor(async () => expect((await locks.query()).pending).toHaveLength(2), 5000);
  stop.abort(new Error('Stopped.'));
  await expect(running).rejects.toThrow('Stopped.');
  await expect(queued).rejects.toThrow('Stopped.');
  expect((await next).output).toMatchObject([{ type: 'image', mimeType: 'image/png' }]);
}, 15_000);

it('keeps the original animation and sends a still to the model', async () => {
  const [name, mimeType, base64] = animation;
  const bytes = Buffer.from(base64, 'base64');
  const info = await uploads.save(name, mimeType, bytes);
  expect(info).toMatchObject({ name, mimeType, size: bytes.length });
  const mode = 'Still image · PNG · 2×2 px';
  const image = await prepareImage(info.id, `File: "${name}" (${mode})`, mode);
  expect(image.mimeType).toBe('image/png');
  expect(image.data).not.toBe(base64);
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 255]);
  expect(Buffer.from(await (await uploads.original(info)).arrayBuffer())).toEqual(bytes);
});

it('keeps a small static image byte-for-byte in model input', async () => {
  const mimeType = 'image/jpeg', name = 'static.jpeg', bytes = await jpeg(2, 2);
  const { id } = await uploads.save(name, mimeType, bytes);
  const image = await prepareImage(id, `File: "${name}" (original 2×2 px)`);
  expect(image).toEqual({ type: 'image', mimeType, data: bytes.toString('base64') });
});

it.each([
  { width: 2, height: 3, prepared: [3, 2], mode: 'Orientation applied · 3×2 px' },
  { width: 100, height: 3000, prepared: [2000, 67], mode: 'Orientation applied · Resized from 3000×100 to 2000×67 px' }
])('applies EXIF orientation before labeling a $width×$height JPEG', async ({ width, height, prepared, mode }) => {
  const photo = await jpeg(width, height);
  // EXIF orientation 6 rotates the stored image 90° clockwise.
  const exif = Buffer.from('ffe100224578696600004d4d002a00000008000101120003000000010006000000000000', 'hex');
  const bytes = Buffer.concat([photo.subarray(0, 2), exif, photo.subarray(2)]);
  const { id } = await uploads.save('rotated.jpg', 'image/jpeg', bytes);
  const image = await prepareImage(id, `File: "rotated.jpg" (${mode})`, mode);
  expect(image.mimeType).toBe('image/jpeg');
  expect(await decodeImage(image.data)).toMatchObject({ width: prepared[0], height: prepared[1] });
});

it('keeps the place and the video of a small photo out of model input', async () => {
  const photo = await jpeg(2, 3);
  const exif = Buffer.concat([Buffer.from('ffe10016', 'hex'), Buffer.from('Exif\0\0GPS 48.85 2.35')]);
  const bytes = Buffer.concat([photo.subarray(0, 2), exif, photo.subarray(2), Buffer.from('ftypmp42')]);
  const info = await uploads.save('place.jpg', 'image/jpeg', bytes);
  const image = await prepareImage(info.id, undefined, 'Photo details removed · PNG · 2×3 px');
  expect(Buffer.from(image.data, 'base64').toString('latin1')).not.toMatch(/exif|GPS|ftyp/i);
  expect(Buffer.from(await (await uploads.original(info)).arrayBuffer())).toEqual(bytes);
});

it('preserves partial alpha when resizing to PNG', async () => {
  const { id } = await uploads.save('alpha.png', 'image/png', png(2200, 4, [255, 0, 0, 128]));
  const image = await prepareImage(id, undefined, 'Resized from 2200×4 to 2000×4 px');
  expect(image.mimeType).toBe('image/png');
  expect(await firstPixel(image.data)).toEqual([255, 0, 0, 128]);
});

it('fits uploads to both the pixel and base64 limits', async () => {
  const { id } = await uploads.save('wide.png', 'image/png', png(3000, 100));
  const wideImage = await prepareImage(id, undefined, 'Resized from 3000×100 to 2000×67 px');
  expect(await decodeImage(wideImage.data)).toMatchObject({ width: 2000, height: 67 });

  let state = 1;
  const bytes = png(1024, 640, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return [state >>> 24, state >>> 16 & 255, state >>> 8 & 255, 255];
  });
  const maxBytes = 2 * 1024 * 1024;
  expect(bytes.toString('base64').length).toBeGreaterThan(maxBytes);
  const noisy = await uploads.save('noisy.png', 'image/png', bytes);
  const converted = await prepareImage(noisy.id, undefined, 'JPEG · 1024×640 px');
  expect(converted.mimeType).toBe('image/jpeg');
  expect(converted.data.length).toBeLessThanOrEqual(maxBytes);
}, 10_000);

it('gives the model the start and end of a long text, and a tool for the rest', async ({ onTestFinished }) => {
  const log = 'start\n' + 'ok 1\n'.repeat(20_000) + 'Error: disk full\n' + 'ok 2\n'.repeat(20_000) + 'the end';
  const { id: file } = await uploads.save('server.log', 'text/plain', Buffer.from(log));
  await expect(uploads.save('program', 'text/plain', Buffer.from('\u007fELF\0'))).rejects.toMatchObject({ status: 415 });
  const requests: Message[][] = [];
  const script: Record<string, string | number>[] = [{ find: 'DISK' }, { offset: 100_006 }];
  const runtime = await createRuntime({ dataDir, extensions: [attachmentReader(dataDir)], mockResponse: ({ messages }: { messages: Message[] }) => {
    requests.push(messages);
    const next = getCurrentTools(messages).some(tool => tool.name === 'read_attachment') && script.shift();
    return next ? fauxAssistantMessage(fauxToolCall('read_attachment', { id: file, ...next }), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  } });
  onTestFinished(() => runtime.close());
  const { id } = await runtime.create();
  const send = async (attachments: string[]) => {
    await runtime.submit(id, 'Why did it stop?', crypto.randomUUID(), { attachments, prepare: uploads.prepare });
    await approvalOrIdle(runtime, id, AbortSignal.timeout(10_000));
  };
  // The tool costs nothing until a chat has such a file.
  await send([]);
  expect(requests).toHaveLength(1);
  await send([file]);
  const sent = contentText(requests[1]!.findLast(message => message.role === 'user')!.content);
  expect(sent).toContain('File: "server.log"');
  expect(sent).toMatch(/<file>\nstart\nok 1[^]*characters left out[^]*the end\n<\/file>/);
  expect(sent.length).toBeLessThan(30_000);
  expect(sent).not.toContain('disk full');
  const results = requests.at(-1)!.filter(message => message.role === 'toolResult').map(message => contentText(message.content));
  expect(results[0]).toContain('100006: Error: disk full');
  expect(results[1]).toMatch(/Characters 100006 to 116006 of \d+\. Continue at offset 116006\.\n\nError: disk full\nok 2/);

  // A branch still has the file.
  const branch = await runtime.branch(id, (await runtime.get(id)).messages.at(-1)!.id, crypto.randomUUID());
  await runtime.submit(branch.id, 'And then?', crypto.randomUUID());
  await approvalOrIdle(runtime, branch.id, AbortSignal.timeout(10_000));
  expect(getCurrentTools(requests.at(-1)!).map(tool => tool.name)).toContain('read_attachment');
});
