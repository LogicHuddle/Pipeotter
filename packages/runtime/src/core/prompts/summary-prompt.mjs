const RESULT_CHARS = 60000;

/**
 * Fast-role prompt that summarises a tool result or a finished step.
 * `max` 1500 is a result summary. `max` 200 is a one-line step summary.
 * Only the first 60000 characters of the result are included.
 *
 * @param {{ stepGoal: string, value: unknown, max: number }} input
 * @returns {string}
 */
export function summaryPrompt({ stepGoal, value, max }) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const clipped = (raw ?? '').slice(0, RESULT_CHARS);
  const limit =
    max === 200 ? 'At most 200 characters, one line.' : `At most ${max}\ncharacters.`;
  return `Summarise this tool result for someone working on: "${stepGoal}".
Keep every fact, number, id, name and URL they may need. ${limit}

${clipped}`;
}
