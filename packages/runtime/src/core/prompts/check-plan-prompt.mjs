import { joinSections, listTools } from './text.mjs';

/**
 * Checker prompt for a proposed plan.
 * @param {{ task: string, plan?: Array<{ id: string, goal: string }> | null, tools?: unknown }} input
 * @returns {string}
 */
export function checkPlanPrompt({ task, plan, tools }) {
  const steps = (plan ?? [])
    .map((step, index) => `${index + 1}. ${step.id}. ${step.goal}`)
    .join('\n');
  const names = listTools(tools)
    .map((tool) => `- ${tool.name}: ${tool.description}`)
    .join('\n');
  return joinSections([
    `# Task\n${task}`,
    `# Proposed plan\n${steps || '(no plan yet)'}`,
    `# Tools available\n${names || '(none)'}`,
    `Does this plan complete the task correctly and safely, using only the tools\navailable? Approve or reject with feedback.`,
  ]);
}
