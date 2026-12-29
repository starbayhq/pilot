import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { expect, it } from 'vitest';
import { runtimeFixture, settled } from './runtime-fixture.ts';

const { open } = runtimeFixture({ routinesEnabled: false });

it('answers a side question from the running work, without tools and without a trace in the chat', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const build = defineTool({ name: 'build', description: 'Build.', replay: 'safe', parameters: obj({ file: str() }), async execute() {
    started.resolve();
    await release.promise;
    return { output: [{ type: 'text', text: 'Built.' }] };
  } });
  let aside: Message[] = [];
  const runtime = await open({
    extensions: [defineExtension({ name: 'test.build', tools: [build] })],
    mockResponse: ({ messages }) => {
      const last = messages.at(-1)!;
      if (last.role === 'user' && contentText(last.content).startsWith('<chat>')) {
        aside = [...messages];
        return contentText(last.content).endsWith('Cut.') ? fauxAssistantMessage('It bui', { stopReason: 'length' }) : contentText(last.content).endsWith('Fail.') ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 private detail' })
          : fauxAssistantMessage('It builds map.ts.');
      }
      if (last.role === 'user' && contentText(last.content).endsWith('Explain it.')) return fauxAssistantMessage('Use backoff(42). '.repeat(100));
      return last.role === 'toolResult' ? fauxAssistantMessage('All done.') : fauxAssistantMessage(fauxToolCall('build', { file: 'map.ts' }), { stopReason: 'toolUse' });
    }
  });
  const { signal } = new AbortController();
  const { id } = await runtime.create();
  await runtime.submit(id, 'Build the map.', 'one');
  await started.promise;
  const before = await runtime.get(id);

  expect(await runtime.askAside(id, 'Which file?', signal)).toEqual({ answer: 'It builds map.ts.' });
  expect(getCurrentTools(aside)).toEqual([]);
  expect(contentText(aside.at(-1)!.content)).not.toContain('failed');
  expect(contentText(aside.at(-1)!.content)).toMatch(/Build the map\.[^]*build\(\{"file":"map\.ts"\}\)[^]*Which file\?$/);
  await expect(runtime.askAside(id, 'Fail.', signal)).rejects.toMatchObject({ status: 503, message: 'The provider received too many requests.' });
  await expect(runtime.askAside(id, 'Cut.', signal)).rejects.toThrow('did not finish');
  await expect(runtime.askAside(id, 'Which file?', signal, 'openai/other')).rejects.toMatchObject({ status: 409 });
  expect(await runtime.get(id)).toEqual(before);

  release.resolve();
  for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) if (state.status === 'idle') break;
  expect((await runtime.get(id)).messages.filter(message => message.text).map(message => message.text)).toEqual(['Build the map.', 'Built.', 'All done.']);

  // A stopped reply is outside the model context until the next message.
  await runtime.submit(id, 'Explain it.', 'two');
  for await (const state of runtime.watch(id, AbortSignal.timeout(5000))) {
    if (state.partial.includes('backoff(42)')) break;
  }
  await runtime.askAside(id, 'Why 42?', signal);
  expect(contentText(aside.at(-1)!.content)).toMatch(/\[Reply in progress\]\nUse backoff\(42\)[^]*Why 42\?$/);
  await runtime.stop(id);
  await settled(runtime, id);
  await runtime.askAside(id, 'Why 42?', signal);
  expect(contentText(aside.at(-1)!.content)).toMatch(/\[Interrupted reply\]\nUse backoff\(42\)[^]*Why 42\?$/);
});
