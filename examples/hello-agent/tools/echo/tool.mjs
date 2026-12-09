import { defineTool, z } from '@logichuddle/doot-runtime';
export default defineTool({
  name: 'echo',
  description: 'Returns the text it is given. Read-only.',
  inputSchema: z.object({ text: z.string() }),
  reversible: true, idempotent: true,
  async run({ args }) { return { text: args.text }; },
});
