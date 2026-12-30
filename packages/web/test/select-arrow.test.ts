import { globSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const source = new URL('../src/', import.meta.url);

it('puts every dropdown in the wrapper that draws its arrow', () => {
  const selects = globSync('**/*.svelte', { cwd: source }).flatMap(file => {
    const text = readFileSync(new URL(file, source), 'utf8');
    return [...text.matchAll(/<select\b/g)].map(({ index }) => ({ file, before: text.slice(0, index).trimEnd() }));
  });
  expect(selects.length).toBeGreaterThan(5);
  expect(selects.filter(({ before }) => !/<span class=(?:"select-wrap"|\{\['select-wrap'[^>]*\})>$/.test(before)).map(({ file }) => file)).toEqual([]);
});
