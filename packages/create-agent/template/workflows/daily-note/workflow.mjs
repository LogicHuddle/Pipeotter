import { defineWorkflow, z } from '@logichuddle/doot-runtime';

export default defineWorkflow({
  meta: {
    name: 'daily-note',
    description: 'Turns a topic into a short note using the hello tool.',
    tools: ['hello'],
    skills: ['helper'],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({ topic: z.string() }),
  },
  async run({ input, tool }) {
    const greeted = await tool('hello', { text: input.topic });
    return { text: greeted.text };
  },
});
