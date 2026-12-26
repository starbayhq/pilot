import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createServer } from 'vite';

/** Load a module that uses runes, compiled without effects. */
export async function loadSvelteModule<T>(path: string) {
  const server = await createServer({ root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, plugins: [svelte()],
    logLevel: 'error', appType: 'custom', server: { middlewareMode: true, ws: false, watch: null } });
  try { return await server.ssrLoadModule(path) as T; }
  finally { await server.close(); }
}
