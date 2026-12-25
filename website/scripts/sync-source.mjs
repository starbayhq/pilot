#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pilot } from '../src/data/handbook.ts';
import { piPackages } from '../src/lib/verify.ts';

const checkout = resolve(process.env.PILOT_REPO || '..');
const installed = join(checkout, 'node_modules/.pnpm');
if (!existsSync(installed)) throw new Error(`Run pnpm install --frozen-lockfile in ${checkout} first, or set PILOT_REPO to another checkout of Pilot.`);
const source = resolve('.source');

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command}: ${result.stderr.trim()}`);
}

async function copyTree(from, to, keep) {
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const input = join(from, entry.name);
    const output = join(to, entry.name);
    if (entry.isDirectory()) await copyTree(input, output, keep);
    else if (entry.isFile() && keep(entry.name)) {
      await mkdir(to, { recursive: true });
      await copyFile(input, output);
    }
  }
}

async function permissions(folder, writable, keepRootWritable = false) {
  if (writable) await chmod(folder, 0o755);
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await permissions(path, writable);
    if (entry.isFile()) await chmod(path, writable ? 0o644 : 0o444);
  }
  if (!writable) await chmod(folder, keepRootWritable ? 0o755 : 0o555);
}

const packages = (await readdir(installed)).sort();
const staging = await mkdtemp(resolve('.source-sync-'));
const next = join(staging, 'next');
const backup = join(staging, 'previous');
let installedSnapshot = false;
try {
  const pilotDir = join(next, 'pilot');
  const archive = join(staging, 'pilot.tar');
  await mkdir(pilotDir, { recursive: true });
  run('git', ['-C', checkout, 'archive', '--format=tar', '-o', archive, pilot.commit, '--', '.', ':(exclude)data', ':(exclude)config.toml', ':(exclude)website']);
  run('tar', ['-xf', archive, '-C', pilotDir]);
  const lockfile = await readFile(join(pilotDir, 'pnpm-lock.yaml'), 'utf8');
  const patches = new Map();
  for (const [, id, hash] of lockfile.matchAll(/^  '(@earendil-works\/[^']+)': ([a-f0-9]{64})$/gm)) {
    patches.set(id, hash);
  }
  for (const name of Object.values(piPackages)) {
    const id = `@earendil-works/${name}@${pilot.pi.version}`;
    const prefix = id.replace('/', '+');
    const patch = patches.get(id);
    const match = packages.find(folder => {
      if (folder !== prefix && !folder.startsWith(prefix + '_')) return false;
      // pnpm may keep several patches of one version and shorten their hashes in long directory names.
      const hash = folder.slice(prefix.length).match(/^_patch_hash=([a-f0-9]+)/)?.[1];
      return patch ? !!hash && patch.startsWith(hash) : !hash;
    });
    if (!match) throw new Error(`Install ${id} from the pinned Pilot lockfile in the checkout first.`);
    const from = join(installed, match, 'node_modules', '@earendil-works', name);
    const to = join(next, 'pi', name);
    await mkdir(to, { recursive: true });
    for (const file of ['README.md', 'package.json']) {
      await copyFile(join(from, file), join(to, file));
    }
    const changelog = join(from, 'CHANGELOG.md');
    if (existsSync(changelog)) await copyFile(changelog, join(to, 'CHANGELOG.md'));
    if (existsSync(join(from, 'docs'))) await copyTree(join(from, 'docs'), join(to, 'docs'), () => true);
    await copyTree(join(from, 'dist'), join(to, 'dist'), file => file.endsWith('.d.ts'));
  }
  await writeFile(join(next, 'COMMIT'), `${pilot.commit}\n`);
  // macOS requires a writable directory root for renames across parents.
  await permissions(next, false, true);
  const hasPrevious = existsSync(source);
  let previousMode;
  if (hasPrevious) {
    const mode = (await stat(source)).mode & 0o7777;
    if (!(mode & 0o200)) {
      await chmod(source, mode | 0o200);
      previousMode = mode;
    }
  }
  try {
    if (hasPrevious) await rename(source, backup);
    await rename(next, source);
    installedSnapshot = true;
  } catch (error) {
    let previous = source;
    try {
      if (existsSync(backup)) {
        previous = backup;
        await rename(backup, source);
        previous = source;
      }
    } finally {
      if (previousMode !== undefined) await chmod(previous, previousMode);
    }
    throw error;
  }
  console.log(`Refreshed .source at Pilot ${pilot.commit} and Pi ${pilot.pi.version}.`);
} finally {
  // Preserve the old snapshot if restoring it failed.
  if (!installedSnapshot && existsSync(backup)) {
    console.error(`Previous snapshot retained at ${backup}`);
  } else {
    await permissions(staging, true);
    await rm(staging, { recursive: true, force: true });
  }
}
