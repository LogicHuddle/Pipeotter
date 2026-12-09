import { defineWorkflow, z } from '@logichuddle/doot-runtime';

export default defineWorkflow({
  meta: {
    name: '{{name}}',
    description: 'Describe the {{name}} workflow.',
    tools: [],
    skills: [],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({}),
  },
  async run() {
    return { ok: true };
  },
});
