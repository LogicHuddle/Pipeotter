import fs from 'node:fs/promises';
import path from 'node:path';
import { summaryPrompt } from './prompts/index.mjs';
import { SummaryReply } from './schemas.mjs';

/**
 * @param {unknown} value
 * @returns {string}
 */
function toText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * @param {{ brains: { ask: (spec: string, req: object) => Promise<{ data?: { summary?: string } }> }, fastSpec: string, maxResultChars?: number, emit?: (evt: object) => void }} options
 */
export function createCompactor({
  brains,
  fastSpec,
  maxResultChars = 4000,
  emit = () => {},
}) {
  /**
   * @param {{ stepGoal: string, value: unknown, max: number, cwd: string }} input
   * @returns {Promise<string | null>}
   */
  async function askFast({ stepGoal, value, max, cwd }) {
    try {
      const result = await brains.ask(fastSpec, {
        role: 'fast',
        system: '',
        prompt: summaryPrompt({ stepGoal, value, max }),
        session: null,
        cwd,
        hands: 'none',
        schema: SummaryReply,
        schemaName: 'SummaryReply',
      });
      return result.data?.summary ?? null;
    } catch {
      return null;
    }
  }

  return {
    /**
     * @param {{ value: unknown, benchDir: string, seq: string | number, stepGoal: string }} input
     */
    async shrink({ value, benchDir, seq, stepGoal }) {
      const text0 = toText(value);
      if (text0.length <= maxResultChars) {
        return { text: text0, full: true };
      }

      const savedTo = `results/${seq}.json`;
      const filePath = path.join(benchDir, savedTo);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, text0, 'utf8');

      const summary = await askFast({
        stepGoal,
        value: text0,
        max: 1500,
        cwd: benchDir,
      });

      if (summary == null) {
        return {
          text: `${text0.slice(0, maxResultChars)}\n(truncated)`,
          full: false,
          savedTo,
        };
      }

      const text = `${summary}\n(full result saved: ${savedTo})`;
      emit({ type: 'compact', from: text0.length, to: text.length, savedTo });
      return { text, full: false, savedTo };
    },

    /**
     * @param {{ stepGoal: string, value: unknown }} input
     */
    async summarizeStep({ stepGoal, value }) {
      const text0 = toText(value);
      if (text0.length <= 200) {
        return text0.replace(/\n/g, ' ');
      }

      const summary = await askFast({
        stepGoal,
        value: text0,
        max: 200,
        cwd: process.cwd(),
      });

      if (summary == null) {
        return text0.slice(0, 200);
      }
      return summary;
    },
  };
}

/**
 * Fast summaries for finished steps do not need a bench path.
 * @returns {string}
 */
function benchDirForStep() {
  return process.cwd();
}