/**
 * Instruction while a plan step is current.
 * @param {{ id: string, goal: string }} step
 * @returns {string}
 */
export function stepInstruction(step) {
  return `Work on step ${step.id}: ${step.goal}. Request a tool, mark the step done with a one-line summary, ask to replan, or give up with a reason.`;
}
