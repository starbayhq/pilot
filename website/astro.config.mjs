// @ts-check
import { readFile } from 'node:fs/promises';
import { defineConfig, fontProviders } from 'astro/config';
import mdx from '@astrojs/mdx';
import svelte from '@astrojs/svelte';
import expressiveCode from 'astro-expressive-code';
import agentDocs from './scripts/agent-docs.ts';

/**
 * The four Starbay typefaces, from our own server. Astro preloads them, fingerprints them
 * and makes a fallback with the same metrics, so text doesn't jump when a font arrives.
 * @param {string} name @param {string} folder @param {string} weight @param {string[]} fallbacks
 */
const font = (name, folder, weight, fallbacks, italic = true) => {
  /** @typedef {{ src: [string], weight: string, style: 'normal' | 'italic' }} Variant */
  /** @type {[Variant, ...Variant[]]} */
  const variants = [{ src: [`./src/assets/fonts/${folder}/variable.woff2`], weight, style: 'normal' }];
  if (italic) variants.push({ src: [`./src/assets/fonts/${folder}/italic.woff2`], weight, style: 'italic' });
  return { provider: fontProviders.local(), name, cssVariable: `--font-${folder}`, fallbacks, options: { variants } };
};

export default defineConfig({
  site: 'https://pilot.starbayhq.com',
  trailingSlash: 'always',
  devToolbar: { enabled: false },
  // In development serve the search index from the last successful build.
  vite: {
    plugins: [{
      name: 'handbook-search',
      configureServer(server) {
        server.middlewares.use('/handbook/pagefind', async (request, response, next) => {
          const file = request.url?.split('?')[0];
          if (!file || !/^\/(?:index\/|fragment\/)?[\w.-]+\.\w+$/.test(file)) return next();
          const bytes = await readFile(`dist/handbook/pagefind${file}`).catch(() => null);
          if (!bytes) return next();
          response.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
          response.end(bytes);
        });
      }
    }]
  },
  // Expressive Code comes before MDX, so that it sees the code blocks first.
  integrations: [svelte(), expressiveCode(), mdx(), agentDocs()],
  fonts: [
    font('Fraunces', 'fraunces', '100 900', ['Georgia', 'serif']),
    font('Literata', 'literata', '200 900', ['Georgia', 'serif']),
    font('Instrument Sans', 'instrument-sans', '400 700', ['system-ui', 'sans-serif']),
    font('JetBrains Mono', 'jetbrains-mono', '100 800', ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'], false)
  ]
});
