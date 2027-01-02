import { expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CompactionEntry, UserEntry, type ToolExecutionApi, type Tx } from '@earendil-works/pi-durable';
import { Chat } from '../src/chat.ts';
import { AttachmentMessage, RoutineMessage } from '../src/view.ts';
import { approvalDetails, approvalKey, approvalPark, pageReview } from '../src/workspace-approval.ts';
import { visibleArguments } from '../src/contracts.ts';

const escape = (...units: number[]) => units.map(unit => '\\' + 'u' + unit.toString(16).padStart(4, '0')).join('');

it('shows invisible, separating and direction-changing characters as escapes without changing the JSON value', () => {
  const codes = [
    0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff,
    0x2028, 0x2029, 0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x202f, 0x205f, 0x3000, 0x7f, 0x85, 0x9f,
    0x34f, 0x115f, 0x1160, 0x17b4, 0x2065, 0x2800, 0x2d7f, 0x3164, 0xfe0f, 0xffa0, 0xe000, 0xffff, 0x1d159, 0xe0100, 0xe0041
  ];
  const command = codes.map(code => String.fromCodePoint(code)).join('|');
  const shown = visibleArguments(JSON.stringify({ command }, null, 2));
  expect(shown.hiddenCharacters).toBe(true);
  expect(shown.arguments).toMatch(/^[\x20-\x7e\n]*$/);
  expect(JSON.parse(shown.arguments)).toEqual({ command });
  for (const code of codes.filter(code => code < 0x10000)) expect(shown.arguments).toContain(escape(code));
  // A character outside the Basic Multilingual Plane becomes its surrogate pair.
  expect(shown.arguments).toContain(escape(0xdb40, 0xdc41));
  expect(visibleArguments('a' + String.fromCharCode(1) + 'b\n\tc')).toEqual({ arguments: 'a' + escape(1) + 'b\n\tc', hiddenCharacters: true });
  const visible = JSON.stringify({ path: 'src/' + String.fromCodePoint(0xe9, 0x65e5, 0x672c) + ' ok', note: 'tab\tline\nend' }, null, 2);
  expect(visibleArguments(visible)).toEqual({ arguments: visible });
});

it('escapes every character that Unicode ignores, separates or leaves without a meaning', () => {
  const hidden = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cn}\p{Co}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
  const characters: string[] = [];
  // Sample the unassigned and private planes, which fill most of the range.
  const step = (code: number) => (code >= 0x30000 && code < 0xe0000) || code >= 0xf0000 ? 97 : 1;
  for (let code = 0x80; code <= 0x10ffff; code += step(code)) {
    const character = String.fromCodePoint(code);
    if (hidden.test(character)) characters.push(character);
  }
  expect(visibleArguments(characters.join('')).arguments.replace(/[\x20-\x7e]+/g, '')).toBe('');
});

it('keeps standard emoji readable and still escapes their invisible parts anywhere else', () => {
  const emoji = '❤️ ✔️ 1️⃣ 👍🏽 🇮🇳 👨‍👩‍👧 🏳️‍🌈 🏴󠁧󠁢󠁥󠁮󠁧󠁿';
  expect(visibleArguments(emoji)).toEqual({ arguments: emoji });
  const selector = escape(0xfe0f), joiner = escape(0x200d);
  expect(visibleArguments('a\ufe0f 1\ufe0f 😀\ufe0f\u200d ❤️\ufe0f')).toEqual({
    arguments: `a${selector} 1${selector} 😀${selector}${joiner} ❤️${selector}`, hiddenCharacters: true
  });
});

it('requires a positive saved park in approval details, with or without a request time', () => {
  const details = { workspaceScope: 'a', arguments: '{}' };
  expect(approvalDetails({ ...details, requestedAt: 5, park: 2 })).toEqual({ ...details, requestedAt: 5, park: 2 });
  expect(approvalDetails({ ...details, park: 1 })).toEqual({ ...details, park: 1 });
  expect(approvalDetails(details)).toBeUndefined();
  expect(approvalDetails({ ...details, requestedAt: 5 })).toBeUndefined();
  for (const park of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) expect(approvalDetails({ ...details, park })).toBeUndefined();
  expect(approvalDetails({ conversationId: 3, profile: 'developer' })).toBeUndefined();
  expect(approvalDetails({})).toBeUndefined();
});

it('rejects decisions without a valid workspace checkpoint even if the key matches its fields', () => {
  for (const checkpoint of [undefined, { workspaceScope: 'a' }, { ready: true }]) {
    expect(approvalPark(checkpoint, 'a#1')).toBeUndefined();
  }
  for (const parks of [0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
    expect(approvalPark({ workspaceScope: 'a', parks }, `a#${parks}`)).toBeUndefined();
  }
});

it('accepts only the exact numbered key for the saved workspace and park', () => {
  const checkpoint = { workspaceScope: 'a', parks: 3 };
  expect(approvalKey('a', 3)).toBe('a#3');
  expect(approvalPark(checkpoint, 'a#3')).toEqual(checkpoint);
  expect(approvalPark({ workspaceScope: 'x#y', parks: 12 }, 'x#y#12')).toEqual({ workspaceScope: 'x#y', parks: 12 });
  for (const key of ['a', 'a#2', 'b#3', 'a#', 'a#0', 'a#03', 'a#1.5', 'a#-1', 'ab#1', 'a#99999999999999999999']) {
    expect(approvalPark(checkpoint, key)).toBeUndefined();
  }
});

it('checks live MCP calls and indexes only owner text across summaries, once per entry', async () => {
  const url = 'https://docs.example.org/';
  const user = (id: number, kind: string, content: string, data?: object) => ({ id, kind, conversationId: 1, model: [{ role: 'user', content: url + content }], data });
  const entries = [user(1, UserEntry.kind, 'before'), user(2, CompactionEntry.kind, 'summary'),
    user(3, AttachmentMessage.kind, 'file', { text: `> ${url}forwarded\nWhat is (${url}caption)? And ${url}page_(draft)?` }), user(4, RoutineMessage.kind, 'routine')];
  const scanEntries = vi.fn(({ minEntryId }: { minEntryId: number }) => ({ items: entries.filter(entry => entry.id >= minEntryId) }));
  const tx = { conversation: () => ({}), scanEntries } as unknown as Tx;
  const api = { registry: {}, conversationId: 1, commit: (change: (tx: Tx) => unknown) => change(tx),
    snapshot: () => ({ tools: [{ name: 'mcp__forum__read', taskId: 2, status: 'running' }] }) } as unknown as ToolExecutionApi;
  const review = pageReview(tool => tool.startsWith('mcp__'), address => address);
  const written = ['before', 'caption', 'page_(draft)', 'routine'];
  for (const path of [...written, 'summary', 'file', 'forwarded', 'before?q=x']) {
    expect(await review({ url: url + path }, api, BACKGROUND_CONTEXT), path).toBe(written.includes(path) ? undefined : true);
  }
  expect(scanEntries.mock.calls.map(([args]) => args.minEntryId)).toEqual([1, 5, 5, 5, 5, 5, 5, 5]);
});

const job = { reply: 1, check: 'pnpm test', limitMs: 1, yoloScope: 'local:site' };
it.each([
  { by: 'the chat' }, { by: 'the chat in YOLO', chat: { yoloScope: 'local:site' } }, { by: 'a trusted job', chat: { reply: 1, job } },
  { by: 'a delegated task', reader: 2, chat: { delegations: [{ child: 2 }] } }
])('asks before a page address that the model made up once $by has read project files', async ({ reader = 1, chat = {} }) => {
  const url = 'https://docs.example.org/', result = (id: number, toolName: string, text: string) =>
    ({ id, conversationId: toolName === 'read' ? reader : 1, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName, content: [{ type: 'text', text }] }] });
  const entries: object[] = [{ id: 1, conversationId: 1, kind: UserEntry.kind, model: [{ role: 'user', content: `Compare it with ${url}typed` }] }];
  const scanEntries = ({ conversationId, minEntryId }: { conversationId: number; minEntryId: number }) =>
    ({ items: (entries as { id: number; conversationId: number }[]).filter(entry => entry.conversationId === conversationId && entry.id >= minEntryId) });
  const api = { registry: {}, conversationId: 1, commit: (change: (tx: Tx) => unknown) => change({ conversation: () => ({}), scanEntries } as unknown as Tx),
    snapshot: (doc: object) => doc === Chat ? chat : { tools: [] } } as unknown as ToolExecutionApi;
  const review = pageReview(() => false, address => address), ask = (path: string) => review({ url: url + path }, api, BACKGROUND_CONTEXT);
  expect(await ask('made-up?key=1')).toBeUndefined();
  entries.push(result(2, 'read', `KEY=1\n${url}in-a-file`), result(3, 'search_public_web', JSON.stringify([{ url: url + 'found' }])), result(4, 'read_url', `[Next](${url}next)`));
  expect(await Promise.all(['typed', 'found', 'next'].map(ask))).toEqual([undefined, undefined, undefined]);
  const asked = 'yoloScope' in chat || 'job' in chat ? undefined : true;
  expect(await Promise.all(['made-up?key=1', 'in-a-file'].map(ask))).toEqual([asked, asked]);
});
