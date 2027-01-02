import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

function trustedDirectory(path, uid) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.uid !== uid && stat.uid !== 0) || (stat.mode & 0o022)) {
    throw new Error('Unsafe compile cache path.');
  }
  return stat;
}

function checkAncestors(path, uid) {
  const parent = dirname(path);
  if (parent !== path) checkAncestors(parent, uid);
  return trustedDirectory(path, uid);
}

function ensureDirectory(path, uid) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = trustedDirectory(path, uid);
  if (stat.uid !== uid) throw new Error('Unsafe compile cache owner.');
  return stat;
}

function initCompileCache() {
  // Directory modes alone do not account for extended ACLs on macOS.
  if (process.platform === 'darwin' || process.env.NODE_DISABLE_COMPILE_CACHE !== undefined || process.env.NODE_COMPILE_CACHE) return;
  const uid = process.geteuid?.();
  if (uid === undefined) return;
  const mask = process.umask(0o077);
  try {
    const home = homedir();
    if (!isAbsolute(home) || checkAncestors(resolve(home), uid).uid !== uid) return;
    const parent = join(home, '.cache');
    const cache = join(parent, 'pilot-node');
    ensureDirectory(parent, uid);
    if ((ensureDirectory(cache, uid).mode & 0o7777) !== 0o700) return;
    // Validate the version directories and the existing files Node may load.
    for (const name of readdirSync(cache)) {
      const version = join(cache, name);
      const stat = trustedDirectory(version, uid);
      if (stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) return;
      for (const entry of readdirSync(version)) {
        const file = lstatSync(join(version, entry));
        if (!file.isFile() || file.nlink !== 1 || file.uid !== uid || (file.mode & 0o022)) return;
      }
    }
    enableCompileCache(cache);
  } catch {
    // The server can start without a cache.
  } finally {
    process.umask(mask);
  }
}

initCompileCache();
try {
  // Node 24 starts Pilot, but every message then fails on its timezone.
  if (!globalThis.Temporal) throw new Error(`Pilot needs Node.js 26. This is ${process.version}.`);
  const config = import.meta.env?.SSR ? await import('./config-file.ts') : undefined;
  const file = await config?.readConfigFile();
  const [command, ...args] = process.argv.slice(2);
  if (command === 'addon' || command === 'sign-in' || command === 'service') {
    process.umask(0o077);
    const { loadConfig } = await import('./config.ts');
    const settings = await loadConfig(file);
    console.info(command === 'addon' ? await (await import('./addon-command.ts')).runAddonCommand(args, settings.dataDir)
      : command === 'service' ? await (await import('./service-command.ts')).runServiceCommand(args, file, settings)
      : await (await import('./sign-in.ts')).runSignInCommand(settings));
    process.exit();
  }
  // Host modules import installed Pi. Their signal tokens must share the host's registry.
  const useSource = config?.selectsHostModule(file.parsed.extensions);
  if (useSource && !existsSync(new URL('../src/host.ts', import.meta.url))) {
    throw new Error('A ready-built Pilot can’t load extensions.modules. Make an add-on instead, or build Pilot from its source.');
  }
  if (file && !useSource) {
    // Pi normally resolves OAuth flows relative to its installed package.
    const { registerLazyOAuthFlows } = await import('@earendil-works/pi-ai/lazy-oauth');
    registerLazyOAuthFlows();
  }
  const { start } = useSource
    ? await import(new URL('../src/host.ts', import.meta.url).href)
    : await import('./host.ts');
  // The bundled entry also starts unbundled hosts with custom modules.
  await start(file, import.meta.env?.SSR ? __PILOT_BUILD__ : undefined);
} catch (error) {
  if (!import.meta.env?.SSR && error instanceof SyntaxError) throw error;
  console.error(error instanceof Error ? error.message : 'Failed to start Pilot.');
  process.exitCode = 1;
}
