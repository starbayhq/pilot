import { isUtf8 } from 'node:buffer';
import { posix } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { defineExtension, defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';
import { FileError, ok, startsWithBom, type BinaryReader, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { createEditTool, createWriteTool, type EditToolInput } from '@earendil-works/pi-durable/tools';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { requestedFile, skillFolders, type ProjectRules } from '@starbayhq/pilot-core';
import { artifactId, publishProjectFile } from '@starbayhq/pilot-core/web-artifacts';
import { projectCodingName } from './extension-names.ts';
import { imageReader } from './images.ts';
import { projectReadParameters } from './project-tool-definitions.ts';
import type { ProjectFileList } from '@starbayhq/pilot-core/contracts';
import { projectSearch, type SearchRequest } from './coding-search.ts';
import { maxProjectSkills, projectSkills } from './skills.ts';

type ProjectFile = { data: Buffer; mtimeMs: number };
type Change = { edits: EditToolInput['edits'] } | { content: string; expected?: JsonValue } | { state: true }
  | { rules: true; skills?: { folders: readonly string[]; limit: number } };
export const changesFile = (request?: object) => !!request && ('content' in request || 'edits' in request);
type Workspace = {
  root?(ctx: Context): string;
  /** The home folder, where the tools also take absolute paths outside the project. */
  home?: string;
  file(path: string, ctx: Context, change?: Change): Promise<{ stdout: string; stderr: string }>;
  /** Runs the search worker in the project. */
  search?(request: SearchRequest, ctx: Context): Promise<{ stdout: string; stderr: string }>;
};

function checkText(data: Buffer) {
  if (data.includes(0) || !isUtf8(data)) throw new Error('Binary or non-UTF-8 data. Use a UTF-8 text file.');
}

// The worker returns the whole file. Valid UTF-8 byte ranges already have their decoded sizes.
function scanLines(data: Buffer, startLine: number, endLine = Infinity) {
  checkText(data);
  let newlines = 0, start = startLine ? data.length : 0, end = data.length;
  let firstLineEnd = end, lastLineStart = 0;
  for (let i = data.indexOf(10); i >= 0 && i < data.length; i++) {
    if (data[i] !== 10) continue;
    if (newlines === startLine) firstLineEnd = i;
    newlines++;
    if (newlines === startLine) start = i + 1;
    if (newlines === endLine) end = i;
    if (newlines < endLine) lastLineStart = i + 1;
  }
  const from = start === 0 && startsWithBom(data) ? 3 : start;
  return { newlines, start, end, firstLineEnd, lastLineStart: Math.max(start, lastLineStart),
    selectedBytes: end - from, firstLineBytes: firstLineEnd - from };
}

const reader = {
  ...imageReader(), parameters: projectReadParameters, replay: 'safe' as const,
  description: 'Read text or an image (jpg, png, gif, webp, bmp) from the selected project, up to 512 KiB per file. Text pages stop at 2,000 lines or 50 KiB. Continue at the reported offset.'
};
const edit = { ...createEditTool(), replay: 'unsafe' as const };
const write = { ...createWriteTool(), replay: 'unsafe' as const };
// Pi accepts extra fields. Silently ignoring options such as append can destroy existing content.
edit.parameters = { ...edit.parameters, additionalProperties: false };
write.parameters = { ...write.parameters, additionalProperties: false };

const publishFileDefinition = {
  name: 'publish_file',
  description: 'Attach an exact copy of a file from the selected project to this chat for download. Supply a project-relative path to a regular file up to 512 KiB. To update a published file, set revises to its previous artifact ID.',
  parameters: obj({ path: str({ minLength: 1, maxLength: 4096 }), revises: opt(artifactId) }),
  replay: 'safe'
} as const;

const noSearch = () => Promise.reject(new Error('Select a project.'));
export const projectFileTools = [reader, ...projectSearch(noSearch), edit, write, publishFileDefinition];

// The shell would expand ~, but here it is an ordinary name.
function checkHome(path: string, home?: string) {
  if (home && /^~(?:\/|$)/.test(path)) throw new Error('Use the absolute path instead of ~: ' + home + path.slice(1));
}
// Check the spelling before resolve() turns "file/" or "file/." into "file".
function checkFilePath(path: string) {
  if (!path.trim() || path.includes('\0') || !path.isWellFormed()) throw new Error('Supply a valid project file path.');
  if (Buffer.byteLength(path) > 4096) throw new Error('Use a project path up to 4 KiB.');
  if (path.startsWith('~/')) throw new Error('Omit the ~/ prefix. Use ./~/ for a directory named ~ in the project.');
  if (/(?:^|\/)\.{0,2}$/.test(path)) throw new Error('End the path with a file name. Use ls to list a directory.');
}

export function projectCoding({ file, search = noSearch, root, home }: Workspace) {
  async function ask(path: string, ctx: Context, change?: Change) {
    checkHome(path, home);
    checkFilePath(path);
    const { stdout, stderr } = await file(path, ctx, change);
    try { return JSON.parse(stdout); }
    catch { throw new Error(`The project file worker returned no result: ${stderr.trim().slice(0, 1000) || 'no error output'}`); }
  }
  async function request(path: string, ctx: Context, change?: Change) {
    const result = await ask(path, ctx, change);
    if (typeof result.error === 'string') throw result.code === 'not_found' ? new FileError('not_found', result.error) : new Error(result.error);
    return result;
  }
  async function read(path: string, ctx: Context): Promise<ProjectFile> {
    const { data, mtimeMs } = await request(path, ctx);
    return { data: Buffer.from(data, 'base64'), mtimeMs };
  }
  async function readFile(args: { path: string; offset?: number; limit?: number }, api: ToolExecutionApi, ctx: Context) {
    checkHome(args.path, home);
    checkFilePath(args.path);
    const files = new Map<string, Promise<ProjectFile>>();
    const load = (path: string) => files.getOrInsertComputed(path, () => read(path, ctx));
    const env = {
      absolutePath: async path => ok(posix.resolve(root?.(ctx) ?? '/workspace', path.startsWith('file://') ? args.path : path)),
      async exists(path) {
        return ok(await load(path).then(() => true, error => {
          if (error instanceof FileError && error.code === 'not_found') return false;
          throw error;
        }));
      },
      async openBinaryReader(path) {
        const { data, mtimeMs } = await load(path);
        return ok({
          async info() { return ok({ name: posix.basename(path), path, kind: 'file', size: data.length, mtimeMs }); },
          async read(offset, length) { return ok(data.subarray(offset, offset + length)); },
          async scanLines({ startLine, endLine }) { return ok(scanLines(data, startLine, endLine)); },
          async close() {}
        } satisfies BinaryReader);
      }
    } satisfies Partial<ExecutionEnv>;
    return imageReader(ctx.abortSignal).execute(args, Object.create(api, { env: { value: env } }) as ToolExecutionApi, ctx);
  }
  const extension = defineExtension({
    name: projectCodingName,
    tools: [defineTool({
      ...reader,
      execute: readFile
    }), ...projectSearch(async (request, ctx) => {
      checkHome(request.path ?? '', home);
      return search(request, ctx);
    }), defineTool({
      ...edit,
      async execute({ path, edits }, _api, ctx) {
        if (!edits.length) throw new Error('Supply at least one replacement.');
        for (const [i, change] of edits.entries()) {
          const key = Object.keys(change).find(key => key !== 'oldText' && key !== 'newText');
          if (key !== undefined) throw new Error(`Unknown field edits[${i}].${key}. Supply only oldText and newText.`);
        }
        await request(path, ctx, { edits });
        return { output: [{ type: 'text', text: 'Successfully replaced ' + edits.length + ' block(s) in ' + path + '.' }] };
      }
    }), defineTool({
      ...write,
      async execute({ path, content }, _api, ctx) {
        if (!content.isWellFormed() || content.includes('\0')) throw new Error('Use UTF-8 text without NUL.');
        if (Buffer.byteLength(content) > 512 * 1024) throw new Error('The file exceeds the 512 KiB write limit. Use bash for larger files.');
        const expected = ctx.value(requestedFile);
        await request(path, ctx, { content, ...(expected !== undefined && { expected }) });
        return { output: [{ type: 'text', text: 'Successfully wrote to ' + path }] };
      }
    }), defineTool({
      ...publishFileDefinition,
      execute({ path, revises }, api, ctx) {
        const name = posix.basename(path);
        if (!path.isWellFormed() || posix.isAbsolute(path) || path.split('/').includes('..') || !name || name === '.' || /[\\\p{Cc}\p{Cf}]/u.test(name)) {
          throw new Error('Choose a relative path inside the selected project with a printable filename.');
        }
        return publishProjectFile(api, ctx, name, async () => (await read(path, ctx)).data, revises);
      }
    })]
  });
  return {
    ...extension,
    /** Visible files whose path has the letters of `query` in this order. */
    async files(query: string, ctx: Context): Promise<ProjectFileList> {
      const { stdout, stderr } = await search({ mode: 'names', pattern: query }, ctx);
      const result = JSON.parse(stdout || '{}');
      if (!Array.isArray(result.files)) throw new Error(result.error ?? (stderr.trim().slice(0, 1000) || 'The project could not be read.'));
      return result;
    },
    /** A file inside the project for the owner, who also sees hidden ones. */
    async open(path: string, ctx: Context) {
      if (posix.isAbsolute(path) || path.split('/').includes('..')) throw new Error('Choose a file inside the project.');
      return new Uint8Array((await read(path, ctx)).data);
    },
    async fileState(path: string, ctx: Context): Promise<JsonValue> { return (await request(path, ctx, { state: true })).state; },
    /** One worker call for both. Without `taken`, the names of skills that win over those of the project, it looks for no skills. */
    async projectRules(ctx: Context, taken?: readonly string[]): Promise<ProjectRules> {
      const { error, code, data, fallback, skills } = await ask('AGENTS.md', ctx, { rules: true,
        ...(taken && { skills: { folders: skillFolders, limit: maxProjectSkills + 1 } }) });
      const listed = taken && skills && projectSkills(skills, taken);
      const bytes = error === undefined && Buffer.from(data, 'base64');
      if (!bytes || bytes.includes(0) || !isUtf8(bytes)) return { skills: listed, ...(code !== 'not_found' && { unreadable: true as const }) };
      // Streaming leaves an incomplete last character out of a cut page.
      const page = bytes.subarray(0, 8192);
      const text = new TextDecoder().decode(page, { stream: true });
      const path = fallback ? 'CLAUDE.md' : 'AGENTS.md';
      return { skills: listed, rules: path + (page.length < bytes.length ? ' (truncated, read the full file before editing)' : '') + '\n' + JSON.stringify(text) };
    }
  };
}
