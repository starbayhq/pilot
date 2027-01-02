// Only formats with a prefix of their own. A guess at random characters would stop ordinary messages.
const secret = new RegExp('(?<![\\w-])(?:' + [
  'sk-(?=[\\w-]*\\d)[\\w-]{20,}', 'xai-\\w{20,}', 'gsk_\\w{20,}', 'fw_\\w{20,}', 'hf_\\w{20,}', 'AIza[\\w-]{35}', // Models
  'gh[oprsu]_\\w{30,}', 'github_pat_\\w{30,}', 'glpat-[\\w-]{20,}', 'npm_\\w{30,}', // Code
  '[rs]k_live_\\w{20,}', 'xox[abeprs]-[\\w-]{20,}', 'tskey-[\\w-]{20,}', '\\d{8,10}:AA[\\w-]{33}' // Services
].join('|') + ')|-----BEGIN [A-Z ]*PRIVATE KEY-----');

/** The start of the first key or token in a text, enough for its owner to recognize it. */
export function findSecret(text: string) {
  const [found] = secret.exec(text) ?? [];
  return found && (found.startsWith('-') ? 'a private key' : found.slice(0, 8) + '…');
}
