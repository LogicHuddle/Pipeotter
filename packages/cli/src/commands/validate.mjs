import { loadAgent, validateAgent } from '@logichuddle/doot-runtime/internal';

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function validateCommand(dir) {
  const agent = await loadAgent(dir);
  const result = validateAgent(agent);
  const name = agentName(agent);
  if (result.ok) {
    const tools = agent.tools.size;
    const skills = agent.skills.size;
    const workflows = agent.workflows.size;
    console.log(
      `✓ ${name} is valid (${tools} tools, ${skills} skills, ${workflows} workflows)`,
    );
    printWarnings(result.warnings);
    return 0;
  }
  console.log(`✗ ${name} has problems:\n${result.problems.join('\n')}`);
  printWarnings(result.warnings);
  return 1;
}

/**
 * Warnings never change the exit code.
 * @param {string[] | undefined} warnings
 */
function printWarnings(warnings) {
  for (const warning of warnings ?? []) console.log(`! ${warning}`);
}

/**
 * @param {{ meta?: { name?: unknown } }} agent
 */
function agentName(agent) {
  const name = agent.meta?.name;
  return typeof name === 'string' && name.length > 0 ? name : 'agent';
}
