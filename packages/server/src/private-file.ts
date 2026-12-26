import { randomUUID } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';

/** Read a file that only the owner of this process can use. */
export async function readPrivateFile(path: string, maxBytes: number) {
  await using handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes || (info.mode & 0o077)) {
    throw new Error('Use a private regular file with permissions 0600: ' + path);
  }
  return handle.readFile('utf8');
}

/**
 * Replace the file as a whole, so that a crash leaves the old or the new contents. `wanted` is asked last, and nothing
 * comes between its answer and the change. Returns the answer.
 */
export async function replacePrivateFile(path: string, contents: string, wanted: () => boolean = () => true) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: 'wx', flush: true });
    const go = wanted();
    if (go) renameSync(temp, path);
    else await rm(temp);
    return go;
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
