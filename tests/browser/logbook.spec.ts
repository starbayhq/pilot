import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { expect, test } from '@playwright/test';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { lastMessage } from '../faux.ts';
import { openWorkspace, send, waitForApproval } from './actions.ts';

/** Keeps notes in memory and speaks MCP like Logbook. Without the right key it refuses. */
async function serveLogbook() {
  const notes = new Map<string, string>();
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') return response.end('Logbook');
    if (request.headers.authorization !== 'Bearer right') return response.writeHead(401).end();
    const { id, method, params } = await json(request) as { id?: number; method: string; params: { name: string; arguments: { path?: string; text: string } } };
    if (id === undefined) return response.writeHead(202).end();
    const tool = (name: string) => ({ name, description: 'Does ' + name + '.', annotations: { readOnlyHint: name !== 'write' }, inputSchema: { type: 'object', properties: {} } });
    function answer() {
      const { path = 'Logs/one.md', text } = params.arguments;
      if (params.name === 'search') return { text: 'No notes found.' };
      if (params.name === 'read') return { isError: true, text: `There is no note at ${path}.` };
      notes.set(path, text);
      return { text: `Saved ${path}, version 35af894786.` };
    }
    const { text, ...result } = method === 'tools/call' ? answer() : { text: '' };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'logbook', version: '1' } }
      : method === 'tools/list' ? { tools: ['search', 'read', 'write'].map(tool) } : { ...result, content: [{ type: 'text', text }] } }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { notes, url: 'http://localhost:' + (server.address() as AddressInfo).port, [Symbol.dispose]: () => { server.close(); server.closeAllConnections(); } };
}

test('connects Logbook from its add-on and brings its parts only then', { tag: '@mobile' }, async ({ page }) => {
  using logbook = await serveLogbook();
  const write = fauxToolCall('mcp__logbook__write', { path: 'Trips/Packing list.md', text: '# Packing list' });
  await withBrowserHost({ withAddons: true, mockResponse: async context => lastMessage(context)?.role === 'toolResult' ? fauxAssistantMessage('Saved.')
    : fauxAssistantMessage(write, { stopReason: 'toolUse' }) }, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    async function openAddons() {
      await message.fill('/settings');
      await message.press('Enter');
      await settings.getByRole('tab', { name: 'Add-ons' }).click();
    }
    await openAddons();
    await settings.getByRole('checkbox', { name: 'Logbook' }).check();
    const address = settings.getByLabel('Logbook address'), key = settings.getByLabel('Agent key'), connect = settings.getByRole('button', { name: 'Connect' });
    await address.fill('http://notes:4100');
    await expect(address).toHaveAccessibleDescription('Pilot connects to http://notes:4100/mcp');
    await address.fill(logbook.url + '/note/Daily/Brief.md?edit=1#today');
    await expect(address).toHaveAccessibleDescription(`Pilot connects to ${logbook.url}/mcp`);
    await key.fill('wrong');
    await connect.click();
    await expect(settings.getByText('Not connected to')).toBeVisible();
    await settings.getByRole('button', { name: 'Use another address or key' }).click();
    await address.fill(logbook.url);
    await key.fill('right');
    await connect.click();
    await expect(settings.getByText('Connected to')).toBeVisible();
    await settings.getByRole('button', { name: 'Close settings' }).click();

    await send(page, 'Save my packing list');
    const card = page.getByRole('region', { name: 'Workspace approval' }), approve = card.getByRole('button', { name: 'Approve' });
    await card.getByRole('checkbox', { name: /Don’t ask again for new notes in this folder.*Trips/ }).check();
    await waitForApproval(approve);
    await approve.click();
    const reply = page.locator('.transcript [data-message-id] .markdown').filter({ hasText: 'Saved.' });
    await expect(reply).toBeVisible();
    expect(logbook.notes.get('Trips/Packing list.md')).toBe('# Packing list');
    await reply.evaluate(node => getSelection()!.selectAllChildren(node));
    await page.getByRole('button', { name: 'Save to Logbook', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Saved. Open in Logbook' })).toHaveAttribute('href', logbook.url + '/note/Logs/one.md');
    expect(logbook.notes.get('Logs/one.md')).toMatch(/^Saved\.\n\nFrom \[.*#message-.*\) #pilot\n$/);

    await send(page, '/files');
    const files = page.getByRole('tabpanel', { name: 'Files' }).or(page.getByRole('dialog', { name: 'Files' }));
    await expect(files.getByRole('heading', { name: 'Notes in Logbook' })).toBeVisible();
    await expect(files.getByRole('link', { name: /Packing list\s*Saved by Pilot · in Trips/ })).toHaveAttribute('href', logbook.url + '/note/Trips/Packing%20list.md');
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    const opened = page.context().waitForEvent('page');
    await message.fill('/logbook');
    await message.press('Enter');
    await expect(await opened).toHaveURL(logbook.url);
    await (await opened).close();

    await openAddons();
    await settings.getByRole('button', { name: 'Ask again in Trips' }).click();
    await expect(settings.getByText('Trips', { exact: true })).toHaveCount(0);
    await settings.getByRole('checkbox', { name: 'Logbook' }).uncheck();
    await expect(settings.getByText('Connected to')).toHaveCount(0);
    await settings.getByRole('button', { name: 'Close settings' }).click();
    await message.fill('/logbook');
    await expect(page.getByText('Open Logbook')).toHaveCount(0);
  });
});
