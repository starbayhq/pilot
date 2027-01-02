import { expect, it } from 'vitest';
import { readArguments, replacement, requestedAddon, requestedEdit } from '../src/lib/approval-text';

it('shows every argument, the command first, and reveals characters that JSON or a page would hide', () => {
  const edits = [{ oldText: 'first\nsecond' }];
  expect(readArguments(JSON.stringify({ content: 'a\nb', edits, 'x: 1\ncommand': '30', timeout: 30, command: 'echo a\recho\u202e b' }))).toEqual([
    { name: 'command', block: true, code: true, text: 'echo a\\u000decho\\u202e b', hidden: true },
    { name: 'content', block: true, text: 'a\nb' },
    { name: 'edits', block: false, text: JSON.stringify(edits, null, 2) },
    { name: '"x: 1\\ncommand"', block: false, text: '"30"' },
    { name: 'timeout', block: false, text: '30' }
  ]);
  for (const text of ['plain text', 'null', '{}']) expect(readArguments(text)).toEqual([]);
});

it('shows each file of an add-on in full, and describes only a complete request', () => {
  const files = [{ path: 'web.js', text: 'a\nb' }, { path: 'x y\u202e', text: '' }];
  const request = { id: 'a', name: 'A\u202e', description: 'Does a.', files };
  expect(readArguments(JSON.stringify({ files }))).toEqual([
    { name: 'web.js', block: true, code: true, text: 'a\nb' }, { name: '"x y\\u202e"', block: true, code: true, text: '' }
  ]);
  // A field that the card would not show as a file stays visible as JSON.
  for (const other of [[], [{ ...files[0], mode: 1 }], [{ path: 'a' }], 'web.js']) {
    expect(readArguments(JSON.stringify({ files: other }))).toMatchObject([{ name: 'files', block: false }]);
    expect(requestedAddon(JSON.stringify({ ...request, files: other }))).toBeUndefined();
  }
  expect(requestedAddon(JSON.stringify(request))).toEqual({ name: 'A\\u202e', description: 'Does a.', change: false, code: true, skills: false });
  const skills = { ...request, files: [{ path: 'skills/a/SKILL.md', text: 'Do a.' }] };
  expect(requestedAddon(JSON.stringify(skills))).toMatchObject({ change: false, code: false });
  // The files that stay can hold code.
  expect(requestedAddon(JSON.stringify({ ...skills, base: '0' }))).toMatchObject({ change: true, code: true });
  expect(requestedAddon('plain text')).toBeUndefined();
});

it('only previews complete, bounded edit requests', () => {
  const pair = { oldText: 'a', newText: '' };
  const request = { path: 'a\u202eb', edits: [pair] };
  expect(requestedEdit(JSON.stringify(request))).toEqual({ path: '"a\\u202eb"', edits: [pair] });
  for (const input of [null, {}, { ...request, edits: [] }, { ...request, edits: [pair, null] },
    { ...request, edits: [pair, { oldText: 'x', newText: false }] }, { ...request, ...pair },
    { ...request, edits: Array(21).fill(pair) }, { ...request, path: 'a'.repeat(65536) }]) {
    expect(requestedEdit(JSON.stringify(input))).toBeUndefined();
  }
  expect(requestedEdit('plain text')).toBeUndefined();
});

it('preserves boundaries, controls and whitespace changes without splitting emoji', () => {
  expect(replacement('A😀B', 'A😁B')).toMatchObject({ prefix: 'A', find: '😀', insert: '😁', suffix: 'B' });
  expect(replacement('🇺🇸', '🇨🇺🇸')).toMatchObject({ find: '🇺🇸', insert: '🇨🇺🇸' });
  expect(replacement('a\u0300', 'a\u0301')).toMatchObject({ find: 'a\u0300', insert: 'a\u0301' });
  expect(replacement('\t', 'x')).toMatchObject({ escaped: true, find: '\\t', insert: 'x' });
  expect(replacement('abc', 'abcabc')).toMatchObject({ prefix: 'abc', find: '', insert: 'abc', suffix: '' });
  expect(replacement('a', 'a\n')).toMatchObject({ escaped: true, insert: '\\n' });
  expect(replacement('a', '\uD83D')).toMatchObject({ escaped: true, insert: '\\ud83d' });
  expect(replacement('\u202e', '\\u202e')).toMatchObject({ escaped: true, find: '', insert: '\\' });
});
