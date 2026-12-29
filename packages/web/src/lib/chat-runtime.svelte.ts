import { developmentProjectName, workspaceKey } from '@starbayhq/pilot-core/contracts';
import type { AgentInfo, ConversationPatch, ModelInfo, ThinkingLevel, WorkspaceChoice } from '@starbayhq/pilot-core/contracts';
import type { ProviderStatus } from './ChatGPTLogin.svelte';
import type { TelegramStatus } from './TelegramSetup.svelte';
import type { ChatWorkspace } from './chat-workspace.svelte';
import type { Draft, DraftSettings } from './attachments';
import { api, ApiError, controlTimeout, request as get } from './api';
import { messageDigest, pendingDelivery } from './drafts';
import { locationOptions, preferredProject, projectAccess, rememberProject } from './workspace-choice';

// Existing chats follow the server's summary. A new chat keeps its own settings
// so a refresh or a retry cannot silently change where the draft will run.
export class ChatRuntime {
  models = $state.raw<ModelInfo[]>([]);
  grokConnected = $derived(this.models.some(model => model.provider === 'xai'));
  agent = $state.raw<AgentInfo>();
  provider = $state.raw<ProviderStatus>({ enabled: false, connected: false });
  /** Unknown until something asks for it. */
  telegram = $state.raw<TelegramStatus>();
  #settings = $state<DraftSettings>({ model: '', thinkingLevel: null });
  #pickedModel = false;
  #catalogRequest = 0;
  #agentRequest = 0;
  #workspace: ChatWorkspace;
  constructor(workspace: ChatWorkspace) {
    this.#workspace = workspace;
  }
  #id = $derived.by(() => this.#workspace.active.id);
  row = $derived.by(() => this.#workspace.byId.get(this.#id));
  #source = $derived(this.row ?? this.#settings);
  model = $derived(this.#source.model);
  thinkingLevel = $derived(this.#source.thinkingLevel);
  project = $derived(this.#source.project);
  location = $derived(this.#source.location);
  activeModel = $derived(this.models.find(item => item.id === this.model));
  managed = $derived(!!this.agent?.locations);
  #defaultLocation = $derived<WorkspaceChoice | undefined>(this.managed ? this.agent?.defaultLocation ?? 'none' : undefined);
  #projects = $derived(projectAccess(this.agent, this.location));
  projectChat = $derived(this.row?.project && !this.row.workspaceUnavailable &&
    (this.#projects?.canCreateProjects || this.#projects?.projects?.includes(this.row.project)) ? this.row : undefined);
  locations = $derived(this.#id ? [] : locationOptions(this.agent?.locations, this.location));
  unavailableReason = $derived.by(() => {
    if (!this.location || this.location === 'none') return '';
    // The stream verifies pinned identities, even in a tab with older workspace settings.
    if (this.#id && !this.row?.workspaceUnavailable) return '';
    const destination = this.agent?.locations?.find(item => item.id === this.location);
    if (!destination && (!this.#id || this.managed)) return 'disabled';
    if (this.#id || destination?.unavailable) return 'unavailable';
    return '';
  });
  invalidProject = $derived(!this.#id && this.#projects?.canCreateProjects && !developmentProjectName.test(this.project ?? ''));
  yolo = $derived(this.#id ? this.row?.yolo :
    !this.unavailableReason && (this.location ? !!this.#projects : !!this.agent?.workspace)
    && (this.#settings.yolo ?? this.agent?.defaultYolo ?? false));

  offlineByDefault = $derived(!!this.location && !!this.agent?.offline?.includes(workspaceKey(this.location, this.project)));
  offline = $derived(this.#id ? !!this.row?.offline : this.#settings.offline ?? this.offlineByDefault);

  // Without a choice for this chat, the server's default decides. Another device can have changed it since.
  creationSettings = $derived({ ...this.#settings, yolo: !!this.yolo, offline: this.offline || this.#settings.offline });

  unsaved = $derived.by(() => this.#workspace.drafts.unsaved.has(this.#id));
  draft: Draft = $derived.by(() => this.#workspace.drafts.get(this.#id) ?? { text: '', attachments: [] });
  unconfirmed = $derived(!!this.draft.attempt && !this.draft.attempt.rejected && !!(this.draft.text || this.draft.attachments.length));

  // Undo or removing a file can bring back the exact queued text. Only hash candidates of the same length.
  queueCheck = $derived.by(() => {
    const { checkQueue, text, attachments } = this.draft;
    if (!checkQueue || attachments.length) return;
    if (checkQueue === true) return { matches: true }; // Older drafts have only a flag.
    const prompt = text.trim();
    if (prompt.length !== checkQueue.length) return;
    let matches = $state(false);
    const ready = messageDigest({ text: prompt }).then(
      digest => { matches = digest === checkQueue.digest; },
      () => { matches = true; } // Keep the warning if the browser cannot verify the edit.
    );
    return { ready, get matches() { return matches; } };
  });

  /** What another device may have changed since this draft was written. Sending waits until the user has seen it. */
  draftOutdated = $derived.by(() => {
    if (!this.#workspace.drafts.has(this.#id)) return;
    const { settings } = this.draft;
    if (this.#id && settings?.model !== this.model) return 'model';
    return settings?.offline && !this.offline ? 'web' : undefined;
  });

  updateDraft(next: Draft) {
    const id = this.#id;
    if (next.checkQueue === true && next.text.trim() !== this.draft.text.trim()) {
      next = { ...next, checkQueue: undefined };
    }
    const settings = id ? { model: this.model, thinkingLevel: this.thinkingLevel, ...next.settings } : { ...this.#settings };
    // What was written without web access must not go out with it unnoticed.
    if ((this.offline || next.settings?.offline) && (next.text || next.attachments.length)) settings.offline = true;
    this.#workspace.drafts.set(id, { ...next, settings });
  }

  clearCommand(command?: string) {
    // An ordinary /settings command must leave a new chat free to follow the new workspace default.
    const followDefault = !this.#id && !this.draft.workspaceChosen && !pendingDelivery(this.draft)
      && this.#settings.yolo === undefined && this.#settings.offline === undefined;
    if (command === '/new' || followDefault) this.#workspace.drafts.delete(this.#id);
    else this.updateDraft({ ...this.draft, text: '', attachments: [] });
  }

  #compatibleLevel(model: string, level?: ThinkingLevel | null) {
    return level && this.models.find(item => item.id === model)?.thinkingLevels?.includes(level) ? level : null;
  }

  openDraft() {
    const saved = this.#workspace.drafts.get('')?.settings;
    this.#pickedModel = !!saved;
    const model = this.agent?.model ?? '';
    const settings = saved ?? { model, thinkingLevel: this.#compatibleLevel(model, this.agent?.thinkingLevel) };
    const location = settings.location ?? this.#defaultLocation;
    this.#settings = { ...settings, location, project: settings.project ?? preferredProject(this.agent, location) };
  }

  changeDraft(patch: ConversationPatch) {
    if (patch.location !== undefined) {
      if (patch.location === this.location) return;
      if (this.location && this.#projects?.canCreateProjects && this.project && developmentProjectName.test(this.project)) {
        rememberProject(this.project, this.location);
      }
      this.#settings = { ...this.#settings, location: patch.location,
        project: patch.project ?? preferredProject(this.agent, patch.location),
        yolo: this.#settings.yolo === false ? false : undefined, offline: this.#settings.offline || undefined };
    } else if (patch.model) {
      this.#pickedModel = true;
      this.#settings.thinkingLevel = this.#compatibleLevel(patch.model, this.thinkingLevel);
      this.#settings.model = patch.model;
    } else if (patch.thinkingLevel !== undefined) this.#settings.thinkingLevel = patch.thinkingLevel;
    else if (patch.project !== undefined) {
      this.#settings.project = patch.project;
      // Web access that was turned on for one project says nothing about another.
      this.#settings.offline ||= undefined;
      if (this.#projects?.projects?.includes(patch.project)) rememberProject(patch.project, this.location);
    } else if (patch.yolo !== undefined) this.#settings.yolo = patch.yolo;
    else if (patch.offline !== undefined) {
      this.#settings.offline = patch.offline || (this.offlineByDefault || this.draft.creation?.offline ? false : undefined);
    }
    if (patch.location !== undefined || patch.project !== undefined) {
      this.updateDraft({ ...this.draft, workspaceChosen: true });
    } else if (patch.yolo !== undefined || patch.offline !== undefined || this.#workspace.drafts.has('')) {
      this.updateDraft(patch.offline === undefined ? this.draft : { ...this.draft, settings: undefined });
    }
  }

  async savePreference(setting: 'web-access' | 'assistant-name', value: object) {
    const request = ++this.#agentRequest;
    const agent = await api<AgentInfo>('settings/' + setting, 'PUT', value);
    if (request === this.#agentRequest) this.agent = agent;
    this.#workspace.announceSettings();
  }

  async refreshTelegram() {
    const known = this.telegram;
    const status = await api<TelegramStatus>('telegram');
    // The setup dialog can have learned more meanwhile.
    if (this.telegram === known) this.telegram = status;
  }

  invalidate(all = false) {
    if (all) { ++this.#catalogRequest; this.telegram = undefined; }
    ++this.#agentRequest;
  }
  async updateGrok(connected: boolean) {
    if (connected) return this.refreshCatalog();
    // Grok is never the default. Drop its models immediately, even if an earlier catalog is still on the way.
    ++this.#catalogRequest;
    this.models = this.models.filter(model => model.provider !== 'xai');
  }

  async refreshCatalog(next?: ProviderStatus) {
    const request = ++this.#catalogRequest;
    const metadata = ++this.#agentRequest;
    // Chromium can queue a fresh GET behind another tab's stalled request until its headers arrive.
    const init: RequestInit = { cache: 'no-store', signal: controlTimeout() };
    const result = await Promise.all([
      get<ModelInfo[]>('models', init), get<AgentInfo>('agent', init),
      next ?? get<ProviderStatus>('providers/openai/status', init)
    ]).catch(error => { if (request === this.#catalogRequest) throw error; });
    if (!result || request !== this.#catalogRequest) return;
    [this.models, , this.provider] = result;
    if (metadata === this.#agentRequest) this.#applyAgent(result[1]);
    if (this.#id) return;
    // A connection change may alter both the default and the set of billable providers.
    const keep = this.#pickedModel || !!this.draft.text || !!this.draft.attachments.length;
    if (keep && !this.activeModel) return;
    const model = keep ? this.model : (this.agent?.model ?? '');
    const thinkingLevel = this.#compatibleLevel(model, this.thinkingLevel);
    if (model !== this.model || thinkingLevel !== this.thinkingLevel) {
      this.#settings = { ...this.#settings, model, thinkingLevel };
      if (this.#workspace.drafts.has('')) this.updateDraft(this.draft);
    }
  }

  async refreshAgent(applyDefault = false) {
    const request = ++this.#agentRequest;
    const agent = await get<AgentInfo>('agent', { cache: 'no-store' }).catch(error => {
      if (request === this.#agentRequest && (applyDefault || (error instanceof ApiError && error.status === 401))) this.#workspace.report(error);
    });
    if (agent && request === this.#agentRequest) this.#applyAgent(agent, applyDefault);
  }

  #applyAgent(agent: AgentInfo, applyDefault = false) {
    const previous = this.#settings.location;
    const followDefault = !this.#workspace.drafts.has('') && (applyDefault || (previous === this.#defaultLocation && !this.unavailableReason));
    this.agent = agent;
    if (this.#id) return;
    const location = followDefault ? this.#defaultLocation : previous;
    const sameLocation = location === previous;
    const project = (sameLocation ? this.#settings.project : undefined) ?? preferredProject(agent, location);
    if (!sameLocation || project !== this.#settings.project) {
      this.#settings = { ...this.#settings, location, project,
        yolo: sameLocation || this.#settings.yolo === false ? this.#settings.yolo : undefined, offline: this.#settings.offline || undefined };
      if (this.#workspace.drafts.has('')) this.updateDraft(this.draft);
    }
  }

  rememberProject(project?: string, location?: WorkspaceChoice) {
    if (!project) return;
    rememberProject(project, location);
    // Hosts without location selection share one project list. Managed locations refresh on opening a draft.
    if (!location && this.agent?.canCreateProjects && this.agent.projects && !this.agent.projects.includes(project)) {
      this.agent = { ...this.agent, projects: [...this.agent.projects, project] };
    }
  }
}
