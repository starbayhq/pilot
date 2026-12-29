import type { Component } from 'svelte';
import type { ModelInfo } from '@starbayhq/pilot-core/contracts';

/** The workspace passes its current state to commands and components. */
export interface UiContext {
  /** IDs of browser extensions that registered successfully in this workspace. */
  readonly uiExtensions?: readonly string[];
  /** Available server extension IDs after sign-in, when requested by a UI extension. */
  readonly hostExtensions?: readonly string[];
  refreshHostExtensions?(): Promise<void>;
  readonly assistantName?: string;
  renameAssistant?(): void;
  readonly panel: string | null;
  showPanel(id: string | null): void;
  revealChat(): Promise<boolean>;
  readonly conversationId: string | null;
  readonly model: string;
  /** Catalog entry for the active model, if it is available. */
  readonly modelInfo?: Readonly<ModelInfo>;
  readonly thinkingLevel?: string | null;
  readonly draft: string;
  readonly canEditDraft: boolean;
  setDraft(text: string): void;
}

export interface UiCommand {
  command: `/${string}`;
  label: string;
  available?(context: UiContext): boolean;
  run(context: UiContext): void | Promise<void>;
}

export function isUiCommandAvailable(command: UiCommand, context: UiContext) {
  try {
    return command.available?.(context) ?? true;
  } catch (error) {
    console.error(`Error checking availability of ${command.command}.`, error);
    return false;
  }
}

export type UiComponent = Component<{ context: UiContext }>;

export interface UiSearchResult {
  id: string;
  label: string;
  run(): void | Promise<void>;
}

export type PanelComponent = Component<{ context: UiContext }, { beforeLeave?(back: boolean): boolean | Promise<boolean> }>;
export type UiPanel = { title: string } & (
  { component: PanelComponent } | { load: () => PanelComponent | Promise<PanelComponent> } | { href: string }
);

export interface UiExtension {
  panel?(context: UiContext): UiPanel | undefined;
  /** Request the shared list of host capabilities for components, commands and search. */
  usesHostExtensions?: boolean;
  headerActions?: UiComponent;
  sidebar?: UiComponent;
  appearance?: UiComponent;
  search?(query: string, context: UiContext): Promise<UiSearchResult[]>;
  id: string;
  commands?: readonly UiCommand[];
  newConversation?: UiComponent;
  composerActions?: UiComponent;
}
