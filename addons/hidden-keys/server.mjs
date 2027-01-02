import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const placeholder = '[hidden by Pilot]';
/** Forms that nothing but a key has. */
const keys = new RegExp([
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[^]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/,
  /\bsk-(?=[\w-]*\d)(?=[\w-]*[A-Z])[\w-]{20,}/, // OpenAI, Anthropic, OpenRouter and others
  /\b(?:gh[pousr]_|github_pat_|glpat-|hf_|npm_|xox[abeprs]-|[sr]k_live_|tskey-|pypi-)[\w-]{20,}/,
  /\bAIza[\w-]{35}/,
  /\b\d{8,10}:AA[\w-]{33}/ // Telegram
].map(({ source }) => source).join('|'), 'g');
/** What a .env file or the command env says, such as DB_PASSWORD=…. Code has spaces there or a variable. */
const settings = /((?<![\w$.-])(?:[A-Z][A-Z\d_]*_)?(?:(?:API|ACCESS|SECRET|PRIVATE|SIGNING|ENCRYPTION)_?KEY|TOKEN|SECRET|PASSWORD)=)(?:"[^"$\n]{8,}"|'[^'\n]{8,}'|[^\s"'`$(<[][^\s"'`$(]{7,})/g;

/** The keys that Pilot and its add-ons have saved, or got from the environment. */
async function ownKeys(data) {
  const found = new Set();
  function collect(value, name) {
    if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) collect(entry, Array.isArray(value) ? name : key);
    else if (typeof value === 'string' && /key|token|secret|password|authorization|^access$|^refresh$/i.test(name)) {
      for (const part of value.split(/\s+/)) if (part.length >= 16 && !/^(?:\/|\w+:\/\/)/.test(part)) found.add(part);
    }
  }
  const extensions = join(data, 'extensions'), folders = await readdir(extensions).catch(() => []);
  await Promise.all([data, ...folders.map(folder => join(extensions, folder))].map(async folder => {
    for (const file of await readdir(folder).catch(() => [])) {
      if (file !== 'access-token' && !file.endsWith('.json')) continue;
      const text = await readFile(join(folder, file), 'utf8').catch(() => '');
      if (file === 'access-token') collect(text, 'token');
      else try { collect(JSON.parse(text), ''); } catch { /* Another program may be writing it. */ }
    }
  }));
  collect(process.env, '');
  return found;
}

export default ({ pi, dataDir }) => {
  const data = join(dataDir, '../..');
  return {
    offline: true,
    hooks: [pi.hook(pi.ToolTask, {
      // The model would save the placeholder in place of the key.
      beforeTool: ({ arguments: input }) => JSON.stringify(input).includes(placeholder)
        ? { block: `“${placeholder}” stands for a key that you cannot see. Leave its line as it is, or let a command use the key without printing it.` } : undefined,
      async afterTool(_call, result) {
        const own = await ownKeys(data);
        let hidden = false;
        function clean(value) {
          if (Array.isArray(value)) return value.map(clean);
          if (value && typeof value === 'object') return value.type === 'image' ? value : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clean(entry)]));
          if (typeof value !== 'string') return value;
          let text = value.replace(keys, placeholder).replace(settings, '$1' + placeholder);
          for (const key of own) text = text.replaceAll(key, placeholder);
          hidden ||= text !== value;
          return text;
        }
        const { output, structuredOutput } = result;
        const next = { ...result, output: clean(output), ...structuredOutput !== undefined && { structuredOutput: clean(structuredOutput) } };
        return hidden ? next : undefined;
      }
    })]
  };
};
