import { joinSections, renderJson } from './text.mjs';

/**
 * Checker prompt for a workflow decide() proposal.
 * `context` is already compacted by the caller.
 * @param {{ question: string, context: unknown, proposal: unknown }} input
 * @returns {string}
 */
export function checkDecisionPrompt({ question, context, proposal }) {
  return joinSections([
    `# Question\n${question}`,
    `# Context\n${renderJson(context)}`,
    `# Proposed answer\n${renderJson(proposal)}`,
    'Is this answer correct given the context? Approve or reject with feedback.',
  ]);
}
