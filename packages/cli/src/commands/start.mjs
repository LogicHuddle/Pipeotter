import { start, startProject } from '@pipeotter/runtime';
import { isProject } from '@pipeotter/runtime/internal';

/**
 * @param {string} dir
 * @returns {Promise<number | undefined>}
 */
export async function startCommand(dir) {
  const started = await ((await isProject(dir)) ? openProject(dir) : openAgent(dir));

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    started.stop().then(
      () => process.exit(0),
      (err) => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // `pipeotter dev` says so when only text was changed, and goes away with its channel.
  if (process.send && 'reload' in started) {
    process.on('message', (message) => {
      if (message !== 'reload') return;
      started.reload().catch((err) => console.error(err instanceof Error ? err.message : String(err)));
    });
    process.on('disconnect', shutdown);
  }
}

/** @param {string} dir */
async function openAgent(dir) {
  const started = await start({ dir });
  const name = typeof started.agent?.meta?.name === 'string'
    ? started.agent.meta.name
    : 'agent';
  console.log(`Pipeotter agent "${name}" listening on ${started.url}`);
  return started;
}

/** @param {string} dir */
async function openProject(dir) {
  const started = await startProject({ dir });
  console.log(`Pipeotter project "${started.project.name}" listening on ${started.url}`);
  return started;
}
