import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { bundledUiExtensions } from '../packages/web/src/lib/bundled-ui-extensions.ts';

const exec = promisify(execFile);
const project = join(import.meta.dirname, '..');
const webSource = join(project, 'packages/web');

it('bundles only explicitly enabled Git revisions across installs, updates and removal', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'pilot-ui-install-'));
  const web = join(fixture, 'packages/web');
  const cli = join(fixture, 'scripts/ui-extension.mjs');
  const checkout = join(web, 'src/extensions/sample');
  const repo = join(fixture, 'publisher');
  const extensionId = 'example.sample';
  const config = '[extensions]\nenabled = ["pilot.delegate"]\n';
  // Load the client's build tools once. Each revision still gets a fresh build on disk.
  const vite = createRequire(join(webSource, 'package.json'))('vite');
  async function build() {
    await vite.build({ root: web, base: '/ai/', mode: 'test', logLevel: 'warn' });
    const assets = join(web, 'build/assets');
    const files = (await readdir(assets)).filter(file => /\.(js|css)$/.test(file));
    const bundles = await Promise.all(files.map(file => readFile(join(assets, file), 'utf8')));
    return [await readFile(join(web, 'build/index.html'), 'utf8'), ...bundles].join('\n');
  }
  function git(directory: string, ...args: string[]) {
    return exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
      '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: directory });
  }
  function entry(label: string) {
    return `export default {id: '${extensionId}', commands: [{command: '/sample', label: '${label}', run() {}}]};\n`;
  }
  async function commit(directory: string) {
    await git(directory, 'add', '.');
    await git(directory, 'commit', '-qm', 'Reviewable extension source');
    return (await git(directory, 'rev-parse', 'HEAD')).stdout.trim();
  }
  function enable(revision: string) {
    return exec(process.execPath, [cli, 'enable', extensionId, checkout, revision], { cwd: fixture });
  }

  try {
    // Exercise the shipped app and CLI while keeping operator-managed extensions out of the fixture.
    const skipped = new Set(['node_modules', 'build', '.pilot-ui', '.pilot-ui-active']);
    const extensions = join(webSource, 'src/extensions');
    await cp(webSource, web, { recursive: true, filter: path =>
      !skipped.has(basename(path)) && (dirname(path) !== extensions || bundledUiExtensions.some(id => id === basename(path))) });
    await symlink(join(webSource, 'node_modules'), join(web, 'node_modules'), 'dir');
    await cp(join(project, 'package.json'), join(fixture, 'package.json'));
    await cp(join(project, 'tsconfig.base.json'), join(fixture, 'tsconfig.base.json'));
    await mkdir(join(fixture, 'scripts'));
    await cp(join(project, 'scripts/ui-extension.mjs'), cli);
    await writeFile(join(fixture, 'config.toml'), config);

    await mkdir(repo);
    await git(repo, 'init', '-q');
    await writeFile(join(repo, 'index.js'), entry('PILOT_SAMPLE_RELEASE_ONE'));
    await writeFile(join(repo, 'host.mjs'), "export const name = 'PILOT_SAMPLE_HOST_ONLY';\n");
    const darkThemes = join(repo, 'themes/dark');
    await mkdir(darkThemes, { recursive: true });
    await writeFile(join(darkThemes, 'sample.css'), '/* Theme: Sample blue */\n/* Preferred theme */\n[data-palette="sample"]{--test:PILOT_SAMPLE_PALETTE}\n');
    const first = await commit(repo);
    await git(fixture, 'clone', '-q', repo, checkout);
    const baseline = await build();
    expect(baseline).toContain('/starter');
    expect(baseline).toContain('/new-note');
    expect(baseline).toContain('content="eclipse-kanagawa"');
    const eclipseSheet = baseline.match(/<link rel="stylesheet" href="(\/ai\/assets\/[^"]+)" disabled data-extension="eclipse"/);
    expect(eclipseSheet).toBeTruthy();
    expect(baseline).not.toContain(`rel="preload" as="style" href="${eclipseSheet![1]}"`);
    expect(baseline).not.toContain('PILOT_SAMPLE_');
    await expect(exec(process.execPath, [cli, 'enable', 'eclipse', checkout, first])).rejects.toThrow('eclipse is bundled');

    // Simulate a pin for an extension that was bundled later. Reuse a bundled palette ID.
    const eclipsePin = join(web, 'src/.pilot-ui-active/eclipse.js');
    const eclipseTree = join(web, 'src/.pilot-ui/eclipse-' + first);
    await mkdir(dirname(eclipsePin), { recursive: true });
    await mkdir(join(eclipseTree, 'themes/dark'), { recursive: true });
    await writeFile(join(eclipseTree, 'themes/dark/eclipse-kanagawa.css'), '/* Theme: Pinned Kanagawa */\n[data-palette="eclipse-kanagawa"]{color:red}\n');
    await writeFile(join(eclipseTree, 'index.js'), "export default {id: 'eclipse', commands: [{command: '/pinned-eclipse', label: 'Pinned', run() {}}]};\n");
    await writeFile(eclipsePin, `export const provenance = {"commit":"${first}"};\nexport { default } from "../.pilot-ui/eclipse-${first}/index.js";\n`);

    await writeFile(join(checkout, 'index.js'), entry('PILOT_SAMPLE_DIRTY'));
    await expect(enable('HEAD')).rejects.toThrow();
    await enable(first);
    const pointer = join(web, 'src/.pilot-ui-active', extensionId + '.js');
    expect(await readFile(pointer, 'utf8')).toContain(first);
    const enabled = await build();
    expect(enabled).toContain('/pinned-eclipse');
    expect(enabled).toContain('data-label="Pinned Kanagawa" data-extension="eclipse"');
    expect(enabled).not.toContain('content="eclipse-flexoki-light"');
    expect(enabled).toContain('PILOT_SAMPLE_RELEASE_ONE');
    expect(enabled).toContain(`data-label="Sample blue" data-preferred="true" data-extension="${extensionId}"`);
    const sheet = enabled.match(/<link rel="stylesheet" href="\/ai\/assets\/([^"]+)" disabled data-extension="example\.sample"/);
    expect(sheet).toBeTruthy();
    expect(await readFile(join(web, 'build/assets', sheet![1]), 'utf8')).toContain('PILOT_SAMPLE_PALETTE');
    expect(enabled).not.toContain('PILOT_SAMPLE_DIRTY');
    expect(enabled).not.toContain('PILOT_SAMPLE_HOST_ONLY');

    await writeFile(join(checkout, 'index.js'), entry('PILOT_SAMPLE_RELEASE_TWO'));
    const second = await commit(checkout);
    const { stdout } = await exec(process.execPath, [cli, 'disable', 'eclipse'], { cwd: fixture });
    expect(stdout).toContain('bundled version');
    await expect(exec(process.execPath, [cli, 'disable', 'eclipse'])).rejects.toThrow('Settings → Extensions');
    const pinned = await build();
    expect(pinned).not.toContain('/pinned-eclipse');
    expect(pinned).toContain('content="eclipse-flexoki-light"');
    expect(pinned).toContain('PILOT_SAMPLE_RELEASE_ONE');
    expect(pinned).not.toContain('PILOT_SAMPLE_RELEASE_TWO');

    await enable(second);
    const updated = await build();
    expect(updated).toContain('PILOT_SAMPLE_RELEASE_TWO');
    expect(updated).not.toContain('PILOT_SAMPLE_RELEASE_ONE');

    await symlink('index.js', join(checkout, 'alias.js'));
    const unsupported = await commit(checkout);
    const lastApproval = await readFile(pointer, 'utf8');
    await expect(enable(unsupported)).rejects.toThrow();
    expect(await readFile(pointer, 'utf8')).toBe(lastApproval);

    await exec(process.execPath, [cli, 'disable', extensionId], { cwd: fixture });
    expect(await build()).not.toContain('PILOT_SAMPLE_');
    expect(await readFile(join(fixture, 'config.toml'), 'utf8')).toBe(config);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}, 300_000);
