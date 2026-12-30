import { expect, type Locator, type Page, type Route } from '@playwright/test';
import type { ConversationSnapshot, McpServerView } from '@starbayhq/pilot-core/contracts';
import { openWorkspace, signIn, streamSnapshot } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

const tool = (name: string, asks = false) => ({ name, description: 'Does ' + name.replaceAll('_', ' ') + '.', asks });
const discourseTools = [...['search', 'read_topic', 'read_post', 'list_categories', 'list_tags', 'get_user', 'filter_topics', 'list_chat_channels',
  'read_upload'].map(name => tool('discourse_' + name)), tool('discourse_select_site', true), tool('discourse_create_post', true)];

// An "old" forum has no code and does not confirm revocation. A "new" one has its own MCP server.
async function standIn(page: Page, servers: McpServerView[] = [],
  signIn: (body: Record<string, string> | null, name: string) => { status?: number; json: object } = () => ({ json: { url: 'https://auth.example/authorize' } })) {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const view = (item: McpServerView) => item.approval === 'never'
    ? { ...item, tools: item.tools.map(tool => ({ ...tool, asks: false })) } : item;
  let asked = 0;
  const approve = (name: string) => {
    const forum = servers.find(item => item.name === name)!;
    Object.assign(forum, { connectedForum: forum.target, target: 'npx -y @discourse/mcp@0.4.1 --site ' + forum.target + ' --profile ••••', state: 'starting', message: undefined });
  };
  // From the first request on: with its drawer closed, a phone asks again only after a minute.
  await page.route('**/conversations/activity', route => route.fulfill({ json: { waiting: [], asking: [], running: [], unread: [], mcpIssues: [{ name: 'logbook', reason: 'down' }] } }));
  await page.route('**/api/v1/extensions', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const enabled = servers.filter(s => s.state !== 'off').map(s => 'mcp.' + s.name);
    await route.fulfill({ response, json: [...await response.json(), 'pilot.mcp', 'eclipse', ...enabled] });
  });
  await page.route('**/api/v1/mcp/**', async route => {
    const request = route.request();
    const method = request.method(), path = new URL(request.url()).pathname.split('/api/v1/mcp/')[1];
    const body = request.postDataJSON();
    const server = servers.find(item => path.split('/')[1] === item.name);
    if (method !== 'GET') sent.push({ method, path, body });
    if (method === 'GET') {
      if (++asked % 2 === 0) for (const item of servers) if (item.state === 'starting') {
        Object.assign(item, { state: 'ready', tools: item.newNotes ? [tool('read'), tool('write', true)] : discourseTools });
      }
    } else if (path === 'servers') {
      if (servers.some(item => item.name === body.name)) return route.fulfill({ status: 409, json: { error: 'This MCP server name is already taken.' } });
      const web = 'url' in body.entry;
      servers.push({ name: body.name, source: 'settings', kind: web ? 'web' : 'program', state: 'starting', tools: [],
        ...web && body.name === 'logbook' && { newNotes: { id: 'logbook', folders: [] } },
        target: web ? body.entry.url : [body.entry.command, ...body.entry.args].join(' '), unconfined: web ? undefined : true, secrets: Object.keys(body.entry.env ?? body.entry.headers ?? {}) });
      return route.fulfill({ status: 201, json: servers.at(-1) });
    } else if (path === 'discourse') {
      const name = servers.some(item => item.name === 'discourse') ? 'discourse-2' : 'discourse';
      const discourse = body.admin ? 'admin' : body.write ? 'write' : 'read';
      if (body.site.includes('new') || body.site.includes('manual')) {
        servers.push({ name, discourse, privateMessages: body.privateMessages, source: 'settings', kind: 'web', state: 'signin', tools: [], target: body.site + '/mcp' });
        if (body.site.includes('manual')) return route.fulfill({ json: { name, clientRequired: true,
          redirectUrl: new URL('callback', request.url()).href,
          hint: 'Ask a forum admin to create a client at ' + body.site + '/admin/config/mcp/clients/new with this redirect address, then enter the client ID here.' } });
        return route.fulfill({ json: { name, url: body.site + '/oauth2/mcp/authorize?state=1&scope=mcp:users:write', redirect: true } });
      }
      servers.push({ name, discourse, privateMessages: body.privateMessages, source: 'settings', kind: 'program', state: 'signin', message: 'Waiting for approval on the forum.', tools: [], target: body.site });
      const hint = 'An admin can turn on the forum’s own MCP server at ' + body.site + '/admin/config/mcp/settings.';
      return route.fulfill({ json: body.site.includes('old') ? { name, url: body.site + '/user-api-key/new?nonce=1', paste: true, hint }
        : { name, url: body.site + '/user-api-key/activate?code=K7QP-2M9X', code: 'K7QP-2M9X', hint } });
    } else if (path.startsWith('discourse/')) {
      if (body.payload === 'wrong') {
        servers.splice(servers.indexOf(server!), 1);
        return route.fulfill({ status: 400, json: { error: 'The forum did not give Pilot a valid answer. Check the forum address and start again.' } });
      }
      approve(server!.name);
      return route.fulfill({ json: { ok: true } });
    } else if (path.endsWith('/sign-in')) return route.fulfill(signIn(body, server!.name));
    else if (!server) return route.fulfill({ status: 404, json: { error: 'MCP server not found.' } });
    else if (method === 'DELETE') {
      if (server.connectedForum && new URL(request.url()).searchParams.get('pending') === '1') {
        return route.fulfill({ status: 409, json: { error: 'This forum sign-in has already ended.' } });
      }
      servers.splice(servers.indexOf(server!), 1);
      if (server!.target.includes('new.example.com')) return route.fulfill({ status: 502, json: { error: 'Pilot removed the server but the service did not confirm revocation. Revoke Pilot’s access in your account settings there.' } });
      if (/npx.*old/.test(server!.target)) return route.fulfill({ status: 502, json: { error: 'Pilot removed the server but the forum did not confirm revocation. Revoke Pilot’s key in your forum preferences.' } });
    } else if (body?.logbookFolder) {
      const { folder, remove } = body.logbookFolder, notes = server.newNotes!;
      notes.folders = remove ? notes.folders.filter(path => path !== folder) : [...notes.folders, folder];
    } else if (method === 'PATCH') {
      const { enabled, approval, ...rest } = body;
      Object.assign(server!, rest, enabled !== undefined && { state: enabled ? 'starting' : 'off' },
        approval !== undefined && { approval: approval ?? undefined });
    }
    return route.fulfill({ json: method === 'PATCH' ? view(server!) : { servers: servers.map(view), unconfined: true } });
  });
  return { servers, sent, approve };
}

const open = (page: Page) => page.locator('footer').getByRole('button', { name: 'Open MCP servers' }).click();

async function setExtension(settings: Locator, name: string, enabled: boolean) {
  await settings.getByRole('tab', { name: 'Extensions' }).click();
  await settings.getByRole('checkbox', { name }).setChecked(enabled);
  await expect(settings.getByRole('button', { name: 'Reload to apply' })).toHaveCount(0);
  await settings.getByRole('tab', { name: 'MCP', exact: true }).click();
}

test('confirms a Logbook folder before approval and manages it for a server from the owner’s file', async ({ page, harness, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  const folder = 'Pilot/Daily News/Hacker News', id = 'e5d7ea4c-38df-4412-b013-1b406120ca9d';
  const target = 'https://notes.example.com/mcp', logbookFolder = { id, folder };
  const { sent } = await standIn(page, [{ name: 'logbook', source: 'file', kind: 'web', target, state: 'ready', tools: [
    tool('write', true), tool('edit', true), tool('search'), tool('read')], newNotes: { id, folders: [] } }]);
  await page.route('**/conversations/activity', route => route.continue());
  await openWorkspace(page, harness);
  const created = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title: 'Morning news' } });
  const snapshot: ConversationSnapshot = await created.json();
  snapshot.status = 'running';
  snapshot.messages = [{ id: '1', role: 'user', text: 'Save today’s Hacker News digest in Logbook.' }];
  snapshot.liveTools = [{ name: 'mcp__logbook__write', status: 'sleeping', output: '',
    approval: { taskId: '7', park: 1, external: true, serverUrl: target, logbookFolder,
      arguments: JSON.stringify({ path: folder + '/2026-12-29 — Hacker News Top 25.md', text: '# Morning digest\n\n1. A tiny compiler for the classroom\n2. Mapping the night sky\n\n#pilot' }) } }];
  await streamSnapshot(page, snapshot);
  await page.route('**/api/v1/access', route => route.fulfill({ json: { mode: 'passkey' } }));
  const actions: string[] = [];
  await page.route('**/passkeys/change/*', route => {
    const step = route.request().url().split('/').at(-1)!;
    actions.push(step);
    if (step === 'options') expect(route.request().postDataJSON()).toEqual({ mcp: true });
    return route.fulfill({ json: { challenge: 'dGVzdA' } });
  });
  await page.addInitScript(() => {
    let cancel = location.pathname.includes('/chats/');
    Object.defineProperty(navigator.credentials, 'get', { value: async () => {
      if (cancel) { cancel = false; throw new DOMException('Cancelled', 'NotAllowedError'); }
      const rawId = new ArrayBuffer(1);
      return { id: 'AA', rawId, type: 'public-key', getClientExtensionResults: () => ({}),
        response: { authenticatorData: rawId, clientDataJSON: rawId, signature: rawId } };
    } });
  });
  await page.route('**/workspace-approvals/7', route => {
    expect(sent.at(-1)?.body).toEqual({ logbookFolder });
    expect(route.request().postDataJSON()).toEqual({ allow: true, park: 1 });
    actions.push('approved');
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(harness.url + '/chats/' + snapshot.id);
  const card = page.getByRole('region', { name: 'Workspace approval' });
  const box = card.getByRole('checkbox', { name: /Don’t ask again/ }), approve = card.getByRole('button', { name: 'Approve' });
  await expect(box).not.toBeChecked();
  await expect(card.locator('label code.exact')).toHaveText(folder);
  await box.check();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(card.getByRole('alert')).toContainText('canceled');
  expect(actions).toEqual(['options']);
  expect(sent).toEqual([]);
  await page.route('**/mcp/servers/logbook', route => route.fulfill({ status: 409, json: { error: 'Logbook changed.' } }), { times: 1 });
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(card.getByRole('alert')).toHaveText('Logbook changed.');
  expect(actions).toEqual(['options', 'options', 'verify']);
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect.poll(() => actions).toEqual(['options', 'options', 'verify', 'options', 'verify', 'approved']);

  await page.goto(harness.url + '/?settings=mcp');
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await setExtension(settings, 'Logbook', true);
  await expect(settings.getByRole('button', { name: 'Logbook', exact: true })).toHaveCount(0);
  await settings.locator('summary').filter({ hasText: 'logbook' }).click();
  const input = settings.getByLabel('Logbook folder');
  await expect(settings.getByText(folder, { exact: true })).toBeVisible();
  await input.fill('Pilot/Reading List');
  await settings.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(input).toHaveValue('');
  expect(actions.slice(-2)).toEqual(['options', 'verify']);
  const remove = settings.getByRole('button', { name: 'Remove Pilot/Reading List' });
  await expect(remove).toBeVisible();
  expect(await settings.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const steps = actions.length;
  await remove.click();
  await expect(remove).toHaveCount(0);
  expect(actions).toHaveLength(steps);
  expect(sent.slice(-2).map(s => s.body)).toEqual([false, true].map(remove => ({ logbookFolder: { id, folder: 'Pilot/Reading List', remove } })));
});

test('shows the full address and explains the approval for a page read after MCP use', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const created = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title: 'Forum guide' } });
  const snapshot: ConversationSnapshot = await created.json();
  const url = 'https://docs.example.org/help/guide?search=private+text&lang=en';
  snapshot.status = 'running';
  snapshot.liveTools = [{ name: 'read_url', status: 'sleeping', output: '',
    approval: { taskId: '7', park: 1, external: true, arguments: JSON.stringify({ url }) } }];
  await streamSnapshot(page, snapshot);
  await page.goto(harness.url + '/chats/' + snapshot.id);
  const card = page.getByRole('region', { name: 'Workspace approval' });
  await expect(card).toContainText('This chat has used an MCP server');
  await expect(card).toContainText('check that the address contains no private text');
  await expect(card.locator('.request')).toHaveText('url: "' + url + '"');
});

test('links only positive whole IDs on the saved forum in an approval', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const created = await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title: 'Forum post' } });
  const snapshot: ConversationSnapshot = await created.json();
  const site = 'https://forum.example.org/community';
  const ids = { topic_id: 8, category_id: 4, post_id: 12 };
  snapshot.status = 'running';
  snapshot.liveTools = [ids, { topic_id: -2, category_id: 0, post_id: 2.5 }, { topic_id: '8', post_id: 1e20 }, ids, ids].map((args, i) => ({
    name: 'mcp__discourse__discourse_create_post', status: 'sleeping', output: '',
    approval: { taskId: String(i + 1), park: 1, external: true, ...i !== 3 && { discourse: true as const },
      serverUrl: i === 4 ? 'javascript:alert(1)/mcp' : site + '/mcp', arguments: JSON.stringify({ ...args, site: 'https://other.example.org' }) }
  }));
  await streamSnapshot(page, snapshot);
  await page.goto(harness.url + '/chats/' + snapshot.id);
  const cards = page.getByRole('region', { name: 'Workspace approval' });
  await expect(cards).toHaveCount(5);
  await expect(cards.getByRole('link')).toHaveCount(3);
  for (const [name, path] of [['topic', '/t/8'], ['category', '/c/4'], ['post', '/p/12']]) {
    const link = cards.first().getByRole('link', { name: 'Open ' + name });
    await expect(link).toHaveAttribute('href', site + path);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  }
});

test('connects Logbook without reloading and keeps Notes, also after its server is turned off', async ({ page, harness }) => {
  const { sent } = await standIn(page);
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const button = settings.getByRole('button', { name: 'Logbook', exact: true });
  await open(page);
  await expect(settings.getByRole('button', { name: 'Add a server' })).toBeVisible();
  await expect(button).toHaveCount(0);
  await setExtension(settings, 'Logbook', true);
  await button.click();
  const address = settings.getByLabel('Logbook address'), key = settings.getByLabel('Agent key');
  await expect(address).toBeFocused();
  await address.fill('https://notes.example/note/Daily/Brief.md?edit=1#today');
  await expect(address).toHaveAccessibleDescription('Pilot connects to https://notes.example/mcp');
  await expect(key).toHaveAttribute('type', 'password');
  const connect = settings.getByRole('button', { name: 'Connect' });
  await expect(connect).toBeDisabled();
  await key.fill('example-key');
  await settings.getByRole('tab', { name: 'Extensions' }).click();
  const starters = settings.getByRole('checkbox', { name: 'Prompt starters' });
  await starters.uncheck();
  let prompt = '';
  page.once('dialog', dialog => { prompt = dialog.message(); return dialog.dismiss(); });
  await settings.getByRole('button', { name: 'Reload to apply' }).click();
  expect(prompt).toBe('Discard changes?');
  await starters.check();
  await settings.getByRole('tab', { name: 'MCP', exact: true }).click();
  await expect(key).toHaveValue('example-key');
  await connect.click();
  const summary = settings.locator('summary').filter({ hasText: 'logbook' });
  await expect(summary).toBeFocused();
  await expect(summary).toContainText('Ready');
  await expect(settings.getByLabel('Logbook folder')).toBeVisible();
  await expect(button).toHaveCount(0);
  await setExtension(settings, 'Logbook', false);
  expect(sent).toEqual([{ method: 'POST', path: 'servers', body: { name: 'logbook', entry: {
    url: 'https://notes.example/mcp', headers: { Authorization: 'Bearer example-key' } } } }]);
  await settings.getByRole('button', { name: 'Close settings' }).click();
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(page.getByRole('link', { name: 'Logbook' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Notes', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await open(page);
  await summary.click();
  await settings.getByRole('button', { name: 'Turn off' }).click();
  await expect(summary).toContainText('Turned off');
  await settings.getByRole('button', { name: 'Close settings' }).click();
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await expect(page.getByRole('tab', { name: 'Notes', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Logbook' })).toHaveCount(0);
});

test('adds a pasted server, shows what works, and signs in to a Discourse forum', async ({ page, harness, isMobile }) => {
  const { sent, approve, servers } = await standIn(page, [{ name: 'logbook', source: 'file', kind: 'web', target: 'http://127.0.0.1:4100/mcp', state: 'down',
    message: 'Logbook did not answer. Pilot keeps trying.', tools: [tool('search_notes')], offline: true }]);
  await page.clock.install({ time: Date.now() - 60_000 });
  await page.clock.pauseAt(Date.now());
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const add = settings.getByRole('button', { name: 'Add server' });
  const row = (name: string) => settings.locator('details').filter({ has: page.locator('summary', { hasText: name }) });

  // The notice about a missing server leads to the list. A server from the owner's file says where to change it.
  await open(page);
  await expect(settings.getByRole('tab', { name: 'MCP', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(settings.getByRole('tabpanel', { name: 'MCP', exact: true }).getByRole('heading', { name: 'MCP servers', exact: true })).toBeVisible();
  const discourse = settings.getByRole('button', { name: 'Discourse', exact: true });
  await expect(settings.getByRole('button', { name: 'Add a server' })).toBeVisible();
  await expect(discourse).toHaveCount(0);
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
  await paste.fill('Discourse');
  await expect(settings.getByText(/Settings → Extensions/)).toBeVisible();
  await expect(add).toBeDisabled();
  await paste.fill(JSON.stringify({ command: 'node', args: ['index.js'], cwd: '/srv/notes', enabled: false }));
  await expect(settings.getByText('This server will stay turned off.')).toBeVisible();
  await expect(settings.getByRole('group', { name: 'Program' })).toContainText('read and change files in "/srv/notes"');
  await paste.fill('{"mcpServers":');
  await expect(settings.getByText('This JSON is not complete.')).toBeVisible();
  // Playwright dismisses the discard prompt while there is a draft.
  await settings.getByRole('button', { name: 'Close settings' }).click();
  await expect(paste).toHaveValue('{"mcpServers":');
  await paste.fill('https://mcp.example.com/mcp?key=${OPENAI_API_KEY}');
  await expect(settings.getByText('Pilot fills in ${OPENAI_API_KEY} from its own environment.')).toBeVisible();
  const name = settings.getByLabel('Name');
  await name.fill('reports');
  // Passing through the chosen name while typing a host must not restore automatic naming.
  await paste.fill('https://reports');
  await paste.pressSequentially('-dev');
  await paste.fill('https://mcp.example.com/mcp');
  await expect(name).toHaveValue('reports');
  // Retype the scheme and replace a missing slash without clearing the whole address.
  for (const prefix of ['h://', 'http:/', 'http://']) await paste.fill(prefix + 'mcp.example.com/mcp');
  await expect(name).toHaveValue('reports');
  await paste.selectText();
  await paste.pressSequentially('https://other.example.com/mcp');
  await expect(name).toHaveValue('reports');
  await name.fill('example');
  await paste.fill('https://tools.example/mcp');
  await expect(name).toHaveValue('tools');
  await name.fill('reports');
  await paste.fill('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp --header "Authorization: Bearer <key>"');
  await expect(settings.getByRole('group', { name: 'Web server' })).toContainText('https://mcp.sentry.dev/mcp');
  await expect(settings.getByLabel('Name')).toHaveValue('sentry');
  await expect(settings.getByLabel(/Authorization/)).toHaveAttribute('type', 'password');
  await expect(add).toBeDisabled();
  await paste.fill('https://tools.example/mcp');
  await expect(name).toHaveValue('tools');
  await name.fill('reports');
  await paste.clear();
  await paste.pressSequentially('https://tools.example/mcp');
  await expect(name).toHaveValue('tools');
  await paste.fill('codex mcp add notes --env API_KEY=<your key> -- npx -y @example/notes-mcp@latest --site https://notes.example');
  await expect(settings.getByRole('group', { name: 'Program' })).toContainText('Pilot will run this program on the machine where Pilot runs.');
  // As on macOS, where Pilot can't lock a program away.
  await expect(settings.getByRole('group', { name: 'Program' })).toContainText('where it comes from. On this system it can read everything that Pilot can');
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
  await page.clock.fastForward(2000);
  await expect(notes.locator('summary')).toContainText('Ready · 11 tools · 2 ask first');
  await expect(notes).toContainText('Pilot keeps API_KEY for it and never shows it again.');
  await expect(notes).toContainText('it can read everything that Pilot can');
  await expect(notes.getByRole('listitem')).toHaveCount(8);
  await expect(notes.getByRole('listitem').first()).toContainText('asks first');
  await notes.getByRole('button', { name: 'Show all 11 tools' }).click();
  await expect(notes.getByRole('listitem')).toHaveCount(11);
  // A change that failed shows what still applies. A row that the owner opened stays open, with the reason in view.
  const ask = notes.getByLabel('Ask before changes');
  await expect(settings).toContainText('Chats without web access keep only the servers you choose.');
  await expect(ask).toHaveAccessibleDescription(/even in YOLO mode/);
  await row('logbook').locator('summary').click();
  await page.route('**/mcp/servers/notes', route => route.abort(), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await ask.click();
  await expect(notes.getByRole('alert')).toHaveText('Could not reach Pilot.');
  await expect(ask).toBeChecked();
  await expect(row('logbook')).toHaveAttribute('open');
  // The change succeeded, even though the next list did not arrive.
  await page.route('**/mcp/servers', route => route.abort(), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await ask.uncheck();
  await expect(ask).toBeEnabled();
  await expect(ask).not.toBeChecked();
  await expect(notes.locator('summary')).toContainText('11 tools · never asks');
  await expect(notes.getByRole('listitem').filter({ hasText: 'asks first' })).toHaveCount(0);
  await expect(ask).toHaveAccessibleDescription(/every tool on this server without asking/);
  await expect(settings.getByRole('alert')).toContainText('Could not reach Pilot.');
  const retry = settings.getByRole('button', { name: 'Retry', exact: true });
  await Promise.all([page.waitForResponse('**/mcp/servers'), retry.click()]);

  // If both answers are lost, neither the old nor the requested approval can be trusted.
  await page.route('**/mcp/servers/notes', route => route.abort(), { times: 1 });
  await page.route('**/mcp/servers', route => route.fulfill({ status: 503, json: { error: 'Try later.' } }), { times: 1 });
  await ask.click();
  await expect(notes.getByRole('alert')).toContainText('Could not reach Pilot.');
  await expect(settings.getByText(/Try later/)).toBeVisible();
  await expect(ask).toBeHidden();
  await expect(notes.locator('summary')).toContainText('Settings unconfirmed');
  await expect(row('logbook')).toHaveAttribute('open');
  const writes = sent.length;
  await retry.click();
  await expect(ask).not.toBeChecked();
  await expect(ask).toBeEnabled();
  await expect(settings.getByRole('alert')).toHaveCount(0);
  expect(sent).toHaveLength(writes);
  await notes.getByLabel('Keep in chats without web access').check();
  await notes.getByRole('button', { name: 'Turn off' }).click();
  await expect(notes.locator('summary')).toContainText('Turned off');
  expect(sent.slice(-3).map(item => item.body)).toEqual([{ approval: 'never' }, { offline: true }, { enabled: false }]);
  await page.route('**/mcp/servers/notes', route => route.abort(), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await notes.getByRole('button', { name: 'Remove' }).click();
  await expect(notes.getByRole('alert')).toHaveText('Could not reach Pilot.');
  page.once('dialog', dialog => dialog.accept());
  await notes.getByRole('button', { name: 'Remove' }).click();
  await expect(settings.getByRole('status')).toHaveText('Removed notes.');
  await expect(notes).toHaveCount(0);

  // The pasted command was saved. Closing Settings should no longer ask to discard it.
  await settings.getByRole('button', { name: 'Close settings' }).click();
  await expect(settings).toBeHidden();
  await open(page);

  // The ready entry asks for the forum alone, finds its address in a topic link, and waits while the owner signs in there.
  await setExtension(settings, 'Discourse', true);
  await discourse.click();
  await expect(settings.getByRole('heading', { name: 'Discourse', exact: true })).toBeVisible();
  await expect(settings.getByLabel('Forum address')).toBeFocused();
  const connect = settings.getByRole('button', { name: 'Connect', exact: true });
  await expect(connect).toBeDisabled();
  await settings.getByLabel('Forum address').fill('forum.example.com/t/welcome/12?u=sam');
  await expect(settings.getByLabel('Forum address')).toHaveAccessibleDescription('Pilot connects to https://forum.example.com');
  await settings.getByLabel('Let Pilot write posts').check();
  await connect.click();
  await expect(settings.getByRole('link', { name: 'Open forum.example.com' })).toHaveAttribute('href', /^https:\/\/forum\.example\.com\//);
  await expect(settings.getByText('K7QP-2M9X')).toBeVisible();
  await expect(settings.getByText(/An admin can turn on/)).toContainText('https://forum.example.com/admin/config/mcp/settings');
  expect(sent.at(-1)!.body).toEqual({ site: 'https://forum.example.com', write: true, privateMessages: false });
  await setExtension(settings, 'Discourse', false);
  approve('discourse');
  await page.clock.fastForward(2000);
  await expect(row('discourse').locator('summary')).toContainText('Ready · Write posts, with private messages · 11 tools');
  await expect(settings.getByRole('status')).toContainText('Added discourse. Once it is ready, chats with web access');

  await expect(discourse).toHaveCount(0);
  await expect(row('discourse').getByLabel('Ask before changes')).toBeChecked();

  // The old connection is gone even if the list fails to refresh after removal.
  await page.route('**/mcp/servers', route => route.abort(), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await row('discourse').getByRole('button', { name: 'Change access' }).click();
  await expect(settings.getByLabel('Forum address')).toHaveValue('https://forum.example.com');
  await expect(connect).toBeVisible();
  await expect(settings.getByLabel('Let Pilot write posts')).toBeChecked();
  await expect(settings.getByLabel('Let Pilot manage the forum')).not.toBeChecked();
  await settings.getByLabel('Let Pilot write posts').uncheck();
  await connect.click();
  await expect(settings.getByText('K7QP-2M9X')).toBeVisible();
  expect(sent.slice(-2)).toEqual([{ method: 'DELETE', path: 'servers/discourse', body: null },
    { method: 'POST', path: 'discourse', body: { site: 'https://forum.example.com', write: false, privateMessages: false } }]);

  // Approval from a poll started before Cancel cannot hide the forum's revocation warning.
  const poll = Promise.withResolvers<void>(), removing = Promise.withResolvers<Route>();
  await page.route('**/mcp/servers', async route => { await poll.promise; await route.fallback(); });
  await page.route('**/mcp/servers/discourse', route => removing.resolve(route), { times: 1 });
  await Promise.all([page.waitForRequest('**/mcp/servers'), page.clock.fastForward(2000)]);
  const cancel = settings.getByRole('button', { name: 'Cancel' });
  await cancel.click();
  const removal = await removing.promise;
  const close = settings.getByRole('button', { name: 'Close settings' });
  await expect(close).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.mouse.click(8, 8);
  await expect(settings).toBeVisible();
  approve('discourse');
  const response = page.waitForResponse('**/mcp/servers');
  poll.resolve();
  await (await response).finished();
  await expect(cancel).toBeDisabled();
  servers.pop();
  const warning = 'Pilot removed the server but the forum did not confirm revocation. Revoke Pilot’s key in your forum preferences.';
  await removal.fulfill({ status: 502, json: { error: warning } });
  await expect(settings.getByRole('alert')).toHaveText(warning);
  await expect(close).toBeEnabled();
});

test('says why a forum sign-in ended, takes an older forum’s pasted answer, and tells when a forum kept the key', async ({ page, harness }) => {
  const { servers, sent, approve } = await standIn(page);
  await page.clock.install({ time: Date.now() - 60_000 });
  await page.clock.pauseAt(Date.now());
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const address = settings.getByLabel('Forum address');
  const link = settings.getByRole('link', { name: /^Open / });
  const again = settings.getByRole('button', { name: 'Start again' });
  const calls = (count: number) => sent.slice(-count).map(({ method, path }) => method + ' ' + path);
  await open(page);
  await setExtension(settings, 'Discourse', true);
  await page.reload();
  await open(page);
  await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
  const privateMessages = settings.getByLabel('Include private messages, drafts and chat');
  await expect(privateMessages).not.toBeChecked();
  await privateMessages.check();
  const site = 'https://forum.example.com/community/p/42';
  await address.fill(site + '/t/welcome/7');
  // Losing the first list does not invalidate the link that Connect just returned.
  await page.route('**/mcp/servers', route => route.abort(), { times: 1 });
  await settings.getByRole('button', { name: 'Connect' }).click();
  await expect(link).toBeVisible();
  await expect(settings.getByRole('alert')).toContainText('Pilot will try again.');

  // A sign-in that ran out of time takes its link away, says why, and starts again under the same name.
  Object.assign(servers[0], { state: 'failed', message: 'The forum sign-in has expired. Start again in Settings → MCP.' });
  await page.clock.fastForward(2000);
  await expect(settings.getByRole('alert')).toContainText('The forum sign-in has expired.');
  await expect(link).toHaveCount(0);
  const failDelete = (query = '') => page.route('**/mcp/servers/discourse' + query, route => route.abort(), { times: 1 });
  await failDelete('?pending=1');
  await again.click();
  await expect(settings.getByRole('alert')).toHaveText('Could not reach Pilot.');
  expect(servers).toHaveLength(1);
  await again.click();
  await expect(link).toBeVisible();
  expect(calls(2)).toEqual(['DELETE servers/discourse', 'POST discourse']);

  expect(sent.at(-1)!.body).toMatchObject({ site, privateMessages: true });

  await setExtension(settings, 'Discourse', false);
  // The link and the code are gone after a reload. The list offers a new start with the same address.
  await page.reload();
  await open(page);
  const forum = settings.locator('details');
  await expect(forum.locator('summary')).toContainText('Sign-in needed · Read only');
  await forum.locator('summary').click();
  await expect(forum).toContainText('Waiting for approval on the forum.');
  await expect(forum).not.toContainText('/admin/config/mcp/access');
  await expect(forum.getByRole('button', { name: 'Read again' })).toHaveCount(0);
  // The list notices the approval by itself, so that "Start again" does not end a forum that has just connected.
  const waiting = { ...servers[0] };
  const loading = Promise.withResolvers<Route>();
  await page.route('**/assets/McpDiscourse-*.js', route => loading.resolve(route), { times: 1 });
  await again.click();
  const form = await loading.promise;
  approve('discourse');
  await page.clock.fastForward(2000);
  await expect(forum.locator('summary')).not.toContainText('Sign-in needed');
  await page.clock.fastForward(2000);
  await expect(forum.locator('summary')).toContainText('Ready');
  await form.fallback();
  await expect(forum.getByRole('button', { name: 'Read again' })).toBeEnabled();
  expect(calls(1)).toEqual(['POST discourse']);
  servers[0] = waiting;
  await forum.getByRole('button', { name: 'Read again' }).click();
  await failDelete('?pending=1');
  await again.click();
  await expect(forum.getByRole('alert')).toHaveText('Could not reach Pilot.');
  await again.click();
  await expect(address).toHaveValue(site);
  await address.fill(site + '/');
  await expect(address).toHaveAccessibleDescription('Pilot connects to ' + site);
  await expect(privateMessages).toBeChecked();
  await privateMessages.uncheck();
  expect(calls(1)).toEqual(['DELETE servers/discourse']);

  // An older forum shows an answer to paste. A wrong one ends the attempt, and the next one connects.
  await address.fill('old.example.com');
  await settings.getByRole('button', { name: 'Connect' }).click();
  const answer = settings.getByLabel('Answer from the forum');
  await expect(settings.getByText(/Pilot will run @discourse\/mcp/)).toContainText('Its key can read everything that your account can, including private messages, drafts and chat. On this system it can read everything that Pilot can');
  await expect(settings.getByText(/An admin can turn on/)).toContainText('https://old.example.com/admin/config/mcp/settings');
  const finish = settings.getByRole('button', { name: 'Finish' });
  await expect(finish).toBeDisabled();
  await answer.fill('wrong');
  await finish.click();
  await expect(settings.getByRole('alert')).toContainText('did not give Pilot a valid answer');
  await again.click();
  await answer.fill(' encrypted ');
  const cancel = settings.getByRole('button', { name: 'Cancel' });
  let prompt = '';
  page.once('dialog', dialog => { prompt = dialog.message(); return dialog.dismiss(); });
  await cancel.click();
  await expect.poll(() => prompt).toBe('Discard changes?');
  expect(calls(1)).toEqual(['POST discourse']);
  await expect(answer).toHaveValue(' encrypted ');
  // Pilot already accepted the answer. A lost list must not invite another submission or restart.
  await page.route('**/mcp/servers', route => route.abort(), { times: 1 });
  await finish.click();
  await expect(settings.getByText(/^Added discourse\./)).toBeVisible();
  await expect(answer).toHaveCount(0);
  await expect(again).toHaveCount(0);
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(true);
  await settings.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(forum.locator('summary')).toBeVisible();
  await page.clock.fastForward(2000);
  await expect(forum.locator('summary')).toContainText('Ready · Read only, with private messages · 11 tools');
  expect(sent.at(-1)).toEqual({ method: 'POST', path: 'discourse/discourse', body: { payload: 'encrypted' } });

  // Change access removes the saved program first. A lost reply leaves its key in doubt.
  const unconfirmed = 'Could not confirm removal of discourse. Revoke Pilot’s key in your forum preferences.';
  await failDelete();
  page.once('dialog', dialog => dialog.accept());
  await forum.getByRole('button', { name: 'Change access' }).click();
  await expect(forum.getByRole('alert')).toHaveText(unconfirmed);
  await expect(forum.getByRole('alert')).toBeInViewport();

  // The revocation warning must be visible even while the next list is on its way.
  const list = Promise.withResolvers<Route>();
  await page.route('**/mcp/servers', route => list.resolve(route), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await forum.getByRole('button', { name: 'Remove' }).click();
  await expect(settings.getByRole('alert')).toContainText('Revoke Pilot’s key in your forum preferences.');
  await expect(forum).toHaveCount(0);
  await expect(settings.getByRole('button', { name: 'Close settings' })).toBeEnabled();
  await (await list.promise).abort();
  await expect(settings.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(settings.getByText(/Revoke Pilot’s key/)).toBeVisible();

  // Accepting the discard ends the attempt before the list refreshes.
  await setExtension(settings, 'Discourse', true);
  await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
  await address.fill('old.example.com');
  const failList = (route: Route) => route.abort();
  await page.route('**/mcp/servers', failList);
  await settings.getByRole('button', { name: 'Connect' }).click();
  await answer.fill('unfinished');
  await failDelete();
  page.once('dialog', dialog => dialog.accept());
  await cancel.click();
  await expect(settings.getByRole('alert')).toHaveText('Could not reach Pilot.');
  await expect(answer).toHaveValue('unfinished');
  page.once('dialog', dialog => dialog.accept());
  await cancel.click();
  await expect(settings.getByText('No server yet.')).toBeVisible();
  await expect(settings.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await page.unroute('**/mcp/servers', failList);
  expect(calls(2)).toEqual(['POST discourse', 'DELETE servers/discourse']);

  // Cancel never reached Pilot, or a second tab connected under the same name after this form stopped polling.
  for (const [ended, action] of [[false, cancel], [true, again], [true, cancel]] as const) {
    await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
    await address.fill('forum.example.com');
    await settings.getByRole('button', { name: 'Connect' }).click();
    await expect(link).toBeVisible();
    if (ended) {
      servers[0].state = 'failed';
      await page.clock.fastForward(2000);
      await expect(again).toBeVisible();
    } else await failDelete();
    approve('discourse');
    await action.click();
    await expect(settings.getByRole('alert')).toContainText('To disconnect discourse, choose Remove.');
    await expect(forum.locator('summary')).toContainText('Ready');
    if (ended && action === cancel) {
      // A stale Remove button can outlive the local entry.
      servers.shift();
      await failDelete();
    }
    page.once('dialog', dialog => dialog.accept());
    await forum.getByRole('button', { name: 'Remove' }).click();
  }
  await expect(forum).toHaveCount(0);
  await expect(settings.getByRole('alert')).toHaveText(unconfirmed);
  await expect(settings.getByRole('alert')).toBeInViewport();

  // A forum with an MCP server of its own signs the owner in on its pages, in this tab. Managing the forum needs writing.
  await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
  await address.fill('new.example.com');
  await expect(settings.getByText(/Pilot asks to read/)).not.toContainText('private messages');
  await expect(privateMessages).not.toBeChecked();
  await privateMessages.check();
  await expect(settings).toContainText('Your model provider sees what Pilot reads');
  await expect(settings.getByLabel('Let Pilot write posts')).toHaveAccessibleDescription(/write posts, react, vote and mark solutions/);
  await expect(settings.getByLabel('Let Pilot manage the forum')).toHaveAccessibleDescription(/moderate.*webhooks and site settings.*Data Explorer/);
  await expect(settings.getByLabel('Let Pilot manage the forum')).toBeDisabled();
  await settings.getByLabel('Let Pilot write posts').check();
  await settings.getByLabel('Let Pilot manage the forum').check();
  await settings.getByRole('button', { name: 'Connect' }).click();
  const leave = settings.getByRole('link', { name: 'Continue to new.example.com' });
  await expect(settings.getByText(/Pilot will run @discourse\/mcp/)).toHaveCount(0);
  await expect(leave).toHaveAttribute('href', 'https://new.example.com/oauth2/mcp/authorize?state=1&scope=mcp:users:write');
  await expect(settings.getByText('Pilot asks for these rights: mcp:users:write')).toBeVisible();
  await expect(leave).not.toHaveAttribute('target');
  expect(sent.at(-1)!.body).toEqual({ site: 'https://new.example.com', write: true, privateMessages: true, admin: true });
  await page.route('https://new.example.com/**', route => route.fulfill({ status: 303, headers: { Location: harness.url + '/?settings=mcp' } }));
  Object.assign(servers[0], { message: 'Sign-in was declined. Start again to grant access.' });
  await setExtension(settings, 'Discourse', false);
  await leave.click();
  await expect(forum.locator('summary')).toContainText('Sign-in needed · Manage the forum');
  await expect(forum.getByText(/Sign-in was declined/)).toBeVisible();
  await expect(forum.getByText(/page is private/)).toContainText('https://new.example.com/admin/config/mcp/access');
  await expect(forum.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  Object.assign(servers[0], { state: 'ready', message: undefined, tools: discourseTools, connectedForum: 'https://new.example.com' });
  await forum.getByRole('button', { name: 'Read again' }).click();
  await expect(forum.locator('summary')).toContainText('Ready · Manage the forum, with private messages · 11 tools');
  await expect(forum).not.toContainText('/admin/config/mcp/access');
  await expect(settings.getByRole('button', { name: 'Discourse', exact: true })).toHaveCount(0);
  await setExtension(settings, 'Discourse', true);
  await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
  await address.fill('new.example.com/community');
  await expect(settings.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await address.fill('new.example.com/t/hello/53');
  await expect(settings.getByText(/already connected/)).toContainText('discourse');
  await expect(settings.getByRole('button', { name: 'Add another connection' })).toBeVisible();
  await address.clear();
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await forum.locator('summary').click();
  page.once('dialog', dialog => dialog.accept());
  await forum.getByRole('button', { name: 'Change access' }).click();
  await expect(settings.getByRole('alert')).toContainText('Revoke Pilot’s access in your account settings there.');
  await expect(forum).toHaveCount(0);
});

test('asks only for the Discourse client ID and lets the owner replace an expired sign-in link', async ({ page, harness, isMobile }) => {
  let unavailable = true;
  const { servers, sent } = await standIn(page, [], body => unavailable ? { status: 503, json: { error: 'Try later.' } }
    : body?.clientId ? { json: { url: 'https://manual.example.com/oauth2/mcp/authorize' } }
    : { json: { clientRequired: true, redirectUrl: harness.url + '/api/v1/mcp/callback', hint: 'Ask a forum admin for a client ID.' } });
  await page.clock.install();
  await openWorkspace(page, harness);
  if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  if (isMobile) await page.keyboard.press('Escape');
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await open(page);
  await setExtension(settings, 'Discourse', true);
  await settings.getByRole('button', { name: 'Discourse', exact: true }).click();
  await settings.getByLabel('Forum address').fill('manual.example.com');
  await settings.getByRole('button', { name: 'Connect' }).click();
  await expect(settings.getByText(/Ask a forum admin/)).toContainText('https://manual.example.com/admin/config/mcp/clients/new');
  await expect(settings.getByText(harness.url + '/api/v1/mcp/callback')).toBeVisible();
  await expect(settings.getByLabel('Client secret')).toHaveCount(0);
  const client = settings.getByLabel('Client ID'), back = settings.getByRole('button', { name: 'Back to servers' });
  const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await client.fill('mine');
  expect(await canLeave()).toBe(false);
  await page.evaluate(() => window.navigation?.back().finished?.catch(() => {}));
  await expect(page).toHaveURL(/view=archived/);
  await expect(client).toHaveValue('mine');
  await back.click(); // Playwright declines the discard.
  await expect(client).toHaveValue('mine');
  const start = settings.getByRole('button', { name: 'Sign in', exact: true });
  await start.click();
  await expect(settings.getByRole('alert')).toBeVisible();
  await back.click();
  await expect(client).toHaveValue('mine');
  unavailable = false;
  await start.click();
  const link = settings.getByRole('link', { name: 'Continue to manual.example.com' });
  await expect(link).toBeVisible();
  expect(await canLeave()).toBe(true);
  expect(sent.at(-1)).toEqual({ method: 'POST', path: 'servers/discourse/sign-in', body: { clientId: 'mine' } });
  await page.clock.fastForward(600_001);
  await expect(settings.getByRole('alert')).toContainText('sign-in link has expired');
  await expect(link).toHaveCount(0);
  await start.click();
  await expect(link).toBeVisible();
  expect(sent.at(-1)!.body).toEqual({ clientId: 'mine' });
  const old = Promise.withResolvers<Route>(), snapshot = structuredClone(servers);
  await page.route('**/mcp/servers', route => old.resolve(route), { times: 1 });
  await back.click();
  const first = await old.promise;
  await expect(settings.locator('summary')).toContainText('Sign-in needed');

  // Until this forum has a grant it stays in sign-in, even on refresh.
  await settings.locator('summary').click();
  await start.click();
  await client.fill('mine');
  await settings.getByRole('button', { name: 'Read again' }).click();
  await expect.poll(() => sent.at(-1)?.path).toBe('servers/discourse/refresh');
  const offline = settings.getByLabel('Keep in chats without web access');
  await offline.check();
  await expect(offline).toBeEnabled();
  // The list requested by Back must not undo the saved access or move focus out of the editor.
  await client.focus();
  const response = page.waitForResponse('**/mcp/servers');
  await first.fulfill({ json: { servers: snapshot } });
  await (await response).finished();
  await expect(client).toBeFocused();
  await expect(offline).toBeChecked();
  await settings.getByRole('button', { name: 'Turn off' }).click(); // Playwright declines the discard.
  await expect(client).toHaveValue('mine');
  expect(await canLeave()).toBe(false);
});

test('late setup replies cannot discard a new draft or lock a new session', async ({ page, harness }) => {
  const { sent } = await standIn(page);
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const button = (name: string) => settings.getByRole('button', { name, exact: true });
  const loading = Promise.withResolvers<Route>();
  await page.route('**/mcp/servers', route => loading.resolve(route), { times: 1 });
  await open(page);
  const oldList = await loading.promise;
  await settings.getByRole('tab', { name: 'Account' }).click();
  await button('Sign out').click();
  await signIn(page, harness.token);
  await open(page);
  await setExtension(settings, 'Discourse', true);
  await oldList.fulfill({ status: 401, json: { error: 'Expired.' } });
  for (const status of [200, 401]) {
    await button('Discourse').click();
    await settings.getByLabel('Forum address').fill('manual-' + status + '.example.com');
    await button('Connect').click();
    await settings.getByLabel('Client ID').fill('mine');
    const held = Promise.withResolvers<Route>(), path = '**/mcp/servers/*/sign-in';
    await page.route(path, route => held.resolve(route), { times: 1 });
    await button('Sign in').click();
    const request = await held.promise;
    page.once('dialog', dialog => dialog.accept());
    await button('Back to servers').click();
    await button('Add a server').click();
    const paste = settings.getByLabel('Web address, command or JSON');
    await paste.fill('https://docs.example/mcp');
    const response = page.waitForResponse(path);
    await request.fulfill({ status, json: status === 200 ? { url: 'https://forum.example/authorize' } : { error: 'Expired.' } });
    await (await response).finished();
    await button('Cancel').click(); // Playwright declines the discard.
    await expect(paste).toHaveValue('https://docs.example/mcp');
    await paste.clear();
    await button('Cancel').click();
  }

  // The first add is already on its way. Closing Settings must stop the next one.
  await button('Add a server').click();
  await settings.getByLabel('Web address, command or JSON').fill('{"one":{"url":"https://one.example"},"two":{"url":"https://two.example"}}');
  const held = Promise.withResolvers<Route>();
  await page.route('**/mcp/servers', route => held.resolve(route), { times: 1 });
  await button('Add 2 servers').click();
  const first = await held.promise;
  page.once('dialog', dialog => dialog.accept());
  await button('Close settings').click();
  await expect(settings).toHaveCount(0);
  await first.fallback();
  await open(page);
  await expect(settings.locator('summary').filter({ hasText: 'one' })).toBeVisible();
  expect(sent.filter(item => item.path === 'servers')).toHaveLength(1);
});

test('signs in to web servers that use another sign-in address or need a client, and shows the result on the way back', async ({ page, harness }) => {
  const web = (name: string): McpServerView => ({ name, source: 'settings', kind: 'web', target: 'https://' + name + '.example/mcp', state: 'signin', tools: [] });
  const redirectUrl = harness.url + '/api/v1/mcp/callback';
  const farHost = 'accounts.example.' + 'longpartofaname.'.repeat(8) + 'other.example';
  const far = { ...web('far'), tools: [{ name: 'change', title: '\u202eegnahc', asks: true }] };
  const { servers, sent } = await standIn(page, [web('docs'), web('linear'), far], (body, name) =>
    name === 'far' ? body ? { json: { url: 'https://' + farHost + '/authorize' } } : { status: 400, json: { authorizationServer: 'https://' + farHost } }
    : body?.clientId || name === 'linear' && body ? { json: { url: 'https://login.example/authorize?state=1&scope=read+%E2%80%AEadmin' } }
      : body ? { json: { clientRequired: true, redirectUrl } }
        : name === 'linear' ? { status: 400, json: { error: 'Enter the address of the authorization server this service uses.' } }
          : { status: 400, json: { authorizationServer: 'https://login.example', error: 'This server asks you to sign in at https://login.example. Confirm only if you trust this address.' } });
  await openWorkspace(page, harness);
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const row = (name: string) => settings.locator('details').filter({ has: page.locator('summary', { hasText: name }) });
  const signIn = (name: string) => row(name).getByRole('button', { name: 'Sign in', exact: true });
  const link = settings.getByRole('link', { name: 'Continue to login.example' });
  await open(page);

  // When the server names one other address, the owner confirms it with one press. Without a name the owner enters it.
  await row('linear').locator('summary').click();
  await expect(row('linear')).not.toContainText('/admin/config/mcp/access');
  await signIn('linear').click();
  await expect(row('linear').getByRole('alert')).toHaveText('Enter the address of the authorization server this service uses.');
  await row('linear').getByLabel('Sign-in address of the service').fill('https://login.example');
  await signIn('linear').click();
  await expect(link).toBeVisible();
  await row('linear').locator('summary').click();
  await row('docs').locator('summary').click();
  await signIn('docs').click();
  await expect(row('docs')).toContainText('docs signs you in at login.example, not at its own address.');
  await row('docs').getByRole('button', { name: 'Sign in at login.example' }).click();

  // A service that registers no apps gets the redirect address, and takes a client together with the confirmed address.
  await expect(row('docs').getByText(redirectUrl)).toBeVisible();
  const docs = row('docs'), offline = docs.getByLabel('Keep in chats without web access'), ask = docs.getByLabel('Ask before changes');
  await docs.getByLabel('Client ID').fill('pilot-1');
  await docs.getByLabel('Client secret').fill('s3cret');
  // Refreshing another row can replace its sign-in without affecting this one.
  servers[1].state = 'ready';
  await row('linear').locator('summary').click();
  await row('linear').getByRole('button', { name: 'Read again' }).click();
  await expect(row('linear').locator('summary')).toContainText('Ready');
  await settings.getByRole('button', { name: 'Add a server' }).click();
  for (const action of [docs.getByRole('button', { name: 'Turn off' }), docs.getByRole('button', { name: 'Read again' }), ask, offline]) {
    let prompt = '';
    page.once('dialog', dialog => { prompt = dialog.message(); return dialog.dismiss(); });
    await action.click();
    expect(prompt).toBe('Discard changes?');
  }
  await expect(ask).toBeChecked();
  await expect(offline).not.toBeChecked();
  const change = Promise.withResolvers<Route>();
  await page.route('**/mcp/servers/docs', route => change.resolve(route), { times: 1 });
  page.once('dialog', dialog => dialog.accept());
  await offline.click();
  // Don't take new input while a restart can replace the form.
  await expect(docs.getByLabel('Client ID')).toBeDisabled();
  await expect(docs.getByLabel('Client secret')).toBeDisabled();
  await expect(signIn('docs')).toBeDisabled();
  await (await change.promise).fulfill({ status: 503, json: { error: 'Try later.' } });
  await expect(docs.getByRole('alert')).toHaveText('Try later.');
  await expect(docs.getByLabel('Client ID')).toBeEditable();
  await expect(offline).not.toBeChecked();
  await settings.getByRole('button', { name: 'Close settings' }).click();
  await expect(docs.getByLabel('Client ID')).toHaveValue('pilot-1');
  await expect(docs.getByLabel('Client secret')).toHaveValue('s3cret');
  await signIn('docs').click();
  await expect(row('docs').getByText('Pilot asks for these rights: read \\u202eadmin')).toBeVisible();
  expect(sent.map(item => item.body)).toEqual([null, { authorizationServer: 'https://login.example' }, null,
    { authorizationServer: 'https://login.example' }, null, { clientId: 'pilot-1', clientSecret: 's3cret', authorizationServer: 'https://login.example' }]);

  // The end of a long host name tells whose it is, so it stays in view. A tool's title cannot turn Pilot's own mark around.
  await row('far').locator('summary').click();
  await signIn('far').click();
  const width = async (part: ReturnType<typeof row>) => (await part.boundingBox())!.width;
  const go = row('far').getByRole('button', { name: 'Sign in at ' + farHost });
  expect(await width(go)).toBeLessThan(await width(row('far')));
  await go.click();
  await expect(row('far').getByText('The service decides which rights Pilot gets.')).toBeVisible();
  expect(await width(row('far').getByRole('link', { name: 'Continue to ' + farHost }))).toBeLessThan(await width(row('far')));
  expect(await row('far').locator('small').evaluate(({ firstChild: text }) => {
    const [first, last] = [0, text!.textContent!.length - 1].map(at => { const range = document.createRange(); range.setStart(text!, at); range.setEnd(text!, at + 1); return range.getBoundingClientRect().left; });
    return first < last;
  })).toBe(true);

  // The service sends the owner back. Settings opens on the server they left for, and the mark leaves the address.
  await page.route('https://login.example/**', route => route.fulfill({ status: 303, headers: { Location: harness.url + '/?settings=mcp' } }));
  Object.assign(servers[0], { state: 'ready', tools: discourseTools });
  await link.click();
  await expect(settings.locator('details[open] summary')).toHaveText(/docs\s*Ready · 11 tools/);
  expect(new URL(page.url()).search).toBe('');

  // A lost reply leaves revocation uncertain, whether or not the removal reached Pilot.
  for (const removed of [false, true]) {
    await page.route('**/mcp/servers/docs', route => {
      if (removed) servers.shift();
      return route.abort();
    }, { times: 1 });
    page.once('dialog', dialog => dialog.accept());
    await docs.getByRole('button', { name: 'Remove' }).click();
    await expect(docs).toHaveCount(removed ? 0 : 1);
    await expect(settings.getByRole('alert')).toHaveText('Could not confirm removal of docs. Check your account settings on the service and revoke Pilot’s access if it’s still listed.');
    await expect(settings.getByRole('alert')).toBeInViewport();
  }
});
