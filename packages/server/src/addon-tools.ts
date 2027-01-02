import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { text as readText } from 'node:stream/consumers';
import { defineTool } from '@earendil-works/pi-durable';
import { arr, obj, opt, str, type Static } from '@earendil-works/pi-schema';
import type { GuardedTool, HostExtension } from '@starbayhq/pilot-core';
import { addonDir, checkAddon, currentAddons, installAddon, ownSource, readAddonFolder, type AddonFiles } from './addon-files.ts';
import type { Addons } from './addons.ts';
import { addonsExtensionName } from './extension-names.ts';

const reader = 'read_addon', writer = 'save_addon';
const maxText = 256 * 1024;
/** Where an add-on comes from that a chat made. */
export const chatSource = 'Chat';

const change = obj({
  id: str({ description: 'Short and lowercase, such as standup.' }),
  name: str(), description: str({ description: 'One sentence for the user.' }),
  base: opt(str({ description: 'Only to change an add-on: its version from read_addon.' })),
  files: arr(obj({ path: str(), text: str() }), { description: 'New and changed files, each in full. Empty text deletes a file. Pilot writes addon.json.' })
});

/** Parse a file as a module. Node doesn't run it. */
async function checkSyntax(path: string, code: string, signal?: AbortSignal) {
  const node = spawn(process.execPath, ['--input-type=module', '--check', '-'], { stdio: ['pipe', 'ignore', 'pipe'], signal, timeout: 10_000 });
  node.stdin.on('error', () => {}); // It can stop reading at the first mistake.
  node.stdin.end(code);
  const [problem, [status]] = await Promise.all([readText(node.stderr), once(node, 'close')]);
  if (status !== 0) throw new Error(`${path} is not valid JavaScript. ${problem.split(/\n\s+at /, 1)[0]!.replace('[stdin]', 'Line ').replace('Line :', 'Line ').trim()}`);
}

/** The add-on as it will be after this change. */
async function changed(dataDir: string, { id, name, description, base, files }: Static<typeof change>) {
  const current = (await currentAddons(dataDir))[id];
  if (current?.source === ownSource && (await readAddonFolder(current.dir)).builtIn) {
    throw new Error(`The part of ${id} for the page is built into Pilot, and a copy of the add-on would lose it. Make one with another ID instead.`);
  }
  if (base !== undefined && !/^[0-9a-f]{16}$/.test(base)) throw new Error('Use the version that read_addon shows as base.');
  const before = base === undefined ? undefined : await readAddonFolder(current?.version === base ? current.dir : addonDir(dataDir, id, base)).catch(() => {
    throw new Error(`There is no version ${base} of ${id}. Read it again with ${reader}.`);
  });
  const result = new Map(before?.files);
  for (const { path, text } of files) {
    if (path === 'addon.json') throw new Error('Leave out addon.json. Pilot writes it from id, name and description.');
    if (/[\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..' || part === '.git' || part === 'node_modules')) {
      throw new Error(`Use another path than ${JSON.stringify(path)}. Paths are relative to the add-on’s folder.`);
    }
    if (text) result.set(path, Buffer.from(text));
    else if (!result.delete(path)) throw new Error(`There is no ${path} to delete. Write its text.`);
  }
  result.set('addon.json', Buffer.from(JSON.stringify({ ...before && JSON.parse(before.files.get('addon.json')!.toString()), id, name, description }, null, 2) + '\n'));
  const addon = checkAddon(result);
  const done = current?.version === addon.version && !current.off;
  // The user decides about a change to these files, so it must never land on others.
  if (!done && base !== current?.version) {
    throw new Error(base === undefined ? `There is an add-on ${id} already. To change it, read it with ${reader} and pass its version as base. Otherwise choose another ID.`
      : `${id} has changed since you read it. Read it again with ${reader}.`);
  }
  return { addon, done };
}

function show({ id, version, files }: AddonFiles, own: boolean) {
  const parts = [...files].filter(([path]) => path !== 'addon.json').map(([path, data]) => `=== ${path} ===\n`
    + (isUtf8(data) ? data.toString() : `(${data.length} bytes, not text)`));
  return [`${id}, version ${version}${own ? '. It comes with Pilot. A change makes a copy that no longer gets Pilot’s updates.' : ''}`, ...parts].join('\n\n');
}

/** Let the model write an add-on. Saving one always asks the user, who sees every file. */
export function createAddonTools(dataDir: string, addons: Pick<Addons, 'list'>): HostExtension {
  const text = (text: string) => ({ output: [{ type: 'text' as const, text }] });
  const save: GuardedTool = {
    ...defineTool({
      name: writer, replay: 'safe', deferred: true, parameters: change,
      description: 'Add an add-on to Pilot, or change one. The user sees the files and has to approve. Nothing in them runs before that.',
      async execute(args, _api, ctx) {
        // A restart can repeat this call after it saved the files.
        const { addon, done } = await changed(dataDir, args);
        ctx.abortSignal?.throwIfAborted();
        if (!done) await installAddon(dataDir, { ...addon, source: chatSource });
        const status = (await addons.list()).find(({ id }) => id === addon.id);
        if (status?.error) {
          throw new Error(`Saved as version ${addon.version}, but it could not load: ${status.error}\n${status.version ? 'The previous version still runs. ' : ''}Correct it and save it with base ${addon.version}.`);
        }
        const { server, web, skills, themes } = addon.parts;
        return text([`Saved ${addon.name} as version ${addon.version}.`,
          ...server || skills.length ? ['Chats get its tools and instructions with the next message, this one too. You can’t call them before.'] : [],
          ...web ? ['Its part of the page appears now. You can’t see that or its errors, so ask the user what they see.'] : [],
          ...themes.length ? ['The user can choose its themes under Appearance now.'] : []].join(' '));
      }
    }),
    approval: { scope: addonsExtensionName, addon: true, async review(args: Static<typeof change>, _api, ctx) {
      const { done } = await changed(dataDir, args);
      if (done) throw new Error('The add-on has these files already.');
      // Ask the user only about code that can run.
      await Promise.all(args.files.map(({ path, text }) => text && /\.m?js$/.test(path) ? checkSyntax(path, text, ctx.abortSignal) : undefined));
      return true;
    } }
  };
  return {
    name: addonsExtensionName,
    tools: [defineTool({
      name: reader, replay: 'safe', callers: ['model'], outputLimits: { maxBytes: maxText, maxLines: Infinity },
      description: 'An add-on changes Pilot itself: new tools and instructions for you, or commands, buttons, a side panel and color themes for the user, in every chat. '
        + 'When the user wants one, call this first. It returns the guide and the add-ons there are, and lets you save one. Set id to read the files of an add-on.',
      parameters: obj({ id: opt(str()) }),
      async execute({ id }) {
        const loaded = { control: { addTools: [writer] } };
        if (id !== undefined) {
          const addon = (await currentAddons(dataDir))[id];
          if (!addon) throw new Error(`There is no add-on ${id}.`);
          return { ...text(show(await readAddonFolder(addon.dir), addon.source === ownSource)), ...loaded };
        }
        const guide = await readFile(new URL('../../../docs/add-ons.md', import.meta.url), 'utf8');
        const list = (await addons.list()).map(({ id, name, description, on, error }) => `- ${id}: ${name}. ${description}${on ? '' : ' (off)'}${error ? ` It could not load: ${error}` : ''}`);
        return { ...text(`${guide.slice(guide.indexOf('## Make one'))}\n\n## The add-ons in this Pilot\n\n${list.join('\n')}`), ...loaded };
      }
    }), save]
  };
}
