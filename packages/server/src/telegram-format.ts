import { Hooks, Marked } from 'marked';
import { markdownEmphasisLimit } from '@starbayhq/pilot-core/contracts';

// Telegram knows only these named entities.
const entity = /&(?!(?:lt|gt|amp|quot|apos|nbsp|hellip|[mn]dash|[lr][sd]quo|#\d+|#x[\da-fA-F]+);)/g;
const escape = (text: string) => text.replace(entity, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Only the tags written here and by Marked for plain Markdown may reach Telegram. It would load a picture from any
 * address and show buttons, so HTML in a reply stays text and a picture becomes a link.
 */
const parser = new Marked({ breaks: true, renderer: {
  html: ({ text }) => /^<br ?\/?>$/i.test(text) ? '<br>' : escape(text),
  text(token) { return 'tokens' in token && token.tokens ? this.parser.parseInline(token.tokens) : escape(token.text); },
  link({ href, tokens }) {
    const target = escape(href), text = this.parser.parseInline(tokens) || target;
    if (/^(?:https?:\/\/|mailto:)/i.test(href)) return '<a href="' + target + '">' + text + '</a>';
    return text === target ? text : text + ' (' + target + ')';
  },
  image({ href, text }) { return this.link({ type: 'link', raw: text, href, text, tokens: [{ type: 'text', raw: text, text }] }); },
  checkbox: ({ checked }) => '<input type="checkbox"' + (checked ? ' checked>' : '>'),
  table({ header, rows }) {
    return '<table bordered>' + [header, ...rows].map(row => '<tr>' + row.map(cell => this.tablecell(cell)).join('') + '</tr>').join('') + '</table>';
  }
} });

/** A reply below its plain heading as Telegram's HTML, or nothing if it has to go out as plain text. */
export function telegramHtml(markdown: string, heading = '') {
  // Telegram takes no more text in one message.
  if (heading.length + markdown.length > 32_768) return;
  try {
    const hooks = new Hooks();
    hooks.emStrongMask = markdownEmphasisLimit();
    return (heading && '<p>' + escape(heading).replaceAll('\n', '<br>') + '</p>') + parser.parse(markdown, { async: false, hooks });
  } catch { /* Too deeply nested or too expensive to format. */ }
}
