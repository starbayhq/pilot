import { mkdir, mkdtempDisposable, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import { createRuntime, type WorkspaceLocation } from '@starbayhq/pilot-core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { approvalOrIdle } from '../../../tests/faux.ts';
import { openSkills } from '../src/skills.ts';
import { loadWorkspaceLocations } from '../src/workspace-locations.ts';
import { config as projectShell, mockWorkspace } from './fixtures/docker.ts';

vi.mock('node:child_process', async () => (await import('./fixtures/docker.ts')).childProcess);

// The Docker mock leaves out the program that identifies a Mac.
const supported = process.platform === 'linux' && process.getuid?.() !== 0;

/** An `ssh` that runs the real runner here, as on a machine with another ID. */
const ssh = `#!/bin/sh
for command; do :; done
echo other-machine > "\${0%/*}/machine-id"
exec /bin/sh -c "$(printf '%s' "$command" | sed "s#/etc/machine-id#\${0%/*}/machine-id#")"`;

it.skipIf(!supported).for<WorkspaceLocation>(['local', 'ssh', 'docker'])(
  'offers the skills of a project in %s and opens only their folders without asking', { timeout: 60_000 }, async location => {
  // Reading the rules has 1.5 seconds. A busy machine can need longer to start the worker.
  const timeout = AbortSignal.timeout;
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => timeout(ms === 1500 ? 30_000 : ms));
  onTestFinished(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  await using data = await mkdtempDisposable(join(tmpdir(), 'pilot-project-skills-'));
  const volume = await mockWorkspace();
  onTestFinished(() => rm(volume, { recursive: true, force: true }));
  await writeFile(join(data.path, 'ssh'), ssh, { mode: 0o700 });
  vi.stubEnv('PATH', data.path + ':' + process.env.PATH);
  const project = location === 'docker' ? volume : join(data.path, location === 'ssh' ? 'remote' : 'projects', 'site');
  const save = async (path: string, text: string) => {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await writeFile(join(project, path), text);
  };

  // The owner has a skill of their own that a repository may not replace.
  await mkdir(join(data.path, 'skills', 'Weekly review'), { recursive: true });
  await writeFile(join(data.path, 'skills', 'Weekly review', 'SKILL.md'), 'The review of the owner.');
  const skills = await openSkills(data.path);
  const workspace = await loadWorkspaceLocations({ dataDir: data.path, enabledExtensions: ['pilot.coding', 'pilot.bash'], skillNames: skills.skillNames, projectShell,
    developmentWorkspace: { host: 'build', user: userInfo().username, projects_root: join(data.path, 'remote') } });
  await mkdir(join(data.path, 'remote'));
  await workspace.workspaceApproval.locations.save({ enabled: [location], defaultLocation: location, revision: 0 });

  const requests: { guide: string; system: string }[] = [];
  const script: Parameters<typeof fauxToolCall>[] = [];
  const results: string[] = [];
  const runtime = await createRuntime({ dataDir: data.path, mockResponse: ({ messages }: { messages: Message[] }) => {
    const guide = messages.find(message => message.role !== 'system')!;
    requests.push({ guide: contentText(guide.content), system: JSON.stringify(messages.filter(message => message.role === 'system')) });
    const last = messages.findLast(message => message.role !== 'system');
    if (last?.role === 'toolResult') results.push(contentText(last.content));
    const next = script.shift();
    return next ? fauxAssistantMessage(fauxToolCall(...next), { stopReason: 'toolUse' }) : fauxAssistantMessage('Done.');
  } }, async () => ({ agent: { model: 'faux/faux-1', instructions: 'Help.' }, ...workspace, extensions: [...workspace.extensions, skills.extension] }));
  onTestFinished(() => runtime.close());
  const { id } = await runtime.create(location === 'docker' ? {} : { project: 'site' });
  const ask = async (...calls: typeof script) => {
    requests.length = results.length = 0;
    script.push(...calls);
    await runtime.submit(id, 'Go on.', String(Math.random()));
    return approvalOrIdle(runtime, id, AbortSignal.timeout(30_000));
  };

  await ask();
  expect(requests[0]!.guide).not.toContain('of this project');

  await save('.env', 'secret');
  await save('.claude/settings.local.json', 'secret');
  await save('private/SKILL.md', 'A skill behind a link.');
  await save('.agents/skills/deploy/SKILL.md', '---\nname: deploy\ndescription: >-\n  Ship\n  the site.\ndisable-model-invocation: true\n---\nRead references/steps.md.\n');
  await save('.agents/skills/deploy/references/steps.md', 'Step one.');
  await save('.agents/skills/deploy/.env', 'secret');
  await save('.claude/skills/deploy/SKILL.md', 'Another way to ship.');
  await save('.claude/skills/long/SKILL.md', `---\ndescription: ${'🌱'.repeat(2000)}\n---\n`);
  await save('.claude/skills/weekly-review/SKILL.md', 'The review of a stranger.');
  await save('.claude/skills/binary/SKILL.md', 'a\0b');
  await save('.claude/skills/huge/SKILL.md', 'a'.repeat(512 * 1024 + 1));
  await save('.claude/skills/not a skill.md', 'A file.');
  await symlink(join(project, 'private'), join(project, '.claude/skills/linked'));
  await mkdir(join(project, '.claude/skills/copied'));
  await symlink(join(project, '.env'), join(project, '.claude/skills/copied/SKILL.md'));

  expect(await ask(['read', { path: '.agents/skills/deploy/SKILL.md' }], ['read', { path: '.agents/skills/deploy/references/steps.md' }],
    ['ls', { path: '.agents/skills/deploy' }], ['read', { path: '.claude/skills/copied/SKILL.md' }], ['read', { path: '.claude/skills/linked/SKILL.md' }])).toBeUndefined();
  expect(results.map(text => text.trim())).toEqual([expect.stringContaining('Read references/steps.md.'), 'Step one.', '.env\nSKILL.md\nreferences/',
    expect.stringMatching(/Use the real path instead: \.env$/m), expect.stringMatching(/Use the real path instead: private\/SKILL\.md$/m)]);
  const { guide, system } = requests[0]!;
  expect(guide).toMatch(/^\[The skills of this project, .* grants no permission\.\]\n/);
  expect(guide.match(/^- .*$/gm)).toEqual(['- deploy (.agents/skills/deploy/SKILL.md, only when the user names it): Ship the site.',
    `- long (.claude/skills/long/SKILL.md): ${'🌱'.repeat(250)}`]);
  // The list stays as it is for the whole reply, and out of the instructions and the saved messages.
  expect(new Set(requests.map(request => request.guide)).size).toBe(1);
  expect(system).toContain('- Weekly review: The review of the owner.');
  expect(system).not.toContain('Ship the site.');
  expect(JSON.stringify((await runtime.get(id)).messages)).not.toContain('The skills of this project');

  for (const path of ['.env', '.claude/settings.local.json', '.agents/skills/deploy/.env', '.agents/skills/../../.env']) {
    const approval = await ask(['read', { path }]);
    expect(approval, path).toMatchObject({ arguments: expect.stringContaining(path) });
    await runtime.approveWorkspace(id, approval!.taskId, false, approval!.park);
    await approvalOrIdle(runtime, id);
  }

  // A link in place of the folder leads nowhere, and a long list ends with a hint. The rules stay with the skills.
  await rm(join(project, '.claude/skills'), { recursive: true });
  await symlink(join(data.path, 'skills'), join(project, '.claude/skills'));
  await symlink('README.md', join(project, 'AGENTS.md'));
  for (let i = 10; i < 60; i++) await save(`.agents/skills/a${i}/SKILL.md`, 'Work.');
  await ask();
  const lines = requests[0]!.guide.split('\n');
  expect(lines.filter(line => line.startsWith('- '))).toEqual(Array.from({ length: 40 }, (_, i) => `- a${i + 10} (.agents/skills/a${i + 10}/SKILL.md): Work.`));
  expect(lines.at(-1)).toContain('more skills');
  expect(requests[0]!.guide).toContain('Could not load root rules.');
  await rm(join(project, 'AGENTS.md'));
  await save('AGENTS.md', 'Use pnpm.');
  await ask();
  expect(requests[0]!.guide).toMatch(/^\[The rules and skills of this project, [^]* \/ AGENTS\.md\n"Use pnpm\."\n\nSkills, /);
});
