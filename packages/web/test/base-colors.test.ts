import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = (path: string) => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8');
const hexColors = (css: string) => Object.fromEntries(
  [...css.matchAll(/(--[\w-]+):\s*(#[\da-f]+)/gi)].map(([, token, color]) => [token, color])
);

it.each([['light', 'day'], ['dark', 'dawn']])('uses the Starship palette as the %s base colors', (scheme, name) => {
  const rules = read('lib/appearance.css').split('}')
    .filter(rule => rule.includes('[data-scheme="dark"]') === (scheme === 'dark'));
  const base = hexColors(rules.join('}'));
  expect(Object.keys(base)).toEqual(expect.arrayContaining(['--palette-bg', '--palette-fg', '--palette-accent']));
  expect(hexColors(read(`extensions/eclipse/themes/${scheme}/eclipse-starship-${name}.css`))).toMatchObject(base);
});
