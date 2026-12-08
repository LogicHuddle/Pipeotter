import { joinSections } from './text.mjs';

/**
 * @param {unknown} role
 */
function roleLabel(role) {
  if (role === 'user') return 'User';
  if (role === 'assistant') return 'Assistant';
  const raw = String(role ?? '');
  if (!raw) return 'User';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * User prompt for a chat turn with no tools and no skill.
 * Keeps the latest 20 turns and the top 5 memories.
 *
 * @param {{
 *   turns?: Array<{ role?: string, text?: string }> | null,
 *   memories?: Array<{ text?: string } | string> | null,
 *   text: string,
 * }} input
 * @returns {string}
 */
export function chatPrompt({ turns, memories, text }) {
  const recent = (turns ?? []).slice(-20);
  const convo = recent.map((turn) => `${roleLabel(turn.role)}: ${turn.text}`).join('\n');
  /** @type {Array<string | null>} */
  const parts = [convo ? `# Recent conversation\n${convo}` : '# Recent conversation'];
  const remembered = (memories ?? []).slice(0, 5);
  if (remembered.length > 0) {
    const bullets = remembered
      .map((memory) => `- ${typeof memory === 'string' ? memory : memory.text}`)
      .join('\n');
    parts.push(`# Things you remember\n${bullets}`);
  }
  parts.push(`# Message\n${text}`);
  return joinSections(parts);
}
