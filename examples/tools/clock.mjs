export default {
  name: 'example.clock',
  // It sends nothing to another service, so chats without web access keep it.
  offline: true,
  tools: [{
    name: 'current_time',
    description: 'Get the current UTC date and time.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { output: [{ type: 'text', text: new Date().toISOString() }] };
    }
  }]
};
