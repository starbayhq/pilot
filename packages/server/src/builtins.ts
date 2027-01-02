import type { HostExtension, PilotRuntime, RuntimeOptions } from '@starbayhq/pilot-core';
import { hostedSearchExtensionName, planExtensionName, questionExtensionName } from '@starbayhq/pilot-core/contracts';
import { addonsExtensionName, attachmentsExtensionName, mcpSettingsName, otherChatsExtensionName, projectCodingName, projectReadExtensionName, projectShellName, publicWebExtensionName, skillsExtensionName } from './extension-names.ts';
import type { Addons } from './addons.ts';
import type { ExtensionFetch } from './extensions.ts';

export type RuntimeFlag = Extract<keyof RuntimeOptions, `${string}Enabled`>;
type Context = { addons: Addons; dataDir: string; codingRoot?: string; workspaceRoot?: string; started: () => Promise<PilotRuntime> };
type Builtin = {
  name: string; optIn?: boolean; flag?: RuntimeFlag; afterLocations?: boolean;
  open?(context: Context): Promise<{
    extension: HostExtension; fetch?: ExtensionFetch; close?: () => Promise<void>; routineServiceCheck?: RuntimeOptions['routineServiceCheck'];
    skillNames?(): string[];
  }>;
};

export const builtins: readonly Builtin[] = [
  { name: 'pilot.delegate', flag: 'delegationEnabled' },
  { name: 'pilot.routines', flag: 'routinesEnabled' },
  { name: questionExtensionName, flag: 'questionsEnabled' },
  { name: planExtensionName, open: async () => ({ extension: (await import('@starbayhq/pilot-core/plan')).planExtension }) },
  { name: 'pilot.system-diagnostics', open: async () => (await import('./system-diagnostics.ts')).openDiagnostics() },
  { name: 'pilot.web-artifacts', open: async () => ({ extension: (await import('@starbayhq/pilot-core/web-artifacts')).webArtifactsExtension }) },
  { name: 'pilot.clock', open: async () => ({ extension: (await import('./clock.ts')).clockExtension }) },
  { name: hostedSearchExtensionName, flag: 'hostedSearchEnabled' },
  { name: publicWebExtensionName, open: async () => ({ extension: (await import('./public-web.ts')).publicWebExtension }) },
  { name: attachmentsExtensionName, open: async ({ dataDir }) => ({ extension: (await import('./uploads.ts')).attachmentReader(dataDir) }) },
  { name: skillsExtensionName, open: async ({ dataDir, addons }) => (await import('./skills.ts')).openSkills(dataDir, addons.skills) },
  { name: addonsExtensionName, open: async ({ dataDir, addons }) => ({ extension: (await import('./addon-tools.ts')).createAddonTools(dataDir, addons) }) },
  { name: otherChatsExtensionName, open: async ({ started }) => ({ extension: (await import('./other-chats.ts')).createOtherChats(started) }) },
  { name: mcpSettingsName },
  { name: projectReadExtensionName, optIn: true, async open({ codingRoot, dataDir }) {
    return { extension: await (await import('./coding.ts')).createProjectReadExtension(codingRoot!, dataDir) };
  } },
  { name: projectCodingName },
  { name: projectShellName },
  // The add-on Notes. Configurations from before it was one can leave it out or select it by this name.
  { name: 'eclipse' },
  { name: 'pilot.workspace', optIn: true, afterLocations: true, async open({ workspaceRoot, dataDir }) {
    return { extension: await (await import('@starbayhq/pilot-core/workspace')).createWorkspaceExtension(workspaceRoot!, dataDir) };
  } },
  { name: 'codemode', optIn: true, afterLocations: true, open: async () => (await import('./codemode.ts')).openCodemode() }
];
