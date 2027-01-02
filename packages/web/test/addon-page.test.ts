import { afterAll, describe, expect, it, vi } from 'vitest';
import type * as AddonPage from '../src/lib/addon-page';
import type { UiContext } from '../src/lib/ui-extensions';
import { loadSvelteModule } from './svelte-module';

const context = { draft: 'Hello', canEditDraft: true } as UiContext;
// Not in a hook: starting Vite can take longer than a hook may on a busy machine.
const page = await loadSvelteModule<typeof AddonPage>('/src/lib/addon-page.ts');
afterAll(() => { vi.unstubAllGlobals(); });

describe('the page part of an add-on', () => {
  it('sends its requests to its own server part', async () => {
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => new Response());
    vi.stubGlobal('fetch', fetch);
    const { commands } = page.pageExtension('addon.sample', { commands: [{ command: '/count', label: 'Count',
      run: (context: AddonPage.AddonContext) => context.request('/count', { method: 'POST' }).then(() => {}) }] });
    await commands![0]!.run(context);
    expect(fetch.mock.calls[0]).toEqual([expect.stringMatching(/\/api\/v1\/extensions\/addon\.sample\/count$/), { method: 'POST' }]);
  });

  it('keeps a panel’s view while its context changes', () => {
    const first = vi.fn(), second = vi.fn();
    const { panel } = page.pageExtension('addon.sample', {
      panel: ({ draft }: UiContext) => draft ? { title: 'Sample', view: draft === 'Other' ? second : first } : undefined
    });
    const shown = panel!(context);
    expect(shown).toEqual({ title: 'Sample', component: expect.any(Function) });
    expect(panel!({ ...context, draft: 'Hello you' })).toEqual(shown);
    expect(panel!({ ...context, draft: 'Other' })).not.toEqual(shown);
    expect(panel!({ ...context, draft: '' })).toBeUndefined();
  });

  it('explains what is wrong with web.js', () => {
    expect(() => page.pageExtension('addon.sample', undefined)).toThrow('web.js has no default export.');
    expect(() => page.pageExtension('addon.sample', { composerActions: {} })).toThrow('Expected a function for composerActions.');
    const { panel } = page.pageExtension('addon.sample', { panel: () => ({ title: 'Sample' }) });
    expect(() => panel!(context)).toThrow('Expected a function for the panel’s view.');
  });
});
