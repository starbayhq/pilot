// This same-origin script runs before the workspace stylesheet and the Svelte app.
(() => {
  const key = 'pilot.appearance';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  // The palettes and the module loader use the same preferences for this page load.
  const prefix = document.currentScript.dataset.extensionPrefix;
  const disabled = new Set();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(prefix)) disabled.add(key.slice(prefix.length));
    }
  } catch { /* Use the default palettes and startup modules without storage. */ }
  root.dataset.disabledExtensions = JSON.stringify([...disabled]);
  for (const tag of document.head.querySelectorAll('[data-extension]')) {
    if (disabled.has(tag.dataset.extension)) tag.remove();
    else if (tag instanceof HTMLLinkElement) tag.disabled = false;
  }
  const defaultMode = document.querySelector('meta[name="pilot-theme"][data-preferred="default"]')?.dataset.scheme ?? 'system';
  // The themes of add-ons arrive after sign-in. This browser keeps them for the next start.
  const themesKey = 'pilot.themes', sheet = new CSSStyleSheet();
  let themes = [];
  document.adoptedStyleSheets.push(sheet);
  const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  function setThemes(next) {
    themes = Array.isArray(next) ? next : [];
    sheet.replaceSync(themes.map(theme => theme.css).join('\n'));
  }
  const themeIds = scheme => {
    const tags = [...document.querySelectorAll(`meta[name="pilot-theme"][data-scheme="${scheme}"]`)];
    // An empty ID uses the base colors when no enabled extension sets a default.
    const preferred = tags.find(tag => tag.dataset.preferred)?.content ?? '';
    return [preferred, ...[...tags.map(tag => tag.content), ...themes.filter(theme => theme.scheme === scheme).map(theme => theme.id)].filter(id => id !== preferred)];
  };
  const choices = {
    mode: () => ['system', 'light', 'dark'],
    lightTheme: () => themeIds('light'),
    darkTheme: () => themeIds('dark'),
    corners: () => ['sharp', 'rounded']
  };

  function setPalette() {
    const { mode, lightTheme, darkTheme } = root.dataset;
    const scheme = mode === 'system' ? (system.matches ? 'dark' : 'light') : mode;
    const theme = scheme === 'light' ? lightTheme : darkTheme;
    root.dataset.scheme = scheme;
    if (theme) root.dataset.palette = theme;
    else delete root.dataset.palette;
    window.dispatchEvent(new CustomEvent('pilot:appearance', { detail: themes }));
  }

  function render(input) {
    const settings = {};
    for (const [name, list] of Object.entries(choices)) {
      const values = list(), wanted = input?.[name];
      // Up to version 0.9.1, these palettes were part of Eclipse.
      const moved = typeof wanted === 'string' && name.endsWith('Theme') && wanted.replace(/^eclipse-/, 'palettes.');
      settings[name] = [wanted, moved].find(value => values.includes(value)) ?? (name === 'mode' ? defaultMode : values[0]);
    }
    Object.assign(root.dataset, settings);
    setPalette();
    return settings;
  }

  const restore = () => render(read(key));

  setThemes(read(themesKey));
  restore();
  system.addEventListener('change', () => {
    if (root.dataset.mode === 'system') setPalette();
  });
  window.addEventListener('storage', event => {
    if (event.key === themesKey || event.key === null) setThemes(read(themesKey));
    if (event.key === key || event.key === themesKey || event.key === null) restore();
  });
  window.addEventListener('pilot:set-appearance', event => {
    const wanted = { ...root.dataset, ...read(key), ...event.detail };
    const settings = render(wanted);
    // Keep a theme that is missing for now, such as one of an add-on that is off.
    for (const name of ['lightTheme', 'darkTheme']) settings[name] = wanted[name];
    try { localStorage.setItem(key, JSON.stringify(settings)); } catch { /* Still applies in this tab. */ }
  });
  window.addEventListener('pilot:set-themes', event => {
    setThemes(event.detail);
    try { localStorage.setItem(themesKey, JSON.stringify(themes)); } catch { /* Still applies in this tab. */ }
    render({ ...root.dataset, ...read(key) });
  });
})();
