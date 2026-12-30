import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import pilot from '../../../package.json' with { type: 'json' };

// Git substitutes the full commit ID when exporting an archive. In a checkout,
// restrict Git to this root so an unpacked copy cannot inherit a parent repo.
export function sourceBuild() {
  const root = new URL('../../../', import.meta.url);
  let commit = '$Format:%H$';
  if (existsSync(new URL('.git', root))) {
    try {
      commit = execFileSync('git', ['--git-dir=.git', 'rev-parse', '--verify', 'HEAD'], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
    } catch { /* The version alone is still useful without Git. */ }
  }
  return { version: pilot.version, commit: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? commit : undefined };
}
