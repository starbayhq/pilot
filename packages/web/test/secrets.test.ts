import { expect, it } from 'vitest';
import { findSecret } from '../src/lib/secrets';

it('recognizes keys by their prefix and leaves ordinary text alone', () => {
  // Scanners of public repositories must not take these for real keys.
  const key = (prefix: string, length = 40) => prefix + 'x1'.repeat(length / 2);
  for (const prefix of ['sk-', 'sk-ant-api03-', 'xai-', 'ghp_', 'github_pat_', 'glpat-', 'sk_live_']) {
    expect(findSecret(`Use ${key(prefix)}, please`), prefix).toBe(key(prefix).slice(0, 8) + '…');
  }
  expect(findSecret('KEY=' + key('sk-'))).toBe('sk-x1x1x…');
  expect(findSecret('-----BEGIN OPENSSH PRIVATE' + ' KEY-----\nabc')).toBe('a private key');
  for (const text of ['', 'task-' + key(''), 'Set OPENAI_API_KEY=sk-… first', 'sk-learn-intelligent-extension', 'sk-short', 'commit ' + 'a1'.repeat(20)]) {
    expect(findSecret(text), text).toBeUndefined();
  }
});
