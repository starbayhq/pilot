import { developmentProjectName, workspaceKey } from '@starbayhq/pilot-core/contracts';
import type { AgentInfo, ConversationPatch, ModelInfo, ThinkingLevel, WorkspaceChoice } from '@starbayhq/pilot-core/contracts';
import type { ProviderStatus } from './ChatGPTLogin.svelte';
import type { TelegramStatus } from './TelegramSetup.svelte';
import type { ChatWorkspace } from './chat-workspace.svelte';
import type { Draft, DraftSettings } from './attachments';
import { api, ApiError, controlTimeout, request as get } from './api';
import { keepModel, keepWorkspace, messageDigest } from './drafts';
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
  draft: Draft = $derived.by(() => this.#workspace.drafts.get(this.#id) ?? {
    text: '', attachments: [], ...(!this.#id && { modelChosen: false, workspaceChosen: false })
  });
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
    if (command === '/new') this.#workspace.drafts.delete(this.#id);
    else this.updateDraft({ ...this.draft, text: '', attachments: [] });
  }

  #compatibleLevel(model: string, level?: ThinkingLevel | null) {
    if (!level) return null;
    // Keep the level until the catalog can tell us whether the model supports it.
    const entry = this.models.find(item => item.id === model);
    return !entry || entry.thinkingLevels?.includes(level) ? level : null;
  }

  openDraft() {
    const draft = this.draft;
    const saved = keepModel(draft) ? draft.settings : undefined;
    const pinned = keepWorkspace(draft);
    const workspace = pinned ? draft.settings : undefined;
    const model = saved?.model ?? this.agent?.model ?? '';
    const thinkingLevel = this.#compatibleLevel(model, saved ? saved.thinkingLevel : this.agent?.thinkingLevel);
    // A draft from before location selection never opted into the new workspace.
    const location = workspace?.location ?? (pinned && this.managed ? 'none' : this.#defaultLocation);
    const project = location === 'none' ? undefined : workspace?.project ?? preferredProject(this.agent, location);
    this.#settings = { ...workspace, model, thinkingLevel, location, project };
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
    if (patch.model || patch.thinkingLevel !== undefined) {
      this.updateDraft({ ...this.draft, modelChosen: true });
    } else if (patch.location !== undefined || patch.project !== undefined) {
      this.updateDraft({ ...this.draft, workspaceChosen: true });
    } else this.updateDraft(patch.offline === undefined ? this.draft : { ...this.draft, settings: undefined });
  }

  async savePreference(setting: 'web-access' | 'assistant-name', value: object) {
    const request = ++this.#agentRequest;
    const owner = this.#workspace.active;
    const agent = await api<AgentInfo>('settings/' + setting, 'PUT', value);
    if (request === this.#agentRequest) this.#syncAgent(agent)?.catch(error => {
      if (owner === this.#workspace.active && request === this.#agentRequest) this.#workspace.report(error);
    });
    this.#workspace.announceSettings();
  }

  async refreshTelegram() {
    const known = this.telegram;
    const status = await api<TelegramStatus>('telegram');
    // The setup dialog can have learned more meanwhile.
    if (this.telegram === known) this.telegram = status;
  }

  invalidate() {
    ++this.#catalogRequest;
    ++this.#agentRequest;
    this.telegram = undefined;
  }
  async updateGrok(connected: boolean) {
    if (connected) return this.refreshCatalog();
    // Drop its models immediately, even if an earlier catalog is still on the way.
    ++this.#catalogRequest;
    this.models = this.models.filter(model => model.provider !== 'xai');
    // Grok can have been the default for new chats.
    void this.refreshAgent();
  }

  async refreshCatalog(next?: ProviderStatus, knownAgent?: AgentInfo) {
    const request = ++this.#catalogRequest;
    const metadata = knownAgent ? this.#agentRequest : ++this.#agentRequest;
    // Chromium can queue a fresh GET behind another tab's stalled request until its headers arrive.
    const init: RequestInit = { cache: 'no-store', signal: controlTimeout() };
    const result = await Promise.all([
      get<ModelInfo[]>('models', init), knownAgent ?? get<AgentInfo>('agent', init),
      next ?? get<ProviderStatus>('providers/openai/status', init)
    ]).catch(error => { if (request === this.#catalogRequest) throw error; });
    if (!result || request !== this.#catalogRequest) return;
    [this.models, , this.provider] = result;
    const agent = metadata === this.#agentRequest ? result[1] : this.agent;
    if (agent) this.#applyAgent(agent);
  }

  async refreshAgent(applyDefault = false) {
    const request = ++this.#agentRequest;
    // Defaults belong to the session. Only report a failure in the chat that requested them.
    const owner = this.#workspace.active;
    try {
      const agent = await get<AgentInfo>('agent', { cache: 'no-store' });
      if (request === this.#agentRequest) await this.#syncAgent(agent, applyDefault);
    } catch (error) {
      if (owner !== this.#workspace.active || request !== this.#agentRequest) return;
      if (applyDefault || (error instanceof ApiError && error.status === 401)) this.#workspace.report(error);
    }
  }

  #syncAgent(agent: AgentInfo, applyDefault = false) {
    const changed = this.agent?.model !== agent.model;
    this.#applyAgent(agent, applyDefault);
    // Opening New chat can retry a failed catalog read. Background checks only follow a changed default.
    if ((changed || applyDefault) && !this.models.some(item => item.id === agent.model)) return this.refreshCatalog(undefined, agent);
  }

  #applyAgent(agent: AgentInfo, applyDefault = false) {
    const previous = this.#settings.location;
    const followDefault = !keepWorkspace(this.draft) && (applyDefault || (previous === this.#defaultLocation && !this.unavailableReason));
    this.agent = agent;
    if (this.#id) return;
    const location = followDefault ? this.#defaultLocation : previous;
    const sameLocation = location === previous;
    const project = (sameLocation ? this.#settings.project : undefined) ?? preferredProject(agent, location);
    const moved = !sameLocation || project !== this.#settings.project;
    const keep = keepModel(this.draft);
    const model = keep ? this.model : agent.model;
    const thinkingLevel = this.#compatibleLevel(model, keep ? this.thinkingLevel : agent.thinkingLevel);
    if (moved || model !== this.model || thinkingLevel !== this.thinkingLevel) {
      this.#settings = { ...this.#settings, model, thinkingLevel, location, project,
        yolo: sameLocation || this.#settings.yolo === false ? this.#settings.yolo : undefined,
        offline: moved ? this.#settings.offline || undefined : this.#settings.offline };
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
