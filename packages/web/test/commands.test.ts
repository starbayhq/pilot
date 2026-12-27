import type { ConversationSummary } from '@starbayhq/pilot-core/contracts';
import { expect, it, vi } from 'vitest';
import { slashCommands, switcherItems } from '../src/lib/commands';

function chat(title: string): ConversationSummary {
  return { id: title, title, archived: false, model: 'test', thinkingLevel: null, createdAt: new Date(2026, 2, 9).getTime() };
}

it('lists available slash commands alphabetically with Eclipse appearance commands last', () => {
  const run = vi.fn();
  const commands = slashCommands([
    { label: 'Show session info', command: '/session', run }, { label: 'Focus message box', run },
    { label: 'Choose reasoning effort', command: '/effort', run }, { label: 'Rename', command: '/rename', available: false, run },
    { label: 'Eclipse accent · red', command: '/eclipse-accent-red', run }, { label: 'Both fonts · System', command: '/eclipse-font-system', run },
    { label: 'Open notes', command: '/notes', run }, { label: 'Archive conversation', command: '/archive', run }
  ], action => action.run());
  expect(commands.map(item => item.command)).toEqual([
    '/archive', '/effort', '/notes', '/session', '/eclipse-accent-red', '/eclipse-font-system'
  ]);
});

it('keeps Eclipse appearance commands behind every other command in the quick switcher', () => {
  const run = vi.fn();
  const search = switcherItems([
    { label: 'Open settings', command: '/settings', run }, { label: 'Focus message box', run },
    { label: 'Both fonts · System', command: '/eclipse-font-system', run }, { label: 'Insert a starter', command: '/starter', run }
  ], [], '', vi.fn());
  expect(search('').map(item => item.label)).toEqual(['Open settings', 'Focus message box', 'Insert a starter', 'Both fonts · System']);
  expect(search('/').map(item => item.detail)).toEqual(['/settings', '/starter', '/eclipse-font-system']);
});

it('defers hidden chats until text search and keeps their status, local date and selection', () => {
  const recent = Array.from({ length: 6 }, (_, i) => chat('Recent ' + i));
  recent[0].location = 'none';
  Object.assign(recent[1], { location: 'ssh', project: 'Orchard' });
  Object.assign(recent[2], { location: 'local', project: 'Orchard' });
  recent[3].location = 'docker';
  recent[4].project = 'Old project';
  const time = recent[0].createdAt - 1;
  const createdAt = vi.fn(() => time);
  const older = { ...chat('/settings'), archived: true, get createdAt() { return createdAt(); } };
  const choose = vi.fn();
  const search = switcherItems([{ label: 'Open settings', command: '/settings', run: vi.fn() }],
    [...recent, older], older.id, choose);
  expect(search('').map(item => item.label)).toEqual([...recent.map(row => row.title), 'Open settings']);
  expect(search('/settings').map(item => item.label)).toEqual(['Open settings']);
  expect(createdAt).not.toHaveBeenCalled();

  const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(time);
  const [item] = search('current');
  expect(item.detail).toBe('Current · Archived · ' + date);
  expect(search('archived')).toEqual([item]);
  expect(search('orchard').map(hit => hit.label)).toEqual(['Recent 1', 'Recent 2']);
  expect(search('ssh').map(hit => hit.detail)).toEqual([expect.stringContaining('SSH · Orchard')]);
  expect(search('local')[0].label).toBe('Recent 2');
  expect(search('docker')[0].label).toBe('Recent 3');
  expect(search('old project')[0].label).toBe('Recent 4');
  expect(search('workspace')).toEqual([]);
  expect(search(date.toLowerCase())).toContain(item);
  expect(createdAt).toHaveBeenCalledOnce();
  item.run();
  expect(choose).toHaveBeenCalledWith(older);
});

it('groups by the strongest match and preserves ties, substrings and subsequences', () => {
  const rows = ['P-l-a-n', 'Begin plan', 'Plan launch', 'Plan review'].map(chat);
  const search = switcherItems([
    { label: 'Plan', command: '/plan', run: vi.fn() },
    { label: 'Open plan', run: vi.fn() },
    { label: 'Plan ahead', available: false, run: vi.fn() }
  ], rows, '', vi.fn());
  expect(search('plan').map(item => item.label)).toEqual([
    'Plan', 'Open plan', 'Plan launch', 'Plan review', 'Begin plan', 'P-l-a-n'
  ]);
  expect(search('pl').map(item => item.label)).toEqual([
    'Plan launch', 'Plan review', 'Begin plan', 'P-l-a-n', 'Plan', 'Open plan'
  ]);
  expect(search('🪴')).toEqual([]);
  expect(search('"plan review"').map(item => item.label)).toEqual(['Plan review']);
  expect(search('“plan”').map(item => item.label)).not.toContain('P-l-a-n');
  expect(search('“plan view”')).toEqual([]);
});
