import { attachmentBatchLimit, attachmentCount, formatMessageText, messageLimit, uploadLimit, type AttachmentInfo, type ConversationSummary, type JobInput } from '@starbayhq/pilot-core/contracts';
import { request } from './api';
import { findSecret } from './secrets';

export type DraftAttachment =
  | { kind: 'missing'; name: string }
  | { kind: 'text'; name: string; text: string }
  | { kind: 'upload'; name: string; mimeType: string; size: number; file?: File; uploadId?: string;
    /** The start of a key in a long text, to ask about it before it goes out. */ secret?: string };

export type DraftSettings = Pick<ConversationSummary, 'model' | 'thinkingLevel' | 'project' | 'location'> & {
  /** Unset follows the workspace default. */
  yolo?: boolean;
  /** No web access. Unset follows the default of the workspace and project. */
  offline?: boolean;
};
export type RoutineAttempt = { id: string; digest: string; expectedModel?: string; offline: boolean; workspaceRevision?: number };
export type Draft = {
  text: string; attachments: DraftAttachment[];
  settings?: DraftSettings;
  /** The message hands over a job. */
  job?: JobInput;
  /** This new chat works in a separate copy of its project, which Pilot makes first. */
  copy?: true;
  /** Only an explicit false lets an empty new chat follow a changed default. Older drafts saved neither flag. */
  workspaceChosen?: boolean;
  modelChosen?: boolean;
  routines?: RoutineAttempt[];
  /** Only for Run now. The prompt stays in the routine on the server. */
  run?: { requestId: string; revision: number; offline: boolean };
  checkQueue?: true | { digest: string; length: number };
  creation?: DraftSettings & { title: string; autoTitle?: boolean; requestId: string };
  attempt?: { requestId: string; digest: string; expectedModel?: string; offline?: boolean; workspaceRevision?: number; timezone?: string; steerId?: string; followUp?: true; rejected?: true };
};
const fileTypes = new Map([
  ['pdf', 'application/pdf'], ['png', 'image/png'], ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'], ['gif', 'image/gif'], ['webp', 'image/webp'],
]);
const binaryTypes = new Set(fileTypes.values());
const fileHint = 'Choose UTF-8 text, a PNG, JPEG, GIF, WebP, or a PDF.';

export async function readAttachment(file: File): Promise<DraftAttachment> {
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  const type = !file.type || file.type === 'application/octet-stream' ? fileTypes.get(extension) : file.type;
  if (type && binaryTypes.has(type)) {
    if (!file.size) throw new Error(`${file.name} is empty.`);
    if (file.size > uploadLimit) throw new Error(`${file.name} exceeds the 10 MiB file limit.`);
    return { kind: 'upload', name: file.name, file, mimeType: type, size: file.size };
  }
  if (type === 'image/heic' || type === 'image/heif' || type === 'image/avif' || ['heic', 'heif', 'avif'].includes(extension)) {
    throw new Error(`Convert ${file.name} to JPEG or PNG before attaching it.`);
  }
  if (type === 'video/quicktime' || extension === 'mov') {
    throw new Error(`${file.name} is a video. Attach a still image instead.`);
  }
  if (file.size > uploadLimit) throw new Error(`${file.name} exceeds the 10 MiB file limit.`);
  return { kind: 'text', name: file.name, text: await readText(file, file.name) };
}

export async function readText(file: File | ArrayBuffer, name: string) {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(file instanceof ArrayBuffer ? file : await file.arrayBuffer()); }
  catch { throw new Error(`Could not read ${name}. ${fileHint}`); }
  text = text.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, ''); // The colors in a log
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u.test(text)) throw new Error(`${name} contains binary data. ${fileHint}`);
  return text;
}

// The caller commits the staged batch only after all files pass validation.
export function addAttachment(attachments: DraftAttachment[], added: DraftAttachment, text: string) {
  // A text that is too long for the message goes as a file, and the model reads what it needs.
  if (added.kind === 'text' && formatMessageText(text.trim(), [...attachments, added]).length > messageLimit) {
    const file = new File([added.text], added.name);
    added = { kind: 'upload', name: added.name, file, mimeType: 'text/plain', size: file.size, secret: findSecret(added.text) };
  }
  const missing = attachments.findIndex(item => item.kind === 'missing' && item.name === added.name);
  if (missing >= 0) attachments[missing] = added;
  else attachments.push(added);
  const binaries = attachments.filter(item => item.kind === 'upload');
  if (binaries.length > attachmentCount) throw new Error('Attach up to four images, PDFs or long texts per message.');
  if (binaries.reduce((bytes, item) => bytes + item.size, 0) > attachmentBatchLimit) {
    throw new Error('The attached files must total 20 MiB or less.');
  }
  if (formatMessageText(text.trim(), attachments).length > messageLimit) throw new Error('The message and text files must fit within 32,768 characters.');
}

export async function uploadAttachment(item: Extract<DraftAttachment, { kind: 'upload' }>, signal: AbortSignal) {
  if (!item.file) throw new Error('Reattach ' + item.name + ' before sending.');
  const metadata = await request<AttachmentInfo>('uploads', {
    method: 'POST', headers: { 'Content-Type': item.mimeType, 'X-Filename': encodeURIComponent(item.name) },
    body: item.file, signal,
  }, `Could not upload ${item.name}.`);
  return metadata.id;
}
