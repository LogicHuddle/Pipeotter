// `reversible: false` means this tool needs a sign-off before it runs.
// Change it to true only when the action is safe to undo.
import { defineTool, z } from '@logichuddle/doot-runtime';

export default defineTool({
  name: '{{name}}',
  description: 'Describe what {{name}} does.',
  inputSchema: z.object({}),
  reversible: false,
  async run() {
    return { ok: true };
  },
});
