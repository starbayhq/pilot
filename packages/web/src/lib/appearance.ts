import { readable } from 'svelte/store';
import type { ShownTheme } from './themes';

type Scheme = 'light' | 'dark';

interface Palette { id: string; name: string }

/** Pilot's own, then those of add-ons. */
const palettesFor = (scheme: Scheme, added: readonly ShownTheme[]): Palette[] => [
  { id: '', name: scheme === 'dark' ? 'Starship Dawn' : 'Starship Day' },
  ...added.filter(theme => theme.scheme === scheme).map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
];

interface Appearance {
  mode: 'system' | 'light' | 'dark';
  lightTheme: string;
  darkTheme: string;
  corners: 'sharp' | 'rounded';
}

export type AppearanceState = Appearance & { scheme: Scheme; palettes: Record<Scheme, Palette[]> };

export function currentPalette({ scheme, lightTheme, darkTheme, palettes }: AppearanceState) {
  const id = scheme === 'dark' ? darkTheme : lightTheme;
  return palettes[scheme].find(palette => palette.id === id);
}

let added: readonly ShownTheme[] = [];
try { added = JSON.parse(localStorage.getItem('pilot.themes') ?? '[]'); } catch { /* They come after sign-in. */ }

function readAppearance(): AppearanceState {
  // The blocking head script validates storage and sets these attributes before any module runs.
  const { mode, lightTheme, darkTheme, corners, scheme } = document.documentElement.dataset;
  return { mode, lightTheme, darkTheme, corners, scheme, palettes: { light: palettesFor('light', added), dark: palettesFor('dark', added) } } as AppearanceState;
}

export function applyAppearance(settings: Partial<Appearance>) {
  window.dispatchEvent(new CustomEvent('pilot:set-appearance', { detail: settings }));
}

export const appearance = readable(readAppearance(), set => {
  function update(event?: Event) {
    if (event instanceof CustomEvent) added = event.detail;
    set(readAppearance());
  }
  update();
  window.addEventListener('pilot:appearance', update);
  return () => window.removeEventListener('pilot:appearance', update);
});
