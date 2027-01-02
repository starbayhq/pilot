export default {
  commands: [{
    command: '/goal',
    label: 'Keep going until a goal is met',
    available: context => context.canEditDraft,
    run(context) { context.setDraft('Goal: ' + context.draft); }
  }]
};
