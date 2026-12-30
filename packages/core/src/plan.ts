import { defineExtension, defineTool, GenerationTask, hook } from '@earendil-works/pi-durable';
import { arr, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { Chat, requireToolChat } from './chat.ts';
import { planExtensionName, planStatuses, planTool, unfinishedPlan, type ChatPlan } from './contracts.ts';

const limits = { steps: 12, step: 200, explanation: 400 };

function planFrom(steps: ChatPlan['steps'], explanation = ''): ChatPlan | undefined {
  const line = (text: string) => text.replace(/\s+/g, ' ').trim();
  const plan = steps.map(({ step, status }) => ({ step: line(step), status }));
  const note = line(explanation);
  if (plan.length > limits.steps) throw new Error(`A plan can have up to ${limits.steps} steps.`);
  if (plan.some(({ step }) => !step || step.length > limits.step)) throw new Error(`Describe each step in 1 to ${limits.step} characters.`);
  if (note.length > limits.explanation) throw new Error(`The explanation can have up to ${limits.explanation} characters.`);
  if (plan.filter(({ status }) => status === 'in_progress').length > 1) throw new Error('Only one step can be in_progress.');
  return plan.length ? { steps: plan, ...(note && { explanation: note }) } : undefined;
}

export const planExtension = defineExtension({
  name: planExtensionName,
  tools: [defineTool({
    name: planTool, replay: 'safe', executionMode: 'parallel',
    description: 'Show the user your plan and keep it current. Use it for work with several steps or an uncertain cause, not for small changes or questions. '
      + 'Send the whole list each time, normally 3–7 steps that each name an outcome, with at most one in_progress. Update it when a step ends or the approach changes, together with your next call. '
      + 'A check is completed only once it has passed. Before your final answer, complete the steps that are done and leave the rest as they are. '
      + 'The answer names every check that failed or that you skipped, even if the failure seems unrelated. An empty list removes a plan that no longer applies.',
    parameters: obj({
      steps: arr(obj({ step: str(), status: oneOf(planStatuses) })),
      explanation: opt(str({ description: 'Why the plan changed, in one sentence.' }))
    }),
    async execute({ steps, explanation }, api, ctx) {
      const plan = planFrom(steps, explanation);
      await requireToolChat(api, ctx);
      await api.commit(async tx => {
        const chat = await tx.doc(Chat, api.conversationId);
        if (plan) chat.plan = plan;
        else delete chat.plan;
      }, ctx);
      return { output: [{ type: 'text', text: plan ? 'Plan updated.' : 'Plan removed.' }] };
    }
  })],
  hooks: [hook(GenerationTask, {
    // A summary can replace the call that set the plan. The user still sees it, so the model has to know it too.
    async beforeRequest({ messages }, api, ctx) {
      const plan = (await api.snapshot(Chat, api.conversationId, ctx))?.plan;
      if (!unfinishedPlan(plan) || messages.some(message => message.role === 'assistant'
        && message.content.some(block => block.type === 'toolCall' && block.name === planTool))) return;
      return { messages: [...messages, { role: 'system', timestamp: api.now(),
        content: `The user still sees the plan you made earlier. Continue it, or replace or remove it with ${planTool}: ${JSON.stringify(plan!.steps)}` }] };
    }
  })]
});
