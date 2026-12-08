import { start } from '@logichuddle/doot-runtime';

/**
 * @param {string} dir
 * @returns {Promise<number | undefined>}
 */
export async function startCommand(dir) {
  const started = await start({ dir });
  const name = typeof started.agent?.meta?.name === 'string'
    ? started.agent.meta.name
    : 'agent';
  console.log(`Doot agent "${name}" listening on ${started.url}`);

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
}
