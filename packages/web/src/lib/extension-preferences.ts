export function extensionPreferencePrefix(base: string) {
  return `pilot.disabledExtension:${base}:`;
}

function preferenceKey(id: string, optIn: readonly string[]) {
  const base = import.meta.env.BASE_URL;
  return optIn.includes(id) ? `pilot.enabledExtension:${base}:${id}` : extensionPreferencePrefix(base) + id;
}

export function readDisabledExtensions(ids: readonly string[], optIn: readonly string[]): Set<string> {
  try {
    return new Set(ids.filter(id => {
      const saved = localStorage.getItem(preferenceKey(id, optIn));
      return optIn.includes(id) ? saved !== '1' : saved !== null;
    }));
  } catch {
    return new Set(optIn);
  }
}

export function setExtensionEnabled(id: string, enabled: boolean, optIn: readonly string[]) {
  const key = preferenceKey(id, optIn);
  if (optIn.includes(id) ? enabled : !enabled) localStorage.setItem(key, '1');
  else localStorage.removeItem(key);
}
