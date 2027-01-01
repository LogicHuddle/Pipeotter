import { spawnSync } from 'node:child_process';
import { isProject, loadAgent, loadProject, validateAgent } from '@pipeotter/runtime/internal';
import { nodeProblem } from '../node-version.mjs';

/** @param {string} dir */
async function checkAgent(dir) {
  const agent = await loadAgent(dir);
  const name = typeof agent.meta?.name === 'string' && agent.meta.name
    ? agent.meta.name
    : 'agent';
  return { name, ok: validateAgent(agent).ok };
}

/** @param {string} dir */
async function checkProject(dir) {
  const project = await loadProject(dir);
  return { name: project.name, ok: project.problems.length === 0 };
}

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function doctorCommand(dir) {
  /** @type {string[]} */
  const lines = [];
  let bad = false;

  const version = process.versions.node;
  if (!nodeProblem(version)) {
    lines.push(`✓ Node ${version}`);
  } else {
    lines.push(`✗ Node ${version} (need >= 22.13)`);
    bad = true;
  }

  const claude = spawnSync('claude', ['--version'], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (claude.status === 0) {
    const reported = `${claude.stdout ?? ''}${claude.stderr ?? ''}`.trim().split('\n')[0];
    lines.push(`✓ claude ${reported}`.trim());
  } else {
    lines.push('✗ claude --version failed');
    bad = true;
  }

  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const hasToken = (typeof oauth === 'string' && oauth.length > 0)
    || (typeof apiKey === 'string' && apiKey.length > 0);
  if (hasToken) {
    lines.push('✓ CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is set');
  } else {
    lines.push('✗ CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set');
    bad = true;
  }

  const inProject = await isProject(dir);
  try {
    const { name, ok } = await (inProject ? checkProject(dir) : checkAgent(dir));
    if (ok) {
      lines.push(`✓ ${name} is valid`);
    } else {
      lines.push(`✗ ${name} has problems${inProject ? ', run: pipeotter validate' : ''}`);
      bad = true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lines.push(`✗ ${inProject ? 'project' : 'agent'} ${message}`);
    bad = true;
  }

  console.log(lines.join('\n'));
  return bad ? 1 : 0;
}
