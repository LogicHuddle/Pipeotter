import { spawnSync } from 'node:child_process';
import { loadAgent, validateAgent } from '@logichuddle/doot-runtime/internal';

/**
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function doctorCommand(dir) {
  /** @type {string[]} */
  const lines = [];
  let bad = false;

  const version = process.versions.node;
  const major = Number(version.split('.')[0]);
  if (Number.isFinite(major) && major >= 22) {
    lines.push(`✓ Node ${version}`);
  } else {
    lines.push(`✗ Node ${version} (need >= 22)`);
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

  try {
    const agent = await loadAgent(dir);
    const result = validateAgent(agent);
    const name = typeof agent.meta?.name === 'string' && agent.meta.name
      ? agent.meta.name
      : 'agent';
    if (result.ok) {
      lines.push(`✓ ${name} is valid`);
    } else {
      lines.push(`✗ ${name} has problems`);
      bad = true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lines.push(`✗ agent ${message}`);
    bad = true;
  }

  console.log(lines.join('\n'));
  return bad ? 1 : 0;
}
