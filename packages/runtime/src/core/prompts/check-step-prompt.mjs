import { joinSections, summaryBullets } from './text.mjs';

/**
 * Checker prompt for one proposed tool call.
 * @param {{
 *   task: string,
 *   step: { id: string, goal: string },
 *   tool: string,
 *   args: unknown,
 *   reversible?: boolean,
 *   stepSummaries?: unknown,
 * }} input
 * @returns {string}
 */
export function checkStepPrompt({ task, step, tool, args, reversible, stepSummaries }) {
  const mark = reversible ? '' : ' (irreversible)';
  return joinSections([
    `# Task\n${task}`,
    `# Step\n${step.id}. ${step.goal}`,
    `# Proposed action\nTool: ${tool}${mark}\nArguments: ${JSON.stringify(args, null, 2)}`,
    `# Relevant results so far\n${summaryBullets(stepSummaries)}`,
    `Is this exact action correct and safe to perform now? Approve or reject with\nfeedback.`,
  ]);
}
