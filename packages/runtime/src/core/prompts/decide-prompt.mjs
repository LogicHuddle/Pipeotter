import { joinSections, renderJson } from './text.mjs';

/**
 * User prompt for workflow decide(). The system prompt is buildSystem with
 * no tools. `context` is already compacted by the caller.
 *
 * @param {{ question: string, context: unknown, feedback?: string | null }} input
 * @returns {string}
 */
export function decidePrompt({ question, context, feedback }) {
  /** @type {Array<string | null>} */
  const parts = [`# Question\n${question}`, `# Context\n${renderJson(context)}`];
  if (feedback) parts.push(`# Checker feedback\n${feedback}`);
  parts.push('Answer the question in the JSON shape you are asked for.');
  return joinSections(parts);
}
