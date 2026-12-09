import fs from 'node:fs/promises';
import path from 'node:path';
import { defineTool, z } from '@logichuddle/doot-runtime';
export default defineTool({
  name: 'write-note',
  description: 'Writes a note file into the job folder. Irreversible.',
  inputSchema: z.object({ text: z.string().max(2000) }),
  reversible: false, idempotent: false,
  async run({ args, bench }) {
    const file = path.join(bench, 'note.txt');
    await fs.writeFile(file, args.text);
    return { file: 'note.txt' };
  },
});
