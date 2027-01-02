import { test, expect, type Page } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchServer, serverAddress } from './server.ts';

async function virtualAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true
    }
  });
  return () => cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
}

test('sets up, signs in, manages keys and recovers with host-issued codes', async ({ page, browser, isMobile }) => {
  const { port, origin, url } = await serverAddress('localhost');
  const dir = await mkdtemp(join(tmpdir(), 'pilot-passkey-browser-'));
  const api = url + '/api/v1';
  const config = join(dir, 'config.toml');
  const data = join(dir, 'data');
  const token = 't'.repeat(43);
  await mkdir(data, { mode: 0o700 });
  await writeFile(join(data, 'access-token'), token, { mode: 0o600 });
  await writeFile(config, '[server]\nauth = "passkey"\nport = ' + port + '\norigin = "' + origin
    + '"\n[agent]\ninstructions = ' + JSON.stringify(resolve('agents/chat.md')) + '\n[extensions]\nenabled = ["pilot.bash"]');
  const start = (recovery = false) => launchServer(url, {
    PILOT_CONFIG: config, PILOT_PASSKEY_RECOVERY: recovery ? '1' : '', OPENROUTER_API_KEY: 'offline-test-key'
  });
  const code = async (kind: 'setup' | 'recovery') => (await readFile(join(data, 'passkeys', kind + '-code'), 'utf8')).trim();
  async function loseVerification(page: Page, path: string) {
    await page.route(api + path, async route => {
      await expect(await route.fetch()).toBeOK();
      await route.abort();
    }, { times: 1 });
  }
  async function createPasskey(page: Page, codeLabel: string, secret: string, name: string) {
    await page.getByLabel(codeLabel, { exact: true }).fill(secret);
    await page.getByLabel('Passkey name', { exact: true }).fill(name);
    await page.getByRole('button', { name: 'Create passkey' }).click();
  }
  async function signIn(device = page) {
    await device.getByRole('button', { name: 'Sign in with a passkey' }).click();
    await expect(device.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
  }
  async function settings() {
    if (isMobile) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    return page.getByRole('dialog', { name: 'Settings' });
  }

  let server = start();
  try {
    await server.ready;
    const original = await virtualAuthenticator(page);
    const setupCode = await code('setup');
    await page.goto(url);
    await expect(page.getByLabel('Access token')).toHaveCount(0);
    expect((await page.request.post(api + '/session', { headers: { Origin: origin }, data: { token } })).status()).toBe(401);
    // The first setup loads the WebAuthn library, and the server answers nothing else meanwhile.
    const enrolled = page.waitForResponse(api + '/session/passkey/enroll/verify');
    await createPasskey(page, 'Setup code', setupCode, 'Original key');
    expect((await enrolled).status()).toBe(200);
    expect((await page.request.get(api + '/models')).status()).toBe(200);
    await expect(stat(join(data, 'passkeys/setup-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect((await settings()).getByRole('button', { name: 'Remove Original key' })).toBeDisabled();
    await page.getByRole('tab', { name: 'Providers' }).click();
    const providers = page.getByRole('tabpanel', { name: 'Providers' });
    const setup = providers.getByRole('button', { name: 'Set up OpenRouter' });
    await expect(setup).toBeVisible();
    const names = await providers.locator('li strong').allTextContents();
    expect(names).toEqual(['ChatGPT', ...names.slice(1).sort((a, b) => a.localeCompare(b))]);
    await setup.click();
    await providers.getByRole('combobox', { name: 'Credential' }).selectOption('new');
    await providers.getByLabel('API key', { exact: true }).fill('saved-test-key');
    await providers.getByRole('button', { name: 'Browse models' }).click();
    await providers.getByRole('searchbox', { name: 'Search models' }).fill('SONNET 4.6');
    await providers.getByRole('checkbox', { name: /anthropic\/claude-sonnet-4\.6(?!:)/ }).check();
    await expect(providers.getByLabel('Model IDs')).toHaveValue('anthropic/claude-sonnet-4.6');
    await providers.getByRole('button', { name: 'Save changes' }).click();
    await expect(providers.getByRole('status')).toHaveText('Provider saved.');
    await expect(providers.getByLabel('API key', { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('saved-test-key');
    await page.getByRole('tab', { name: 'Account' }).click();
    if (['linux', 'darwin'].includes(process.platform) && process.getuid?.()) {
      await page.getByRole('tab', { name: 'Workspace' }).click();
      const local = page.getByLabel('This machine', { exact: true });
      const save = page.getByRole('button', { name: 'Save changes' });
      await local.check();
      await loseVerification(page, '/passkeys/change/verify');
      await save.click();
      await expect(page.getByRole('alert')).toContainText('Could not reach Pilot.');
      await expect(local).toBeChecked();
      await save.click();
      await expect(page.getByText('Workspace settings saved.')).toBeVisible();
      await page.getByRole('tab', { name: 'Account' }).click();
    }
    await page.getByRole('button', { name: 'Set up Telegram' }).click();
    const telegram = page.getByRole('dialog', { name: 'Telegram', exact: true });
    await telegram.getByLabel('Bot token').fill('not a token');
    await telegram.getByRole('button', { name: 'Continue' }).click();
    await expect(telegram.getByRole('alert')).toContainText('not a bot token');
    await telegram.getByRole('button', { name: 'Close Telegram dialog' }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await signIn();

    await server.stop();
    server = start();
    await server.ready;
    // A restart signs nobody out.
    await page.goto(url);
    const dialog = await settings();
    await dialog.getByLabel('New passkey name').fill('Backup key');
    await dialog.getByRole('button', { name: 'Add passkey' }).click();
    await expect(dialog.getByRole('button', { name: 'Create passkey' })).toBeVisible();
    await original();
    await virtualAuthenticator(page);
    await loseVerification(page, '/passkeys/add/verify');
    await dialog.getByRole('button', { name: 'Create passkey' }).click();
    await expect(dialog.getByText('Backup key', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove Original key' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with a passkey' })).toBeVisible();
    expect((await page.request.get(api + '/models')).status()).toBe(401);
    await signIn();

    await server.stop();
    server = start(true);
    await server.ready;
    await page.goto(url);
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible();
    const recoveryPage = await browser.newPage();
    try {
      await virtualAuthenticator(recoveryPage);
      await recoveryPage.goto(url);
      await recoveryPage.getByRole('button', { name: 'Recover with a code' }).click();
      await loseVerification(recoveryPage, '/session/passkey/enroll/verify');
      await createPasskey(recoveryPage, 'Recovery code', await code('recovery'), 'Recovery key');
      await expect(recoveryPage.getByRole('alert')).toContainText('Could not reach Pilot.');
      await signIn(recoveryPage);
      expect((await page.request.get(api + '/models')).status()).toBe(401);
      const keys = await (await recoveryPage.request.get(api + '/passkeys')).json();
      expect(keys.map((key: { name: string }) => key.name)).toEqual(['Backup key', 'Recovery key']);
      await expect(stat(join(data, 'passkeys/recovery-code'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await recoveryPage.close(); }
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
