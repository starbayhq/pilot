import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const { default: hiddenKeys } = await import(new URL('../../../addons/hidden-keys/server.mjs', import.meta.url).href);

it('hides keys from the model and keeps everything else', async () => {
  const data = await mkdtemp(join(tmpdir(), 'pilot-hidden-keys-')), dataDir = join(data, 'extensions/addon.hidden-keys');
  try {
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(data, 'extensions/addon.gateway'));
    await writeFile(join(data, 'access-token'), 'pilot-sign-in-0123456789\n');
    await writeFile(join(data, 'chatgpt-auth.json'), JSON.stringify({ credential: { access: 'chatgpt-access-0123456789', accountId: 'account-0123456789' } }));
    await writeFile(join(data, 'extensions/addon.gateway/servers.json'), JSON.stringify([{ id: 'a-long-server-name', key: 'gateway-0123456789', url: 'https://models.example.com' }]));
    const { hooks: [{ beforeTool, afterTool }] } = hiddenKeys({ dataDir, pi: { ToolTask: {}, hook: (_task: object, hooks: object) => hooks } });
    const seen = async (text: string) => (await afterTool({}, { output: [{ type: 'text', text }], details: text }))?.output[0].text ?? text;
    const key = 'Ab1'.repeat(14), secrets = [
      'pilot-sign-in-0123456789', 'chatgpt-access-0123456789', 'gateway-0123456789', 'sk-proj-' + key, 'ghp_' + key,
      '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'
    ];
    for (const secret of secrets) expect(await seen(`before ${secret} after`)).toBe('before [hidden by Pilot] after');
    expect(await seen('PORT=3000\nDB_PASSWORD=correct-horse\nexport API_KEY="with some spaces"')).toBe('PORT=3000\nDB_PASSWORD=[hidden by Pilot]\nexport API_KEY=[hidden by Pilot]');
    for (const text of ['const API_KEY = process.env.API_KEY;', 'TOKEN=$(cat token) curl', 'MAX_TOKENS=100000000', 'sk-loading-circle-container', 'account-0123456789 a-long-server-name https://models.example.com']) {
      expect(await afterTool({}, { output: [{ type: 'text', text }] })).toBeUndefined();
    }
    expect((await afterTool({}, { diagnostics: [{ severity: 'error', message: 'Line 2 is:\nDB_PASSWORD=correct-horse' }] })).diagnostics[0].message).toBe('Line 2 is:\nDB_PASSWORD=[hidden by Pilot]');
    expect(beforeTool({ arguments: { path: '.env', content: 'DB_PASSWORD=' + await seen(secrets[0]) } })).toEqual({ block: expect.stringContaining('a key that you cannot see') });
    expect(beforeTool({ arguments: { path: '.env' } })).toBeUndefined();
  } finally { await rm(data, { recursive: true, force: true }); }
});
