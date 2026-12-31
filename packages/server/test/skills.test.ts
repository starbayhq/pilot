import { mkdir, mkdtempDisposable, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { createRuntime } from '@starbayhq/pilot-core';
import { expect, it } from 'vitest';
import { settled } from '../../../tests/faux.ts';
import { openSkills } from '../src/skills.ts';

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
