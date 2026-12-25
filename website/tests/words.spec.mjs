import { expect, test } from '@playwright/test';
import { maskMdxData, wordCount } from '../src/lib/words.ts';

test('reading time skips quoted and computed props without moving the prose', () => {
  const source = `<Figure wide caption="x > y" title='a "quote"'>
<Compare rows={items.filter(item => item.value > 0)} />
Only these words count.
</Figure>`;
  const masked = maskMdxData(source);
  expect(masked.split('\n').map(line => line.length)).toEqual(source.split('\n').map(line => line.length));
  expect(masked).toMatch(/<Figure\s+>\n<Compare\s+\/>\nOnly these words count\./);
  expect(wordCount(source)).toBe(4);
});
