import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { modelFilename, RuntimeError, type PreparedAttachment } from '@starbayhq/pilot-core';
import { attachmentBatchLimit, uploadLimit, type AttachmentInfo } from '@starbayhq/pilot-core/contracts';
import { imageInfo, processImage, type ImageInfo } from './images.ts';
import { processPdf } from './pdf.ts';

type Upload = AttachmentInfo & { size: number; image?: ImageInfo };
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

export function imageType(bytes: Buffer) {
  const header = bytes.toString('latin1', 0, 12);
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8) === 'WEBP') return 'image/webp';
}

function uploadName(encoded?: string) {
  let name = '';
  try { name = decodeURIComponent(encoded ?? '').trim(); } catch { /* Rejected below. */ }
  if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/u.test(name)) {
    throw new RuntimeError(400, 'Supply a filename of up to 255 characters.');
  }
  return name;
}

export function createUploads(dataDir: string) {
  const root = join(dataDir, 'uploads');
  let preparing = 0;

  async function save(encodedName: string | undefined, declaredType: string | undefined, bytes: Buffer) {
    const name = uploadName(encodedName);
    if (!bytes.length) throw new RuntimeError(415, `${name} is empty.`);
    if (bytes.length > uploadLimit) throw new RuntimeError(413, 'Attachments must be 10 MiB or smaller.');
    const mimeType = bytes.toString('latin1', 0, 5) === '%PDF-' ? 'application/pdf' : imageType(bytes);
    if (!mimeType || mimeType !== declaredType?.split(';')[0].trim().toLowerCase()) {
      throw new RuntimeError(415, `${name} does not match its file type. Choose a PNG, JPEG, WebP, GIF, or PDF.`);
    }
    const image = mimeType.startsWith('image/') ? await imageInfo(bytes, mimeType, name) : undefined;
    const id = randomUUID();
    const info: Upload = { id, name, mimeType, size: bytes.length };
    const dir = join(root, id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { mode: 0o700 });
    try {
      await writeFile(join(dir, 'original'), bytes, { mode: 0o600 });
      await writeFile(join(dir, 'metadata.json'), JSON.stringify({ ...info, image }), { mode: 0o600 });
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    return info;
  }

  async function metadata(id: string): Promise<Upload> {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new RuntimeError(404, 'Attachment not found.');
    try {
      const info: Upload = JSON.parse(await readFile(join(root, id, 'metadata.json'), 'utf8'));
      const file = await stat(originalPath(id));
      if (info?.id === id && file.isFile() && file.size === info.size) return info;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    throw new RuntimeError(404, 'Attachment missing or incomplete. Restore it from a backup or attach it again.');
  }

  const originalPath = (id: string) => join(root, id, 'original');
  const original = (file: Upload) => openAsBlob(originalPath(file.id));

  async function prepare(ids: readonly string[], vision: boolean): Promise<PreparedAttachment[]> {
    if (preparing >= 2) throw new RuntimeError(429, 'Other attachments are being prepared. Try again shortly.');
    preparing++;
    try {
      const uploads = await Promise.all(ids.map(metadata));
      if (uploads.reduce((sum, file) => sum + file.size, 0) > attachmentBatchLimit) {
        throw new RuntimeError(413, 'Choose up to 20 MiB of attachments per message.');
      }
      if (!vision && uploads.some(file => file.mimeType.startsWith('image/'))) {
        throw new RuntimeError(400, 'Choose a model that supports images to send this attachment.');
      }
      const attachments: PreparedAttachment[] = [];
      let preparedBytes = 0;
      for (const file of uploads) {
        const { id, name, mimeType } = file;
        let label = 'File: ' + modelFilename(name);
        let parts: PreparedAttachment['parts'];
        let mode: string | undefined;
        if (mimeType === 'application/pdf') {
          try { ({ parts, mode } = await processPdf(originalPath(id), vision)); }
          catch (error) { throw new RuntimeError(400, name + ': ' + (error instanceof Error ? error.message : 'Could not read this PDF.')); }
        } else {
          const bytes = await readFile(originalPath(id));
          const result = await processImage(bytes, file);
          parts = [result.part];
          mode = result.mode;
          label += ' (' + result.description + ')';
        }
        parts.unshift({ type: 'text', text: label });
        preparedBytes += parts.reduce((sum, part) => sum + (part.type === 'image' ? part.data.length : Buffer.byteLength(part.text)), 0);
        if (preparedBytes > 12 * 1024 * 1024) {
          throw new RuntimeError(413, 'The prepared attachments are too large. Send fewer pages or files together.');
        }
        attachments.push({ id, name, mimeType, mode, parts });
      }
      return attachments;
    } finally { preparing--; }
  }
  return { save, metadata, original, prepare };
}
