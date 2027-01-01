import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { summaryPrompt } from './prompts/index.mjs';
import { SummaryReply } from './schemas.mjs';

/**
 * @param {string | number} seq
 * @returns {boolean}
 */
function isSafePathSegment(seq) {
  const s = String(seq);
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\')) return false;
  return true;
}

/**
 * Map a logical result id to a single filename segment under results/.
 * @param {string | number} seq
 * @returns {string}
 */
export function resultFileSeq(seq) {
  const s = String(seq);
  if (isSafePathSegment(s)) return s;
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 32);
}

const SAVED_RESULT = /^results\/(?:[^/\\]+:\d+:[a-z][a-z0-9-]*|w\d+:decide|[0-9a-f]{32})\.json$/;

/**
 * Whether `shrink` saved this file, going by its name: a tool call
 * (`<step>:<n>:<tool>`), a workflow's decision (`w<n>:decide`) or a hash of either.
 * @param {string} relPath Relative to the run folder, with `/`.
 */
export function isSavedResult(relPath) {
  return SAVED_RESULT.test(relPath);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toText(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

/**
 * @param {{ brains: { ask: (spec: string, req: object) => Promise<{ data?: { summary?: string } }> }, fastSpec: string, maxResultChars?: number, emit?: (evt: object) => void, charge?: (usage: object) => void }} options
 */
export function createCompactor({
  brains,
  fastSpec,
  maxResultChars = 4000,
  emit = () => {},
  charge = () => {},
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
      charge(result.usage ?? {});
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

      const fileSeq = resultFileSeq(seq);
      const savedTo = `results/${fileSeq}.json`;
      const filePath = path.join(benchDir, savedTo);
      const resolvedBench = path.resolve(benchDir);
      const resolvedFile = path.resolve(filePath);
      if (
        resolvedFile !== resolvedBench
        && !resolvedFile.startsWith(resolvedBench + path.sep)
      ) {
        throw new Error('refusing to write compacted result outside bench');
      }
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