import { parentPort } from 'node:worker_threads';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import type { ImageRequest } from './images.ts';

// images.ts ends this thread soon after its last image, so Pi's decoder can stay loaded until then.
const images = await createNodePiImages({ worker: false, idleMs: 60_000 });
parentPort!.on('message', async ({ bytes, mimeType, limits }: ImageRequest) => {
  try { parentPort!.postMessage({ result: await images.prepare(bytes, mimeType, limits) }); }
  catch (error) { parentPort!.postMessage({ error: error instanceof Error ? error.message : String(error) }); }
});
