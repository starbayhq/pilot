import { expect, type Page } from '@playwright/test';
import type { McpServerView } from '@starbayhq/pilot-core/contracts';
import { openWorkspace } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

const tool = (name: string, asks = false) => ({ name, description: 'Does ' + name.replaceAll('_', ' ') + '.', asks });
export const discourseTools = [...['search', 'read_topic', 'read_post', 'list_categories', 'list_tags', 'get_user', 'filter_topics', 'list_chat_channels',
  'read_upload'].map(name => tool('discourse_' + name)), tool('discourse_select_site', true), tool('discourse_create_post', true)];

/** The server's side of the contract. `settle` is what a server becomes after the page has asked twice. */
export async function standIn(page: Page, servers: McpServerView[] = [], settle: Partial<McpServerView> = { state: 'ready', tools: discourseTools }) {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  let asked = 0;
  await page.route('**/api/v1/mcp/**', async route => {
    const request = route.request();
    const method = request.method(), path = new URL(request.url()).pathname.split('/api/v1/mcp/')[1];
    const body = request.postDataJSON();
    const server = servers.find(item => path.startsWith('servers/' + item.name));
    if (method !== 'GET') sent.push({ method, path, body });
    if (method === 'GET') {
      if (++asked % 2 === 0) for (const item of servers) if (item.state === 'starting') Object.assign(item, settle);
    } else if (path === 'servers') {
      if (servers.some(item => item.name === body.name)) return route.fulfill({ status: 409, json: { error: 'A server with this name exists.' } });
      const web = 'url' in body.entry;
      servers.push({ name: body.name, source: 'settings', kind: web ? 'web' : 'program', state: 'starting', tools: [],
        target: web ? body.entry.url : [body.entry.command, ...body.entry.args].join(' '), secrets: Object.keys(body.entry.env ?? body.entry.headers ?? {}) });
      return route.fulfill({ status: 201, json: servers.at(-1) });
    } else if (path === 'discourse') {
      servers.push({ name: 'discourse', source: 'settings', kind: 'program', state: 'signin', tools: [], target: 'npx -y @discourse/mcp@latest --site ' + body.site });
      return route.fulfill({ json: { url: body.site + '/user-api-key/device?code=K7QP-2M9X', code: 'K7QP-2M9X', name: 'discourse' } });
    } else if (path.endsWith('/sign-in')) return route.fulfill({ json: { url: 'https://auth.example/authorize' } });
    else if (method === 'DELETE') servers.splice(servers.indexOf(server!), 1);
    else if (method === 'PATCH') {
      const { enabled, approval, ...rest } = body;
      Object.assign(server!, rest, enabled !== undefined && { state: enabled ? 'starting' : 'off' },
        approval !== undefined && { approval: approval ?? undefined });
    }
    return route.fulfill({ json: { servers } });
  });
  return { servers, sent };
}

test('adds a pasted server, shows what works, and signs in to a Discourse forum', async ({ page, harness, isMobile }) => {
  const { servers, sent } = await standIn(page, [{ name: 'logbook', source: 'file', kind: 'web', target: 'http://127.0.0.1:4100/mcp', state: 'down',
    message: 'Logbook did not answer. Pilot keeps trying.', tools: [tool('search_notes')], offline: true }]);
  const mcpIssues = [{ name: 'logbook', reason: 'down' }];
  await page.route('**/conversations/activity', route => route.fulfill({ json: { waiting: [], asking: [], running: [], unread: [], mcpIssues } }));
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const add = settings.getByRole('button', { name: 'Add server' });
  const row = (name: string) => settings.locator('details').filter({ has: page.locator('summary', { hasText: name }) });

  // The notice about a missing server leads to the list. A server from the owner's file says where to change it.
  await page.locator('footer').getByRole('button', { name: 'Open MCP servers' }).click();
  await expect(settings.getByRole('tab', { name: 'MCP servers' })).toHaveAttribute('aria-selected', 'true');
  await expect(row('logbook').locator('summary')).toContainText('Not reachable · 1 tool · none ask first · from Pilot’s configuration');
  await row('logbook').locator('summary').click();
  await expect(row('logbook')).toContainText('Change it there, then restart Pilot.');
  await expect(row('logbook').getByRole('button', { name: 'Remove' })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Close settings' }).click();

  // The quick switcher opens the field that takes anything.
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Open quick switcher' }).click();
  await page.getByRole('combobox').fill('mcp');
  await page.getByRole('option', { name: 'Add an MCP server' }).click();
  const paste = settings.getByLabel('Web address, command or JSON');
  await expect(paste).toBeFocused();
  await expect(add).toBeDisabled();
  await paste.fill('{"mcpServers":');
  await expect(settings.getByText('This JSON is not complete.')).toBeVisible();
  await paste.fill('API_KEY=<your key> npx -y @example/notes-mcp@latest --site https://notes.example');
  await expect(settings.getByRole('group', { name: 'Program' })).toContainText('Pilot will run this program on the machine where Pilot runs.');
  await expect(settings.getByLabel('Name')).toHaveValue('notes');
  // The README's example is a hint, and the field stays empty until the owner has given the real value.
  await expect(settings.getByLabel('API_KEY')).toHaveAttribute('placeholder', '<your key>');
  await expect(add).toBeDisabled();
  await settings.getByLabel('Name').fill('logbook');
  await settings.getByLabel('API_KEY').fill('s3cret');
  if (isMobile) expect((await settings.getByLabel('Name').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await add.click();
  await expect(settings.getByRole('alert')).toHaveText('This name is taken. Choose another one.');
  await settings.getByLabel('Name').fill('notes');
  await add.click();
  await expect.poll(() => sent.at(-1)).toEqual({ method: 'POST', path: 'servers', body: { name: 'notes', entry: {
    command: 'npx', args: ['-y', '@example/notes-mcp@latest', '--site', 'https://notes.example'], env: { API_KEY: 's3cret' } } } });

  // The new server is open and in focus, and settles without a reload.
  const notes = row('notes');
  await expect(notes.locator('summary')).toBeFocused();
  await expect(notes).toContainText('A first start can take a minute');
  await expect(notes.locator('summary')).toContainText('Ready · 11 tools · 2 ask first');
  await expect(notes).toContainText('Pilot keeps API_KEY for it and never shows it again.');
  await expect(notes.getByRole('listitem')).toHaveCount(8);
  await notes.getByRole('button', { name: 'Show all 11 tools' }).click();
  await expect(notes.getByRole('listitem').last()).toContainText('discourse_create_post' + 'asks first');
  page.once('dialog', dialog => dialog.accept());
  await notes.getByLabel('Ask before changes').uncheck();
  await expect(notes.locator('summary')).toContainText('11 tools · none ask first');
  await notes.getByLabel('Keep in chats without web access').check();
  await notes.getByRole('button', { name: 'Turn off' }).click();
  await expect(notes.locator('summary')).toContainText('Turned off');
  expect(sent.slice(-3).map(item => item.body)).toEqual([{ approval: 'never' }, { offline: true }, { enabled: false }]);
  page.once('dialog', dialog => dialog.accept());
  await notes.getByRole('button', { name: 'Remove' }).click();
  await expect(settings.getByRole('status')).toHaveText('Removed notes.');
  await expect(notes).toHaveCount(0);

  // The ready entry asks for the forum alone, then waits while the owner signs in there.
  await settings.getByRole('button', { name: 'Discourse forum' }).click();
  await settings.getByLabel('Forum address').fill('forum.example.com');
  await settings.getByLabel('Let Pilot write posts').check();
  await settings.getByRole('button', { name: 'Connect' }).click();
  await expect(settings.getByRole('link', { name: 'Open forum.example.com' })).toHaveAttribute('href', /^https:\/\/forum\.example\.com\//);
  await expect(settings.getByText('K7QP-2M9X')).toBeVisible();
  expect(sent.at(-1)!.body).toEqual({ site: 'https://forum.example.com', write: true });
  servers.at(-1)!.state = 'starting';
  await expect(row('discourse').locator('summary')).toContainText('Ready · 11 tools');
  await expect(settings.getByRole('status')).toContainText('Added discourse.');
});
