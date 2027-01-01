// The same file is in packages/cli and packages/create-agent. It has to load on any Node.

/**
 * Pipeotter needs `node:sqlite` without a flag, which Node has from 22.13.
 * @param {string} [version]
 * @returns {string | null} What to tell the person, or null when the version is fine.
 */
export function nodeProblem(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  if (major > 22 || (major === 22 && minor >= 13)) return null;
  return `Pipeotter needs Node 22.13 or newer. You have ${version}.`;
}
