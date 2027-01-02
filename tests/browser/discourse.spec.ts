import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json, text } from 'node:stream/consumers';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { expect, test } from '@playwright/test';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';
import { lastMessage } from '../faux.ts';
import { openWorkspace, send, waitForApproval } from './actions.ts';

/** A forum with an MCP server and its own sign-in, which says yes at once. */
async function serveForum() {
  const asked: string[] = [], posts: unknown[] = [], tokens = new Map<string, string>();
  const server = createServer(async (request, response) => {
    const site = 'http://' + request.headers.host, url = new URL(request.url!, site);
    const reply = (value: unknown, status = 200, headers = {}) => response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
    const scopes_supported = ['mcp:profile:read', 'mcp:content:read', 'mcp:content:write', 'mcp:private-messages:read', 'mcp:private-messages:write', 'mcp:users:write'];
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return reply({ resource: site + '/mcp', authorization_servers: [site], scopes_supported });
    if (url.pathname === '/.well-known/oauth-authorization-server') return reply({ issuer: site, authorization_endpoint: site + '/authorize', token_endpoint: site + '/token',
      registration_endpoint: site + '/register', response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], scopes_supported });
    if (url.pathname === '/moved/mcp') return response.writeHead(301, { location: 'http://localhost:' + port + '/mcp' }).end();
    if (url.pathname === '/register') return reply({ ...await json(request) as object, client_id: 'pilot' }, 201);
    if (url.pathname === '/authorize') {
      const scope = url.searchParams.get('scope')!, back = new URL(url.searchParams.get('redirect_uri')!);
      asked.push(scope);
      back.search = new URLSearchParams({ state: url.searchParams.get('state')!, code: scope }).toString();
      return response.writeHead(302, { location: back.href }).end();
    }
    if (url.pathname === '/token') {
      const scope = new URLSearchParams(await text(request)).get('code')!, access_token = 'token-' + tokens.size;
      tokens.set('Bearer ' + access_token, scope);
      return reply({ access_token, token_type: 'Bearer', expires_in: 3600, scope });
    }
    if (url.pathname !== '/mcp' || request.method !== 'POST') return reply({}, 404);
    const { id, method, params } = await json(request) as { id?: number; method: string; params: { name: string; arguments: object } };
    if (!tokens.has(request.headers.authorization ?? '')) return reply({}, 401, { 'www-authenticate': `Bearer resource_metadata="${site}/.well-known/oauth-protected-resource/mcp"` });
    const tool = (name: string) => ({ name, description: 'Does ' + name + '.', annotations: { readOnlyHint: name !== 'discourse_create_post' }, inputSchema: { type: 'object', properties: {} } });
    if (params.name === 'discourse_create_post') posts.push(params.arguments);
    return reply({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...method === 'server/discover' ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
      : method === 'tools/list' ? { tools: ['discourse_read_topic', 'discourse_create_post'].map(tool) }
      : { content: [{ type: 'text', text: 'Done' }], structuredContent: params.name === 'discourse_read_topic' ? { id: 12, title: 'Sourdough' } : undefined } } });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { asked, posts, url: 'http://localhost:' + port, other: 'http://127.0.0.1:' + port, [Symbol.dispose]: () => { server.close(); server.closeAllConnections(); } };
}

test('connects forums from the add-on, asks for the chosen rights and links topics', { tag: '@mobile' }, async ({ page }) => {
  using forum = await serveForum();
  const calls = [fauxToolCall('mcp__discourse__discourse_read_topic', { topic_id: 12 }), fauxToolCall('mcp__discourse__discourse_create_post', { topic_id: 12, category_id: -4, raw: 'Thanks' })];
  await withBrowserHost({ withAddons: true, mockResponse: async context => {
    const done = context.messages.slice(context.messages.findLastIndex(message => message.role === 'user')).filter(message => message.role === 'toolResult').length;
    return lastMessage(context) && calls[done] ? fauxAssistantMessage(calls[done], { stopReason: 'toolUse' }) : fauxAssistantMessage('Posted.');
  } }, async host => {
    await openWorkspace(page, host);
    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    async function openAddons() {
      await message.fill('/settings');
      await message.press('Enter');
      await settings.getByRole('tab', { name: 'Add-ons' }).click();
    }
    await openAddons();
    await settings.getByRole('checkbox', { name: 'Discourse' }).check();
    const address = settings.getByLabel('Forum address'), connect = settings.getByRole('button', { name: 'Connect', exact: true });
    const write = settings.getByLabel('Let Pilot write posts'), manage = settings.getByLabel('Let Pilot manage the forum');
    for (const [typed, site] of [['http://meta.discourse.org/latest', 'https://meta.discourse.org'], ['https://example.com/community/p/42/?u=sam#post', 'https://example.com/community'],
      [forum.url + '/t/welcome/12/3?u=sam', forum.url]]) {
      await address.fill(typed);
      await expect(address).toHaveAccessibleDescription('Pilot connects to ' + site);
    }
    await expect(manage).toBeDisabled();
    await write.check();
    await settings.getByLabel('Include private messages, drafts and chat').check();
    await connect.click();
    await settings.getByRole('button', { name: 'Sign in to ' + forum.url }).click();

    // The forum sends the owner back to the server in the list.
    await expect(settings.locator('details[open] summary')).toHaveText(/discourse\s*Ready · 2 tools · 1 asks first/);
    expect(forum.asked).toEqual(['mcp:profile:read mcp:content:read mcp:content:write mcp:private-messages:read mcp:private-messages:write']);
    await settings.getByRole('button', { name: 'Close settings' }).click();

    await send(page, 'Thank them for the recipe');
    const card = page.getByRole('region', { name: 'Workspace approval' }), approve = card.getByRole('button', { name: 'Approve' });
    await expect(card.getByRole('link')).toHaveCount(1);
    await expect(card.getByRole('link', { name: 'Open topic' })).toHaveAttribute('href', forum.url + '/t/12');
    await waitForApproval(approve);
    await approve.click();
    await expect(page.locator('.transcript [data-message-id] .markdown').filter({ hasText: 'Posted.' })).toBeVisible();
    expect(forum.posts).toEqual([{ topic_id: 12, category_id: -4, raw: 'Thanks' }]);
    await send(page, '/files');
    const files = page.getByRole('tabpanel', { name: 'Files' }).or(page.getByRole('dialog', { name: 'Files' }));
    await expect(files.getByRole('link', { name: /Sourdough/ })).toHaveAttribute('href', forum.url + '/t/12');
    await page.getByRole('button', { name: 'Close sidebar' }).click();

    // Other rights need a new sign-in. A second forum gets its own connection.
    await openAddons();
    const first = settings.getByRole('group', { name: forum.url });
    await expect(first).toContainText(`Connected to ${forum.url}. It can read and write posts, also private messages.`);
    await first.getByRole('button', { name: 'Change access' }).click();
    await expect(address).toHaveValue(forum.url);
    await write.uncheck();
    await connect.click();
    await expect(first.getByRole('button', { name: 'Sign in to' })).toBeFocused();
    await settings.getByRole('button', { name: 'Connect another forum' }).click();
    await address.fill(forum.other);
    await connect.click();
    await settings.getByRole('button', { name: 'Sign in to ' + forum.other }).click();
    await expect(settings.locator('details[open] summary')).toHaveText(/discourse-2\s*Ready/);
    await settings.getByRole('tab', { name: 'Add-ons' }).click();
    await first.getByRole('button', { name: 'Sign in to' }).click();
    await expect(settings.locator('details[open] summary')).toHaveText(/discourse\s*Ready/);
    // Another address takes the place of the one before.
    await settings.getByRole('tab', { name: 'Add-ons' }).click();
    await settings.getByRole('group', { name: forum.other }).getByRole('button', { name: 'Change access' }).click();
    await address.fill(forum.other + '/moved');
    await connect.click();
    await expect(settings.getByRole('group', { name: forum.other + '/moved' })).toContainText('the address leads to ' + forum.url);
    await expect(settings.getByRole('group', { name: forum.other, exact: true })).toBeHidden();
    expect(forum.asked.slice(1)).toEqual(['mcp:profile:read mcp:content:read', 'mcp:profile:read mcp:content:read mcp:private-messages:read']);
  });
});
