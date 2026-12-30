import { openWorkspace, send, streamSnapshot } from './actions.ts';
import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { lastMessage } from '../faux.ts';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { webArtifactsExtension } from '@starbayhq/pilot-core/web-artifacts';
import { withBrowserHost } from '../../packages/server/test/fixtures/browser-host.ts';

const html = `<!doctype html>
<button id="increment">Count 0</button>
<form id="greet"><input id="name" value="Ada"><button>Greet</button></form>
<button id="ask">Ask</button><button id="grab">Grab</button>
<form action="./form-probe"><button>Leave</button></form>
<a href="#greeting">Skip</a>
<p id="greeting"></p><p id="evaluated"></p><p id="answer"></p>
<p id="parent"></p><p id="storage"></p><p id="network"></p>
<script>
  const show = (id, text) => { document.getElementById(id).textContent = text; };
  let count = 0;
  document.getElementById('increment').onclick = event => { event.target.textContent = 'Count ' + ++count; };
  document.getElementById('greet').onsubmit = event => {
    event.preventDefault();
    show('greeting', 'Hello, ' + document.getElementById('name').value);
  };
  document.getElementById('ask').onclick = () => show('answer', confirm('Proceed?') ? 'Confirmed' : 'Not confirmed');
  document.getElementById('grab').onclick = () => setInterval(() => document.getElementById('name').focus(), 30);
  try { show('evaluated', 'Evaluated ' + eval('6 * 7')); } catch { show('evaluated', 'Eval blocked'); }
  try { show('parent', window.parent.document.title); } catch { show('parent', 'Parent access blocked'); }
  try { localStorage.setItem('probe', '1'); show('storage', 'Storage available'); } catch { show('storage', 'Storage blocked'); }
  fetch('./network-probe').then(() => show('network', 'Request succeeded')).catch(() => show('network', 'Network request blocked'));
</script>`;

test('publishes, previews and downloads an isolated web artifact', async ({ page, request, isMobile }) => {
  await withBrowserHost({
    extensions: [webArtifactsExtension], agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => ctx.messages.some(message => message.role === 'toolResult')
      ? fauxAssistantMessage('The counter is ready.')
      : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Interactive counter', html }), { stopReason: 'toolUse' })
  }, async host => {
    const probes: string[] = [], reads: string[] = [];
    page.on('request', request => {
      if (request.url().endsWith('/files')) reads.push(request.url());
      if (/\/(network|form)-probe/.test(request.url())) probes.push(request.url());
    });
    const dialogs: string[] = [];
    page.on('dialog', dialog => { dialogs.push(dialog.message()); return dialog.accept(); });
    await openWorkspace(page, host);
    await send(page, 'Make an interactive counter.');

    const card = page.getByRole('region', { name: 'Interactive counter' });
    const panel = page.locator('#side-panel');
    const iframe = panel.locator('iframe');
    await expect(card).toBeVisible();
    await expect(iframe).toHaveCount(0);
    await expect(card.getByText(/can send data over WebRTC/)).toBeVisible();
    await expect(card.getByRole('button', { name: 'Open preview' })).toHaveAccessibleDescription(/Don’t enter sensitive information/);
    await expect(card.getByRole('link', { name: 'Download HTML' })).toHaveAccessibleDescription(/outside Pilot’s sandbox/);
    expect(reads).toHaveLength(0);
    await card.getByRole('button', { name: 'Open preview' }).click();
    await expect(panel).toBeVisible();
    expect(await panel.evaluate(el => el.matches(':modal'))).toBe(isMobile);
    await expect(card.locator('iframe')).toHaveCount(0);
    await expect(panel.getByRole('link', { name: 'Download' })).toHaveAccessibleDescription(/outside Pilot’s sandbox/);
    await expect(iframe).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    const preview = iframe.contentFrame();
    await preview.getByRole('button', { name: 'Count 0' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    await preview.getByRole('button', { name: 'Greet' }).click();
    await expect(preview.getByText('Hello, Ada')).toBeVisible();
    await expect(preview.getByText('Evaluated 42')).toBeVisible();
    await preview.getByRole('button', { name: 'Ask' }).click();
    await expect(preview.getByText('Confirmed', { exact: true })).toBeVisible();
    expect(dialogs).toEqual(['Proceed?']);
    await expect(preview.getByText('Parent access blocked')).toBeVisible();
    await expect(preview.getByText('Storage blocked')).toBeVisible();
    await expect(preview.getByText('Network request blocked')).toBeVisible();
    // Forms handled in JavaScript work, but a real submission cannot navigate the frame.
    await preview.getByRole('button', { name: 'Leave' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    expect(probes).toEqual([]);
    const previewUrl = new URL((await iframe.getAttribute('src'))!, host.url).href;
    await panel.getByRole('button', { name: '‹ Files' }).click();
    await expect(iframe).toHaveCount(0);
    const row = panel.getByRole('button', { name: /Interactive counter/ });
    await expect(row).toHaveAccessibleDescription(/can send data over WebRTC/);
    await row.click();
    await expect(preview.getByRole('button', { name: 'Count 0' })).toBeVisible();
    if (isMobile) await page.goBack();
    else await panel.getByRole('tab', { name: 'Files' }).press('Escape');
    await expect(row).toBeFocused();
    await row.click();
    expect(reads).toHaveLength(1);
    if (!isMobile) {
      // A page beside the chat must not get what is typed there.
      await preview.getByRole('button', { name: 'Grab' }).click();
      const message = page.getByRole('textbox', { name: 'Message', exact: true });
      await message.click();
      await page.keyboard.type('Text for Pilot only', { delay: 15 });
      await expect(message).toHaveValue('Text for Pilot only');
      await expect(panel.getByText(/it took the keyboard while you were typing/)).toBeVisible();
      await expect(iframe).toHaveCount(0);
      await message.fill('');
      await row.click();
    }
    // This adds an entry to the history inside the page.
    await preview.getByRole('link', { name: 'Skip' }).click();
    await panel.getByRole('button', { name: 'Show in chat' }).click();
    await expect(card).toBeFocused();
    if (!isMobile) await panel.getByRole('button', { name: /^Close/ }).click();
    await expect(panel).toHaveCount(0);
    await expect(iframe).toHaveCount(0);
    if (isMobile) {
      const open = card.getByRole('button', { name: 'Open preview' });
      await open.click();
      await expect(iframe).toBeVisible();
      await page.goBack();
      await expect(open).toBeFocused();
    }
    expect((await page.request.get(previewUrl)).status()).toBe(403);
    expect((await request.get(previewUrl)).status()).toBe(401);

    const link = card.getByRole('link', { name: 'Download HTML' });
    await expect(link).toHaveCSS('color', await card.evaluate(element => {
      element.style.color = 'var(--accent-text)';
      const { color } = getComputedStyle(element);
      element.style.color = '';
      return color;
    }));
    if (isMobile) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const download = page.waitForEvent('download');
    await link.click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('Interactive-counter.html');
    expect(await readFile(await file.path(), 'utf8')).toBe(html);
    await page.reload();
    await expect(card.getByRole('button', { name: 'Open preview' })).toBeVisible();
    await expect(card.getByText(/can send data over WebRTC/)).toBeVisible();
    await expect(iframe).toHaveCount(0);
    expect(probes).toEqual([]);

    // The latest window no longer contains the card. Keep the gap around the earlier excerpt.
    const chat = await (await page.request.get(reads[0].slice(0, -'/files'.length))).json();
    const id = Number(/\/artifacts\/(\d+)/.exec(previewUrl)![1]);
    await streamSnapshot(page, { ...chat, before: id + 100, messages: [
      { id: id + 101 + '.0', role: 'user', text: 'Thanks' }, { id: id + 102 + '.0', role: 'assistant', text: 'Later reply' }] });
    // The latest reply fits without scrolling. Opening the earlier page must leave the card in view.
    chat.messages.at(-1).text = 'Counter instructions.\n\n'.repeat(30);
    await page.route('**/history?before=' + (id + 100) + '&around=' + id, route =>
      route.fulfill({ json: { messages: chat.messages, next: id + 10 } }));
    await page.reload();
    await expect(page.getByText('Later reply')).toBeVisible();
    await expect(card).toHaveCount(0);
    const open = page.getByRole('button', { name: 'Show sidebar' });
    if (isMobile) await open.click();
    else {
      await page.keyboard.press('Control+k');
      await page.getByRole('combobox', { name: /Search chats/ }).fill('/files');
      await page.getByRole('option', { name: 'Show files /files' }).click();
    }
    await panel.getByRole('button', { name: 'Show in chat' }).click();
    await expect(card).toBeFocused();
    await expect(page.getByRole('button', { name: 'Load messages in between' })).toBeVisible();
    await expect(card).toBeInViewport();

    if (!isMobile) {
      await panel.getByRole('button', { name: /^Close/ }).click();
      const release = Promise.withResolvers<void>();
      await page.route(reads[0], async route => { await release.promise; await route.fulfill({ json: { files: [] } }); });
      try {
        const [pending] = await Promise.all([page.waitForRequest(reads[0]), open.click()]);
        const aborted = page.waitForEvent('requestfailed', request => request === pending);
        await page.getByRole('button', { name: 'New chat', exact: true }).click();
        await aborted;
        await expect(panel.getByRole('tab', { selected: true })).toHaveText('Info');
        await expect(panel.getByRole('tab', { name: 'Files' })).toHaveCount(0);
      } finally { release.resolve(); }
    }
  });
});

test('shows a child task’s artifact and revises it from the parent chat', async ({ page, isMobile }) => {
  const counter = `<button onclick="this.textContent='Count 1'">Count 0</button>`;
  let revises = '';
  await withBrowserHost({
    extensions: [webArtifactsExtension], agent: { model: 'faux/faux-1', instructions: '' },
    mockResponse: ctx => {
      const answered = lastMessage(ctx)?.role === 'toolResult';
      switch (contentText(ctx.messages.findLast(message => message.role === 'user')?.content ?? '').replace(/^<pilot_request_time>[\s\S]*?<\/pilot_request_time>\s*/, '')) {
        case 'Build the counter.':
          return answered ? fauxAssistantMessage('Published the counter.')
            : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Delegated counter', html: counter }), { stopReason: 'toolUse' });
        case 'Make it blue.':
          return answered ? fauxAssistantMessage('Revised the counter.')
            : fauxAssistantMessage(fauxToolCall('publish_web_artifact', { title: 'Blue counter', html: '<style>button{color:blue}</style>' + counter, revises }), { stopReason: 'toolUse' });
        default:
          return answered ? fauxAssistantMessage('Developer built it.')
            : fauxAssistantMessage(fauxToolCall('delegate', { task: 'Build the counter.' }), { stopReason: 'toolUse' });
      }
    }
  }, async host => {
    await openWorkspace(page, host);
    await send(page, 'Ask Developer for a counter.');
    await expect(page.getByText('Developer built it.', { exact: true })).toBeVisible();
    const card = page.getByRole('region', { name: 'Delegated counter' });
    await expect(card).toHaveCount(1);
    await card.getByRole('button', { name: 'Open preview' }).click();
    const panel = page.locator('#side-panel');
    const preview = panel.locator('iframe').contentFrame();
    await preview.getByRole('button', { name: 'Count 0' }).click();
    await expect(preview.getByRole('button', { name: 'Count 1' })).toBeVisible();
    await page.reload();
    await expect(card.getByRole('button', { name: 'Open preview' })).toBeVisible();
    if (!isMobile) {
      if (!await panel.isVisible()) await page.getByRole('button', { name: 'Show sidebar' }).click();
      await expect(panel.getByRole('button', { name: /Delegated counter/ })).toHaveCount(1);
      await expect(panel.locator('iframe')).toHaveCount(0);
    }

    revises = /\/artifacts\/(\d+)\/download$/.exec((await card.getByRole('link', { name: 'Download HTML' }).getAttribute('href'))!)![1];
    await send(page, 'Make it blue.');
    await expect(page.getByText('Revised the counter.', { exact: true })).toBeVisible();
    const revision = page.getByRole('region', { name: 'Blue counter' });
    await expect(revision).toBeVisible();
    await expect(revision.getByText(/can send data over WebRTC/)).toBeVisible();
    await expect(revision.locator('iframe')).toHaveCount(0);
    if (!isMobile) await expect(panel.getByRole('button', { name: /Blue counter/ })).toBeVisible();
    await revision.getByRole('button', { name: 'Open preview' }).click();
    const blue = preview.getByRole('button', { name: 'Count 0' });
    await expect(blue).toBeVisible();
    await expect(blue).toHaveCSS('color', 'rgb(0, 0, 255)');
    await panel.getByRole('button', { name: '‹ Files' }).click();
    await panel.getByRole('button', { name: /Delegated counter/ }).click();
    await panel.getByRole('button', { name: 'Show in chat' }).click();
    const transcript = panel.getByRole('region', { name: 'Build the counter. transcript' });
    await expect(transcript).toContainText('Published the counter.');
    await expect(page.locator('.thread .delegation')).toHaveCount(0);
  });
});
