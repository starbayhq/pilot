import { execFile } from 'node:child_process';
import { mkdir, mkdtempDisposable, readFile, readdir, readlink, rename, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { installer, pack, sha256 } from '../../scripts/release.ts';
import { pdf } from '../../packages/server/test/pdf-fixture.ts';
import { launchServer, serverAddress } from './server.ts';

const run = promisify(execFile);

test.skip(process.platform !== 'linux', 'Packing needs GNU tar.');

/** An installer whose downloads come from this machine. Its Node.js is a script that starts the one running this test. */
async function release(dir: string) {
  const files = join(dir, 'files'), node = 'node-v26.15.1-linux-' + process.arch;
  const archive = pack(files);
  await mkdir(join(dir, node, 'bin'), { recursive: true });
  await writeFile(join(dir, node, 'bin/node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const server = createServer(async (request, response) => {
    response.end(await readFile(join(files, basename(request.url!))).catch(() => { response.statusCode = 404; return ''; }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  let script = installer(archive, url).replace(/https:\/\/nodejs\.org[^"]*/, url);
  for (const type of ['xz', 'gz']) {
    const file = join(files, `${node}.tar.${type}`);
    await run('tar', ['-caf', file, '-C', dir, node]);
    script = script.replace(new RegExp(`(linux-${process.arch}\\.tar\\.${type}\\) expected=)\\w+`), (_, start: string) => start + sha256(file));
  }
  const home = join(dir, 'home');
  await mkdir(home);
  const shell = (command: string) => run('sh', ['-c', command], { env: { HOME: home, PATH: '/usr/bin:/bin' }, cwd: dir });
  return {
    home, shell, script,
    async install(text = script, env = '') {
      await writeFile(join(dir, 'install.sh'), text);
      return (await shell(`cat install.sh | ${env} sh`)).stdout;
    },
    async [Symbol.asyncDispose]() { server.close(); server.closeAllConnections(); }
  };
}

test('installs Pilot with one command, and the installed copy works @desktop', async ({ page }) => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-release-'));
  await using pilot = await release(temp.path);
  const folder = join(pilot.home, 'pilot'), command = join(folder, 'pilot');
  expect(await pilot.install()).toContain(`To start it, run: ${command}`);
  expect((await readdir(folder)).sort()).toEqual(['app', 'node', 'pilot']);
  expect((await stat(folder)).mode & 0o777).toBe(0o700);
  // The model reads the guide before it makes an add-on.
  const [version] = await readdir(join(folder, 'app'));
  expect(await readdir(join(folder, 'app', version, 'docs'))).toEqual(['add-ons.md']);

  const { port, url } = await serverAddress();
  await writeFile(join(folder, 'config.toml'), `[server]\nport = ${port}\n[extensions]\nadd = ["codemode"]`);
  const server = launchServer(url, { HOME: pilot.home }, command);
  try {
    await server.ready;
    await mkdir(join(temp.path, 'hello'));
    await writeFile(join(temp.path, 'hello/addon.json'), JSON.stringify({ id: 'hello', name: 'Hello', description: 'Says hello.' }));
    await writeFile(join(temp.path, 'hello/web.js'), `export default { commands: [{ command: '/hello', label: 'Say hello', run: context => context.setDraft('Hello there') }] };`);
    // A relative path starts where the user is, not in Pilot's folder.
    expect((await pilot.shell(`'${command}' addon add ./hello --yes`)).stdout).toContain('Added Hello.');
    await expect(pilot.shell(`'${command}' addon`)).rejects.toThrow('Usage: pilot addon <command>');

    const message = page.getByRole('textbox', { name: 'Message', exact: true });
    const [link] = (await pilot.shell(`'${command}' sign-in`)).stdout.split('\n');
    expect(link).toContain(url + '/#sign-in=');
    await page.goto(link!);
    await expect(message).toBeVisible();
    await message.fill('/hello');
    // The page loads add-ons after it opens. Until then the command is an ordinary message.
    await expect(page.getByText('Say hello')).toBeVisible();
    await message.press('Enter');
    await expect(message).toHaveValue('Hello there');
    await page.getByLabel('Choose text files, images, or PDFs').setInputFiles({
      name: 'train.pdf', mimeType: 'application/pdf', buffer: pdf('BT /F1 8 Tf 1 50 Td (Timetable) Tj ET')
    });
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.locator('article.user')).toContainText('Page text and images');
    // Local echo repeats the message with what Pilot read in the PDF.
    await expect(page.getByText(/^Local echo: Hello there.*Timetable/s)).toBeVisible();
  } finally { await server.stop(); }
});

test('a ready-built copy has the parts that load from disk @desktop', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-release-'));
  await run('tar', ['-xzf', pack(temp.path), '-C', temp.path]);
  const [name] = (await readdir(temp.path)).filter(name => !name.endsWith('.gz'));
  const root = join(temp.path, name!), server = join(root, 'packages/server');
  const check = `
    import { Worker } from 'node:worker_threads';
    import { CodemodeSandbox } from '@earendil-works/pi-codemode';
    await import('@simplewebauthn/server');
    const sandbox = new CodemodeSandbox({});
    const script = await sandbox.execute('return 6 * 7');
    await sandbox.close();
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const worker = new Worker('./src/image-worker.ts');
    const picture = await new Promise((resolve, reject) => {
      worker.once('message', resolve).once('error', reject);
      worker.postMessage({ bytes: new Uint8Array(pixel), mimeType: 'application/octet-stream', limits: { maxWidth: 10, maxHeight: 10, maxBytes: 10_000 } });
    });
    await worker.terminate();
    console.log(JSON.stringify([script.value, picture.result?.mimeType]));`;
  await writeFile(join(server, 'check.mjs'), check);
  const { stdout } = await run(process.execPath, ['check.mjs'], { cwd: server });
  expect(JSON.parse(stdout)).toEqual([42, 'image/png']);

  const licenses = await readFile(join(root, 'THIRD-PARTY-LICENSES.md'), 'utf8');
  for (const name of ['hono', 'svelte', 'dompurify', 'Instrument Sans']) expect(licenses).toContain(name);

  await writeFile(join(temp.path, 'config.toml'), '[extensions]\nadd = ["mine"]\nmodules.mine = "./mine.mjs"');
  await expect(run(process.execPath, [join(server, 'dist/server.mjs')], { env: { PILOT_CONFIG: join(temp.path, 'config.toml') } }))
    .rejects.toThrow('A ready-built Pilot can’t load extensions.modules. Make an add-on instead');
});

test('the installer updates its own folder, and leaves any other alone @desktop', async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), 'pilot-release-'));
  await using pilot = await release(temp.path);
  const folder = join(pilot.home, 'pilot');

  const damaged = pilot.script.replace(/archive_sum='\w+'/, `archive_sum='${'0'.repeat(64)}'`);
  await expect(pilot.install(damaged)).rejects.toThrow('is damaged or has changed. Nothing was installed.');
  expect(await readdir(pilot.home)).toEqual([]);
  // A download that breaks off runs nothing.
  await pilot.install(pilot.script.slice(0, pilot.script.lastIndexOf('main')));
  expect(await readdir(pilot.home)).toEqual([]);

  await mkdir(folder);
  await writeFile(join(folder, 'notes.txt'), 'Mine');
  await expect(pilot.install()).rejects.toThrow('this installer didn\'t make it');
  expect(await readdir(folder)).toEqual(['notes.txt']);
  const other = join(pilot.home, 'my pilot');
  expect(await pilot.install(undefined, 'PILOT_HOME="$HOME/my pilot"')).toContain(other);

  // An earlier version, with a configuration and data, and a link for the terminal.
  const launcher = join(other, 'pilot');
  const current = (await readFile(launcher, 'utf8')).match(/^version='(.+)'$/m)![1]!;
  await rename(join(other, 'app', current), join(other, 'app/0.1.0'));
  await writeFile(launcher, (await readFile(launcher, 'utf8')).replace(current, '0.1.0'));
  await mkdir(join(other, 'data'));
  await writeFile(join(other, 'data/chats'), 'Mine');
  expect(await pilot.install(undefined, 'PATH="$HOME/.local/bin:$PATH" PILOT_HOME="$HOME/my pilot"'))
    .toContain(`Pilot ${current} is ready. If Pilot is running, stop it and start it again: pilot`);
  expect(await readFile(launcher, 'utf8')).toContain(`version='${current}'`);
  // A running Pilot still loads files of its own version.
  expect((await readdir(join(other, 'app'))).sort()).toEqual(['0.1.0', current].sort());
  expect(await readFile(join(other, 'data/chats'), 'utf8')).toBe('Mine');
  expect(await readlink(join(pilot.home, '.local/bin/pilot'))).toBe(launcher);
  expect((await readdir(other)).sort()).toEqual(['app', 'data', 'node', 'pilot']);
  expect(await readdir(folder)).toEqual(['notes.txt']);
});
