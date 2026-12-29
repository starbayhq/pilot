import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

if (!process.version.startsWith('v26.')) {
  console.error(`Pilot needs Node.js 26. This is ${process.version}.`);
  process.exit(1);
}
process.chdir(resolve(import.meta.dirname, '..'));
// pnpm run can install dependencies before a script gets to check the lockfile.
for (const args of [
  ['install', '--frozen-lockfile', '--engine-strict'],
  ['-r', '--workspace-concurrency=1', 'run', 'build', '--logLevel', 'warn']
]) {
  const { status, error } = spawnSync('pnpm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (error) console.error(error.code === 'ENOENT' ? 'Pilot needs pnpm. Run npm install --global pnpm@12.30.1' : error.message);
  if (status !== 0) process.exit(status ?? 1);
}
await import('../packages/server/dist/server.mjs');
