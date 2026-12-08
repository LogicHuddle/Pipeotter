import { start } from '@logichuddle/doot-runtime';
import { runTrials } from '@logichuddle/doot-testing';

/**
 * @param {{ dir: string }} opts
 * @returns {Promise<number>}
 */
export async function trialCommand({ dir }) {
  const report = await runTrials({ dir, start, env: process.env });
  for (const row of report.results) {
    if (row.ok) {
      console.log(`✓ ${row.name}`);
    } else {
      console.log(`✗ ${row.name}: ${row.message}`);
    }
  }
  if (report.results.length > 0) {
    console.log(`${report.passed} passed, ${report.failed} failed`);
  }
  return report.failed > 0 ? 1 : 0;
}