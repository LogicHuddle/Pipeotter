// reversible: true means this tool is safe to undo and does not need sign-off.
import { defineTool, z } from '@logichuddle/doot-runtime';

export default defineTool({
  name: 'hello',
  description: 'Returns the text it is given. Read-only.',
  inputSchema: z.object({ text: z.string() }),
  reversible: true,
  idempotent: true,
  async run({ args }) {
    return { text: args.text };
  },
});
