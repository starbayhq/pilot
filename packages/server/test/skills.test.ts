import { mkdir, mkdtempDisposable, readdir, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { afterEach, expect, it, vi } from 'vitest';
import { settled } from '../../../tests/faux.ts';
import { openSkills } from '../src/skills.ts';

afterEach(() => { vi.unstubAllEnvs(); });

it('offers saved skills to chats and reads only from their folders', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-skills-'));
  const review = join(root.path, 'skills', 'weekly-review');
  await mkdir(join(review, 'references'), { recursive: true });
  await writeFile(join(review, 'SKILL.md'), '---\nname: weekly-review\ndescription: >-\n  Look back at\n\n  the week.\nlicense: MIT\n---\n# Steps\nRead references/questions.md.\n');
  await writeFile(join(review, 'references', 'questions.md'), 'What went well?');
  await writeFile(join(root.path, 'access-token'), 'secret');
  await symlink(join(root.path, 'access-token'), join(review, 'token.md'));
  await writeFile(join(review, '.env'), 'secret');
  await mkdir(join(root.path, 'skills', 'copied'));
  await symlink(join(root.path, 'access-token'), join(root.path, 'skills', 'copied', 'SKILL.md'));
  const skills = await openSkills(root.path);
  const send = async (method: string, body?: object) => {
    const response = await skills.fetch(new Request('https://pilot.example/', { method, body: body && JSON.stringify(body) }), '/');
    return { status: response.status, data: await response.json() };
  };

  const seen: { skills?: string; tool: boolean; last?: string }[] = [];
  const script: Parameters<typeof fauxToolCall>[] = [];
  const runtime = await createRuntime({ dataDir: root.path, mockResponse: ({ messages }: { messages: Message[] }) => {
    const last = messages.findLast(message => message.role !== 'system');
    seen.push({ skills: getCurrentSystemPrompt(messages)?.match(/^- .+: .+$/gm)?.join('|'), tool: getCurrentTools(messages).some(tool => tool.name === 'read_skill'),
      ...(last?.role === 'toolResult' && { last: contentText(last.content) }) });
    const next = script.shift();
    return next ? fauxAssistantMessage(fauxToolCall(...next), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  } }, async () => ({ agent: { model: 'faux/faux-1', instructions: 'Help.' }, extensions: [skills.extension] }));
  try {
    const { id } = await runtime.create({});
    const ask = async () => {
      seen.length = 0;
      await runtime.submit(id, 'Go on.', String(Math.random()));
      expect((await settled(runtime, id, 10_000)).status).toBe('idle');
      return seen;
    };
    const release = { name: 'Release notes', text: 'Release notes for my apps\n\nStart with what people notice.' };
    expect(await send('PUT', release)).toMatchObject({ status: 200, data: [{ name: 'Release notes', purpose: 'Release notes for my apps' }, { purpose: 'Look back at the week.' }] });
    script.push(['read_skill', { name: 'weekly-review', file: 'references/questions.md' }], ['read_skill', { name: 'weekly-review', file: 'token.md' }],
      ['read_skill', { name: 'weekly-review', file: '../../access-token' }], ['read_skill', { name: 'weekly-review', file: '.env' }], ['read_skill', { name: 'Release notes' }]);
    expect(await ask()).toMatchObject([
      { tool: true, skills: '- Release notes: Release notes for my apps|- weekly-review: Look back at the week.' },
      { last: 'What went well?' }, ...Array(3).fill({ last: expect.stringContaining('no such file') }), { last: release.text }
    ]);

    expect((await send('PUT', release)).status).toBe(200);
    expect((await send('PUT', { ...release, text: 'New' })).status).toBe(409);
    expect((await send('PUT', { name: 'copied', text: 'New' })).status).toBe(409);
    expect((await send('DELETE', { name: 'copied', base: 'Older' })).status).toBe(409);
    expect((await send('PUT', { ...release, text: 'New', base: 'Older' })).status).toBe(409);
    expect((await send('PUT', { name: '../routes', text: 'Out' })).status).toBe(400);
    const both = await Promise.all(['New', 'Other'].map(text => send('PUT', { ...release, text, base: release.text })));
    expect(both.map(({ status }) => status)).toEqual([200, 409]);
    expect((await send('DELETE', { name: 'weekly-review', base: (await send('GET')).data[1].text })).data).toHaveLength(1);
    expect((await send('DELETE', { name: 'Release notes', base: 'New' })).data).toEqual([]);
    expect(await ask()).toEqual([{ tool: false, skills: undefined }]);
  } finally {
    await runtime.close();
  }
});

it('copies a linked skill of another agent without the links in it, and keeps the skills that Pilot has', async () => {
  await using root = await mkdtempDisposable(join(tmpdir(), 'pilot-other-skills-'));
  const home = join(root.path, 'home'), data = join(root.path, 'data'), real = join(root.path, 'dotfiles', 'deploy');
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', '');
  const write = async (dir: string, text: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), text);
  };
  const skills = await openSkills(data);
  const others = async (name?: string) => {
    const response = await skills.fetch(new Request('https://pilot.example/', name ? { method: 'POST', body: JSON.stringify({ name }) } : {}), '/others');
    return { status: response.status, data: await response.json() };
  };
  expect(await others()).toEqual({ status: 200, data: [] });

  await write(join(real, 'scripts'), 'Not a skill of its own.');
  await write(real, 'Use this to deploy.');
  await writeFile(join(real, '.env'), 'secret');
  await writeFile(join(root.path, 'secret'), 'secret');
  await symlink(join(root.path, 'secret'), join(real, 'secret.md'));
  await symlink(root.path, join(real, 'everything'));
  await mkdir(join(home, '.agents', 'skills'), { recursive: true });
  await symlink(real, join(home, '.agents', 'skills', 'deploy'));
  await write(join(home, '.claude', 'skills', 'deploy'), 'The second one of this name.');
  await write(join(home, '.claude', 'skills', 'Weekly_review'), 'Theirs.');
  await write(join(data, 'skills', 'weekly-review'), 'Mine.');
  const large = join(home, '.config', 'term-llm', 'skills', 'large');
  await write(large, 'Use this for films.');
  await writeFile(join(large, 'film.bin'), '');
  await truncate(join(large, 'film.bin'), 21 * 1024 * 1024);

  expect((await others()).data).toEqual([
    { name: 'large', purpose: 'Use this for films.', folder: '~/.config/term-llm/skills/large' },
    { name: 'deploy', purpose: 'Use this to deploy.', folder: '~/.agents/skills/deploy' }
  ]);
  expect((await others('large')).status).toBe(400);
  expect((await others('Weekly_review')).status).toBe(409);
  expect(await others('deploy')).toMatchObject({ status: 200, data: [{ name: 'deploy' }, { name: 'weekly-review', text: 'Mine.' }] });
  expect((await others('deploy')).status).toBe(409);
  expect((await readdir(join(data, 'skills'))).sort()).toEqual(['deploy', 'weekly-review']);
  expect((await readdir(join(data, 'skills', 'deploy'), { recursive: true })).sort()).toEqual(['SKILL.md', 'scripts', join('scripts', 'SKILL.md')]);
});
