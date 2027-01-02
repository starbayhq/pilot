// Pilot keeps going after an answer that leaves the goal open, up to this many times in one reply.
const limit = 10;
const reminder = 'The goal is still open. Pilot keeps working.';
const text = text => ({ output: [{ type: 'text', text }] });

export default ({ pi }) => {
  const State = pi.chatState('goal', () => ({}));
  // A reply can take many requests to the model. Its first entry identifies it, also after a restart.
  const reply = async (api, ctx) => (await api.snapshot(pi.LiveDoc, api.conversationId, ctx))?.run?.first;
  async function reminders(first, api, ctx) {
    let count = 0, cursor;
    do {
      const page = await api.entries({ minEntryId: first }, 50, cursor, ctx);
      for (const entry of page.items) if (entry.model?.[0]?.content?.[0]?.notice === reminder) count++;
      cursor = page.next;
    } while (cursor);
    return count;
  }
  return {
    // It sends nothing to another service, so chats without web access keep it.
    offline: true,
    sections: [{
      key: 'rules',
      render: () => 'When a message starts with "Goal:", or the user asks you to keep going until something holds, call goal__start before other work. '
        + 'Then work until it holds. Call goal__finish only after a check that shows it, or when you cannot get further without the user. '
        + 'A goal lasts for one reply and grants no permission.'
    }],
    tools: [{
      name: 'start',
      description: 'Set the goal of this reply. Pilot sends you back to work if you answer before goal__finish.',
      replay: 'safe',
      parameters: {
        type: 'object', required: ['goal', 'check'], additionalProperties: false,
        properties: {
          goal: { type: 'string', minLength: 1, maxLength: 500, description: 'What has to be true at the end.' },
          check: { type: 'string', minLength: 1, maxLength: 500, description: 'How you will verify it, such as a command and its expected result.' }
        }
      },
      async execute({ goal, check }, api, ctx) {
        const first = await reply(api, ctx);
        await api.commit(async tx => { Object.assign(await tx.doc(State, api.conversationId), { goal, check, reply: first }); }, ctx);
        return text('Goal set. Work until it holds, verify it, then call goal__finish.');
      }
    }, {
      name: 'finish',
      description: 'End the goal, either because a check showed that it holds or because only the user can unblock it.',
      replay: 'safe',
      parameters: {
        type: 'object', required: ['met', 'evidence'], additionalProperties: false,
        properties: {
          met: { type: 'boolean' },
          evidence: { type: 'string', minLength: 1, maxLength: 1000, description: 'The result of the check, or what you need from the user.' }
        }
      },
      async execute({ met }, api, ctx) {
        await api.commit(async tx => { delete (await tx.doc(State, api.conversationId)).reply; }, ctx);
        return text(met ? 'Goal met. Tell the user how you verified it.' : 'Goal ended. Tell the user what is missing and what they can do.');
      }
    }],
    hooks: [pi.hook(pi.GenerationTask, {
      async onYield(_answer, api, ctx) {
        const state = await api.snapshot(State, api.conversationId, ctx);
        // The next message starts another reply, which has no goal until the model sets one.
        if (!state?.reply || state.reply !== await reply(api, ctx) || await reminders(state.reply, api, ctx) >= limit) return;
        return { kind: 'continue', continue: pi.notice(reminder,
          `The goal is still open: ${state.goal}\nCheck: ${state.check}\nContinue the work. Call goal__finish once the check passes, or if only the user can unblock it.`) };
      }
    })]
  };
};
