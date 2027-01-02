import { expect, type Page, type Route } from '@playwright/test';
import type { McpServerView } from '@starbayhq/pilot-core/contracts';
import { holdSnapshot, openSnapshot, openWorkspace, seedChat, waitForApproval, offerNotes } from './actions.ts';
import { test } from './harness.ts';

test.use({ inProcess: true });

const tool = (name: string, asks = false) => ({ name, description: 'Does ' + name.replaceAll('_', ' ') + '.', asks });
const discourseTools = [...['search', 'read_topic', 'read_post', 'list_categories', 'list_tags', 'get_user', 'filter_topics', 'list_chat_channels',
  'read_upload'].map(name => tool('discourse_' + name)), tool('discourse_select_site', true), tool('discourse_create_post', true)];

async function standIn(page: Page, servers: McpServerView[] = [],
  signIn: (body: Record<string, string> | null, name: string) => { status?: number; json: object } = () => ({ json: { url: 'https://auth.example/authorize' } })) {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const view = (item: McpServerView) => item.approval === 'never'
    ? { ...item, tools: item.tools.map(tool => ({ ...tool, asks: false })) } : item;
  let asked = 0;
  // From the first request on: with its drawer closed, a phone asks again only after a minute.
  await page.route('**/conversations/activity', route => route.fulfill({ json: { waiting: [], asking: [], running: [], unread: [], mcpIssues: [{ name: 'logbook', reason: 'down' }] } }));
  await offerNotes(page);
  await page.route('**/api/v1/extensions', async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const enabled = servers.filter(s => s.state !== 'off').map(s => 'mcp.' + s.name);
    await route.fulfill({ response, json: [...await response.json(), 'pilot.mcp', ...enabled] });
  });
  await page.route('**/api/v1/mcp/**', async route => {
    const request = route.request();
    const method = request.method(), path = new URL(request.url()).pathname.split('/api/v1/mcp/')[1];
    const body = request.postDataJSON();
    const server = servers.find(item => path.split('/')[1] === item.name);
    if (path === 'term-llm') return route.fulfill({ json: { found: false } });
    if (method !== 'GET') sent.push({ method, path, body });
    if (method === 'GET') {
      if (++asked % 2 === 0) for (const item of servers) if (item.state === 'starting') {
        Object.assign(item, { state: 'ready', tools: discourseTools });
      }
    } else if (path === 'servers') {
      if (servers.some(item => item.name === body.name)) return route.fulfill({ status: 409, json: { error: 'This MCP server name is already taken.' } });
      const web = 'url' in body.entry;
      servers.push({ name: body.name, source: 'settings', kind: web ? 'web' : 'program', state: 'starting', tools: [],
        target: web ? body.entry.url : [body.entry.command, ...body.entry.args].join(' '), unconfined: web ? undefined : true, secrets: Object.keys(body.entry.env ?? body.entry.headers ?? {}) });
      return route.fulfill({ status: 201, json: servers.at(-1) });
    } else if (path.endsWith('/sign-in')) return route.fulfill(signIn(body, server!.name));
    else if (!server) return route.fulfill({ status: 404, json: { error: 'MCP server not found.' } });
    else if (method === 'DELETE') {
      servers.splice(servers.indexOf(server!), 1);
    } else if (method === 'PATCH') {
      const { enabled, approval, ...rest } = body;
      Object.assign(server!, rest, enabled !== undefined && { state: enabled ? 'starting' : 'off' },
        approval !== undefined && { approval: approval ?? undefined });
    }
    return route.fulfill({ json: method === 'PATCH' ? view(server!) : { servers: servers.map(view), unconfined: true } });
  });
  return { servers, sent };
}

const open = (page: Page) => page.locator('footer').getByRole('button', { name: 'Open MCP servers' }).click();

test('keeps a permission with an approval only after the passkey', async ({ page, harness }) => {
  const snapshot = await seedChat(page, harness, 'Morning news');
  snapshot.status = 'running';
  snapshot.liveTools = [{ name: 'mcp__logbook__write', status: 'sleeping', output: '', approval: { taskId: '7', park: 1, external: true, arguments: '{"path":"Daily/News.md"}',
    remember: { label: 'Don’t ask again in this folder.', value: 'Daily', note: 'Subfolders count too.' } } }];
  await holdSnapshot(page, snapshot);
  await page.route('**/api/v1/access', route => route.fulfill({ json: { mode: 'passkey' } }));
  const actions: unknown[] = [];
  await page.route('**/passkeys/change/*', route => {
    actions.push(route.request().url().endsWith('options') ? route.request().postDataJSON() : 'verify');
    return route.fulfill({ json: { challenge: 'dGVzdA' } });
  });
  await page.addInitScript(() => {
    let cancel = true;
    Object.defineProperty(navigator.credentials, 'get', { value: async () => {
      if (cancel) { cancel = false; throw new DOMException('Cancelled', 'NotAllowedError'); }
      const rawId = new ArrayBuffer(1);
      return { id: 'AA', rawId, type: 'public-key', getClientExtensionResults: () => ({}),
        response: { authenticatorData: rawId, clientDataJSON: rawId, signature: rawId } };
    } });
  });
  await page.route('**/workspace-approvals/7', route => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.clock.install();
  await page.goto(harness.url + '/chats/' + snapshot.id);
  const card = page.getByRole('region', { name: 'Workspace approval' }), approve = card.getByRole('button', { name: 'Approve' });
  await expect(card.locator('label code.exact')).toHaveText('Daily');
  await card.getByRole('checkbox', { name: /Don’t ask again/ }).check();
  await waitForApproval(approve);
  await approve.click();
  await expect(card.getByRole('alert')).toContainText('canceled');
  await waitForApproval(approve);
  await approve.click();
  await expect.poll(() => actions).toEqual([{ mcp: true }, { mcp: true }, 'verify', { allow: true, park: 1, remember: true }]);
});

test('shows the full address and explains the approval for a page read after MCP use', async ({ page, harness }) => {
  const snapshot = await seedChat(page, harness, 'Forum guide');
  const url = 'https://docs.example.org/help/guide?search=private+text&lang=en';
  snapshot.status = 'running';
  snapshot.liveTools = [{ name: 'read_url', status: 'sleeping', output: '',
    approval: { taskId: '7', park: 1, external: true, arguments: JSON.stringify({ url }) } }];
  await openSnapshot(page, harness, snapshot, 'static');
  const card = page.getByRole('region', { name: 'Workspace approval' });
  await expect(card).toContainText('This chat has used an MCP server');
  await expect(card).toContainText('check that the address contains no private text');
  await expect(card.locator('.request')).toHaveText('url: "' + url + '"');
});

test('adds a pasted server and shows what works', async ({ page, harness }) => {
  const { sent } = await standIn(page, [{ name: 'logbook', source: 'file', kind: 'web', target: 'http://127.0.0.1:4100/mcp', state: 'down',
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
  await expect(settings.getByRole('button', { name: 'Add a server' })).toBeVisible();
  await expect(row('logbook').locator('summary')).toContainText('Not reachable · 1 tool · none ask first · from Pilot’s configuration');
  await row('logbook').locator('summary').click();
  await expect(row('logbook')).toContainText('Change it there, then restart Pilot.');
  await expect(row('logbook').getByRole('button', { name: 'Remove' })).toHaveCount(0);
  await settings.getByRole('button', { name: 'Close settings' }).click();

  // The quick switcher opens the field that takes anything.
  await page.getByRole('button', { name: 'Open quick switcher' }).click();
  await page.getByRole('combobox').fill('mcp');
  await page.getByRole('option', { name: 'Add an MCP server' }).click();
  const paste = settings.getByLabel('Web address, command or JSON');
  await expect(paste).toBeFocused();
  await expect(add).toBeDisabled();
  await paste.fill('Discourse');
  await expect(settings.getByText(/turn on Discourse in Settings → Add-ons/)).toBeVisible();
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
});

test('keeps a typed client ID and replaces an expired sign-in link', async ({ page, harness }) => {
  let unavailable = true;
  const { servers } = await standIn(page, [{ name: 'tickets', source: 'settings', kind: 'web', target: 'https://tickets.example/mcp', state: 'signin', tools: [] }],
    body => unavailable && body ? { status: 503, json: { error: 'Try later.' } } : body?.clientId ? { json: { url: 'https://tickets.example/authorize' } }
      : { json: { clientRequired: true, redirectUrl: harness.url + '/api/v1/mcp/callback' } });
  await page.clock.install();
  await openWorkspace(page, harness);
  await page.getByRole('button', { name: 'Archived', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await open(page);
  await settings.locator('summary').click();
  const start = settings.getByRole('button', { name: 'Sign in', exact: true }), client = settings.getByLabel('Client ID');
  await start.click();
  const canLeave = () => page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await client.fill('mine');
  expect(await canLeave()).toBe(false);
  await page.evaluate(() => window.navigation?.back().finished?.catch(() => {}));
  await expect(page).toHaveURL(/view=archived/);
  await settings.getByRole('button', { name: 'Turn off' }).click(); // Playwright declines the discard.
  await expect(client).toHaveValue('mine');
  await start.click();
  await expect(settings.getByRole('alert')).toHaveText('Try later.');
  unavailable = false;
  await start.click();
  const link = settings.getByRole('link', { name: 'Continue to tickets.example' });
  await expect(link).toBeVisible();
  expect(await canLeave()).toBe(true);
  await page.clock.fastForward(600_001);
  await expect(settings.getByRole('alert')).toContainText('sign-in link has expired');
  await expect(link).toHaveCount(0);
  await start.click();
  await expect(link).toBeVisible();

  // A list from before a change must not undo it.
  const old = Promise.withResolvers<Route>(), snapshot = structuredClone(servers);
  await page.route('**/mcp/servers', route => old.resolve(route), { times: 1 });
  await settings.getByRole('button', { name: 'Add a server' }).click();
  await settings.getByRole('button', { name: 'Cancel' }).click();
  const first = await old.promise, offline = settings.getByLabel('Keep in chats without web access');
  await settings.locator('summary').click();
  await offline.check();
  await expect(offline).toBeEnabled();
  const response = page.waitForResponse('**/mcp/servers');
  await first.fulfill({ json: { servers: snapshot } });
  await (await response).finished();
  await expect(offline).toBeEnabled();
  await expect(offline).toBeChecked();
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
