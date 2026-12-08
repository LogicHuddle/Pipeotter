/**
 * @typedef {import('../store/events.mjs').EventLog} EventLog
 */

/**
 * @typedef {object} PulseFilter
 * @property {string | null} runId
 * @property {string | null} chatId
 */

/**
 * @typedef {object} PulseClient
 * @property {import('node:http').ServerResponse} res
 * @property {PulseFilter} filter
 * @property {ReturnType<typeof setInterval>} timer
 */

const HEARTBEAT_MS = 15000;

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function queryString(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return raw;
}

/**
 * @param {Record<string, unknown>} event
 * @returns {string}
 */
function frame(event) {
  return `event: pulse\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Server-sent pulse. Clients can filter by `runId` and/or `chatId`.
 * `run` events teach the pulse which chat a run belongs to, so later
 * events for that run match a `chatId` subscription. Connecting with
 * `runId` replays that run's stored events before live ones.
 * @param {{ events: EventLog }} options
 * @returns {{ send: (event: Record<string, unknown>) => void, handler: (req: import('express').Request, res: import('express').Response) => void }}
 */
export function createPulse({ events }) {
  /** @type {Set<PulseClient>} */
  const clients = new Set();
  /** @type {Map<string, string>} */
  const chatByRun = new Map();

  /**
   * @param {Record<string, unknown>} event
   */
  function note(event) {
    if (event.type !== 'run') return;
    if (typeof event.runId !== 'string') return;
    if (typeof event.chatId !== 'string') return;
    chatByRun.set(event.runId, event.chatId);
  }

  /**
   * @param {Record<string, unknown>} event
   * @param {PulseFilter} filter
   */
  function matches(event, filter) {
    if (filter.runId && event.runId !== filter.runId) return false;
    if (!filter.chatId) return true;
    const chat = typeof event.chatId === 'string' ? event.chatId : chatByRun.get(String(event.runId));
    return chat === filter.chatId;
  }

  /**
   * @param {PulseClient} client
   */
  function drop(client) {
    if (!clients.delete(client)) return;
    clearInterval(client.timer);
  }

  /**
   * @param {PulseClient} client
   * @param {string} chunk
   */
  function write(client, chunk) {
    if (!clients.has(client)) return;
    const { res } = client;
    if (res.writableEnded || res.destroyed) {
      drop(client);
      return;
    }
    try {
      const ok = res.write(chunk);
      if (ok === false) {
        // Backpressure is fine; the socket is still open.
      }
    } catch {
      drop(client);
    }
  }

  /**
   * @param {Record<string, unknown>} event
   */
  function send(event) {
    if (!event || typeof event !== 'object') return;
    note(event);
    const chunk = frame(event);
    for (const client of clients) {
      if (matches(event, client.filter)) write(client, chunk);
    }
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  function handler(req, res) {
    const filter = {
      runId: queryString(req.query?.runId),
      chatId: queryString(req.query?.chatId),
    };

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    if (filter.runId) {
      for (const event of events.list(filter.runId)) {
        if (!event || typeof event !== 'object') continue;
        note(event);
        if (!matches(event, filter)) continue;
        res.write(frame(event));
      }
    }

    /** @type {PulseClient} */
    const client = {
      res,
      filter,
      timer: /** @type {ReturnType<typeof setInterval>} */ (/** @type {unknown} */ (null)),
    };
    client.timer = setInterval(() => {
      write(client, ': ping\n\n');
    }, HEARTBEAT_MS);
    if (typeof client.timer.unref === 'function') client.timer.unref();
    clients.add(client);

    const cleanup = () => drop(client);
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.socket?.on('close', cleanup);
  }

  return { send, handler };
}
