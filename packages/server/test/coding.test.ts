import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { settled } from '../../../tests/faux.ts';
import { loadAgent } from '@starbayhq/pilot-core/agent';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProjectReadExtension } from '../src/coding.ts';
import { projectSearch, searchWorker } from '../src/coding-search.ts';
import { png } from './image-fixtures.ts';

// Each call starts a process, which takes much longer next to other work.
vi.setConfig({ testTimeout: 60_000 });

let root: string;
let project: string;
let data: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pilot-coding-'));
  project = join(root, 'project');
  data = join(project, 'private-store');
  await mkdir(data, { recursive: true, mode: 0o700 });
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function run(calls: ReturnType<typeof fauxToolCall>[]) {
  const extensions = [await createProjectReadExtension(project, data)];
  const agent = await loadAgent(fileURLToPath(new URL('../../../agents/chat.md', import.meta.url)));
  let offered: string[] = [];
  const runtime = await createRuntime({
    agent, extensions, dataDir: data, delegationEnabled: false,
    mockResponse: ctx => {
      const index = ctx.messages.filter(msg => msg.role === 'toolResult').length;
      if (index === 0) offered = getCurrentTools(ctx.messages).map(tool => tool.name);
      const call = calls[index];
      return call ? fauxAssistantMessage(call, { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
    }
  });
  try {
    const { id } = await runtime.create();
    await runtime.submit(id, 'Use the project tools.', 'coding-test');
    const view = await settled(runtime, id, 30_000);
    expect(view.status).toBe('idle');
    return { offered, results: view.messages.filter(msg => msg.role === 'tool') };
  } finally { await runtime.close(); }
}

it('requires a dedicated project outside hidden directories and the home root', async () => {
  const hidden = join(root, '.private');
  await mkdir(hidden);
  for (const directory of [hidden, homedir(), data]) {
    await expect(createProjectReadExtension(directory, data)).rejects.toThrow('extensions.coding_root');
  }
});

it('lets Pilot inspect project files and rejects writes and shell calls', async () => {
  await writeFile(join(project, 'feature.txt'), 'original\n');
  // A provider refuses every later request of a chat that has a damaged picture.
  await writeFile(join(project, 'damaged.png'), png(20, 20).subarray(0, 60));
  const { offered, results } = await run([
    fauxToolCall('read', { path: 'feature.txt' }),
    fauxToolCall('read', { path: 'damaged.png' }),
    fauxToolCall('read', { path: 'feature.txt', start_line: 2, end_line: 3 }),
    fauxToolCall('write', { path: 'feature.txt', content: 'changed\n' }),
    fauxToolCall('edit', { path: 'feature.txt', edits: [{ oldText: 'original', newText: 'changed' }] }),
    fauxToolCall('bash', { command: 'echo changed > feature.txt' }),
    fauxToolCall('powershell', { command: 'Set-Content feature.txt changed' })
  ]);
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines'].sort());
  expect(results.map(result => result.failed)).toEqual([false, true, true, true, true, true, true]);
  expect(results[0].text.trim()).toBe('original');
  expect(await readFile(join(project, 'feature.txt'), 'utf8')).toBe('original\n');
});

it('reads literal names even when Pi would normalize them to a different file', async () => {
  await writeFile(join(project, 'test file'), 'other');
  await mkdir(join(project, '~'));
  const names = ['@test file', 'test\u00a0file', '~/test file'];
  for (const name of names) await writeFile(join(project, name), name);
  const { results } = await run(names.map(path => fauxToolCall('read', { path })));
  expect(results.map(result => result.text)).toEqual(names);
});

it('keeps host project access read-only and denies paths into private storage', async () => {
  await writeFile(join(data, 'sentinel.txt'), 'private');
  await writeFile(join(project, '.gitignore'), 'node_modules\n');
  await writeFile(join(project, '.env'), 'private');
  const { offered, results } = await run([
    fauxToolCall('ls', {}),
    fauxToolCall('read', { path: '.gitignore' }),
    fauxToolCall('read', { path: 'private-store/sentinel.txt' }),
    fauxToolCall('read', { path: '.env' }),
    fauxToolCall('write', { path: 'new.txt', content: 'unauthorized' })
  ]);
  expect(offered.sort()).toEqual(['read', 'ls', 'find', 'grep', 'create_routine', 'list_routines'].sort());
  expect(results.map(result => result.failed)).toEqual([false, false, true, true, true]);
  expect(results[0].text.trim()).toBe('.gitignore');
  expect(results[2].text).not.toContain('private\n');
  await expect(readFile(join(project, 'new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.skipIf(process.platform === 'win32')('keeps reads and searches inside the project and away from symlinks', async () => {
  const target = join(root, 'outside.txt');
  await writeFile(target, 'outside');
  await symlink(root, join(project, 'link'));
  await mkdir(join(project, 'packages'));
  await symlink(root, join(project, 'packages', 'linked'));
  const { results } = await run([
    fauxToolCall('read', { path: 'link/outside.txt' }),
    fauxToolCall('read', { path: '../outside.txt' }),
    fauxToolCall('grep', { pattern: 'outside', path: 'link' }),
    fauxToolCall('grep', { pattern: 'outside' }),
    fauxToolCall('ls', { path: 'packages' })
  ]);
  expect(results.pop()!.text).toContain('Symbolic links or special files omitted');
  expect(results.map(result => result.failed)).toEqual([true, true, true, false]);
  expect(results.pop()!.text).toContain('No matches.');
  expect(results.every(result => result.text.includes('Use a path inside the coding project'))).toBe(true);
});

it('searches by glob and regex while honoring ignores and excluding storage', async () => {
  const long = 'test value 45 ' + 'x'.repeat(180_000);
  await writeFile(join(project, 'visible.txt'), '\uFEFFtest value 42\r\n' + long + '\ntest value 46\n');
  await writeFile(join(project, '.ignore'), 'ignored.txt\n/build/\n*.log.txt\n');
  await mkdir(join(project, 'build'));
  for (const name of ['ignored.txt', 'build/out.txt', 'old.log.txt', '.env.txt']) await writeFile(join(project, name), 'test value 43\n');
  await writeFile(join(data, 'sentinel.txt'), 'test value 44\n');
  await mkdir(join(project, 'docs', 'nested'), { recursive: true });
  await writeFile(join(project, 'docs', '.gitignore'), '!kept[[:digit:]].log.txt\n');
  await writeFile(join(project, 'docs', 'kept1.log.txt'), 'Test Value 51\n');
  await writeFile(join(project, 'docs', 'readme.md'), 'test value 47\ntest value 48\n');
  await writeFile(join(project, 'docs', 'nested', 'readme.md'), 'test value 49\ntest value 50\n');
  await writeFile(join(project, 'docs', 'notes🚀.ts'), 'launch\n');
  await link(join(data, 'sentinel.txt'), join(project, 'linked.txt'));
  const { results } = await run([
    fauxToolCall('find', { pattern: '*.txt' }),
    fauxToolCall('grep', { pattern: '^test value [0-9]+', glob: '*.txt' }),
    fauxToolCall('find', { path: 'docs', pattern: '{**/*.md,{nested,other}/**/*.txt}' }),
    fauxToolCall('grep', { path: 'docs', pattern: 'value', glob: './*.md' }),
    fauxToolCall('grep', { path: 'docs', pattern: '^test', glob: '*.{txt,csv}', ignore_case: true }),
    fauxToolCall('find', { path: 'docs', pattern: 'notes?.ts' })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false, false, false, false, false]);
  expect(results[5].text.trim()).toBe('docs/notes🚀.ts');
  expect(results[4].text.trim()).toBe('docs/kept1.log.txt:1:Test Value 51');
  expect(results[2].text.trim()).toBe('docs/nested/readme.md\ndocs/readme.md');
  expect(results[3].text.trim().split('\n')).toEqual(['docs/readme.md:1:test value 47', 'docs/readme.md:2:test value 48']);
  expect(results[0].text.trim()).toBe('docs/kept1.log.txt\nvisible.txt');
  expect(results[1].text.trim().split('\n')).toEqual([
    'visible.txt:1:test value 42', 'visible.txt:2:' + long.slice(0, 300) + '…', 'visible.txt:3:test value 46'
  ]);
});

it('handles many stars in an ignore rule, and too many rules, without stalling', async () => {
  const name = 'a'.repeat(60);
  await writeFile(join(project, '.gitignore'), 'a*'.repeat(12) + 'b\n');
  for (const file of [name, name + 'b']) await writeFile(join(project, file), '');
  const find = () => JSON.parse(execFileSync(process.execPath, [fileURLToPath(searchWorker), '{"mode":"find","glob":"*"}'],
    { cwd: project, encoding: 'utf8', timeout: 30_000 })).text;
  expect(find()).toBe(name);
  await writeFile(join(project, '.gitignore'), 'b\n'.repeat(1_000_000));
  expect(find()).toContain('1 entry could not be read.');
});

it('shows the match in a clipped UTF-8 line and marks only confirmed overflows', async () => {
  const rows = Array.from({ length: 51 }, (_, index) => 'target ' + (index + 1));
  const wide = '👋'.repeat(150) + '字target' + '界'.repeat(300);
  await writeFile(join(project, 'wide.ts'), 'first\n' + wide + '\n');
  await writeFile(join(project, 'fifty.ts'), rows.slice(0, 50).join('\n'));
  await writeFile(join(project, 'more.ts'), rows.join('\n'));
  const { results } = await run([
    ...['wide.ts', 'fifty.ts', 'more.ts'].map(path => fauxToolCall('grep', { pattern: 'target', path })),
    fauxToolCall('grep', { pattern: 'target', files_with_matches: true })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false, false, false]);
  expect(results[0].text.trim()).toMatch(/^wide\.ts:2:…👋+字target界+…$/u);
  expect(results[1].text.trim().split('\n')).toHaveLength(50);
  expect(results[2].text).toContain('more.ts:50:target 50\nmore.ts: [More than 50 matching lines');
  expect(results[2].text).not.toContain('target 51');
  expect(results[3].text).toBe('fifty.ts\nmore.ts\nwide.ts');
});

it('merges overlapping grep context and counts it toward the file limit', async () => {
  const path = 'rows.txt';
  await writeFile(join(project, path), Array.from({ length: 60 }, (_, i) => i + 1).join('\r\n'));
  const { results } = await run(['^(3|5|6)$', '[13579]$'].map(pattern => fauxToolCall('grep', { path, pattern, context_lines: 1 })));
  expect(results[0].text).toBe('rows.txt-2-2\nrows.txt:3:3\nrows.txt-4-4\nrows.txt:5:5\nrows.txt:6:6\nrows.txt-7-7');
  expect(results[1].text).toContain('rows.txt-50-50\nrows.txt: [More than 50');
});

it('distinguishes a filtered directory search from an explicit file and a binary match', async () => {
  await writeFile(join(project, '.ignore'), 'ignored.ts\n');
  await writeFile(join(project, 'ignored.ts'), 'target ignored\n');
  await writeFile(join(project, 'blob.bin'), 'target binary\n' + 'x'.repeat(100_000) + '\0tail');
  await writeFile(join(project, 'encoded.ts'), Buffer.from('target encoded\xff', 'latin1'));
  const { results } = await run([
    fauxToolCall('grep', { pattern: 'target ignored' }),
    fauxToolCall('grep', { pattern: 'target ignored', path: 'ignored.ts' }),
    fauxToolCall('grep', { pattern: 'nowhere', path: 'blob.bin' }),
    fauxToolCall('grep', { pattern: 'target', path: 'encoded.ts' })
  ]);
  expect(results.map(result => result.failed)).toEqual([false, false, false, false]);
  expect(results[0].text).toContain('No matches.');
  expect(results[1].text.trim()).toBe('ignored.ts:1:target ignored');
  expect(results[2].text.trim()).toBe('blob.bin: [Binary content omitted.]');
  expect(results[3].text.trim()).toBe('encoded.ts:1:target encoded\uFFFD');
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says when it could not read something and keeps a file name on one line', async () => {
  await writeFile(join(project, 'a\nb.ts:1:fake'), 'target\n');
  await writeFile(join(project, 'locked.ts'), 'target\n');
  await chmod(join(project, 'locked.ts'), 0);
  const { results } = await run([
    fauxToolCall('grep', { pattern: 'target' }),
    fauxToolCall('grep', { pattern: 'target', path: 'locked.ts' })
  ]);
  expect(results[0].text.trim()).toBe('a\\u000ab.ts:1:fake:1:target\n1 entry could not be read.');
  expect(results[1]).toMatchObject({ failed: true, text: expect.stringContaining('This file could not be read.') });
});

it('runs the searches that a script starts together one at a time', async () => {
  let running = 0, most = 0;
  const [ls] = projectSearch(async ({ path }) => {
    most = Math.max(most, ++running);
    await new Promise(resolve => setTimeout(resolve, 5));
    running--;
    return { stdout: JSON.stringify({ text: path }), stderr: '' };
  });
  const results = await Promise.all(['a', 'b', 'c'].map(path => ls.execute({ path }, {} as never, {} as never)));
  expect(results.map(result => result && 'output' in result && result.output)).toEqual(['a', 'b', 'c'].map(text => [{ type: 'text', text }]));
  expect(most).toBe(1);
});

it('keeps the overall search limit visible to the model', async () => {
  await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(project, index + '.ts'), 'value ' + index)));
  await writeFile(join(project, 'extra.js'), 'value 201');
  const { results } = await run([
    fauxToolCall('find', { pattern: '*.ts' }),
    fauxToolCall('find', { pattern: '*' }),
    fauxToolCall('grep', { pattern: 'value' }),
    fauxToolCall('ls', {})
  ]);
  expect(results[0].text.trimEnd().split('\n').filter(file => file.endsWith('.ts'))).toHaveLength(200);
  for (const result of results.slice(1)) {
    const lines = result.text.trimEnd().split('\n');
    expect(lines).toHaveLength(200);
    expect(lines.at(-1)).toContain('Results truncated after 199 lines.');
  }
  // A listing has no pattern to narrow.
  expect(results[3].text).toContain('Use find with a pattern.');
});
