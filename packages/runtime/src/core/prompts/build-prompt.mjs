import { joinSections, renderJson } from './text.mjs';

/**
 * User prompt for a build turn.
 * @param {{ input: unknown, feedback?: string | null }} args
 * @returns {string}
 */
export function buildPrompt({ input, feedback }) {
  /** @type {Array<string | null>} */
  const parts = [`# Input\n${renderJson(input)}`];
  if (feedback) parts.push(`# Checker feedback\n${feedback}`);
  return joinSections(parts);
}
