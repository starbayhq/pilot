import { expect, type Page, type Route } from '@playwright/test';
import { holdSnapshot, openSnapshot, openWorkspace, refreshSnapshot, send } from './actions.ts';
import { test } from './harness.ts';

// Quote and Save note see a selection only after Pilot knows which extensions the host has. A reply can arrive before that.
async function loadExtensions(page: Page, open: () => Promise<unknown>) {
  const listed = page.waitForResponse('**/api/v1/extensions');
  await open();
  await (await listed).finished();
}

test('keeps the new-chat readout and message box in view on short screens', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  const home = page.locator('.eclipse-home');
  await expect(home.getByRole('button', { name: 'Enabled features' })).toBeVisible();
  for (const [width, height] of [[320, 480], [393, 695], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await expect(home.getByRole('heading', { name: 'runtime' })).toBeInViewport({ ratio: 1 });
    await expect(home.getByRole('heading', { name: 'workspace' })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.locator('main .transcript')).toHaveJSProperty('scrollTop', 0);
  }
});

test('keeps focus inside Enabled features and restores it without sending a draft', async ({ page, harness, message }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await openWorkspace(page, harness);
  await message.fill('Unsent draft');
  const trigger = page.getByRole('button', { name: 'Enabled features' });
  await trigger.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Enabled features' });
  await expect(dialog.getByRole('button', { name: 'Close features' })).toBeFocused();
  // The dialog takes focus before the server's list makes it scrollable.
  await expect.poll(() => dialog.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.keyboard.press('PageDown');
  await expect.poll(() => dialog.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(message).not.toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('heading', { name: 'Chat interface' })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(message).toHaveValue('Unsent draft');
});

test('Eclipse starts in Starship Dawn and restores saved choices after a browser opt-out', async ({ page, harness, isMobile, message }) => {
  const root = page.locator('html');
  const showSidebar = page.getByRole('button', { name: 'Show sidebar', exact: true });
  const home = page.getByRole('heading', { name: 'What are we working on?' });
  const palettes = page.locator('meta[name="pilot-theme"][data-extension="eclipse"]');
  const requests: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/api/v1/extensions')) requests.push(request.url());
  });
  async function toggle(enabled: boolean) {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(settings.getByRole('tab', { name: 'Skills' })).toBeVisible();
    if (enabled) expect(requests).toEqual([harness.url + '/api/v1/extensions']);
    await settings.getByRole('tab', { name: 'Extensions' }).click();
    const eclipse = settings.getByRole('checkbox', { name: 'Eclipse', exact: true });
    await expect(eclipse).toBeChecked({ checked: !enabled });
    await eclipse.setChecked(enabled);
    await settings.getByRole('button', { name: 'Reload to apply' }).click();
  }

  await openWorkspace(page, harness);
  await expect(home).toBeInViewport();
  await expect(showSidebar).toBeVisible();
  await expect(root).toHaveAttribute('data-mode', 'dark');
  await expect(root).toHaveAttribute('data-dark-theme', 'eclipse-starship-dawn');
  await expect(root).toHaveAttribute('data-light-theme', 'eclipse-starship-day');
  await expect(root).toHaveAttribute('data-palette', 'eclipse-starship-dawn');
  await expect(root).toHaveCSS('background-color', 'rgb(30, 40, 43)');
  await expect(root).toHaveAttribute('data-eclipse-ui-font', 'instrument-sans');
  await expect(root).toHaveAttribute('data-eclipse-chat-font', 'instrument-sans');
  await expect(root).not.toHaveAttribute('data-eclipse-size');
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  const palette = (name: string) => appearance.getByRole('radio', { name, exact: true });
  await expect(palette('Default')).toHaveCount(0);
  await expect(palette('Starship Dawn')).toBeChecked();
  await expect(palette('Starship')).toHaveCount(0);
  await expect(palette('Everforest')).toBeVisible();
  await expect(palette('Starship Day')).toBeChecked();
  await expect(palette('Tokyo Night')).toBeVisible();
  await expect(palette('Flexoki Light')).toBeVisible();
  const modes = appearance.getByRole('group', { name: 'Color mode', exact: true });
  await expect(modes.getByRole('radio', { name: 'Dark', exact: true })).toBeChecked();
  await modes.getByRole('radio', { name: 'System', exact: true }).check();
  await expect(root).toHaveAttribute('data-mode', 'system');
  await expect(root).toHaveAttribute('data-palette', isMobile ? 'eclipse-starship-dawn' : 'eclipse-starship-day');
  await expect(root).toHaveCSS('background-color', isMobile ? 'rgb(30, 40, 43)' : 'rgb(255, 248, 233)');
  await palette('Kanagawa').check();
  await appearance.getByText('Eclipse preferences').click();
  await appearance.getByRole('combobox', { name: 'UI font' }).selectOption('jetbrains');
  await appearance.getByRole('combobox', { name: 'Chat font' }).selectOption('system');
  const showHome = appearance.getByRole('checkbox', { name: 'Show Eclipse home panel' });
  await showHome.uncheck();
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(showSidebar).toBeVisible();
  await showHome.check();
  await expect(home).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(root).toHaveAttribute('data-palette', 'eclipse-kanagawa');
  await expect(root).toHaveAttribute('data-eclipse-ui-font', 'jetbrains');
  await expect(root).toHaveAttribute('data-eclipse-chat-font', 'system');

  requests.length = 0;
  await toggle(false);
  await expect(page.getByRole('heading', { name: 'New conversation' })).toBeVisible();
  await expect(home).toHaveCount(0);
  expect(requests).toEqual([]);
  // Files needs the host list even when the browser has no Eclipse commands or panels.
  await page.route(harness.url + '/api/v1/extensions', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: [...await response.json(), 'mcp.logbook'] });
  }, { times: 1 });
  await send(page, '/files');
  await expect(page.getByRole('link', { name: 'Open Logbook' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Notes' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(root).not.toHaveAttribute('data-palette');
  await expect(root).not.toHaveAttribute('data-eclipse-ui-font');
  await expect(root).not.toHaveAttribute('data-eclipse-chat-font');
  await expect(message).toHaveCSS('font-family', /Instrument Sans/);
  await expect(palettes).toHaveCount(0);
  await message.fill('/notes');
  await expect(page.getByRole('listbox', { name: 'Slash commands' })).toHaveCount(0);
  await message.clear();
  await toggle(true);
  await expect(home).toBeVisible();
  await expect(showSidebar).toBeVisible();
  await expect(root).toHaveAttribute('data-palette', 'eclipse-kanagawa');
  await expect(root).toHaveCSS('font-family', /JetBrains Mono/);
  await expect(message).toHaveCSS('font-family', /^system-ui/);
});

test('accent text stays readable in every bundled theme', async ({ page, harness }) => {
  await openWorkspace(page, harness);
  await send(page, 'Hello');
  await expect(page).toHaveURL(/chats\/\d+/);
  const chat = await page.request.get(harness.url + '/api/v1/conversations/' + new URL(page.url()).pathname.split('/').at(-1));
  await holdSnapshot(page, { ...await chat.json(), messages: [
    { id: '1.0', role: 'user', text: 'See the plan.', attachments: [{ id: 'plan', name: 'plan.pdf', mimeType: 'application/pdf' }] },
    { id: '2.0', role: 'assistant', text: 'Read [the notes](https://example.com).' }
  ] });
  await page.reload();
  await expect(page.locator('.markdown a')).toBeVisible();
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  const contrast = (selector: string) => page.locator(selector).first().evaluate(element => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const layers: string[] = [];
    for (let parent: Element | null = element; parent; parent = parent.parentElement) layers.unshift(getComputedStyle(parent).backgroundColor);
    const luminance = (colors: string[]) => {
      for (const color of colors) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
      const [red, green, blue] = [...context.getImageData(0, 0, 1, 1).data].map(value => {
        value /= 255;
        return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
      });
      return .2126 * red + .7152 * green + .0722 * blue;
    };
    const [low, high] = [luminance(layers), luminance([...layers, getComputedStyle(element).color])].sort((a, b) => a - b);
    return (high + .05) / (low + .05);
  });
  for (const mode of ['Light', 'Dark']) {
    await appearance.getByRole('radio', { name: mode, exact: true }).check();
    const themes = appearance.getByRole('group', { name: new RegExp('^' + mode + ' theme') }).getByRole('radio');
    await expect.poll(() => themes.count()).toBeGreaterThan(1);
    for (const theme of await themes.all()) {
      await theme.check();
      const palette = await page.locator('html').getAttribute('data-palette');
      for (const text of ['.markdown a', '.sent-files a', '.choice:has(:checked)']) {
        expect.soft(await contrast(text), palette + ' ' + text).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

test('changes the assistant’s name and both fonts, while code stays in JetBrains Mono', async ({ page, harness, message }) => {
  await openWorkspace(page, harness);
  const rename = page.getByRole('button', { name: /Rename your assistant/ });
  await expect(rename).toHaveText('Pilot · give it a name');
  await rename.click();
  const editor = page.getByRole('textbox', { name: 'Assistant name' });
  await expect(editor).toBeFocused();
  await editor.fill('W'.repeat(40));
  await editor.press('Enter');
  await expect(rename).toHaveText('W'.repeat(40));
  const lastLine = (await rename.locator('bdi').boundingBox())!;
  expect(lastLine.y + lastLine.height).toBeLessThanOrEqual((await page.locator('.runtime dt').nth(1).boundingBox())!.y + 1);
  await rename.click();
  await editor.fill('  Ada 🌙  ');
  await editor.press('Enter');
  await expect(rename).toHaveText('Ada 🌙');
  await send(page, 'Try *reading* `example`.');
  const reply = page.locator('.transcript .markdown');
  const prompt = page.locator('article.user .plain');
  const speaker = page.locator('article.user .speaker');
  await expect(reply.locator('code')).toHaveText('example');
  for (const text of [message, prompt, reply]) {
    await expect(text).toHaveCSS('font-family', /Instrument Sans/);
    await expect(text).toHaveCSS('font-size', '16px');
  }
  await expect(speaker).toHaveCSS('font-family', /Instrument Sans/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
  const appearance = page.getByRole('dialog', { name: 'Appearance' });
  await page.getByRole('button', { name: 'Appearance', exact: true }).click();
  await appearance.getByText('Eclipse preferences').click();
  await appearance.getByRole('combobox', { name: 'UI font' }).selectOption({ label: 'DM Sans' });
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply).toHaveCSS('font-family', /Instrument Sans/);
  await appearance.getByRole('combobox', { name: 'Chat font' }).selectOption({ label: 'Literata' });
  await expect(reply).toHaveCSS('font-family', /Literata/);
  await expect(prompt).toHaveCSS('font-family', /Literata/);
  await expect(message).toHaveCSS('font-family', /Literata/);
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
  // A computed font stack alone also passes when the browser falls back to a local font.
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return Array.from(document.fonts).filter(face => face.status === 'loaded').map(face => face.family);
  });
  expect(loaded).toEqual(expect.arrayContaining(['Instrument Sans', 'Literata', 'DM Sans', 'JetBrains Mono']));
  await page.keyboard.press('Escape');
  const name = page.locator('.assistant-name .name');
  await expect(name).toHaveText('Ada 🌙');
  await page.keyboard.press('Control+k');
  await page.getByRole('combobox', { name: 'Search chats, actions and commands' }).fill('rename');
  await page.getByRole('option', { name: 'Rename your assistant' }).click();
  await expect(editor).toHaveValue('Ada 🌙');
  await editor.fill('Ada Lovelace');
  await editor.press('Enter');
  await expect(name).toHaveText('Ada Lovelace');
  await loadExtensions(page, () => page.reload());
  await expect(name).toHaveText('Ada Lovelace');
  // It has a line of its own beside the logo, also where the logo alone stands for Pilot.
  expect((await name.boundingBox())!.width).toBeGreaterThan(40);
  await page.locator('.transcript-flow').evaluate(node => getSelection()!.selectAllChildren(node));
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(message).toHaveValue(/\*\*You:\*\*[^]*\*\*Ada Lovelace:\*\*/);
  await expect(speaker).toHaveCSS('font-family', /DM Sans/);
  await expect(reply).toHaveCSS('font-family', /Literata/);
  await expect(reply.locator('code')).toHaveCSS('font-family', /JetBrains Mono/);
});

test('unavailable palette selections fall back per scheme without resetting preferences', async ({ page, harness, message, isMobile }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pilot.eclipse.appearance', JSON.stringify({ uiFont: 'fira', chatFont: 'fira', size: 'compact' }));
    localStorage.setItem('pilot.appearance', JSON.stringify({
      darkTheme: 'unavailable', lightTheme: 'eclipse-flexoki-light', mode: 'dark', corners: 'rounded'
    }));
  });
  await openWorkspace(page, harness);
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-palette', 'eclipse-starship-dawn');
  await expect(root).toHaveAttribute('data-light-theme', 'eclipse-flexoki-light');
  await expect(root).toHaveAttribute('data-mode', 'dark');
  await expect(root).toHaveAttribute('data-corners', 'rounded');
  await expect(root).toHaveCSS('font-family', /Fira Code/);
  await expect(message).toHaveCSS('font-family', /Fira Code/);
  await expect(root).toHaveAttribute('data-eclipse-size', 'compact');
  if (isMobile) {
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(message).toHaveCSS('font-size', '16px');
    await expect(page.getByRole('searchbox', { name: 'Search chats' })).toHaveCSS('font-size', '16px');
  }
});

test('Eclipse saves, searches and inserts notes, including interactive Markdown tasks', async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  await message.fill('/new-note');
  await page.getByRole('option', { name: /\/new-note/ }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveCSS('font-family', /JetBrains Mono/);
  await editor.fill('# Packing list\n- [ ] Check **tickets**\n- [x] Bring passport');
  await notes.getByRole('button', { name: 'Preview' }).click();
  await expect(notes.getByRole('button', { name: 'Wrap code lines' })).toHaveCount(0);
  await expect(notes.getByText('tickets', { exact: true })).toHaveCSS('font-family', /Instrument Sans/);
  await notes.getByText('tickets', { exact: true }).click();
  await expect(notes.getByRole('checkbox', { name: 'Check tickets' })).toBeChecked();
  await notes.getByRole('checkbox', { name: 'Bring passport' }).press('Space');
  await expect(notes.getByRole('checkbox', { name: 'Bring passport' })).not.toBeChecked();
  await expect(notes.getByText('Saved', { exact: true })).toBeVisible();
  await notes.getByRole('button', { name: 'Close sidebar' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Show sidebar', exact: true })).toBeVisible();
  await message.fill('Review this');
  await message.press('Control+k');
  await page.getByRole('combobox', { name: /Search chats/ }).fill('Packing');
  await page.getByRole('option', { name: 'Packing list', exact: true }).click();
  await expect(notes.getByRole('region', { name: 'Note preview' })).toBeFocused();
  const insert = notes.getByRole('button', { name: 'Insert into message' });
  await insert.click();
  if (isMobile) await expect(notes).toBeHidden();
  await expect(message).toHaveValue('Review this\n\n# Packing list\n- [x] Check **tickets**\n- [ ] Bring passport');
  await expect(message).toBeFocused();
  if (!isMobile) return;

  await send(page, 'Other chat');
  await page.locator('.transcript .markdown').waitFor();
  await send(page, '/new');
  await page.getByRole('button', { name: 'Show sidebar', exact: true }).click();
  await notes.getByRole('button', { name: 'Edit', exact: true }).click();
  const save = Promise.withResolvers<Route>();
  await page.route('**/extensions/eclipse/notes/*', route => save.resolve(route), { times: 1 });
  await editor.fill('Private note');
  await insert.click();
  await page.goBack();
  // Back belongs to Notes while the save is pending. Insert still belongs to New chat.
  await expect(page).toHaveURL(/\/chats\/new$/);
  await (await save.promise).continue();
  await notes.waitFor({ state: 'hidden' });
  await expect(message).toHaveValue('Private note');
  await page.goBack();
  await page.locator('.transcript .markdown').waitFor();
  await expect(message).toHaveValue('');
});

test('opening Notes leaves room for chat and preserves the preferred sidebar width', async ({ page, harness }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openWorkspace(page, harness);
  await send(page, 'Check the reading layout');
  await expect(page.locator('.transcript .markdown')).toBeVisible();
  const sidebar = page.getByRole('separator', { name: 'Sidebar width' });
  const preferred = (await sidebar.getAttribute('aria-valuemax'))!;
  await sidebar.press('End');
  await expect(sidebar).toHaveAttribute('aria-valuenow', preferred);
  await page.getByRole('button', { name: 'Show sidebar', exact: true }).click();
  await page.getByRole('tab', { name: 'Notes' }).click();
  await page.getByRole('separator', { name: 'Resize side panel' }).press('End');
  await expect(sidebar).not.toHaveAttribute('aria-valuenow', preferred);
  await expect.poll(() => page.locator('.work').evaluate(el => el.clientWidth)).toBeGreaterThanOrEqual(360);
  const title = (await page.locator('.work > header h1').boundingBox())!;
  const picker = (await page.locator('.work > header .workspace-chip').boundingBox())!;
  expect(title.width).toBeGreaterThan(0);
  expect(title.x + title.width).toBeLessThanOrEqual(picker.x);
  for (const element of ['.work > header', '.controls', '.runtime-chip']) {
    expect(await page.locator(element).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(sidebar).toHaveAttribute('aria-valuenow', preferred);
});

test('Notes preview wraps long code by default and remembers the choice without editing the note', async ({ page, harness, message, isMobile }) => {
  await openWorkspace(page, harness);
  await message.fill('/new-note');
  await page.getByRole('option', { name: /\/new-note/ }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  const editor = notes.getByRole('textbox', { name: 'Note', exact: true });
  const body = '# Example\n\n```sh\n  echo ' + 'abcdef'.repeat(30) + '\n```';
  await editor.fill(body);
  await notes.getByRole('button', { name: 'Preview' }).click();
  const wrap = notes.getByRole('button', { name: 'Wrap code lines' });
  const code = notes.locator('pre');
  const overflows = () => code.evaluate(pre => pre.scrollWidth > pre.clientWidth);
  await expect(wrap).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(overflows).toBe(false);
  await wrap.click();
  await expect.poll(overflows).toBe(true);
  await expect(notes.getByText('Saved', { exact: true })).toBeVisible();
  await page.reload();
  // On a phone, notes would cover the chat, so they stay closed.
  if (isMobile) await page.getByRole('button', { name: 'Show sidebar', exact: true }).click();
  await expect(wrap).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(overflows).toBe(true);
  await wrap.press('Space');
  await expect.poll(overflows).toBe(false);
  await notes.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(wrap).toHaveCount(0);
  await expect(editor).toHaveValue(body);
});

test('quotes selected Markdown above the draft without sending or dropping attachments', async ({ page, harness, message }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await loadExtensions(page, () => openWorkspace(page, harness));
  await send(page, 'Use *this section*\n\nRun `pnpm build`.');
  const reply = page.locator('.transcript [data-message-id] .markdown');
  await expect(reply.locator('code')).toHaveText('pnpm build');
  await message.fill('Which files change?');
  await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Build notes')
  });
  const attachment = page.getByRole('button', { name: 'Remove notes.txt' });
  await expect(attachment).toBeVisible();
  await reply.scrollIntoViewIfNeeded();
  await reply.evaluate(node => document.getSelection()!.selectAllChildren(node));
  const quote = page.getByRole('button', { name: 'Quote', exact: true });
  await expect(quote).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Save note', exact: true })).toBeInViewport({ ratio: 1 });
  const overlap = await quote.evaluate(button => {
    const text = getSelection()!.getRangeAt(0).getBoundingClientRect();
    const bar = button.getBoundingClientRect();
    return bar.bottom > text.top && bar.top < text.bottom;
  });
  expect(overlap).toBe(false);
  await quote.click();
  await expect(message).toBeFocused();
  await expect(message).toHaveValue('> Local echo: Use _this section_\n>\n> Run `pnpm build`.\n\nWhich files change?');
  await expect(attachment).toBeVisible();
  await expect(quote).toHaveCount(0);
  await expect(page.locator('.transcript article.user')).toHaveCount(1);
});

test('restores Quote on return to a selection and discards the previous quote immediately', async ({ page, harness, message }) => {
  await loadExtensions(page, () => openWorkspace(page, harness));
  await send(page, Array.from({ length: 60 }, (_, i) => 'Paragraph ' + i).join('\n\n'));
  const paragraphs = page.locator('.transcript article .markdown p');
  await expect(paragraphs).toHaveCount(60);
  const selected = paragraphs.nth(30);
  await selected.scrollIntoViewIfNeeded();
  await selected.evaluate(node => getSelection()!.selectAllChildren(node));
  const quote = page.getByRole('button', { name: 'Quote', exact: true });
  await expect(quote).toBeVisible();
  await selected.evaluate(node => {
    const pane = node.closest('.transcript')!;
    pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().bottom - 10;
  });
  await expect(quote).toBeHidden();
  await selected.scrollIntoViewIfNeeded();
  await expect(quote).toBeVisible();
  await paragraphs.nth(31).evaluate(node => {
    getSelection()!.selectAllChildren(node);
    document.dispatchEvent(new Event('selectionchange'));
    document.querySelector<HTMLButtonElement>('.save-clip button')?.click();
  });
  await quote.click();
  await expect(message).toHaveValue('> Paragraph 31\n\n');
});

test('saves one note on retry after a lost response and scrolling the selection out of view', async ({ page, harness }) => {
  await loadExtensions(page, () => openWorkspace(page, harness));
  await send(page, 'Example\n\n```text\nwide ' + 'x'.repeat(450) + '\n```');
  const endpoint = harness.url + '/api/v1/extensions/eclipse/notes';
  await page.route(endpoint, async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  const code = page.locator('.transcript .markdown pre');
  await code.scrollIntoViewIfNeeded();
  await code.locator('code').evaluate(n => getSelection()!.setBaseAndExtent(n.firstChild!, 0, n.firstChild!, 4));
  const save = page.getByRole('button', { name: 'Save note', exact: true });
  await save.click();
  await expect(page.locator('.save-clip [role=alert]')).toBeVisible();
  await code.evaluate(n => n.scrollLeft = n.scrollWidth);
  await expect(save).toBeHidden();
  await code.evaluate(n => n.scrollLeft = 0);
  await save.click();
  await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('```text\nwide\n```');
  expect((await (await page.request.get(endpoint)).json()).total).toBe(1);
});

test('saving a selection preserves tables, code and the link to the source message', async ({ page, harness, isMobile }) => {
  await loadExtensions(page, () => openWorkspace(page, harness));
  const text = 'Remember this\n\n| Step | Command |\n| --- | --- |\n| Test | `pnpm test` |\n\n```bash\npnpm build  # Build the UI\n```';
  await send(page, text);
  const reply = page.locator('.transcript [data-message-id] .markdown');
  await expect(reply.locator('.code-comment')).toHaveText('# Build the UI');
  const source = await reply.evaluate(node => {
    const selection = document.getSelection()!;
    selection.selectAllChildren(node);
    return location.href + '#message-' + node.closest('article')!.dataset.messageId;
  });
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  await expect(notes.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('Local echo: ' + text);
  await expect(notes.getByRole('textbox', { name: 'Note', exact: true })).toBeFocused();
  await expect(notes.getByRole('link')).toHaveAttribute('href', source);
  await notes.getByRole('link').click();
  await expect(page).toHaveURL(source);
  await expect(notes).toBeVisible({ visible: !isMobile });
});

test('saves a selection to Logbook or Notes when Pilot is connected to Logbook', async ({ page, harness, message }) => {
  await page.route(harness.url + '/api/v1/extensions', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: [...await response.json(), 'mcp.logbook'] });
  });
  const sent: { id: string; body: string; source: object }[] = [];
  await page.route(harness.url + '/api/v1/extensions/mcp.logbook/notes', route => {
    sent.push(route.request().postDataJSON());
    return sent.length === 1 ? route.fulfill({ status: 502, json: { error: 'Could not save to Logbook.' } })
      : route.fulfill({ status: 201, json: { url: 'https://logbook.example/note/Logs/one.md' } });
  });
  await openWorkspace(page, harness);
  // A tab shows something in place. Logbook is a link in Files, which has a tab here only because it was asked for.
  await send(page, '/files');
  const files = page.getByRole('tabpanel', { name: 'Files' });
  const logbook = files.getByRole('link');
  const openLogbook = new URL(harness.url + '/api/v1/extensions/mcp.logbook/open');
  await expect(logbook).toHaveText('Open Logbook');
  await expect(logbook).toHaveAttribute('href', openLogbook.pathname);
  await expect(logbook).toHaveAttribute('target', '_blank');
  await expect(page.getByRole('tab')).toHaveText(['Files', 'Info', 'Notes']);
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await send(page, 'Keep this');
  const reply = page.locator('.transcript [data-message-id] .markdown');
  await expect(reply).toHaveText('Local echo: Keep this');
  await reply.evaluate(node => getSelection()!.selectAllChildren(node));
  await expect(page.getByRole('button', { name: 'Quote', exact: true })).toBeVisible();
  const save = page.getByRole('button', { name: 'Save to Logbook', exact: true });
  await save.click();
  await expect(page.locator('.save-clip [role=alert]')).toHaveText('Could not save to Logbook.');
  await save.click();
  const link = page.getByRole('link', { name: 'Saved. Open in Logbook' });
  await expect(link).toHaveAttribute('href', 'https://logbook.example/note/Logs/one.md');
  await expect(link).toBeInViewport({ ratio: 1 });
  await expect(page.locator('.save-clip [role=alert]')).toHaveCount(0);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]).toMatchObject({ body: 'Local echo: Keep this', source: { url: expect.stringContaining('#message-') } });
  const notebook = page.getByRole('dialog', { name: 'Notes', exact: true });
  await expect(notebook).toBeHidden();
  const own = () => page.request.get(harness.url + '/api/v1/extensions/eclipse/notes').then(async response => (await response.json()).total);
  expect(await own()).toBe(0);
  // The same selection can go to Notes too.
  await expect(page.getByRole('button', { name: 'Save note', exact: true })).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await expect(notebook.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('Local echo: Keep this');
  expect(await own()).toBe(1);
  expect(sent).toHaveLength(2);
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await message.fill('/notes');
  await message.press('Enter');
  await expect(notebook).toBeVisible();
  await page.getByRole('button', { name: 'Close sidebar' }).click();
  await page.context().route(openLogbook.href, route => route.fulfill({ body: 'Logbook' }));
  const opened = page.context().waitForEvent('page');
  await message.fill('/logbook');
  await message.press('Enter');
  await expect(await opened).toHaveURL(openLogbook.href);
  await (await opened).close();
  await message.fill('/handoff');
  await message.press('Enter');
  await expect(message).toHaveValue(/^Write a handoff note[^]*Save it as a new note in Logbook[^]*write it in your reply\.$/);

  // The file pages include notes outside the loaded chat. A saved note stays saved even after a later read.
  const chat = await (await page.request.post(harness.url + '/api/v1/conversations', { headers: { Origin: harness.origin }, data: { title: 'Brief' } })).json();
  const read = { path: 'Daily/Old brief.md', saved: false, timestamp: Date.now() - 120_000 };
  const notes = [read];
  chat.messages.push({ id: '41.0', role: 'tool', name: 'mcp__logbook__read', text: 'Old brief' });
  await page.route('**/conversations/' + chat.id + '/files*', route => route.fulfill({ json: route.request().url().endsWith('?probe=1') ? { found: true } : {
    files: [], ...route.request().url().endsWith('?before=20.0')
      ? { notes: [{ ...read, saved: true, timestamp: read.timestamp - 480_000 }] } : { notes, before: '20.0' }
  } }));
  await openSnapshot(page, harness, chat);
  await page.getByRole('button', { name: 'Show sidebar' }).click();
  await page.getByRole('tab', { name: 'Files' }).click();
  await expect(logbook.first()).toHaveText(/Old brief\s*Read by Pilot · in Daily · 2m/);
  await files.getByRole('button', { name: 'Look further back' }).click();
  await expect(logbook.first()).toHaveText(/Old brief\s*Saved by Pilot · in Daily · 10m/);
  notes.unshift({ path: 'Daily/New? #1.md', saved: true, timestamp: Date.now() });
  chat.messages.push({ id: '42.0', role: 'tool', name: 'mcp__logbook__write', text: 'Saved Daily/New? #1.md, version 9f8e7d6c5b.' });
  await refreshSnapshot(page);
  await expect(logbook).toHaveText([/New\? #1\s*Saved by Pilot · in Daily · now/, /Old brief\s*Saved by Pilot · in Daily · 10m/, 'Open Logbook']);
  await expect(logbook.first()).toHaveAttribute('href', openLogbook.pathname + '?path=Daily%2FNew%3F%20%231.md');
});

test.describe('when the host opts out of Notes', () => {
  test.use({ extensions: 'disabled = ["eclipse"]' });
  test('opens Logbook with the commands for notes when Pilot is connected to it', async ({ page, harness, message }) => {
    await page.route(harness.url + '/api/v1/extensions', route => route.fulfill({ json: ['mcp.logbook'] }));
    await page.context().route(harness.url + '/api/v1/extensions/mcp.logbook/*', route => route.fulfill({ body: 'Logbook' }));
    await openWorkspace(page, harness);
    for (const [command, path] of [['/notes', 'open'], ['/new-note', 'new']] as const) {
      const opened = page.context().waitForEvent('page');
      await message.fill(command);
      await expect(page.getByRole('option', { name: command })).toBeVisible();
      await message.press('Enter');
      const logbook = await opened;
      await expect(logbook).toHaveURL(harness.url + '/api/v1/extensions/mcp.logbook/' + path);
      await logbook.close();
      await expect(message).toHaveValue('');
    }
  });

  test('keeps Eclipse appearance and home without Notes actions or requests', async ({ page, harness, message }) => {
    const requests: string[] = [];
    page.on('request', request => {
      if (request.url().includes('/extensions/eclipse/')) requests.push(request.url());
    });
    await openWorkspace(page, harness);
    const features = page.getByRole('button', { name: 'Enabled features' });
    await expect(features).toHaveText(/\d+ server/);
    await page.getByRole('button', { name: 'Show sidebar', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Notes' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Close sidebar' }).click();
    for (const command of ['/notes', '/handoff']) {
      await message.fill(command);
      await expect(page.getByRole('listbox', { name: 'Slash commands' })).toHaveCount(0);
    }
    await message.clear();
    await message.press('Control+k');
    await page.getByRole('combobox', { name: /Search chats/ }).fill('notes');
    await expect(page.getByRole('option')).toHaveText('Search messages for “notes”');
    await page.keyboard.press('Escape');
    await send(page, 'Still works');
    await expect(page.locator('.transcript .markdown p')).toHaveText('Local echo: Still works');
    await message.fill('/handoff');
    await message.press('Enter');
    await expect(message).toHaveValue(/^Write a handoff note[^]*tokens\.$/);
    expect(requests).toEqual([]);
    expect((await page.request.get(harness.url + '/api/v1/extensions/eclipse/notes')).status()).toBe(404);
  });
});
