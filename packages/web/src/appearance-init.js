// This same-origin script runs before the workspace stylesheet and the Svelte app.
(() => {
  const key = 'pilot.appearance';
  const system = matchMedia('(prefers-color-scheme: dark)');
  const root = document.documentElement;
  // The themes of add-ons arrive after sign-in. This browser keeps them for the next start.
  const themesKey = 'pilot.themes', sheet = new CSSStyleSheet();
  let themes = [];
  document.adoptedStyleSheets.push(sheet);
  const read = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
  function setThemes(next) {
    themes = Array.isArray(next) ? next : [];
    sheet.replaceSync(themes.map(theme => theme.css).join('\n'));
  }
  // An empty ID stands for Pilot's own colors.
  const themeIds = scheme => ['', ...themes.filter(theme => theme.scheme === scheme).map(theme => theme.id)];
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
      settings[name] = values.includes(wanted) ? wanted : name === 'mode' ? 'dark' : values[0];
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
