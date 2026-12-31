import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createCanvas } from '@napi-rs/canvas';
import { expect, it, vi } from 'vitest';
import { projectCoding } from '../src/project-coding.ts';
import { createUploads } from '../src/uploads.ts';

// This file needs a fresh processor even when Vitest shuffles the upload tests.
vi.mock('node:worker_threads', { spy: true });

it('passes through a static PNG using one lazily shared processor across uploads and project reads', async () => {
  await using dir = await mkdtempDisposable(join(tmpdir(), 'pilot-images-'));
  const uploads = createUploads(dir.path);
  const canvas = createCanvas(2, 2);
  canvas.getContext('2d').fillRect(0, 0, 2, 2);
  const bytes = canvas.toBuffer('image/png');
  const data = bytes.toString('base64');
  const coding = projectCoding({
    file: async () => ({ stdout: JSON.stringify({ data, mtimeMs: 0 }), stderr: '' })
  });
  const read = coding.tools!.find(tool => tool.name === 'read')!;
  const { id } = await uploads.save('dot.png', 'image/png', bytes);
  expect(Worker).not.toHaveBeenCalled();
  const [[upload], project] = await Promise.all([
    uploads.prepare([id], true), read.execute({ path: 'dot.png' } as never, { agent: async () => ({}) } as never, {} as never)
  ]);
  expect(upload.mode).toBeUndefined();
  const png = { type: 'image', mimeType: 'image/png', data };
  expect(upload.parts[1]).toEqual(png);
  expect(project.output).toEqual([png]);
  expect(Worker).toHaveBeenCalledOnce();
}, 10_000);
