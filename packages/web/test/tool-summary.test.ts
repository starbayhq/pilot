import { expect, it } from 'vitest';
import { activitySummary, foldSteps, toolLabel, toolOutcome, toolPurpose, toolTarget, toolText } from '../src/lib/tool-summary';

it('keeps ordinary lines and Windows line endings separate from progress rewrites', () => {
  expect(toolText('abcdef\r1234\rXY')).toBe('XY34ef');
  expect(toolText('start\r\n0%\r10%\r\nplain\n\r10%\r100%\rend\r')).toBe('start\n10%\nplain\nend%');
  expect(toolText('one\r\ntwo\r\n')).toBe('one\ntwo\n');
  expect(toolText('a\r\rb\n\r\nend\r')).toBe('b\n\nend');
});

it('keeps harness diagnostics out of successful previews and prioritizes actionable errors', () => {
  const output = 'fatal: unavailable\nlast\n<harness>\n[error] ';
  expect(toolOutcome('bash', output + 'warning\n</harness>\n', false)).toBe('last');
  expect(toolOutcome('bash', output + 'Timed out.\n</harness>', true)).toBe('Timed out.');
  expect(toolOutcome('bash', output + 'Project command exited with code 1.\n</harness>', true)).toBe('fatal: unavailable');
  const line = activitySummary([{ id: 'tools:2', role: 'tools', calls: [
    { key: '2:0', name: 'bash', status: 'failed', output: 'fatal: unavailable' },
    { key: '2:1', name: 'mcp__forum__reply', status: 'failed', output: 'The tool was interrupted by a restart and may have partially run' }
  ] }]);
  expect(line).toMatchObject({ notes: '2 failed', problem: 'Outcome unknown. Check before retrying.' });
});

it('puts waiting calls and the count before text the model chose, and marks every command as one', () => {
  const calls = [['bash_background', 'Read 3 files'], ['bash', 'Check']].map(([name, description], index) => ({
    key: '2:' + index, name, arguments: JSON.stringify({ description }), status: 'completed', output: ''
  }));
  const line = () => activitySummary([{ role: 'tools', id: 'tools:2', calls }]).text;
  expect(line()).toBe('2 steps · Command: Read 3 files · Command: Check');
  calls[1].status = 'waiting for approval';
  expect(line()).toBe('1 waiting for approval · 2 steps · Command: Check');
  calls.splice(0, 2, { ...calls[0], name: '\u202eread', arguments: '{}' });
  expect(line()).toBe('\\u202eread');
});

it('names an MCP tool before its server and shows what a search looks for', () => {
  expect(['mcp__discourse-2__discourse_search', 'mcp__mail__send', 'mcp__mail__mail_', 'read_url'].map(name => toolLabel(name)))
    .toEqual(['search on discourse-2', 'send on mail', 'mail_ on mail', 'read_url']);
  expect(toolPurpose('mcp__discourse__discourse_search', '{"query":"sourdough starter"}')).toBe('sourdough starter');
  expect(toolPurpose('mcp__logbook__read', '{"paths":["Trips/Bern.md","Ideas.md"]}')).toBe('Trips/Bern.md, Ideas.md');
  expect(toolOutcome('mcp__logbook__read', 'KXQZPA === "Trips/Bern.md"\nPack light', false)).toBe('');
  const call = { key: '2:0', name: 'mcp__docs__read', status: 'completed', arguments: '{"id":42}',
    output: JSON.stringify({ title: '<b>Guide</b>\n" · failed\u202e' + 'x'.repeat(150) }) };
  expect(toolOutcome(call.name, ' \n' + call.output, false)).toBe('');
  expect(toolOutcome(call.name, '\t[{"id":42}]', false)).toBe('');
  expect(toolOutcome(call.name, 'First line\nSecond line', false)).toBe('First line');
  const unread = '[PDF file:///plan.pdf was not read: The PDF is password-protected.]';
  expect(toolOutcome(call.name, unread, false)).toBe(unread);
  for (const failed of [true, false]) expect(toolOutcome(call.name, '{"error":"Access denied"}', failed)).toBe('{"error":"Access denied"}');
  expect(toolOutcome(call.name, '{"error":null,"id":42}', false)).toBe('');
  const line = () => activitySummary([{ role: 'tools', id: 'tools:2', calls: [call] }]).text;
  expect(line()).toBe('read on docs · ' + JSON.stringify('<b>Guide</b> " · failed\\u202e' + 'x'.repeat(110) + '…'));
  Object.assign(call, { name: 'mcp__discourse__discourse_read_topic', arguments: '{"topic_id":42,"start_post_number":21}',
    output: '{"title":"Rye bread"}' });
  expect(line()).toBe('read_topic on discourse · From post 21 · "Rye bread"');
  for (call.output of ['{"posts":[{"title":"A reply"}]}', '{"title":{}', '{"title":5}'])
    expect(line()).toBe('read_topic on discourse · From post 21 · Topic 42');
  call.output = '{"title":"Not a result"}';
  call.status = 'running';
  expect(line()).toBe('read_topic on discourse · From post 21 · Topic 42 · running');
  call.status = 'failed';
  expect(line()).toBe('read_topic on discourse · From post 21 · Topic 42');
});

it('truncates after folding whitespace and escaping hidden characters on long lines', () => {
  expect(toolOutcome('read', 'x'.repeat(138) + '🚀 end', false)).toBe('x'.repeat(138) + '…');
  expect(toolOutcome('read', 'start' + ' '.repeat(500) + 'end', false)).toBe('start end');
  const text = '\u001b[32m' + 'x'.repeat(132) + '\u200b' + 'y'.repeat(500);
  expect(toolOutcome('bash', text, false)).toBe('x'.repeat(132) + '\\u200by…');
});

const step = (id: string, status = 'completed', output = '') => ({ role: 'tools' as const, id, calls: [
  { key: id + ':0', name: 'bash', arguments: JSON.stringify({ description: 'Step ' + id }), status, output, durationMs: 2000 }
] });
const say = (id: string) => ({ role: 'assistant', id, text: '' }) as never;

it('folds finished and failed steps, but keeps running and uncertain ones on their own line', () => {
  const rows = [step('1'), step('2', 'failed'), step('3'), step('4', 'running'), step('5'), step('6', 'outcome unknown'), step('7'), say('8'), step('9')];
  const lines = foldSteps(rows);
  // A row without an entry has a line of its own.
  expect(rows.map(row => lines.get(row as never)?.map(r => r.id).join() ?? lines.get(row as never)))
    .toEqual(['1,2,3', null, null, undefined, '5', undefined, '7', undefined, '9']);
  expect(activitySummary(lines.get(rows[0])!)).toMatchObject({ key: '2:0', text: '3 steps · Command: Step 3', notes: '1 failed', problem: '', durationMs: 6000 });
  expect(activitySummary([rows[5]])).toMatchObject({ problem: 'Outcome unknown. Check before retrying.' });
});

it('keeps focused and open lines where the reader left them', () => {
  const rows = [step('1'), step('2'), step('3'), step('4')];
  const shown = (focused?: string, open: string[] = []) => {
    const lines = foldSteps(rows, focused, new Set(open));
    return rows.flatMap(row => { const line = lines.get(row); return line ? [row.id + ':' + line.map(r => r.id).join()] : []; });
  };
  expect(shown()).toEqual(['1:1,2,3,4']);
  expect(shown('3')).toEqual(['3:1,2,3,4']);
  expect(shown(undefined, ['3'])).toEqual(['1:1,2', '3:3,4']);
  expect(shown('3', ['1'])).toEqual(['1:1,2', '3:3,4']);
});

const calls = (...steps: [name: string, args: object][]) => [{ role: 'tools' as const, id: 'tools:2', calls: steps.map(([name, args], index) => (
  { key: '2:' + index, name, arguments: JSON.stringify(args), status: 'completed', output: '' })) }];

it('counts many steps by what they did, and names the last one only if it did more than look', () => {
  const look = calls(['ls', {}], ['grep', { pattern: 'import' }], ['read', { path: 'a' }], ['grep', { pattern: 'export' }], ['mcp__mail__send', {}]);
  expect(activitySummary(look).text).toBe('5 steps · 2 searches, 1 folder listing, 1 file read, 1 other');
  const change = calls(['write', { path: 'b' }], ['bash', { description: '9 edits' }]);
  expect(activitySummary([...look, ...change]).text).toBe('7 steps · 2 searches, 1 folder listing, 1 file read, 1 edit, 1 command, 1 other · Command: 9 edits');
  // One kind needs no count of its own.
  expect(activitySummary(calls(...['a', 'b', 'c'].map((pattern): [string, object] => ['grep', { pattern }]))).text).toBe('3 steps · Find c');
  look[0].calls[4].status = 'waiting for approval';
  expect(activitySummary(look).text).toBe('1 waiting for approval · 5 steps · send on mail');
});

it('separates what a step did from the file, and says where it searched', () => {
  const path = '/home/user/Work/' + 'deep/'.repeat(40) + 'lib/index.ts', args = JSON.stringify({ path, pattern: '/a/b/c/d' });
  expect(toolTarget('read', args)).toEqual({ verb: 'Read', target: '…/lib/index.ts', place: '' });
  expect(toolTarget('read', args, false)!.target).toMatch(/^\/home\/user\/Work\/deep/);
  expect(toolTarget('grep', args)).toEqual({ verb: 'Find', target: '/a/b/c/d', place: '…/lib/index.ts' });
  expect(toolTarget('ls', '{}')).toEqual({ verb: 'List', target: '.', place: '' });
  expect([toolTarget('read', '{}'), toolTarget('read', '{"pa'), toolTarget('bash', args)]).toEqual([undefined, undefined, undefined]);
});
