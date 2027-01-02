import { expect, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { ConversationSnapshot } from '@starbayhq/pilot-core/contracts';

export async function signIn(page: Page, token: string) {
  await page.getByLabel('Access token').fill(token);
  await page.getByRole('button', { name: 'Open workspace' }).click();
}

type Host = { url: string; token: string };

export async function authenticate(request: APIRequestContext, { url, token }: Host) {
  const api = url.replace(/\/$/, '') + '/api/v1';
  await expect(await request.post(api + '/session', {
    headers: { Origin: new URL(url).origin }, data: { token }
  })).toBeOK();
  return api;
}

export async function openWorkspace(page: Page, host: Host) {
  await authenticate(page.request, host);
  await page.goto(host.url);
}

/** The host that tests share has no add-ons. */
export const offerNotes = (page: Page) => page.route('**/api/v1/addons', route => route.fulfill({ json: [
  { id: 'notes', name: 'Notes', description: 'Keeps notes.', source: 'Pilot', on: true }
] }));

// Install a snapshot or other routes before the first navigation.
export async function seedChats(request: APIRequestContext, host: Host, titles: string[], archivedTitle?: string) {
  const api = await authenticate(request, host);
  const headers = { Origin: new URL(api).origin };
  const chats: ConversationSnapshot[] = [];
  for (const title of titles) {
    const response = await request.post(api + '/conversations', { headers, data: { title } });
    await expect(response).toBeOK();
    let chat: ConversationSnapshot = await response.json();
    if (title === archivedTitle) {
      const archived = await request.patch(api + '/conversations/' + chat.id, { headers, data: { archived: true } });
      await expect(archived).toBeOK();
      chat = await archived.json();
    }
    chats.push(chat);
  }
  return chats;
}

export async function seedChat(page: Page, host: Host, title: string) {
  const [chat] = await seedChats(page.request, host, [title]);
  return chat;
}

// Wait in place. While the card delays decisions, Playwright can scroll a button
// into view repeatedly and Pilot takes this for a reader scrolling up.
export async function waitForApproval(button: Locator) {
  await expect(button).toBeInViewport();
  await button.page().clock.fastForward(700);
  await expect(button).toBeEnabled();
}

export async function openChatOptions(button: Locator) {
  await button.locator('..').hover();
  await button.click();
}

export async function openSnapshot(page: Page, host: Host, snapshot: ConversationSnapshot, mode: 'changing' | 'static' = 'changing') {
  if (mode === 'static') await holdSnapshot(page, snapshot);
  else await streamSnapshot(page, snapshot);
  await page.goto(host.url.replace(/\/$/, '') + '/chats/' + snapshot.id);
}

// Requests that create or change a chat. Reporting a reply as read does neither.
export function conversationPosts(page: Page) {
  const urls: string[] = [];
  page.on('request', request => {
    const url = request.url();
    if (request.method() === 'POST' && url.includes('/conversations') && !url.endsWith('/conversations/read')) urls.push(url);
  });
  return urls;
}

/** Loses every answer until `found()`, as a dropped connection does. The page sends again by itself meanwhile. */
export async function loseReplies(page: Page, url: string, status: number) {
  const bodies: { requestId: string; timezone?: string; firstMessage?: { timezone?: string } }[] = [];
  let lost = true;
  await page.route(url, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    bodies.push(route.request().postDataJSON());
    const response = await route.fetch();
    expect(response.status()).toBe(status);
    // The page can reload meanwhile.
    if (lost) return route.abort('failed').catch(() => {});
    await route.fulfill({ response });
  });
  return { bodies, sent: () => expect.poll(() => bodies.length).toBeGreaterThan(0), found() { lost = false; } };
}

export async function send(page: Page, text: string) {
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

// Leave the first conversation stream open after its baseline but suppress its updates.
export function silenceFirstStream(page: Page) {
  return page.addInitScript(() => {
    let first = true;
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (first) this.addEventListener('delta', event => event.stopImmediatePropagation());
        first = false;
      }
    };
  });
}

// Keep the seeded chat's real connection and heartbeats. A one-frame HTTP response
// would reconnect and move controls in the middle of a layout or interaction test.
export function holdSnapshot(page: Page, snapshot: ConversationSnapshot) {
  return page.addInitScript(({ id, data }) => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (!new URL(this.url).pathname.endsWith('/conversations/' + id + '/events')) return;
        this.addEventListener('snapshot', event => Object.defineProperty(event, 'data', { value: data }));
      }
    };
  }, { id: snapshot.id, data: JSON.stringify({ version: 1, snapshot }) });
}

export function streamSnapshot(page: Page, snapshot: ConversationSnapshot, times?: number) {
  return page.route('**/conversations/' + snapshot.id + '/events?delta=1', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'retry: 100\nevent: snapshot\ndata: ' + JSON.stringify({ version: 1, snapshot }) + '\n\n'
  }), { times });
}

// The fixture closes the stream after each snapshot. Reconnect when the next one is ready.
export function refreshSnapshot(page: Page) {
  return page.evaluate(() => window.dispatchEvent(new Event('online')));
}

/** Opens the steps of a line in the chat, then moves them to the sidebar. */
export async function openInTasks(line: Locator) {
  await line.click();
  await line.locator('..').getByRole('button', { name: 'Open in Tasks' }).click();
}

export async function captureClipboard(page: Page) {
  let copied: string | undefined;
  await page.exposeFunction('captureCopy', (value: string) => { copied = value; });
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { value: Reflect.get(window, 'captureCopy') });
  });
  return () => copied;
}

/** Chooses a model in the open Runtime panel. */
export async function chooseModel(panel: Locator, name: string) {
  await panel.getByRole('button', { name: /^Model, / }).click();
  await panel.getByRole('combobox', { name: 'Search models' }).fill(name);
  await panel.getByRole('option', { name, exact: true }).click();
}
