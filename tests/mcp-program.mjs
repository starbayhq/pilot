import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const record = event => appendFileSync('events', process.pid + ' ' + event + '\n');
record('start');
if (mode === 'bad') console.log('debug output');
if (mode === 'exit') {
  console.error('Failed to start with ' + process.env.KEY + ' and ' + process.argv[4] + ' and ' + process.argv[5]?.split('=')[1]);
  process.exit(1);
}
let count = 0, extra = mode === 'large' ? 300 : 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined || mode === 'slow') continue;
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  if (method === 'initialize') reply({
    protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } },
    serverInfo: { name: 'test', version: '1' }, instructions: 'Test program.'
  });
  if (method === 'tools/list') reply({ tools: Array.from({ length: 2 + extra }, (_, index) => ({
    name: index === 0 ? 'read' : index === 1 ? 'write' : 'discourse_extra_category_upload_info_' + index,
    annotations: { readOnlyHint: index !== 1 },
    inputSchema: { type: 'object', properties: { action: { type: 'string' } } }
  })) });
  if (method !== 'tools/call') continue;
  const action = params.arguments.action;
  record(action);
  if (action === 'die') { console.error('Lost connection.'); process.exit(2); }
  if (action === 'hold') continue;
  if (action === 'add') {
    extra++;
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
  }
  const text = JSON.stringify({ pid: process.pid, count: ++count, key: process.env.KEY === 'fixture-key',
    isolated: !process.env.PILOT_TEST_PRIVATE, arg: process.argv[4] === 'fixture-argument', home: process.env.HOME });
  reply({ content: [{ type: 'text', text }] });
}
