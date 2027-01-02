import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import {
  AgentDoc, configure, defineDoc, defineDocFamily, defineExtension, type AgentChange, type AgentState, type Conversation,
  type ConversationId, type Harness, type InputSubmissionDraft, type SubmissionId, type Tx
} from '@earendil-works/pi-durable';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { deliveryTask, readAnswer, type DeliveryTarget } from './message-delivery.ts';
import { attachmentMessage, type PreparedAttachment } from './attachments.ts';
import { Chat, latestEntry, selectedModel, workspacePin, type Metadata } from './chat.ts';
import { messageLimit, type ConversationInput, type WorkspaceChoice } from './contracts.ts';
import { AttachmentMessage, messages } from './view.ts';
import { restoreQuestion } from './questions.ts';
import { addResult, closeResult } from './unread.ts';

export type DirectMessenger = DeliveryTarget<{
  messageId: string; text: string; plain?: boolean; link?: { conversationId: string; entry?: number; label?: string };
}>;
type Answer = { submission: SubmissionId } | { notice: string };
type ReplyInput = { destination: string; messageId: string; answer: Answer };
/** The first chat with a bot and its owner keeps the receipts of all their messages, also after /new. */
const Received = defineDocFamily<{ received?: true }, null>({
  kind: 'pilot.direct-message', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});
/** The chat that /new started last and the message that asked for it, kept with the first chat. */
const CurrentChat = defineDoc<{ id?: ConversationId; messageId?: string }>({
  kind: 'pilot.direct-chat', scope: 'conversation', history: 'latest', fork: 'initial', version: 1, initial: () => ({}), checkpointWhen: () => true
});

export function createDirectMessages(sender: DirectMessenger | undefined, runtime: {
  readonly harness: Harness;
  createConversation(input: ConversationInput, requestId: string, standalone?: boolean): Promise<Conversation>;
  startsOffline(location?: WorkspaceChoice, project?: string): boolean;
  defaultYolo(meta: Metadata): boolean | undefined;
  settings(input: ConversationInput, meta: Metadata, offline: boolean): AgentChange;
  supportsImages(agent: AgentState): boolean;
  exclusive(operation: () => Promise<void>): Promise<void>;
  checkOpen(): void;
  admission(tx: Tx, conv: Conversation): Promise<{ agent: AgentState; place(draft: Pick<InputSubmissionDraft, 'content' | 'entry'>): Promise<SubmissionId> }>;
  checkRunDeadline(id: ConversationId): Promise<unknown>;
}) {
  const untitled = 'Messages';
  const directTitle = () => sender?.name ?? untitled;
  /** Its request for a chat has to stay the same when a new version of the messenger has another name. */
  async function named(conv: Conversation) {
    await runtime.harness.commit(async tx => {
      const meta = await tx.doc(Chat, conv.id);
      if (meta.title === untitled) meta.title = directTitle();
    }, context);
    return conv;
  }
  const Reply = deliveryTask('pilot.direct-message-reply', sender,
    ({ answer }: ReplyInput) => 'submission' in answer ? answer.submission : undefined,
    async (tx, { messageId, answer }, receipt) => {
      // A notice can quote the name of a file that somebody else sent.
      if ('notice' in answer) return { messageId, text: answer.notice, plain: true };
      const result = await readAnswer(tx, receipt);
      const text = 'text' in result ? result.text
        : result.failure ?? 'Pilot could not finish this response (' + result.reason.replaceAll('_', ' ') + ').';
      const label = 'text' in result && result.sources ? 'Sources in Pilot' : 'reason' in result || result.cutoff ? 'Details in Pilot' : undefined;
      const { conversationId, answer: end, entry } = result.receipt;
      // An unanswered receipt has only the prompt. The chat can end with a notice, a summary or the failure itself.
      const last = end ?? (entry && (await latestEntry(tx, conversationId, { minEntryId: entry, wanted: row => messages([row]).length > 0 }))?.id) ?? entry;
      return { messageId, text, link: { conversationId: String(conversationId), entry: last, label } };
    }, async (tx, id) => {
      await closeResult(tx, id);
      await addResult(tx, id, `One of Pilot’s messages may not have reached ${sender?.name ?? 'you'}.`, true);
    });
  let dmChat: { destination: string; conv: Promise<Conversation> } | undefined;
  async function currentDirectChat(home: Conversation) {
    const id = (await runtime.harness.snapshot(CurrentChat, home.id, context))?.id;
    return id === undefined ? home : (await runtime.harness.conversation(id, context))!;
  }
  /** Moves the bot to a new chat like this one, unless this one is still unused or came from the same message. */
  async function nextDirectChat(home: Conversation, conv: Conversation, messageId: string) {
    const { items } = await conv.entries({ order: 'ascending' }, 20, undefined, context);
    const question = messages(items).find(message => message.role === 'user')?.text.replace(/\s+/g, ' ').trim().slice(0, 60).toWellFormed();
    await runtime.harness.commit(async tx => {
      const meta = await tx.doc(Chat, conv.id), agent = await tx.doc(AgentDoc, conv.id), current = await tx.doc(CurrentChat, home.id);
      if (!meta.deadline || current.messageId === messageId) return;
      const { location, project, timezone, yoloScope } = meta;
      // Whatever new chats in this workspace go without, this one does too.
      const offline = meta.offline || runtime.startsOffline(location, project);
      const yolo = runtime.defaultYolo(meta);
      const changes = runtime.settings({ model: selectedModel(agent) || undefined, thinkingLevel: agent.thinkingLevel ?? null }, meta, offline);
      const { id } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
      await configure(tx, id, changes);
      Object.assign(await tx.doc(Chat, id), workspacePin(meta), { title: directTitle(), createdAt: Date.now() },
        timezone && { timezone }, offline && { offline }, yolo && { yoloScope });
      if (meta.title === directTitle()) meta.title += ' · ' + (question || 'earlier chat');
      Object.assign(current, { id, messageId });
    }, context);
    return currentDirectChat(home);
  }
  /** `prepare` reads the file that came with the message. A `fresh` message starts a new chat, also without a question. */
  async function receiveDirectMessage(messageId: string, text: string, prepare?: (supportsImages: boolean) => Promise<readonly PreparedAttachment[]>, fresh = false) {
    const destination = sender?.destination;
    if (!destination) throw new RuntimeError(400, 'Direct messages are disabled.');
    if (!/^[\x21-\x7e]{1,200}$/.test(messageId) || (!text.trim() && !prepare && !fresh) || text.length > messageLimit) {
      throw new RuntimeError(400, 'Invalid text message.');
    }
    // Keep one handle per bot and owner, even when its first messages arrive together.
    // Without the default workspace, start a standalone chat. The owner still gets a reply, and can pick a workspace later.
    const start = (standalone?: boolean) => runtime.createConversation({ title: untitled }, destination, standalone);
    if (dmChat?.destination !== destination) {
      const opening = { destination, conv: start().catch(() => start(true)).then(named).catch(error => {
        if (dmChat === opening) dmChat = undefined;
        throw error;
      }) };
      dmChat = opening;
    }
    const home = await dmChat.conv;
    // A messenger can deliver a message again after a restart.
    if ((await runtime.harness.snapshot(Received, home.id, messageId, context))?.received) return;
    let conv = await currentDirectChat(home);
    let chosen: string | undefined;
    let files: readonly PreparedAttachment[] | undefined;
    let refusal: RuntimeError | undefined;
    // Reading a file can take a while, so other chats do not wait for it. The owner hears why one is refused.
    try {
      if (fresh) conv = await nextDirectChat(home, conv, messageId);
      if (prepare) {
        const agent = (await runtime.harness.snapshot(AgentDoc, conv.id, context))!;
        chosen = selectedModel(agent);
        files = await prepare(runtime.supportsImages(agent));
      }
    } catch (error) {
      if (!(error instanceof RuntimeError)) throw error;
      refusal = error;
    }
    async function admit(tx: Tx): Promise<Answer> {
      if (refusal) throw refusal;
      if (!files && !text.trim()) return { notice: 'This is a new chat. Earlier ones stay in Pilot.' };
      const { agent, place } = await runtime.admission(tx, conv);
      if (!files) return { submission: await place({ content: text }) };
      selectedModel(agent, chosen);
      const { prompt, attachments } = attachmentMessage(text, files.map(file => file.id), files);
      return { submission: await place({ content: prompt, entry: { kind: AttachmentMessage.kind, data: { text, attachments } } }) };
    }
    await runtime.exclusive(async () => {
      runtime.checkOpen();
      // The owner can disconnect the bot in the meantime.
      if (sender?.destination !== destination) return;
      const id = await conv.commit(async tx => {
        const receipt = await tx.doc(Received, home.id, messageId, null);
        if (receipt.received) return;
        const chat = await tx.doc(Chat, conv.id);
        if (chat.archived) {
          await closeResult(tx, conv.id); // What ended in the archive stays dealt with.
          chat.archived = false;
          await restoreQuestion(tx, conv.id);
        }
        let answer: Answer;
        try { answer = await admit(tx); }
        catch (error) {
          if (!(error instanceof RuntimeError) || error.status === 503) throw error;
          answer = { notice: error instanceof AdmissionBusy ? error.message + ' Send your message again when a response finishes.' : error.message };
        }
        await Reply.enqueue(tx, conv.id, { destination, messageId, answer });
        receipt.received = true;
        if ('submission' in answer) return answer.submission;
      }, context);
      if (id) await runtime.checkRunDeadline(conv.id);
    });
  }
  return { extension: defineExtension({ name: 'pilot.direct-messages', tasks: [Reply.task] }), receiveDirectMessage };
}
