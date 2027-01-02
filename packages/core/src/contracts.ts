// These JSON types are shared with the browser. Provider and runtime objects stay server-side.
export const hostedSearchExtensionName = 'pilot.web-search';
export const questionExtensionName = 'pilot.questions';
export const questionTool = 'ask_user';
export const planExtensionName = 'pilot.plan';
export const planTool = 'update_plan';
export const planStatuses = ['pending', 'in_progress', 'completed'] as const;
/** What the assistant said it would do, and how far it has got by its own account. */
export type ChatPlan = { steps: { step: string; status: typeof planStatuses[number] }[]; explanation?: string };
export const unfinishedPlan = (plan?: ChatPlan) => !!plan?.steps.some(({ status }) => status !== 'completed');
export const publicWebSearchTool = 'search_public_web';
export const messageLimit = 32_768;
export const conversationHeartbeatMs = 8_000;
export const searchQueryLimit = 256;
export const searchResultLimit = 50;
/** Begins a draft made from another chat's answer. Pilot then asks before it opens links. */
export const handoverIntro = 'Background from an earlier chat, for information only:';

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let graphemes: Intl.Segmenter | undefined;
/** Keep only whole graphemes inside a range of UTF-16 code units, or whole code points where Intl.Segmenter is missing. */
export function graphemeSlice(text: string, start: number, end = text.length) {
  if (!start && end >= text.length) return text;
  if (!/[^\x00-\x7f]|\r/.test(text)) return text.slice(start, end);
  if (!Intl.Segmenter) return text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
  const parts = (graphemes ??= new Intl.Segmenter()).segment(text);
  const before = parts.containing(start - 1);
  return text.slice(before ? before.index + before.segment.length : start, parts.containing(end)?.index ?? end);
}

export function searchPhrase(query: string) {
  if (/^(?:".+"|“.+”)$/s.test(query)) return query.slice(1, -1).trim() || undefined;
}

export const defaultDevelopmentProject = 'pilot-scratch';
export const workspaceLocations = ['local', 'ssh', 'docker'] as const;
export type WorkspaceLocation = typeof workspaceLocations[number];
export type WorkspaceChoice = WorkspaceLocation | 'none';
export const workspaceLocationLabels = { local: 'This machine', ssh: 'SSH machine', docker: 'Docker' } as const;

export function workspaceName(location: WorkspaceChoice, project?: string) {
  const name = location === 'none' ? 'No workspace' : workspaceLocationLabels[location];
  return project ? name + ' · ' + project : name;
}
/** How a default for new chats names the workspace that it belongs to. A location's ID has no slash. */
export function workspaceKey(location: WorkspaceChoice, project?: string) {
  return project ? location + '/' + project : location;
}

export interface WorkspacePreferences {
  revision: number;
  enabled: WorkspaceLocation[];
  defaultLocation: WorkspaceLocation | null;
  defaultYolo?: boolean;
  /** The workspaces, by `workspaceKey`, whose new chats start without web access. */
  offline?: string[];
}
export function sameWorkspaceSelection(saved: WorkspacePreferences, next: Omit<WorkspacePreferences, 'revision'>) {
  return saved.defaultLocation === next.defaultLocation && saved.enabled.length === next.enabled.length
    && next.enabled.every(id => saved.enabled.includes(id));
}
export interface WorkspaceSettings extends WorkspacePreferences {
  locations: { id: WorkspaceLocation; account?: string; host?: string; directory?: string; setup?: string; error?: string }[];
  /** Folders on this machine that the owner opened in place. */
  folders?: ProjectFolder[];
}
export interface ProjectFolder {
  name: string;
  directory: string;
  unavailable?: true;
  /** The command that prepares each new copy of this folder. */
  setup?: string;
  /** A copy on a branch of its own. `source` is the name of the original folder, and `setup` the background job that prepares the copy. */
  copy?: { source: string; branch: string; setup?: string };
}
export interface FolderListing {
  path: string;
  home: string;
  parent?: string;
  folders: { name: string; path: string; git?: true; opened?: true }[];
  truncated?: true;
}
export interface WorkspaceLocationInfo {
  id: WorkspaceLocation;
  projects?: string[];
  canCreateProjects?: true;
  /** Present if the owner can open existing folders here. */
  folders?: ProjectFolder[];
  unavailable?: true;
}
export const developmentProjectName = /^[a-zA-Z0-9](?:[a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9_-])?$/;
export const attachmentCount = 4;
export const uploadLimit = 10 * 1024 * 1024;
export const attachmentBatchLimit = 20 * 1024 * 1024;

export type ApiErrorCode = 'routine_id_conflict' | 'routine_revision_conflict' | 'routine_schedule_conflict' | 'workspace_revision_conflict' | 'submission_conflict';
export const timeLimitError = 'time limit reached';

export type TextFile = { name: string; text: string };
/** Upload IDs and inline files stay in the order selected by the user. */
export type AttachmentInput = string | TextFile;
export type MessageAttachment = AttachmentInfo | TextFile;
export const questionAnswerLimit = 2048;
export type QuestionReply = { questionId: string; answers: (number | string)[] };
export type UserQuestion = {
  question: string;
  options: { label: string; description: string }[];
};

export type RoutineSchedule =
  | { kind: 'once'; localTime: string; timezone: string }
  | { kind: 'cron'; expression: string; timezone: string };
export const serviceNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,254}$/;
export type RoutineCondition = { kind: 'service'; name: string; scope?: 'system' | 'user' };
export type RoutineCheck = { checkedAt: number; status: 'active' | 'inactive' | 'unavailable' };
export type RoutineInput = { name: string; prompt: string; schedule: RoutineSchedule; condition?: RoutineCondition };
export type RoutineRun = {
  scheduledAt: number;
  /** 'waiting' while the run waits for a workspace decision. A run that reached its time limit is 'failed'. */
  status: 'running' | 'waiting' | 'completed' | 'stopped' | 'failed';
  toolError?: true;
  reason?: string;
  failureReason?: ModelFailureReason;
  messageId?: string;
  /** The original prompt when messageId points to the answer. */
  promptId?: string;
};
export function routineStatus(run: Pick<RoutineRun, 'status' | 'toolError'>) {
  return run.status === 'completed' && run.toolError ? 'completed with a tool error' : run.status;
}
export type Routine = RoutineInput & {
  workspaceName?: string;
  id: string;
  /** Send this with any change or deletion so a concurrent edit is refused. */
  revision: number;
  state: 'active' | 'paused' | 'finished';
  /** For a conditional routine this is the next check. */
  nextRunAt: number | null;
  lastCheck?: RoutineCheck;
  lastRun: RoutineRun | null;
  /** Up to four runs before lastRun, newest first. */
  previousRuns?: RoutineRun[];
  /** The host's UTC offset in minutes at each time above, by Unix milliseconds. Only the HTTP API sends it. */
  utcOffsets?: Record<number, number>;
};
/** A routine as it would be saved, for the user to approve before a tool saves it. */
export type RoutineReview = RoutineInput & Partial<Pick<Routine, 'workspaceName' | 'state'>>;
export type RoutineGroup = {
  conversationId: string; title: string; archived: boolean; routines: Routine[];
};

// The chat shows completed one-offs. Failed or waiting runs still need the owner.
export function listedRoutine(item: Routine) {
  return item.state !== 'finished' || item.lastRun?.status !== 'completed';
}
export function listedRoutineGroups(groups: RoutineGroup[]) {
  return groups.map(group => ({ ...group, routines: group.routines.filter(listedRoutine) }))
    .filter(group => group.routines.length);
}

// Temporal silently maps second 60 to 59. A reminder must keep the exact time requested.
export const localTimePattern = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?$/;

// Browsers omit zero seconds and trailing fractional zeros from datetime-local values.
function localTimeKey(time: string) {
  return time.replace(localTimePattern, (_, minute, second = '00', fraction = '') =>
    minute + ':' + second + '.' + fraction.padEnd(3, '0'));
}

/** Whether two schedules name the same times in the same timezone. */
export function sameSchedule(a: RoutineSchedule, b: RoutineSchedule) {
  if (a.timezone !== b.timezone) return false;
  if (a.kind === 'cron') return b.kind === 'cron' && a.expression === b.expression;
  return b.kind === 'once' && (a.localTime === b.localTime || localTimeKey(a.localTime) === localTimeKey(b.localTime));
}

export function sameRoutineCondition(a?: RoutineCondition, b?: RoutineCondition) {
  return a?.kind === b?.kind && a?.name === b?.name && (a?.scope ?? 'system') === (b?.scope ?? 'system');
}

// The text limit, transcript search and clipboard include only inline files.
export function formatMessageText(text: string, attachments: readonly (string | { name: string; text?: string })[] = []) {
  for (const file of attachments) {
    if (typeof file !== 'string' && file.text !== undefined) {
      text += (text ? '\n\n' : '') + 'File: ' + file.name + '\n' + file.text;
    }
  }
  return text;
}

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];

/** Keep unattended work off interactive subscriptions. */
export function interactivePlan(provider?: string) {
  if (provider === 'opencode-go') return 'OpenCode Go';
}
export function requiresInteractiveSession(provider?: string) {
  return !!interactivePlan(provider);
}

export type GoUsage = Record<'rolling' | 'weekly' | 'monthly', { percent: number; limited: boolean; resetsAt: number }>;

/** The host and the dialog both check the link. Only the displayed code belongs in a prefilled query. */
export function grokVerificationUrl(input: string, code: string) {
  const url = URL.parse(input);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !/(^|\.)(x\.ai|grok\.com)$/.test(url.hostname) || !code.trim()) return;
  for (const value of url.searchParams.values()) if (value !== code) return;
  return url;
}

/** Public connection metadata. Never include credentials, vault references or request details. */
export interface ModelConnection {
  id: string;
  name: string;
  models: string[];
  source: 'none' | 'environment' | 'saved' | '1password' | 'addon';
  hostSource?: 'environment' | '1password';
  editable: boolean;
  single?: boolean;
  overridden?: boolean;
  problem?: string;
  mayRequireApproval?: boolean;
  /** Good models to start with. */
  suggested?: readonly string[];
}
export interface CatalogModel {
  id: string;
  name: string;
  contextWindow: number;
  reasoning: boolean;
  supportsImages: boolean;
  /** Base prices in USD per million tokens, when known. */
  price: ModelBilling | { input: number; output: number };
}
export const billingLabels = {
  company: 'Company hosted', variable: 'Variable pricing', unknown: 'Pricing unavailable'
} as const;
export type ModelBilling = keyof typeof billingLabels;
export interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  providerName?: string;
  /** Routes share a destination only within the same add-on. */
  destination?: string;
  quality?: { group: string; model: string; label: string };
  billing?: ModelBilling;
  mayRequireApproval?: boolean;
  reasoning: boolean;
  supportsImages: boolean;
  thinkingLevels: ThinkingLevel[];
  defaultThinkingLevel?: ThinkingLevel;
}
export interface AgentInfo {
  model: string;
  build?: { version: string; commit?: string };
  assistantName?: string;
  thinkingLevel?: ThinkingLevel;
  routineServiceChecks?: true;
  workspace?: true;
  locations?: WorkspaceLocationInfo[];
  defaultLocation?: WorkspaceLocation | null;
  defaultYolo?: true;
  /** Search, page reading or a connected tool is installed, so a chat can go without them. */
  web?: true;
  /** The workspaces, by `workspaceKey`, whose new chats start without web access. */
  offline?: string[];
  projects?: string[];
  canCreateProjects?: true;
}
export interface AgentConfig {
  instructions: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  maxTurns?: number;
}

export function validChatId(id: string) {
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));
}

export interface ConversationSummary {
  id: string;
  title: string;
  archived: boolean;
  pinnedAt?: number;
  model: string;
  thinkingLevel: ThinkingLevel | null;
  createdAt: number;
  project?: string;
  location?: WorkspaceChoice;
  workspaceRevision?: number;
  workspaceUnavailable?: true;
  yolo?: true;
  /** No web search, page reading or connected tools in this chat and its delegated tasks, except those that the operator keeps on. */
  offline?: true;
}
export type McpIssue = 'down' | 'denied' | 'failed';
export type McpState = 'starting' | 'ready' | 'down' | 'denied' | 'signin' | 'failed' | 'off';
/** A server on the MCP page of Settings. Secrets never leave the server. */
export interface McpServerView {
  name: string;
  /** Settings can change its own servers. Those from the owner's file are shown only. */
  source: 'settings' | 'file';
  kind: 'program' | 'web';
  /** The URL, or the command with its arguments. Secret values are masked. */
  target: string;
  state: McpState;
  /** The rights that Pilot asks for at sign-in, if the owner or an add-on chose them. The service can grant fewer. */
  scope?: string;
  /** What went wrong and what to do, with the last lines of stderr for a program. */
  message?: string;
  tools: { name: string; title?: string; description?: string; asks: boolean }[];
  approval?: 'never';
  /** An add-on can let some of its calls run without asking. */
  addonAsks?: true;
  offline?: boolean;
  /** Names of env entries and headers, never values. */
  secrets?: string[];
  /** This system cannot confine programs, so this one can read everything that Pilot can. */
  unconfined?: true;
}
/** Chats that the list marks. A chat can appear in more than one group. */
export interface ConversationActivity {
  assistantName?: string;
  mcpIssues?: { name: string; reason: McpIssue; signIn?: true }[];
  /** Waiting for a workspace decision, also when a delegated task asked for it. */
  waiting: ConversationSummary[];
  /** A question waits for an answer. */
  asking: ConversationSummary[];
  /** A reply or a delegated task is running. */
  running: ConversationSummary[];
  /** A run ended or a routine could not start, and the owner has not had the result on screen on any device. Newest first. */
  unread: UnreadResult[];
}
/**
 * `messageId` is the newest reply, or what failed: a prompt or a routine that could not start. `replies` and `failures` are
 * the last messages of all replies and failures that the owner has not seen, first one first. They can be further up.
 */
export interface UnreadResult extends ConversationSummary {
  messageId: string;
  replies?: string[];
  /** IDs from replies whose completed routine reported a tool error. */
  toolErrors?: string[];
  failures?: string[];
}
export interface ConversationSearchResult extends ConversationSummary {
  snippet: string | null;
  /** The public message that supplied the snippet. Absent for title-only matches. */
  messageId?: string;
}
export interface WebSearchActivity {
  id: string;
  startedAt?: number;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  action?: string;
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
}

export function isCitationUrl(url: string) {
  if (!/^https?:\/\//i.test(url) || /[\s\p{Cc}\p{Cf}\p{Cs}<>"\\]/u.test(url)) return false;
  const parsed = URL.parse(url);
  return parsed !== null && !parsed.username && !parsed.password;
}

export interface WebSource {
  url: string;
  title?: string;
}
export interface HostedSearchMetadata {
  searches?: WebSearchActivity[];
  sources?: WebSource[];
}
export interface Delegation {
  conversationId: string;
  /** Only the current assignment from the parent's snapshot can be cancelled. */
  assignmentId?: string;
  startedAt?: number;
  title: string;
  status: 'running' | 'waiting' | 'stopping' | 'completed' | 'failed' | 'stopped';
  /** The ID of its model, if the user asked for another one than the chat’s. */
  model?: string;
  /** Artifacts the specialist published, on the parent's completed delegate result. */
  artifacts?: WebArtifactRef[];
  /** On the parent's live delegate call: the workspace actions the specialist waits on, which belong to its conversation. */
  approvals?: { name: string; approval: WorkspaceApprovalRequest }[];
}
export interface ProjectChanges {
  files: { path: string; plus: number; minus: number; binary: boolean; lines: [oldLine: number, newLine: number, prefixedText: string][] }[];
  noGit?: true;
  omitted: boolean;
  /** Pilot has no snapshot from before the last reply, or from before the first change of the chat. */
  unavailable?: true;
  /** Names this state of the last reply's changes. Send it to undo them. Absent if there is nothing to undo or the reply still works. */
  undo?: string;
}
/** Paths in a project, without hidden and ignored files. */
export interface ProjectFileList {
  files: string[];
  /** There are more files. A search for part of a name finds them. */
  truncated?: true;
}
/** What a commit in a project could hold, and where its branch stands. */
export interface ProjectCommit {
  /** Absent if none is checked out. */
  branch?: string;
  files: { path: string; change: 'new' | 'changed' | 'deleted' | 'conflict' }[];
  /** There are more files. */
  omitted?: true;
  /** Commits that the remote repository doesn't have, and the branch there that gets them. */
  push?: { to: string; commits: number };
  /** The page that opens a pull request for the branch. */
  pullRequest?: string;
}
/** An action waiting for the user's decision in the conversation that owns `taskId`. */
export interface WorkspaceApprovalRequest {
  /** The action's execution location, which may differ from the chat's current selection. */
  location?: WorkspaceChoice;
  workspaceName?: string;
  /** The action works outside the project, such as an MCP tool, a routine or a read of service logs. YOLO never approves it. */
  external?: true;
  /** A file tool on this machine was given a path outside the project. */
  outsideProject?: true;
  /** The web address of the MCP server when the call asked, masked as in Settings. */
  serverUrl?: string;
  /** Web addresses of what the arguments are about, by the name of the argument. */
  pages?: Record<string, string>;
  /** Approving adds code to Pilot itself. */
  addon?: true;
  /** What the owner can allow for good together with this request. */
  remember?: { label: string; value: string; note?: string };
  /** The routine that this action would save, with invisible characters shown as in `arguments`. */
  routine?: RoutineReview;
  taskId: string;
  /** Which request of the task this is. A decision names it, so a request the user has not seen is never decided. */
  park: number;
  /** Tool arguments as JSON text, with invisible and direction-changing characters shown as \u escapes. */
  arguments: string;
  /** The arguments contained characters that were escaped for display. */
  hiddenCharacters?: true;
  /** Requested under an earlier workspace, grant or tool scope. Approve checks the current rules and may run the call. */
  stale?: true;
}
export type WebArtifactRef = {
  /** Omitted for HTML artifacts. */
  kind?: 'file';
  id: string;
  conversationId: string;
  title: string;
  revises?: string;
  timestamp?: number;
};
export type ChatFile = { messageId: string; timestamp?: number } & (
  | { artifact: WebArtifactRef }
  | { index: number; attachment: AttachmentInfo | { name: string } }
);
export type ChatSource = WebSource & { messageId: string; number: number };
/** A page that a tool read or saved, such as a forum topic or a note. With a heading it gets a list of its own in Files. */
export type ToolLink = { url: string; title: string; heading?: string; folder?: string; saved?: true };
export type ChatLink = ToolLink & { timestamp: number };
export type ChatFiles = { files: ChatFile[]; links?: ChatLink[]; sources?: ChatSource[]; before?: string };

/** Show the last save, even if Pilot read the page again to check it. */
export function chatLinks(rows: ChatLink[]) {
  const links = new Map<string, ChatLink>();
  for (const link of rows) {
    const last = links.get(link.url);
    if (!last || (link.saved !== last.saved ? link.saved : link.timestamp > last.timestamp)) links.set(link.url, link);
  }
  return [...links.values()].sort((a, b) => b.timestamp - a.timestamp);
}

export function chatSources(messageId: string, sources: WebSource[]): ChatSource[] {
  return sources.flatMap(({ url, title }, i) => isCitationUrl(url)
    ? [{ messageId, number: i + 1, url, title: title?.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '').trim() }] : []);
}
export type AttachmentInfo = {
  id: string;
  name: string;
  mimeType: string;
  mode?: string;
};
export interface ChatMessage extends HostedSearchMetadata {
  /** A committed prompt or complete reply. A prompt also needs a previous entry to fork at. */
  branchable?: true;
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  /** Something other than a prompt changed the chat: its workspace, a delegated task that has finished, or the owner undoing a reply's file changes. */
  workspaceChange?: true;
  /** Pilot asked the model to finish a reply that ended early. */
  notice?: true;
  compaction?: true;
  routineName?: string;
  workspaceName?: string;
  attachments?: MessageAttachment[];
  questions?: UserQuestion[];
  timestamp?: number;
  name?: string;
  /** Provider call ID on a tool result. Match within the assistant's tool round. */
  callId?: string;
  pictureCount?: number;
  /** The tool read or saved something that Files lists. */
  links?: true;
  /** How long a tool call took. Absent after an approval, since Pi counts the wait too, unless the tool saved details of its own. */
  durationMs?: number;
  delegation?: Delegation;
  artifact?: WebArtifactRef;
  calls?: { id: string; name: string; arguments: string }[];
  /** The model hit its output limit. Pi skipped every tool call in this message. */
  outputLimited?: true;
  failed?: boolean;
}
/** The label of Resume, in the composer and in the transcript. `unanswered`: the request got no text and no tool result yet. */
export function resumeLabel(unanswered?: boolean) {
  return unanswered ? 'Try again' : 'Resume response';
}
/** Only these categories can describe provider or summarizer diagnostics in chat. */
export const modelFailureReasons = {
  rate_limit: 'The provider received too many requests.',
  quota: 'The provider’s usage limit was reached.',
  authentication: 'The provider rejected the credentials.',
  credential_unavailable: 'Pilot could not read the API key. Check access to the credential and approve the request on the host.',
  credential_cli_missing: 'Pilot could not find the 1Password CLI. Check that the Pilot service can run op.',
  service_discovery: 'Pilot could not locate the provider. Check the host’s network and DNS settings.',
  chatgpt_reconnect: 'Reconnect ChatGPT in Settings to restore access.',
  chatgpt_refresh: 'The ChatGPT connection could not be refreshed. Try again, or reconnect ChatGPT in Settings.',
  grok_reconnect: 'Disconnect Grok in Settings, then connect again to restore access.',
  grok_refresh: 'The Grok connection could not be refreshed. Try again, or reconnect Grok in Settings.',
  conversation_state: 'The provider rejected saved reasoning data in this chat.',
  tool_rejected: 'The provider rejected the description of a tool.',
  request_rejected: 'The provider rejected this request.',
  model_unavailable: 'The provider doesn’t offer this model, or not to your account.',
  unavailable: 'The provider is unavailable.',
  context_limit: 'The conversation is too long for this model.',
  interrupted: 'The request was interrupted.',
  compaction: 'Earlier messages could not be summarized.',
  incomplete_summary: 'The model did not return a complete summary.',
  unknown: 'The request failed.'
} as const;
export type ModelFailureReason = keyof typeof modelFailureReasons;
/** Only these local diagnostics can cross the provider boundary in place of an error body. */
export function connectionFailure(status: number, code: string | null) {
  if (status === 401 && (code === 'credential_unavailable' || code === 'credential_cli_missing')) return code;
  if (status === 503 && code === 'service_discovery') return code;
}
export type RetrySchedule = { from: number; at: number; reason: ModelFailureReason };
export type CompactionTrigger = 'threshold' | 'overflow' | 'manual';
export type ChatCompaction = {
  taskId: string; trigger: CompactionTrigger; blocking: boolean; attempt: number; retry?: RetrySchedule;
};
/** A job for the next reply: the command that shows when it is done, the longest it may take, and whether it may act without asking. */
/** `dollars`: what the work may cost, where the price of the model is known. */
export type JobInput = { check: string; minutes: number; trusted?: boolean; dollars?: number };
/**
 * The job of the newest reply. `result` is absent while it works and after it was stopped or ran out of time. A job that is
 * `waiting` goes on when a background command ends. One with `retryAt` failed because of its provider and tries again then.
 */
export type ChatJob = { check: string; trusted?: true; until: number; result?: 'passed' | 'open' | 'waiting'; retryAt?: number;
  /** With a result: what the job had cost by then, and how long it had taken. */
  cost?: number; ms?: number;
  /** It ended because of its cost limit. */
  overBudget?: true };
export interface ConversationSnapshot extends ConversationSummary {
  branchedFrom?: { id: string; messageId: string };
  contextWindow: { used: number; limit: number | null; source: 'reported' | 'estimated' };
  messages: ChatMessage[];
  status: 'idle' | 'running' | 'failed' | 'stopped';
  /** The current step of a reply. Each tool round starts another step. */
  runId?: string;
  /** The same for every step of one reply. */
  responseId?: string;
  pendingQuestionId?: string;
  /** The open question, if messages that came after it have pushed it out of `messages`. */
  pendingQuestion?: ChatMessage;
  /** The first input stays stable across the run's tool rounds. */
  steering?: { inputId: string; queued: { id: string; text: string; followUp?: true }[] };
  /** Present during generation backoff. attempt is the 1-based attempt that failed. from and at are Unix ms: when the wait was scheduled, and when the next try is due. */
  retry?: RetrySchedule & { attempt: number };
  compactions?: ChatCompaction[];
  /** Historical until a summary succeeds. Pi does not retain whether this failed task blocked a run. */
  lastCompactionFailure?: { taskId: string; trigger: CompactionTrigger; reason: ModelFailureReason };
  /** The interrupted run a top-level chat can resume. Used to deduplicate retries and reject stale requests. */
  resumableRunId?: string;
  /** The resumable run failed before it had any text or tool result. */
  unanswered?: true;
  /** Accepted steering that no request included, because its run failed first. Resume sends it, except `earlier` messages:
   * another run has started since, or their workspace was switched off. */
  undelivered?: { id: string; text: string; earlier?: true }[];
  delegations?: (Delegation & { assignmentId: string })[];
  plan?: ChatPlan;
  job?: ChatJob;
  partial: string;
  liveSearches?: WebSearchActivity[];
  liveTools: {
    callId?: string; name: string; status: string; output: string; startedAt?: number;
    approval?: WorkspaceApprovalRequest;
  }[];
  error?: string;
  /** A public category for the current terminal model error. */
  failureReason?: ModelFailureReason;
  before?: number;
}
type SessionUsage = { input: number; cached: number; cacheWrite: number; output: number; cost: number };
export interface SessionInfo {
  id: string;
  storage: string;
  messages: { total: number; user: number; assistant: number; toolCalls: number; toolResults: number };
  timing: { modelMs: number | null; toolMs: number | null };
  tokens: { input: number; cached: number; uncached: number; output: number; total: number };
  cost: number;
  specialists?: { count: number; tokens: number; cost: number; billing?: ModelBilling };
  models: (SessionUsage & { model: string; billing?: ModelBilling })[];
  tools?: (SessionUsage & { tool: string })[];
  cacheRebilled: { tokens: number; misses: number; cost: number | null };
}
export interface ConversationInput {
  title?: string;
  autoTitle?: boolean;
  model?: string;
  thinkingLevel?: ThinkingLevel | null;
  project?: string;
  location?: WorkspaceChoice;
  yolo?: boolean;
  /** Unset follows the default of the workspace. */
  offline?: boolean;
}
export interface ConversationPatch extends Omit<ConversationInput, 'autoTitle'> {
  archived?: boolean;
  pinned?: boolean;
  expectedModel?: string;
  workspaceRevision?: number;
}

// Whatever Unicode gives no visible shape: controls other than newline and tab, format, unassigned and private-use
// characters, spaces other than U+0020, ignorable characters such as fillers and variation selectors, and blank
// glyphs that Unicode does not mark as ignorable. A complete standard emoji stays, since its joiners and selectors
// change only how it looks. The same characters anywhere else are escaped.
const shapeless = String.raw`[^\P{C}\n\t]|[^\P{Z}\x20]|[\p{Default_Ignorable_Code_Point}\u2800\u2d7f\u{1107f}\u{13441}\u{13442}\u{16fe4}\u{1d159}]`;
function hiddenPattern() {
  // Firefox 115 and Safari 16 lack the v flag that the emoji set needs. They escape the invisible parts of emoji too.
  try { return new RegExp(String.raw`(\p{RGI_Emoji})|` + shapeless, 'gv'); }
  catch { return new RegExp('((?!))|' + shapeless, 'gu'); }
}
const hiddenCharacters = hiddenPattern();

/**
 * JSON text with the characters that can hide or reorder what a reader sees replaced by \u escapes.
 * They occur only inside JSON strings, so the text keeps its meaning.
 */
export function visibleArguments(text: string) {
  const shown = text.replace(hiddenCharacters, (character, emoji?: string) => emoji ??
    character.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
  return { arguments: shown, ...(shown !== text && { hiddenCharacters: true as const }) };
}
