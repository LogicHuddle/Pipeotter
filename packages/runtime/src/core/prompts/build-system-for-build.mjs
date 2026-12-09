import { buildSystem } from './build-system.mjs';

const FILES = `# Files
You may read and write files in the current folder only, using your file
tools. Write every file the task needs, then reply with a one-paragraph
summary of what you wrote.`;

const NO_TOOLS = 'You have no tools in this conversation.';

/**
 * Maker system prompt for a build turn (`hands: 'files'`).
 * Same as the maker system prompt, with the tools section replaced by file rules.
 *
 * @param {{ identity: string, skill?: { name: string, body: string } | null }} input
 * @returns {string}
 */
export function buildSystemForBuild({ identity, skill }) {
  const base = buildSystem({ identity, skill, tools: [] });
  const at = base.indexOf(NO_TOOLS);
  if (at === -1) return base;
  return base.slice(0, at) + FILES + base.slice(at + NO_TOOLS.length);
}
