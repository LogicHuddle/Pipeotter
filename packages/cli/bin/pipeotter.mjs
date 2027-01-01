#!/usr/bin/env node
import { nodeProblem } from '../src/node-version.mjs';

const problem = nodeProblem();
if (problem) {
  console.error(problem);
  process.exit(1);
}

// Node calls `node:sqlite` experimental on every start; that is of no use to the person.
const printers = process.listeners('warning');
process.removeAllListeners('warning');
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning') return;
  for (const print of printers) print.call(process, warning);
});

// Imported only now: it loads `node:sqlite`, which an older Node does not have.
const { main } = await import('../src/index.mjs');
await main();
