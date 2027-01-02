import type { Component } from 'svelte';
import type { ModelInfo } from '@starbayhq/pilot-core/contracts';

/** The workspace passes its current state to commands and components. */
export interface UiContext {
  /** IDs of browser extensions that registered successfully in this workspace. */
  readonly uiExtensions?: readonly string[];
  /** Available server extension IDs, soon after sign-in. */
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

/** Also for the buttons beside Quote. */
export function isUiCommandAvailable(command: Pick<UiCommand, 'label' | 'available'>, context: UiContext) {
  try {
    return command.available?.(context) ?? true;
  } catch (error) {
    console.error(`Error checking availability of ${command.label}.`, error);
    return false;
  }
}

/** What the user has selected in the chat, as Markdown. `id` stays the same when they try again. */
export interface UiPassage { id: string; body: string; source: { url: string; title: string } }
export type UiLink = { url: string; label: string };
/** A button beside Quote. Return a link to show it in place of the button. Throw an error to show its message. */
export interface UiSelectionAction {
  label: string;
  available?(context: UiContext): boolean;
  run(passage: UiPassage, context: UiContext): Promise<UiLink | void> | UiLink | void;
}

export type UiComponent = Component<{ context: UiContext }>;

export interface UiSearchResult {
  id: string;
  label: string;
  run(): void | Promise<void>;
}

export type PanelComponent = Component<{ context: UiContext }, { beforeLeave?(back: boolean): boolean | Promise<boolean> }>;
export type UiPanel = { title: string } & ({ component: PanelComponent } | { load: () => PanelComponent | Promise<PanelComponent> });

export interface UiExtension {
  panel?(context: UiContext): UiPanel | undefined;
  headerActions?: UiComponent;
  sidebar?: UiComponent;
  appearance?: UiComponent;
  /** Below its switch in Settings → Add-ons, such as a form for a key. */
  settings?: UiComponent;
  search?(query: string, context: UiContext): Promise<UiSearchResult[]>;
  id: string;
  commands?: readonly UiCommand[];
  selectionActions?: readonly UiSelectionAction[];
  newConversation?: UiComponent;
  composerActions?: UiComponent;
}
