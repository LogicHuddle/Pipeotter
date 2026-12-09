import { defineWorkflow, z } from '@logichuddle/doot-runtime';
export default defineWorkflow({
  meta: {
    name: 'note-day',
    description: 'Writes a short note about the given topic after choosing a title.',
    tools: ['echo', 'write-note'],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({ topic: z.string() }),
  },
  async run({ input, tool, decide }) {
    const echoed = await tool('echo', { text: input.topic });
    const pick = await decide({
      question: 'Choose a short title for a note about this topic.',
      context: { topic: echoed.text },
      returns: z.object({ title: z.string().max(60) }),
    });
    await tool('write-note', { text: `${pick.title}\n\n${input.topic}` });
    return { title: pick.title };
  },
});
