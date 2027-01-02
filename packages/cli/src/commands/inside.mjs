import { isProject } from '@pipeotter/runtime/internal';

/**
 * For commands that work on one agent: say where to run them instead.
 * @param {string} dir
 * @returns {Promise<boolean>} Whether `dir` is a project, which was then reported.
 */
export async function refuseProject(dir) {
  if (!(await isProject(dir))) return false;
  console.error('run this inside agents/<name>');
  return true;
}
