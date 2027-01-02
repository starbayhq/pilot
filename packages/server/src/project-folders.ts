import { existsSync } from 'node:fs';
import { lstat, opendir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { RuntimeError } from '@starbayhq/pilot-core';
import { defaultDevelopmentProject, type FolderListing } from '@starbayhq/pilot-core/contracts';

/** A folder the owner opened in place. A removed one keeps its name, or the next chat there would start in a new, empty project. */
export type SavedFolder = { name: string; directory: string; removed?: true; copy?: { source: string; branch: string } };

// Looking inside these can make macOS ask the owner for access, just to show a badge.
const guarded = new Set(process.platform === 'darwin' ? ['Desktop', 'Documents', 'Downloads', 'Library', 'Movies', 'Music', 'Pictures'] : []);

function contains(parent: string, path: string) {
  const rel = relative(parent, path);
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}
export function overlaps(directory: string, data: string) {
  return contains(directory, data) || contains(data, directory);
}
function homeFolder() {
  return realpath(homedir()).catch(() => homedir());
}
function unreadable(path: string, error: unknown) {
  const { code } = error as NodeJS.ErrnoException;
  const reason = code === 'ENOENT' ? 'It doesn’t exist.' : code === 'ENOTDIR' ? 'It isn’t a folder.'
    : code === 'EACCES' || code === 'EPERM' ? 'Permission denied.' : (error as Error).message;
  return new RuntimeError(400, `Pilot can’t open ${path}. ${reason}`);
}
async function canonical(input: string) {
  let path = input.trim();
  if (path === '~' || path.startsWith('~/')) path = homedir() + path.slice(1);
  if (!isAbsolute(path) || /\p{Cc}/u.test(path)) throw new RuntimeError(400, 'Enter a full path, such as ~/Code/my-app.');
  try {
    const real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw Object.assign(new Error(), { code: 'ENOTDIR' });
    return real;
  } catch (error) { throw unreadable(path, error); }
}

/** The project root for a folder: the checkout around it, or the folder itself. A linked worktree stays separate from its main checkout. */
export async function resolveFolder(input: string, data: string) {
  const picked = await canonical(input);
  const home = await homeFolder();
  let directory = picked;
  // Dotfiles can make the whole home folder a repository. Never widen a choice that far.
  for (let path = picked; !contains(path, home); path = dirname(path)) {
    if (!await lstat(join(path, '.git')).catch(() => undefined)) continue;
    directory = path;
    break;
  }
  if (contains(directory, home)) throw new RuntimeError(400, 'Choose a single project, not your whole home folder or a folder around it.');
  if (contains(directory, data)) {
    throw new RuntimeError(400, `${directory} contains Pilot’s own data, including chats and sign-in tokens. Choose another folder, or move storage.data_dir out of it first.`);
  }
  if (contains(data, directory)) throw new RuntimeError(400, 'Choose a folder outside Pilot’s data directory.');
  return directory;
}

/** A project name for a folder such as `my.site`. Neither another folder nor a project in Pilot’s own projects folder may use it. */
export function folderName(directory: string, folders: readonly SavedFolder[], projects: string) {
  const base = basename(directory).normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9 _-]+/g, '-')
    .replace(/^[^a-zA-Z0-9]+/, '').slice(0, 58).replace(/[ -]+$/, '') || 'project';
  const taken = new Set([defaultDevelopmentProject, ...folders.map(folder => folder.name.toLowerCase())]);
  let name = base;
  for (let count = 2; taken.has(name.toLowerCase()) || existsSync(join(projects, name)); count++) name = `${base}-${count}`;
  return name;
}

export async function browseFolders(input: string | undefined, saved: readonly SavedFolder[]): Promise<FolderListing> {
  const home = await homeFolder();
  const path = input?.trim() ? await canonical(input) : home;
  const opened = new Set(saved.filter(folder => !folder.removed).map(folder => folder.directory));
  const allowed = (path: string) => contains(home, path) || opened.values().some(root => contains(root, path));
  if (!allowed(path)) throw new RuntimeError(400, 'Pilot lists only folders inside your home folder. You can still open this one by its path.');
  const folders: FolderListing['folders'] = [];
  let scanned = 0, truncated = false;
  try {
    for await (const entry of await opendir(path)) {
      if (++scanned > 5000 || folders.length === 500) { truncated = true; break; }
      const { name } = entry;
      if (name.startsWith('.') || /\p{Cc}/u.test(name)) continue;
      const child = join(path, name);
      let target = child;
      if (entry.isSymbolicLink()) {
        target = await realpath(target).catch(() => '');
        if (!target || !(await stat(target).catch(() => undefined))?.isDirectory()) continue;
      } else if (!entry.isDirectory()) continue;
      const git = !(path === home && guarded.has(name)) && !!await lstat(join(target, '.git')).catch(() => undefined);
      folders.push({ name, path: child, ...(git && { git }), ...(opened.has(target) && { opened: true }) });
    }
  } catch (error) { throw unreadable(path, error); }
  folders.sort((a, b) => Number(!!b.git) - Number(!!a.git) || a.name.localeCompare(b.name));
  const parent = dirname(path);
  return { path, home, folders, ...(parent !== path && allowed(parent) && { parent }), ...(truncated && { truncated }) };
}
