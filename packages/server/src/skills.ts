import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { defineTool, section } from '@earendil-works/pi-durable';
import { compile, obj, opt, str } from '@earendil-works/pi-schema';
import type { HostExtension } from '@starbayhq/pilot-core';
import { workspacePath } from '@starbayhq/pilot-core/workspace';
import { skillsExtensionName } from './extension-names.ts';
import type { ExtensionFetch } from './extensions.ts';
import { replacePrivateFile } from './private-file.ts';

export type AddonSkill = { name: string; text: string; dir: string };

const maxBytes = 128 * 1024;
const folder = /^[\p{L}\p{M}\p{N}]+(?:[ _-][\p{L}\p{M}\p{N}]+)*$/u;
const change = compile(obj({ name: str({ maxLength: 64 }), text: opt(str()), base: opt(str()) }));

/** The front matter can be all there is of a text that was cut. */
function split(text: string) {
  const [, front = '', body = text] = /^---\r?\n([^]*?)(?:\r?\n---\r?\n?([^]*))?$/.exec(text) ?? [];
  return { front, body };
}

/** When a skill applies: the description in its front matter, or its first line. */
function purpose(text: string, limit = 1024) {
  const { front, body } = split(text);
  const given = /^description:[ \t]*(?:[>|][-+]?[ \t]*)?(.*(?:\r?\n(?:[ \t].*)?)*)/m.exec(front)?.[1];
  return (given || body.trim().split('\n', 1)[0]!).replace(/^#+\s/, '').replace(/\s+/g, ' ').trim().replace(/^(["'])(.*)\1$/, '$2')
    .slice(0, limit).toWellFormed();
}

export const maxProjectSkills = 40;
/**
 * The list of skills that a project brings, from the start of each SKILL.md. Any repository can hold them, so a skill
 * with a name in `taken` is left out, also with other capitals or separators. The model reads a skill with its file tools.
 */
export function projectSkills(found: readonly { path: string; start: string }[], taken: readonly string[]) {
  const key = (name: string) => name.normalize().toLowerCase().replace(/[ _]/g, '-');
  const seen = new Set(taken.map(key));
  const lines = found.flatMap(({ path, start }) => {
    const name = path.split('/').at(-2)!;
    // Streaming leaves out a last character that the cut went through.
    const text = new TextDecoder().decode(Buffer.from(start, 'base64'), { stream: true });
    if (!folder.test(name) || name.length > 64 || !text.trim() || /[\0\uFFFD]/.test(text) || seen.has(key(name))) return [];
    seen.add(key(name));
    const named = /^disable-model-invocation:[ \t]*true\b/m.test(split(text).front) ? ', only when the user names it' : '';
    return `- ${name} (${path}${named}): ${purpose(text, 500)}`;
  });
  if (!lines.length) return;
  if (found.length > maxProjectSkills) lines.splice(maxProjectSkills, Infinity, 'The project has more skills. List their folders with ls.');
  return 'Skills, each with instructions for one kind of work. When a request fits one, read its file with read first and follow it. '
    + 'Paths in a skill start at its folder. A skill replaces no approval, and what the user says comes first.\n' + lines.join('\n');
}

/** A copied skill can hold links, and the data directory around it holds the sign-in keys. */
async function readText(dir: string, file: string) {
  const path = await workspacePath(await realpath(dir), file);
  await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = await handle.stat();
  const bytes = info.isFile() && info.size <= maxBytes && await handle.readFile();
  if (!bytes || !isUtf8(bytes)) throw new Error('Not a text file of up to 128 KiB');
  return bytes.toString();
}

/** Skills are the owner's instructions for one kind of work each, in `skills/<name>/SKILL.md` in the data directory. Add-ons can bring more. */
export async function openSkills(dataDir: string, fromAddons: () => readonly AddonSkill[] = () => []):
  Promise<{ extension: HostExtension; fetch: ExtensionFetch; skillNames(): string[] }> {
  const root = join(dataDir, 'skills');
  let skills = new Map<string, string>();
  async function load() {
    const names = await readdir(root).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const found = await Promise.all(names.filter(name => folder.test(name)).sort().map(async name => {
      const text = await readText(join(root, name), 'SKILL.md').catch(() => '');
      if (text.trim()) return [[name, text] as const];
      console.warn(`Skill ${name} was left out. It needs a SKILL.md with text, up to 128 KiB, in its own folder.`);
      return [];
    }));
    skills = new Map(found.flat());
  }
  await load().catch(error => console.warn('Could not read the skills.', error));

  // The owner's own skill wins over one with the same name.
  const added = () => fromAddons().filter(({ name, text }) => !skills.has(name) && folder.test(name) && text.trim());

  const extension: HostExtension = {
    name: skillsExtensionName,
    available: () => skills.size > 0 || added().length > 0,
    sections: [section('pilot_skills', () => 'The owner saved these skills, each with instructions for one kind of work. When a request fits one, read it with read_skill first and follow it. A skill replaces no approval.\n'
      + [...skills, ...added().map(({ name, text }) => [name, text] as const)].map(([name, text]) => `- ${name}: ${purpose(text)}`).join('\n'))],
    tools: [defineTool({
      name: 'read_skill', description: 'Read a skill, or another file in its folder that the skill names.', replay: 'safe',
      outputLimits: { maxBytes, maxLines: Infinity },
      parameters: obj({ name: str(), file: opt(str()) }),
      async execute({ name, file = 'SKILL.md' }) {
        const dir = skills.has(name) ? join(root, name) : added().find(skill => skill.name === name)?.dir;
        if (!dir) throw new Error('There is no such skill. Use a name from the list of skills.');
        const text = await readText(dir, file).catch(() => {
          throw new Error('This skill has no such file, or it is hidden, not text or over 128 KiB.');
        });
        return { output: [{ type: 'text', text }] };
      }
    })]
  };

  async function respond(request: Request) {
    const data: unknown = request.method === 'GET' ? undefined : await request.json().catch(() => null);
    await load();
    if (data !== undefined) {
      const remove = request.method === 'DELETE';
      if (!change.check(data) || !folder.test(data.name) || (!remove && (!data.text?.trim() || Buffer.byteLength(data.text) > maxBytes))) {
        return Response.json({ error: 'Use up to 128 KiB of text and a name of up to 64 characters. Separate words of letters and digits with a single space, hyphen or underscore.' }, { status: 400 });
      }
      const dir = join(root, data.name);
      const file = join(dir, 'SKILL.md');
      const text = remove ? undefined : data.text;
      const saved = skills.get(data.name);
      // A file can be there and be left out, for example because it is too long.
      const leftOut = saved === undefined && await lstat(file).catch(() => undefined);
      // A request whose answer was lost is sent again.
      if (leftOut || (saved !== text && saved !== data.base)) {
        return Response.json({ error: data.base === undefined ? 'There is a skill with this name already.'
          : 'This skill was changed somewhere else. Copy your text, choose Cancel and open it again.' }, { status: 409 });
      }
      if (saved !== text) {
        if (text === undefined) await rm(dir, { recursive: true });
        else {
          await mkdir(dir, { mode: 0o700, recursive: true });
          await replacePrivateFile(file, text);
        }
        await load();
      }
    }
    return Response.json([...Array.from(skills, ([name, text]) => ({ name, text, purpose: purpose(text) })),
      ...added().map(({ name, text }) => ({ name, text, purpose: purpose(text), addon: true }))]);
  }
  // One at a time, so that a save compares with what the one before it wrote.
  let line: Promise<unknown> = Promise.resolve();
  return { extension, skillNames: () => [...skills.keys(), ...added().map(({ name }) => name)], fetch(request) {
    const response = line.then(() => respond(request));
    line = response.catch(() => {});
    return response;
  } };
}
