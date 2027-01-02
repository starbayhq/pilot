import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { addonName, changeAddon, fetchAddon, installAddon, readAddonFolder, addonDir, readAddons, type FoundAddon } from './addon-files.ts';

// The installer's `pilot` command runs without pnpm.
const usage = `Usage: ${process.env.npm_lifecycle_event ? 'pnpm' : 'pilot'} addon <command>

  add <folder or Git address>   Add an add-on, or update it. End an address with #tag to choose a tag or a branch.
  add goal                      Add the one that comes with Pilot. It keeps working until a goal is met.
  list                          Show your add-ons.
  on <id>, off <id>             Turn one on or off.
  remove <id>                   Remove one. What it saved stays.
  copy <id> [folder]            Copy its files into a new folder, to share or change them.

Add --yes to skip the question.`;

const size = (bytes: number) => bytes < 1024 ? bytes + ' bytes' : Math.round(bytes / 1024) + ' KB';

/** What the owner decides on. Nothing in the add-on has run yet, so this can only name its files. */
export function describeAddon({ id, name, description, parts, files, source, commit }: FoundAddon) {
  const part = (path: string, what: string) => `  ${path.padEnd(12)}${what} (${size(files.get(path)!.length)})`;
  return [
    `${name} (${id})`, description, '', `From ${source}${commit ? ', commit ' + commit : ''}`, `${files.size} ${files.size === 1 ? 'file' : 'files'}:`,
    ...parts.server ? [part('server.mjs', 'runs inside Pilot and can use everything that Pilot can')] : [],
    ...parts.web ? [part('web.js', 'runs in the page and can act as you')] : [],
    ...parts.skills.map(skill => `  skill       ${skill}`),
    '', parts.server || parts.web ? 'Nothing limits what an add-on can do. Only add code that you have read or whose author you trust.'
      : 'It contains instructions for the model and no code of its own.'
  ].join('\n');
}

export async function runAddonCommand(args: readonly string[], dataDir: string, { ask = confirm, cwd = process.env.INIT_CWD ?? process.cwd() } = {}) {
  const [command, subject, ...rest] = args.filter(arg => arg !== '--yes');
  const sure = args.includes('--yes');
  const note = 'If Pilot is running, chats get this with their next message. Reload the page for its part there.';
  if (command === 'list' && !subject) {
    const addons = Object.entries(await readAddons(dataDir));
    if (!addons.length) return 'You have no add-ons.';
    return (await Promise.all(addons.map(async ([id, { version, source, off }]) => {
      const name = await readAddonFolder(addonDir(dataDir, id, version)).then(addon => addon.name, () => 'Its files are missing or damaged');
      return `${id}  ${off ? 'off' : 'on'}  ${name}  ${source}`;
    }))).join('\n');
  }
  if (!subject || rest.length > (command === 'copy' ? 1 : 0) || !['add', 'on', 'off', 'remove', 'copy'].includes(command!)) throw new Error(usage);
  if (command === 'copy') {
    const { [subject]: addon } = await readAddons(dataDir);
    if (!addon) throw new Error(`There is no add-on ${subject}.`);
    const { files } = await readAddonFolder(addonDir(dataDir, subject, addon.version)), folder = resolve(cwd, rest[0] ?? subject);
    await mkdir(dirname(folder), { recursive: true });
    // Never write into a folder that holds something else.
    await mkdir(folder).catch(error => { throw error.code === 'EEXIST' ? new Error(`${folder} exists already. Choose another folder.`) : error; });
    for (const [path, data] of files) {
      const target = join(folder, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, data);
    }
    return `Copied ${subject} to ${folder}. To share it, put this folder in a Git repository. Others add it with the repository’s address.`;
  }
  if (command === 'add') {
    const addon = await fetchAddon(subject, cwd);
    const current = (await readAddons(dataDir))[addon.id];
    if (current?.version === addon.version && !current.off) return `You already have this version of ${addon.name}.`;
    console.info(describeAddon(addon) + (current ? `\nIt replaces the version from ${current.source}.` : '') + '\n');
    if (!sure && !await ask(current ? 'Update it?' : 'Add it?')) return 'Nothing was changed.';
    await installAddon(dataDir, addon);
    return `${current ? 'Updated' : 'Added'} ${addon.name}. ${note}`;
  }
  if (command === 'remove') {
    if (!(await readAddons(dataDir))[subject]) throw new Error(`There is no add-on ${subject}.`);
    if (!sure && !await ask(`Remove ${subject}?`)) return 'Nothing was changed.';
    await changeAddon(dataDir, subject, undefined);
    return `Removed ${subject}. Anything it saved is still in ${join(dataDir, 'extensions', addonName(subject))}.`;
  }
  await changeAddon(dataDir, subject, command === 'on');
  return `Turned ${subject} ${command}. ${note}`;
}

async function confirm(question: string) {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal to answer the question, or add --yes.');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await terminal.question(question + ' [y/N] ')).trim()); }
  finally { terminal.close(); }
}
