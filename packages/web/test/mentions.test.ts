import { expect, it } from 'vitest';
import { mention, mentionAt, rankFiles } from '../src/lib/mentions';

it('finds the file name that is being typed', () => {
  const at = (text: string) => mentionAt(text.replace('|', ''), text.indexOf('|'));
  expect(at('See @src/a|pp.ts')).toEqual({ start: 4, query: 'src/a' });
  expect(at('(@|')).toEqual({ start: 1, query: '' });
  expect(at('@"my fi|')).toEqual({ start: 0, query: 'my fi' });
  for (const text of ['me@home|', '@done |', '@"my file" |', 'plain|']) expect(at(text)).toBeUndefined();
  expect([mention('a/b.ts'), mention('a b.ts')]).toEqual(['@a/b.ts ', '@"a b.ts" ']);
});

it('puts the closest file first, and scattered letters last', () => {
  const files = ['docs/app.md', 'src/deep/app.ts', 'src/app.ts', 'src/wrapper.ts', 'app/main.ts', 'a/p/p.txt'];
  expect(rankFiles(files, 'APP')).toEqual(['src/app.ts', 'docs/app.md', 'src/deep/app.ts', 'src/wrapper.ts', 'app/main.ts']);
  expect(rankFiles(files, 'wrpr')).toEqual(['src/wrapper.ts']);
  expect(rankFiles(files, './src/app')).toEqual(['src/app.ts']);
  expect(rankFiles(files, '', 2)).toHaveLength(2);
});
