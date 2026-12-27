import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily, defineExtension, type Conversation, type ConversationId, type SubmissionId, type Tx } from '@earendil-works/pi-durable';
import { AdmissionBusy, RuntimeError } from './errors.ts';
import { deliveryTask, readAnswer, type DeliveryTarget } from './message-delivery.ts';
import { Chat } from './chat.ts';
import { restoreQuestion } from './questions.ts';
import { addResult, closeResult } from './unread.ts';

export type DirectMessenger = DeliveryTarget<{ messageId: number; text: string }>;
type Answer = { submission: SubmissionId } | { notice: string };
type ReplyInput = { destination: string; messageId: number; answer: Answer };
type Incoming = { destination: string; messageId: number };
type Admit = (tx: Tx) => Promise<Answer>;
/** The first chat with a bot and its owner. It keeps the receipts of all their messages, also after /new. */
type Home = ConversationId;
export const Received = defineDocFamily<{ received?: true }, null>({
  kind: 'pilot.direct-message', scope: 'conversation', family: true, history: 'latest', fork: 'initial', version: 1,
  initial: () => ({}), checkpointWhen: () => true
});
/** The chat that /new started last, kept with the first one. */
export const CurrentChat = defineDoc<{ id?: ConversationId }>({
  kind: 'pilot.direct-chat', scope: 'conversation', history: 'latest', fork: 'initial', version: 1, initial: () => ({}), checkpointWhen: () => true
});
export const directTitle = 'Telegram';

export function createDirectMessages(sender?: DirectMessenger) {
  const Reply = deliveryTask('pilot.direct-message-reply', sender,
    ({ answer }: ReplyInput) => 'submission' in answer ? answer.submission : undefined,
    async (tx, { messageId, answer }, receipt) => {
      if ('notice' in answer) return { messageId, text: answer.notice };
      const result = await readAnswer(tx, receipt);
      const text = 'text' in result ? result.text
        : 'Pilot could not finish this response (' + result.reason.replaceAll('_', ' ') + '). Open the conversation in Pilot for details.';
      return { messageId, text };
    }, async (tx, id) => {
      await closeResult(tx, id);
      await addResult(tx, id, 'One of Pilot’s messages may not have reached Telegram.', true);
    });
  return {
    extension: defineExtension({ name: 'pilot.direct-messages', tasks: [Reply.task] }),
    async receive(home: Home, conv: Conversation, { destination, messageId }: Incoming, admit: Admit, former?: { id: ConversationId; title: string }) {
      return conv.commit(async tx => {
        const receipt = await tx.doc(Received, home, String(messageId), null);
        if (receipt.received) return;
        if (former) {
          (await tx.doc(CurrentChat, home)).id = conv.id;
          const chat = await tx.doc(Chat, former.id);
          if (chat.title === directTitle) chat.title = former.title;
        }
        const chat = await tx.doc(Chat, conv.id);
        if (chat.archived) {
          await closeResult(tx, conv.id); // What ended in the archive stays dealt with.
          chat.archived = false;
          await restoreQuestion(tx, conv.id);
        }
        let answer: Answer;
        try {
          answer = await admit(tx);
        } catch (error) {
          if (!(error instanceof RuntimeError) || error.status === 503) throw error;
          answer = { notice: error instanceof AdmissionBusy ? error.message + ' Send your message again when a response finishes.' : error.message };
        }
        await Reply.enqueue(tx, conv.id, { destination, messageId, answer });
        receipt.received = true;
        if ('submission' in answer) return answer.submission;
      }, context);
    }
  };
}
