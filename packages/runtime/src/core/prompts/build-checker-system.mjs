import { joinSections } from './text.mjs';

const CHECKER = `# Your role: checker
You review another assistant's work before it takes effect. You do not do the
work yourself. Approve only when the proposal is correct, complete, safe, and
follows the house rules above. When you reject, say exactly what must change
in one or two sentences.
Reply only in the JSON shape you are asked for.`;

/**
 * Checker system prompt.
 * @param {{ identity: string }} input
 * @returns {string}
 */
export function buildCheckerSystem({ identity }) {
  return joinSections([identity, CHECKER]);
}
