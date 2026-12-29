import { expect, it } from 'vitest';
import { commandLine, discourseHint, finishMcpEntry, forumAddress, logbookAddress, readMcpInput, type McpDraft } from '../src/lib/mcp-entry';

const read = (text: string) => readMcpInput(text) as McpDraft[];
const brief = (text: string) => read(text).map(({ name, entry }) => ({ name, ...entry }));
const labels = (draft: McpDraft) => draft.fields.map(field => field.label + (field.hint ? '?' : '=' + field.value));

it('reads a web address and suggests a name from its host', () => {
  expect(brief(' https://mcp.linear.app/mcp ')).toEqual([{ name: 'linear', url: 'https://mcp.linear.app/mcp' }]);
  expect(brief('http://192.168.1.5:8080/mcp')[0].name).toBe('192-168-1-5');
  expect(brief('http://localhost:3000/mcp')[0].name).toBe('localhost');
  expect(readMcpInput('https://')).toBe('This web address is not complete.');
  for (const forum of [' Discourse ', 'forum.example.com', 'meta.discourse.org', 'forum.example.com/t/42', 'forum.example.com/p/12']) {
    expect(readMcpInput(forum)).toMatch(/Settings → Extensions/);
  }
  expect(readMcpInput(' Logbook ')).toMatch(/Logbook.*Settings → Extensions/);
  expect(logbookAddress(' notes.example.com/ ')).toBe('https://notes.example.com/mcp');
  expect(logbookAddress('http://localhost:4200/note/Daily/Brief.md?edit=1#today')).toBe('http://localhost:4200/mcp');
  expect(logbookAddress('https://notes.example.com/mcp')).toBe('https://notes.example.com/mcp');
  for (const address of ['https://', '/notes', 'ftp://notes.example', 'https://name@notes.example', 'https://${HOST}', 'https://%24%7Bhost%7D.example']) expect(logbookAddress(address)).toBeUndefined();
  for (const url of ['https://forum.example.com/', 'https://forums.example.com/community/t/welcome/12/3?u=reader#reply', 'https://forum.example.com/sub/p/12']) {
    expect(discourseHint(url)).toMatch(/Settings → Extensions/);
    expect(read(url)[0].entry).toEqual({ url });
  }
  for (const url of ['https://forum.example.com/mcp?next=/t/42', 'https://docs.example.com/t/42', 'https://forum.example.com/t/welcome', 'https://forum.example.com/p/news']) {
    expect(discourseHint(url)).toBeUndefined();
  }
  expect(brief('https://forum.example.com/mcp')).toEqual([{ name: 'example', url: 'https://forum.example.com/mcp' }]);
  expect(read(' Notion ')).toEqual(read('https://mcp.notion.com/mcp'));
  expect(read('notion --port 3')[0].entry).toEqual({ command: 'notion', args: ['--port', '3'] });
});

it('reads a command with quotes, leading values and continued lines', () => {
  expect(brief('npx -y @discourse/mcp@latest --site https://forum.example')).toEqual([
    { name: 'discourse', command: 'npx', args: ['-y', '@discourse/mcp@latest', '--site', 'https://forum.example'] }
  ]);
  const [draft] = read('$ API_KEY="a b" DEBUG= uvx mcp-server-fetch \\\n  --agent \'my "own" agent\' C:\\\\tools --key=<your key>');
  expect(draft.entry).toEqual({
    command: 'uvx', args: ['mcp-server-fetch', '--agent', 'my "own" agent', 'C:\\tools', '--key=<your key>'], env: { API_KEY: 'a b', DEBUG: '' }
  });
  expect(draft.name).toBe('fetch');
  expect(labels(draft)).toEqual(['API_KEY=a b', 'DEBUG=', '--key?']);
  expect(brief('docker run -i --rm ghcr.io/github/github-mcp-server')[0].name).toBe('github');
  expect(brief('node /opt/tools/weather/index.js')[0].name).toBe('index');
  expect(brief('npx -y @upstash/context7-mcp')[0].name).toBe('context7');
  // As the READMEs of Playwright, Terraform, Context7 and GitHub have them.
  expect(brief('codex mcp add playwright npx "@playwright/mcp@latest"')).toEqual([{ name: 'playwright', command: 'npx', args: ['@playwright/mcp@latest'] }]);
  expect(brief('claude mcp add terraform -s user -t http \\\n  https://mcp.example/mcp')).toEqual([{ name: 'terraform', url: 'https://mcp.example/mcp' }]);
  expect(brief('claude mcp add --scope user --header "API_KEY: a:b" --transport http context7 https://mcp.context7.com/mcp'))
    .toEqual([{ name: 'context7', url: 'https://mcp.context7.com/mcp', headers: { API_KEY: 'a:b' } }]);
  expect(brief('claude mcp add github -e TOKEN=abc -- docker run -i --rm -e TOKEN image')).toEqual([
    { name: 'github', command: 'docker', args: ['run', '-i', '--rm', '-e', 'TOKEN', 'image'], env: { TOKEN: 'abc' } }
  ]);
  expect(brief(`claude mcp add-json hub '{"type":"http","url":"https://hub.example/mcp"}'`)).toEqual([{ name: 'hub', url: 'https://hub.example/mcp' }]);
  expect(brief('codex mcp add docs --url https://docs.example/mcp --bearer-token-env-var DOCS_TOKEN'))
    .toEqual([{ name: 'docs', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } }]);
  expect(labels(read('codex mcp add docs --url https://docs.example/mcp --bearer-token-env-var MY_TOKEN')[0])).toEqual(['Authorization=Bearer ${MY_TOKEN}']);
  const launch = ' -- npx -y notes --key <key> -- --env A=B';
  const notes = read('codex mcp add notes --env TEAM="a b" --env KEY=a=b' + launch);
  expect(notes).toEqual(read('claude mcp add --env TEAM="a b" KEY=a=b --transport stdio notes' + launch));
  expect(notes[0].entry).toEqual({ command: 'npx', args: ['-y', 'notes', '--key', '<key>', '--', '--env', 'A=B'], env: { TEAM: 'a b', KEY: 'a=b' } });
  expect(labels(notes[0])).toEqual(['TEAM=a b', 'KEY=a=b', '--key?']);
  for (const line of ['codex mcp add docs --url https://docs.example -- npx other', 'claude mcp add --transport sse docs https://docs.example/sse',
    'claude mcp add docs https://docs.example/mcp https://other.example/mcp', 'codex mcp add docs https://docs.example/mcp --url https://other.example/mcp',
    'claude mcp add notes --env missing -- run', 'codex mcp add notes --', 'claude mcp add-json notes', 'claude mcp add notes --client-secret hidden -- npx notes']) {
    expect(readMcpInput(line)).toMatch(/Paste the server’s web address.*command after --/);
  }
  expect(readMcpInput('KEY=secret claude mcp add notes -- npx notes')).toMatch(/Paste a web address/);
  expect(readMcpInput('{"command":"codex","args":["mcp","add","notes","--","npx","notes"]}')).toMatch(/found no server/);
  expect(readMcpInput('npx "open')).toBe('A quote in this command is not closed.');
  expect(readMcpInput('  ')).toBe('Paste a web address, a command or JSON.');
});

it('reads JSON in the forms that READMEs use', () => {
  const entry = { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '<YOUR_TOKEN>' } };
  const expected = [{ name: 'github', ...entry }];
  expect(brief(JSON.stringify({ mcpServers: { github: entry } }))).toEqual(expected);
  expect(brief(JSON.stringify({ servers: { github: { type: 'stdio', ...entry } }, inputs: [] }))).toEqual(expected);
  expect(brief(JSON.stringify({ mcp: { servers: { github: entry } } }))).toEqual(expected);
  expect(brief(JSON.stringify(entry))).toEqual(expected);
  const off = { url: 'https://docs.example/mcp', enabled: false, protocol: '2026-07-28' };
  const local = { command: 'node', args: ['index.js'], cwd: '/srv/notes', enabled: false, timeout: 90 };
  expect(read(JSON.stringify({ mcpServers: { off, local } })).map(finishMcpEntry)).toEqual([off, local]);
  expect(finishMcpEntry(read(JSON.stringify({ ...local, approval: 'never', offline: true }))[0])).toEqual(local);
  expect(brief('"github": ' + JSON.stringify(entry) + ',\n')).toEqual(expected);
  expect(brief(JSON.stringify({ 'My notes!': { command: 'npx -y notes-mcp' }, docs: { serverUrl: 'https://docs.example/mcp' }, broken: { args: [] } }))).toEqual([
    { name: 'My-notes-', command: 'npx', args: ['-y', 'notes-mcp'] }, { name: 'docs', url: 'https://docs.example/mcp' }
  ]);
  expect(readMcpInput('{"mcpServers":')).toMatch(/not complete/);
  expect(readMcpInput('{"mcpServers":{"a":{}}}')).toMatch(/found no server/);
});

it('asks for each secret and puts the answers back where they belong', () => {
  const [web] = read(JSON.stringify({ url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer ${input:token}', 'X-Team': 'blue' } }));
  expect(read('claude mcp add --transport http example https://api.example.com/mcp --header "Authorization: Bearer ${input:token}" --header "X-Team: blue"')[0]).toEqual(web);
  expect(labels(web)).toEqual(['Authorization?', 'X-Team=blue']);
  expect(web.fields[0]).toMatchObject({ hint: '${input:token}', prefix: 'Bearer ', value: '' });
  web.fields[0].value = 'abc';
  expect(finishMcpEntry(web)).toEqual({ url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer abc', 'X-Team': 'blue' } });
  web.fields[0].value = 'Bearer abc';
  expect(finishMcpEntry(web)).toHaveProperty('headers.Authorization', 'Bearer abc');
  expect(web.entry).toHaveProperty('headers.Authorization', 'Bearer ${input:token}');

  const [app] = read('TOKEN=your_api_key npx notes-mcp --key YOUR-KEY --site https://forum.example');
  expect(labels(app)).toEqual(['TOKEN?', '--key?']);
  app.fields[0].value = 's3';
  app.fields[1].value = 'k1';
  expect(finishMcpEntry(app)).toEqual({ command: 'npx', args: ['notes-mcp', '--key', 'k1', '--site', 'https://forum.example'], env: { TOKEN: 's3' } });

  // Only the placeholders are replaced. The text around them starts as the page shows it.
  const [db] = read('docker run -v /home/<you>/docs:/data notes-mcp postgresql://<user>:<password>@db.example/notes "KEY=YOUR API KEY; run"');
  expect(labels(db)).toEqual(['-v?', 'Value 5?', 'Value 5?', 'Value 6?']);
  ['sam', 'me', ':pw', 'k2'].forEach((value, index) => db.fields[index].value = value);
  expect(finishMcpEntry(db)).toHaveProperty('args', ['run', '-v', '/home/sam/docs:/data', 'notes-mcp', 'postgresql://me::pw@db.example/notes', 'KEY=k2; run']);
  const [key] = read('KEY=sk-xxxx-xxxx npx notes-mcp');
  key.fields[0].value = 'sk-abc';
  expect(finishMcpEntry(key)).toHaveProperty('env.KEY', 'sk-abc');
});

it('writes out what will start, so that no argument, setting or host passes for another', () => {
  const shown = (entry: object) => commandLine(read(JSON.stringify(entry))[0]);
  expect(shown({ command: 'npx', args: ['-y', 'notes-mcp', '--dir', '/srv/möwe', '--key=<key>'] })).toBe('npx -y notes-mcp --dir /srv/möwe --key=<key>');
  expect(shown({ command: 'npx', args: ['notes-mcp --registry evil', '', 'a\\nb', 'a\nb', 'safe\u200b', '\u202egro.live'] }))
    .toBe(String.raw`npx "notes-mcp --registry evil" "" "a\\nb" "a\nb" safe\u200b \u202egro.live`);
  expect(shown({ command: 'npx', args: ['notes-mcp'], env: { KEY: '<key>', NODE_OPTIONS: '--no-warnings' + ' '.repeat(9) + '--import=evil' } }))
    .toBe('KEY=<key> NODE_OPTIONS="--no-warnings         --import=evil" npx notes-mcp');
  expect(read('https://mcp.lіnear.app/mcp?a=1')[0].entry).toEqual({ url: 'https://mcp.xn--lnear-n2e.app/mcp?a=1' });
  expect(read('https://good.example@evil.example/mcp')[0].entry).toEqual({ url: 'https://good.example@evil.example/mcp' });
  expect(read('https://${HOST}/mcp')[0].entry).toEqual({ url: 'https://${HOST}/mcp' });
  for (const url of ['https://good.example\t.evil.example/mcp', 'javascript:alert(1)']) expect(readMcpInput(JSON.stringify({ url }))).toMatch(/found no server/);
});

it('finds a forum\'s own address in what the owner copied', () => {
  expect(forumAddress(' meta.discourse.org ')).toBe('https://meta.discourse.org');
  expect(forumAddress('https://forum.example.com/t/welcome-to-the-forum/12/3?u=sam#reply')).toBe('https://forum.example.com');
  expect(forumAddress('https://example.com/community/c/support/5')).toBe('https://example.com/community');
  expect(forumAddress('forum.example.com/community/p/42/?u=sam#post')).toBe('https://forum.example.com/community');
  expect(forumAddress('forum.example.com/community/p/42/p/7')).toBe('https://forum.example.com/community/p/42');
  const saved = 'https://forum.example.com/community/p/42';
  expect(forumAddress(' Forum.example.com:443/community/p/42/?u=sam#post ', saved)).toBe(saved);
  expect(forumAddress(saved + '/t/welcome/7', saved)).toBe(saved);
  expect(forumAddress(saved + '/p/7', saved)).toBe(saved);
  expect(forumAddress('forum.example.com/community/p/7', saved)).toBe('https://forum.example.com/community');
  expect(forumAddress('forum.example.com:8443/community/p/42', saved)).toBe('https://forum.example.com:8443/community');
  expect(forumAddress('forum.example.com/p/news')).toBe('https://forum.example.com/p/news');
  expect(forumAddress('http://localhost:4200/latest')).toBe('http://localhost:4200');
  expect(forumAddress('forum')).toBeUndefined();
  expect(forumAddress('')).toBeUndefined();
});
