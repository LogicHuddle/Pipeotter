/** USD per 1M tokens. First substring match wins. */
const RATES = [
  { name: 'haiku', input: 1, output: 5 },
  { name: 'sonnet', input: 3, output: 15 },
  { name: 'opus', input: 15, output: 75 },
];

const DEFAULT_RATE = { input: 3, output: 15 };

/**
 * @param {string} model
 * @param {{ inputTokens?: number, outputTokens?: number }} usage
 * @returns {number}
 */
export function costFor(model, usage = {}) {
  const name = String(model ?? '');
  const rate = RATES.find((entry) => name.includes(entry.name)) ?? DEFAULT_RATE;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  return (inputTokens * rate.input + outputTokens * rate.output) / 1_000_000;
}
