import { addAbortListener } from 'node:events';
import { locks, Worker } from 'node:worker_threads';
import { createReadTool, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import { RuntimeError } from '@starbayhq/pilot-core';
import type { AttachmentInfo } from '@starbayhq/pilot-core/contracts';

const loadImages = () => import('@earendil-works/pi-durable/images/pi-images/node');
const workerFile = new URL('../src/image-worker.ts', import.meta.url);
/** For uploads and pictures from MCP tools. Many of them have to fit into one request. */
export const imageLimits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 2 * 1024 * 1024 };
type Prepare = ImageProcessor['prepare'];
type Limits = Parameters<Prepare>[2];
type Prepared = Awaited<ReturnType<Prepare>>;
export type ImageRequest = { bytes: Uint8Array; mimeType: string; limits: Limits };
let thread: Worker | undefined;
let idle: NodeJS.Timeout | undefined;

function forget(worker: Worker) {
  if (thread === worker) thread = undefined;
}
function startThread() {
  const worker = new Worker(workerFile, { env: {} });
  // The thread can also fail between images. The next image then starts another.
  return worker.on('error', () => forget(worker)).on('exit', () => forget(worker));
}

// A decoder handles a whole image in one call, and a small crafted file can keep it busy for hours. Only the end
// of its thread interrupts it, so Pilot owns the thread.
async function decode({ bytes, mimeType, limits }: ImageRequest, signal?: AbortSignal): Promise<Prepared> {
  clearTimeout(idle);
  const worker = thread ??= startThread();
  const { promise, resolve, reject } = Promise.withResolvers<{ result: Prepared } | { error: string }>();
  const end = (reason: unknown) => {
    forget(worker);
    void worker.terminate();
    reject(reason);
  };
  const exited = () => end(new Error('The image worker stopped.'));
  const timer = setTimeout(() => end(new RuntimeError(400, 'This image took too long to prepare. Try a smaller or simpler image.')), 20_000).unref();
  using _abort = signal && addAbortListener(signal, () => end(signal.reason));
  worker.once('message', resolve).once('error', end).once('exit', exited);
  try {
    const copy = new Uint8Array(bytes);
    worker.postMessage({ bytes: copy, mimeType, limits } satisfies ImageRequest, [copy.buffer]);
    // Not even an image in progress keeps the process from exiting. A new message listener undoes an earlier unref.
    worker.unref();
    const reply = await promise;
    if ('error' in reply) throw new Error(reply.error);
    return reply.result;
  } finally {
    clearTimeout(timer);
    worker.off('message', resolve).off('error', end).off('exit', exited);
    idle = setTimeout(() => {
      forget(worker);
      void worker.terminate();
    }, 5_000).unref();
  }
}

/** Prepare images one at a time, so that a deadline covers one image and ending the thread costs no other image. */
export const images = {
  prepare(bytes: Uint8Array, mimeType: string, limits: Limits, signal?: AbortSignal) {
    return locks.request('pilot.images', { signal }, () => decode({ bytes, mimeType, limits }, signal));
  }
};

// Stop must release the shared decoder, including for a read still waiting for its turn.
export const imageReader = (signal?: AbortSignal) => createReadTool({ images: {
  prepare: (bytes, mimeType, limits) => images.prepare(bytes, mimeType, limits, signal)
} });

export type ImageInfo = { pixels: string; still: boolean; oriented: boolean };

export async function imageInfo(bytes: Buffer, mimeType: string, name: string): Promise<ImageInfo> {
  const { imageDimensions, exifOrientation, detectSupportedImageMimeType } = await loadImages();
  const dimensions = imageDimensions(bytes, mimeType);
  if (!dimensions) throw new RuntimeError(400, `Pilot could not read ${name}. Check that it opens or choose another image.`);
  const { width, height } = dimensions;
  if (!width || !height || width * height > 32_000_000) {
    throw new RuntimeError(400, `Choose a copy of ${name} with valid dimensions up to 32 megapixels.`);
  }
  const orientation = exifOrientation(bytes);
  const pixels = orientation >= 5 ? `${height}×${width}` : `${width}×${height}`;
  // Pi excludes APNG from the formats it can send intact.
  const still = mimeType === 'image/gif' || (mimeType === 'image/png' && !detectSupportedImageMimeType(bytes))
    || (mimeType === 'image/webp' && bytes.toString('latin1', 12, 16) === 'VP8X' && (bytes[20] & 2) !== 0);
  return { pixels, still, oriented: orientation !== 1 };
}

export async function processImage(bytes: Buffer, { name, mimeType, image }: AttachmentInfo & { image?: ImageInfo }) {
  const { pixels, still, oriented } = image ?? await imageInfo(bytes, mimeType, name);
  const fits = 4 * Math.ceil(bytes.length / 3) <= imageLimits.maxBytes;
  // Pi can pass a small upright photo through with everything in it, such as the place it was taken or a video.
  const details = fits && !oriented && /exif|xmpmeta|photoshop 3\.0/i.test(bytes.toString('latin1'));
  // A generic type forces Pi to encode one plain frame, even when it can pass the file through.
  const result = await images.prepare(bytes, still || details ? 'application/octet-stream' : mimeType, imageLimits)
    .catch((error: unknown) => { throw error instanceof RuntimeError ? new RuntimeError(400, name + ': ' + error.message) : error; });
  if (!result) throw new RuntimeError(400, name + ' could not be decoded as an image.');

  const notes = [];
  if (still) notes.push('Still image');
  if (oriented) notes.push('Orientation applied');
  if (details) notes.push('Photo details removed');
  if (result.mimeType !== mimeType) notes.push(result.mimeType === 'image/jpeg' ? 'JPEG' : 'PNG');
  if (result.resized) {
    const { from, to } = result.resized;
    notes.push(`Resized from ${from.width}×${from.height} to ${to.width}×${to.height} px`);
  } else {
    if (!notes.length && !fits) notes.push('Re-encoded');
    if (notes.length) notes.push(pixels + ' px');
  }
  const mode = notes.join(' · ') || undefined;
  const part = { type: 'image' as const, data: result.data, mimeType: result.mimeType };
  return { part, mode, description: mode ?? 'original ' + pixels + ' px' };
}
