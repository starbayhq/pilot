const hues = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'magenta'] as const;
/** What an add-on's `themes/<name>.json` holds. The server has checked it. Every color has the form #rrggbb. */
export type Theme = {
  id: string; name: string; scheme: 'light' | 'dark';
  colors: Record<'background' | 'text' | 'accent' | typeof hues[number], string> & Partial<Record<'selection' | 'surface' | 'sidebar', string>>;
};
export type ShownTheme = Pick<Theme, 'id' | 'name' | 'scheme'> & { css: string };

function luminance(color: string) {
  const [red, green, blue] = [1, 3, 5].map(at => {
    const value = parseInt(color.slice(at, at + 2), 16) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return .2126 * red + .7152 * green + .0722 * blue;
}
function contrast(a: string, b: string) {
  const [low, high] = [luminance(a), luminance(b)].sort((a, b) => a - b);
  return (high + .05) / (low + .05);
}

export function themeCss({ id, scheme, colors }: Theme) {
  /** Text on a button of this color. */
  const on = (color: string) => contrast(color, colors.background) >= 4.5 ? colors.background
    : contrast(color, '#000000') > contrast(color, '#ffffff') ? '#000000' : '#ffffff';
  const { background, text, accent, selection, surface, sidebar } = colors;
  const values = {
    '--palette-bg': background, '--palette-fg': text, '--palette-accent': accent, '--palette-on': on(accent), '--palette-gold': colors.yellow,
    '--palette-selection': selection, '--surface': surface, '--sidebar': sidebar,
    ...Object.fromEntries(hues.flatMap(hue => [['--palette-' + hue, colors[hue]], ['--eclipse-on-' + hue, on(colors[hue])]]))
  };
  return `[data-scheme="${scheme}"][data-palette="${id}"] { ${Object.entries(values).flatMap(([name, value]) => value ? `${name}: ${value};` : []).join(' ')}
  /* Muted and colored text in the side panel has to stay readable on a row under the pointer. */
  #side-panel { --tint: var(--surface); } }`;
}

/** Offers the themes of add-ons under Appearance, now and from the start of the next visit. */
export function setThemes(themes: readonly Theme[]) {
  const detail: ShownTheme[] = themes.map(theme => ({ id: theme.id, name: theme.name, scheme: theme.scheme, css: themeCss(theme) }));
  window.dispatchEvent(new CustomEvent('pilot:set-themes', { detail }));
}
