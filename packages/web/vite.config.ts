import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type Plugin } from 'vite';

function precompress(): Plugin {
  let outDir: string;
  let publicDir: string;
  let publicPaths: string[];
  let brotliQuality: number;
  const compressible = /\.(?:js|css|html)$/;
  const brotli = promisify(brotliCompress), gzipAsset = promisify(gzip);
  const compressors = [
    ['.br', (source: Buffer) => brotli(source, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } })],
    ['.gz', (source: Buffer) => gzipAsset(source, { level: 9 })]
  ] as const;
  const bundlePaths = (bundle: object, dir = outDir) =>
    Object.keys(bundle).filter(name => compressible.test(name)).map(name => join(dir, name));
  const files = (dir: string) => existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory() && compressible.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
    : [];
  function removeSidecars(path: string) {
    for (const [suffix] of compressors) rmSync(path + suffix, { force: true });
  }
  return {
    name: 'pilot-precompress',
    apply: 'build',
    configResolved(config) {
      brotliQuality = config.build.watch || config.mode === 'test' ? 4 : 11;
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.build.copyPublicDir ? config.publicDir : '';
    },
    buildStart() {
      // Vite copies public files before rendering the bundle, including in watch mode.
      publicPaths = files(publicDir).map(path => join(outDir, path.slice(publicDir.length)));
      for (const path of publicPaths) removeSidecars(path);
    },
    generateBundle: {
      order: 'post',
      handler(options, bundle, isWrite) {
        if (!isWrite) return;
        for (const path of bundlePaths(bundle, options.dir)) removeSidecars(path);
      }
    },
    async writeBundle(options, bundle) {
      const write = async (path: string) => {
        try {
          const source = readFileSync(path);
          if (source.length < 1024) return;
          for (const [suffix, compress] of compressors) {
            const temp = path + suffix + '.tmp';
            try {
              writeFileSync(temp, await compress(source));
              renameSync(temp, path + suffix);
            } finally {
              rmSync(temp, { force: true });
            }
          }
        } catch (error) {
          removeSidecars(path);
          this.warn(`Could not precompress ${path}: ${error}`);
        }
      };
      // Only hold four files at a time, even with many chunks.
      const paths = new Set([...publicPaths, ...bundlePaths(bundle, options.dir)]).values();
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (const path of paths) await write(path);
      }));
    }
  };
}

function workspaceAssets(): Plugin {
  const appearance = new URL('./src/appearance-init.js', import.meta.url);
  let base: string;
  return {
    name: 'pilot-workspace-assets',
    apply: 'build',
    configResolved(config) {
      base = config.base;
      if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Build with an absolute URL path such as --base=/ai/.');
    },
    buildStart() {
      this.addWatchFile(fileURLToPath(appearance));
      this.emitFile({ type: 'asset', fileName: 'pilot-base-path.txt', source: base + '\n' });
      this.emitFile({ type: 'asset', name: 'appearance-init.js', source: readFileSync(appearance) });
    },
    // It sets the colors before the first paint.
    transformIndexHtml(_, { bundle }) {
      const script = Object.values(bundle!).find(asset => asset.type === 'asset' && asset.names.includes('appearance-init.js'))!;
      return [{ tag: 'script', injectTo: 'head', attrs: { src: base + script.fileName } }];
    }
  };
}

export default defineConfig({
  plugins: [workspaceAssets(), precompress(), svelte()],
  build: { outDir: 'build', license: true }
});
