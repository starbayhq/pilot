import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';

export const clockExtension = defineExtension({
  name: 'pilot.clock',
  tools: [defineTool({
    name: 'current_time',
    description: 'Get the time now, in UTC or in another timezone. For UTC, use it only when the request timestamp is too old.',
    parameters: obj({ timezone: opt(str({ description: 'Such as Asia/Tokyo.' })) }),
    replay: 'safe',
    async execute({ timezone = 'UTC' }) {
      let time;
      try { time = Temporal.Now.zonedDateTimeISO(timezone); } catch { throw new Error('Unknown timezone. Use a name such as Asia/Tokyo.'); }
      // Models get weekdays and daylight saving wrong when they work them out themselves.
      const weekday = time.toLocaleString('en', { weekday: 'long' });
      return { output: [{ type: 'text', text: `${weekday}, ${time.toString({ smallestUnit: 'second' })}` }] };
    }
  })]
});
