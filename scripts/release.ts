// Makes what people download: one archive for every platform, and an installer that knows its checksum.
// Run `pnpm build` first, then `node scripts/release.ts [folder]`.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const { version } = JSON.parse(read('package.json'));

// The server loads these from disk. All others are inside its build.
const packages: Record<string, { alone?: true; only?: RegExp }> = {
  '@earendil-works/pi-codemode': {},
  // Only its picture code, which needs none of its dependencies.
  '@earendil-works/pi-durable': { alone: true, only: /^dist(?:\/images(?:\/.*)?|\/tools(?:\/image.*)?)?$/ },
  '@earendil-works/pi-images': {},
  '@hyzyla/pdfium': { only: /^dist(?:\/index\.esm\.js|\/pdfium\.wasm)?$/ },
  '@simplewebauthn/server': { only: /^esm(?:\/.*)?$/ },
  'smol-toml': {}
};
const legal = /(?:licen[cs]e|notice|copying)[^/]*$/i;
const unused = /\.map$|\.[cm]?ts$|\.md$|^(?:docs?|tests?|examples?)$/i;

function copyPackages(target: string) {
  const copied = new Map<string, string>();
  function copy(name: string, from: string, parent = target) {
    let dir = from;
    while (!existsSync(join(dir, 'node_modules', name))) {
      if (dir === dirname(dir)) throw new Error(`Could not find ${name}. Run pnpm install.`);
      dir = dirname(dir);
    }
    const source = realpathSync(join(dir, 'node_modules', name));
    const { version, dependencies = {} } = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    const shared = copied.get(name);
    if (shared === version) return;
    // Like npm, keep another version beside the package that needs it.
    const place = join(shared ? join(parent, 'node_modules') : target, name);
    if (!shared) copied.set(name, version);
    const { only, alone } = packages[name] ?? {};
    cpSync(source, place, { recursive: true, filter(path) {
      const local = path.slice(source.length + 1);
      if (!local || local === 'package.json' || legal.test(local)) return true;
      return local !== 'node_modules' && !unused.test(local) && (!only || only.test(local));
    } });
    if (!alone) for (const dependency of Object.keys(dependencies)) copy(dependency, source, place);
  }
  for (const name of Object.keys(packages)) copy(name, join(root, 'packages/server'));
}

// The builds list the licenses of the code inside them. Fonts bring theirs as files.
function licenses() {
  const files = readdirSync(join(root, 'packages/web/src'), { recursive: true, encoding: 'utf8' }).filter(path => basename(path) === 'LICENSE').sort();
  return ['packages/server/dist/.vite/license.md', 'packages/web/build/.vite/license.md'].map(read)
    .concat(files.map(path => `## ${dirname(path)}\n\n${read(join('packages/web/src', path))}`)).join('\n\n');
}

/** In kilobytes. Raise one only for a feature that is worth it, and say so in the commit. */
const limits = { download: 6_500, 'first page load': 120 };
function checkSizes(archive: string) {
  const build = join(root, 'packages/web/build');
  // What the browser gets before it shows anything, compressed with Brotli as Pilot sends it.
  const files = new Set(readFileSync(join(build, 'index.html'), 'utf8').match(/(?<=(?:src|href)="[^"]*)assets\/[^"]+/g));
  const sizes = { download: statSync(archive).size, 'first page load': [...files].reduce((sum, file) => sum + statSync(join(build, file + '.br')).size, 0) };
  for (const [name, limit] of Object.entries(limits)) {
    const size = Math.ceil(sizes[name as keyof typeof sizes] / 1000);
    if (!size || size > limit) throw new Error(`The ${name} is ${size} KB. The limit in scripts/release.ts is ${limit} KB.`);
  }
}

/** Packs the build in this checkout. Needs GNU tar. */
export function pack(out: string) {
  mkdirSync(out, { recursive: true });
  const name = 'pilot-' + version, file = join(out, name + '.tar.gz');
  using temp = mkdtempDisposableSync(join(out, '.release-'));
  const stage = join(temp.path, name);
  const server = 'packages/server/dist';
  // Workers and the notes module run from their source files. The build names each of them.
  const workers = new Set(readdirSync(join(root, server)).filter(file => file.endsWith('.mjs'))
    .flatMap(file => [...read(join(server, file)).matchAll(/\.\.\/src\/([\w./-]+\.(?:ts|mjs))/g)].map(match => 'packages/server/src/' + match[1])));
  // It needs every package, and only runs for the extension modules that add-ons replace.
  workers.delete('packages/server/src/host.ts');
  for (const path of ['package.json', 'LICENSE', 'config.example.toml', 'agents', 'addons', 'docs/add-ons.md', 'packages/server/package.json', server, 'packages/web/build', ...workers]) {
    cpSync(join(root, path), join(stage, path), { recursive: true, filter: path => basename(path) !== '.vite' });
  }
  writeFileSync(join(stage, 'THIRD-PARTY-LICENSES.md'), licenses());
  copyPackages(join(stage, 'node_modules'));
  // The same files give the same archive, whoever packs them.
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u=rwX,go=rX',
    '-I', 'gzip -9n', '-cf', file, '-C', temp.path, name]);
  checkSizes(file);
  return file;
}

export const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function installer(archive: string, url = 'https://github.com/starbayhq/pilot/releases/download/v' + version) {
  const values: Record<string, string> = { version, archive: url + '/' + basename(archive), sha256: sha256(archive) };
  return read('scripts/install.sh').replace(/@(version|archive|sha256)@/g, (_, key: string) => values[key]!);
}

if (import.meta.main) {
  const out = resolve(process.argv[2] ?? join(root, 'dist'));
  const archive = pack(out), script = join(out, 'install.sh');
  writeFileSync(script, installer(archive));
  console.info(archive + '\n' + script);
}
