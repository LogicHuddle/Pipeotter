import readline from 'node:readline/promises';
import {
  installSkill,
  scaffoldToolFromScript,
} from '@pipeotter/runtime/internal';
import { refuseProject } from './inside.mjs';

/**
 * @param {string[]} argv
 * @returns {'yes' | 'no' | 'ask' | 'both'}
 */
export function convertChoice(argv) {
  const yes = argv.includes('--convert');
  const no = argv.includes('--no-convert');
  if (yes && no) return 'both';
  if (yes) return 'yes';
  if (no) return 'no';
  return 'ask';
}

/**
 * @param {number} count
 * @returns {Promise<boolean>}
 */
async function askConvert(count) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = (await rl.question(
      `Convert ${count} script(s) to tools for review? (y/N) `,
    )).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * @param {{ dir: string, source: string, convert: 'yes' | 'no' | 'ask' }} opts
 * @returns {Promise<number>}
 */
export async function skillInstallCommand({ dir, source, convert }) {
  if (await refuseProject(dir)) return 1;
  const installed = await installSkill({ agentDir: dir, source });
  /** @type {Array<{ toolName: string, toolDir: string }>} */
  const scaffolded = [];

  let shouldConvert = false;
  if (installed.scripts.length > 0) {
    if (convert === 'yes') shouldConvert = true;
    else if (convert === 'no') shouldConvert = false;
    else shouldConvert = await askConvert(installed.scripts.length);
  }

  if (shouldConvert) {
    for (const script of installed.scripts) {
      scaffolded.push(await scaffoldToolFromScript({
        agentDir: dir,
        skillName: installed.name,
        script,
      }));
    }
  }

  /** @type {string[]} */
  const lines = [
    `Installed skill "${installed.name}" at ${installed.path}`,
  ];
  if (installed.scripts.length === 0) {
    lines.push('instruction-only');
  } else {
    lines.push('scripts:');
    lines.push(...installed.scripts);
    if (scaffolded.length > 0) {
      lines.push('scaffolded:');
      for (const tool of scaffolded) lines.push(tool.toolName);
    }
  }
  console.log(lines.join('\n'));
  return 0;
}
