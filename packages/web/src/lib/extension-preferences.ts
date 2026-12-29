export function extensionPreferencePrefix(base: string) {
  return `pilot.disabledExtension:${base}:`;
}

function preferenceKey(id: string, optIn?: string) {
  const base = import.meta.env.BASE_URL;
  return id === optIn ? `pilot.enabledExtension:${base}:${id}` : extensionPreferencePrefix(base) + id;
}

export function readDisabledExtensions(ids: readonly string[], optIn?: string): Set<string> {
  try {
    return new Set(ids.filter(id => {
      const saved = localStorage.getItem(preferenceKey(id, optIn));
      return id === optIn ? saved !== '1' : saved !== null;
    }));
  } catch {
    return new Set(optIn ? [optIn] : []);
  }
}

export function setExtensionEnabled(id: string, enabled: boolean, optIn?: string) {
  const key = preferenceKey(id, optIn);
  if (id === optIn ? enabled : !enabled) localStorage.setItem(key, '1');
  else localStorage.removeItem(key);
}
