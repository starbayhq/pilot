const isId = value => Number.isSafeInteger(value) && value > 0;
const pages = { topic_id: '/t/', category_id: '/c/', post_id: '/p/' };

export default {
  mcp({ name, url }) {
    if (!/^discourse(-\d+)?$/.test(name) || !url.endsWith('/mcp')) return;
    const site = url.slice(0, -'/mcp'.length);
    return {
      whole: true,
      basics: ['discourse_search', 'discourse_read_topic', 'discourse_topic_list', 'discourse_create_post', 'discourse_create_topic'],
      sections: [{ key: 'links', render: () =>
        `In answers and posting confirmations for mcp.${name}, link to ${site}/t/{topic_id} for a topic or ${site}/p/{post_id} for a post.` }],
      pages: (tool, args) => Object.fromEntries(Object.entries(pages).flatMap(([key, path]) => isId(args[key]) ? [[key, site + path + args[key]]] : [])),
      async call(tool, args, next) {
        const result = await next(), topic = result.structuredContent;
        if (tool !== 'discourse_read_topic' || result.isError || !isId(topic?.id) || topic.id !== args.topic_id || typeof topic.title !== 'string') return result;
        // The address is the connected forum's own. Never take one from a post.
        return { ...result, links: [{ url: site + pages.topic_id + topic.id, title: topic.title.slice(0, 256).toWellFormed() }] };
      }
    };
  }
};
