import fs from 'node:fs/promises';
import path from 'node:path';
import matter from 'gray-matter';

/** @type {{ maker: string, checker: string, fast: string }} */
export const DEFAULT_BRAINS = {
  maker: 'claude-code/sonnet',
  checker: 'claude-code/opus',
  fast: 'claude-code/haiku',
};

/**
 * @param {unknown} err
 */
function errorText(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} dir
 */
export async function loadAgentMd(dir) {
  const file = path.join(dir, 'AGENT.md');
  /** @type {string} */
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return {
        meta: {
          format: undefined,
          name: undefined,
          brains: { ...DEFAULT_BRAINS },
        },
        identity: '',
        problems: ['AGENT.md missing'],
      };
    }
    throw err;
  }

  /** @type {import('gray-matter').GrayMatterFile<string>} */
  let parsed;
  try {
    parsed = matter(raw);
  } catch (err) {
    return {
      meta: {
        format: undefined,
        name: undefined,
        brains: { ...DEFAULT_BRAINS },
      },
      identity: '',
      problems: [`AGENT.md: invalid frontmatter (${errorText(err)})`],
    };
  }

  const data =
    parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
  const brainsIn =
    data.brains && typeof data.brains === 'object' && !Array.isArray(data.brains)
      ? /** @type {Record<string, unknown>} */ (data.brains)
      : {};

  return {
    meta: {
      format: data.format,
      name: data.name,
      brains: {
        maker: brainsIn.maker ?? DEFAULT_BRAINS.maker,
        checker: brainsIn.checker ?? DEFAULT_BRAINS.checker,
        fast: brainsIn.fast ?? DEFAULT_BRAINS.fast,
      },
    },
    identity: String(parsed.content ?? '').trim(),
    problems: [],
  };
}
