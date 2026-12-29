// Keep this explicit. Loose checkouts in src/extensions are not approved for the build.
export const bundledModules = ['prompt-starters', 'eclipse'] as const;
export const bundledMcpForms = ['discourse', 'logbook'] as const;
export const bundledUiExtensions = [...bundledModules, ...bundledMcpForms] as const;
