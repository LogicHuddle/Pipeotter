/**
 * Instruction when the remaining plan must be rewritten.
 * @param {string} reason
 * @returns {string}
 */
export function replanInstruction(reason) {
  return `The plan needs to change because: ${reason}. Write a new plan for the remaining work. Keep finished steps out of it.`;
}
