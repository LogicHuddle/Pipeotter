import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import express from 'express';
import { mockBrain, tempDir } from '@pipeotter/testing';
import { createGuard } from '../src/http/guard.mjs';
import { start, startProject } from '../src/index.mjs';

const NODE_MODULES = fileURLToPath(new URL('../../../node_modules', import.meta.url));
const NO_FRAMES = "frame-ancestors 'none'";

const AGENT = {
  'AGENT.md':
    '---\nformat: 1\nname: maker\nbrains:\n  maker: claude-code/sonnet\n  checker: claude-code/opus\n  fast: claude-code/haiku\n---\n# Who you are\nYou make.\n',
  'workflows/make/workflow.mjs': `
import { defineWorkflow, z } from '@pipeotter/runtime';
export default defineWorkflow({
  meta: {
    name: 'make',
    description: 'Needs no input.',
    tools: [],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({}),
  },
  async run() { return { made: true }; },
});
`,
};

/** @param {string} prefix Where the agent goes. @param {Record<string, string>} [more] */
async function folder(prefix, more = {}) {
  const dir = await tempDir();
  await fs.symlink(NODE_MODULES, path.join(dir, 'node_modules'), 'junction');
  const files = { ...more };
  for (const [rel, text] of Object.entries(AGENT)) files[path.join(prefix, rel)] = text;
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}

/** Both servers, and for each a request that starts a run, how many there are, and its routes. */
const SERVERS = {
  'a single agent': {
    boot: async (options) => start({ dir: await folder(''), ...options }),
    run: ['/api/workflows/make', undefined],
    runs: (app) => app.runs.list().length,
    routes: ['/', '/chat', '/api/agent', '/api/runs', '/api/pulse', '/mcp', '/nope'],
  },
  'a project': {
    boot: async (options) => {
      const pipeline = 'name: make\nsteps:\n  - id: one\n    agent: maker\n    workflow: make\n';
      return startProject({ dir: await folder('agents/maker', { 'pipelines/make.yaml': pipeline }), ...options });
    },
    run: ['/api/pipelines/make/runs', '{}'],
    runs: (app) => app.runner.list().length,
    routes: ['/', '/api/project', '/api/pipeline-runs', '/api/pulse', '/nope'],
  },
};

/** Answers with the head of the response as soon as it is there, and the body unless it is a stream. */
function send(port, method, route, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers, agent: false }, (res) => {
      const head = { status: res.statusCode, headers: res.headers };
      if (String(res.headers['content-type']).startsWith('text/event-stream')) {
        res.destroy();
        resolve({ ...head, text: '' });
        return;
      }
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ ...head, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {typeof SERVERS[keyof typeof SERVERS]} server
 * @param {{ host?: string, env?: NodeJS.ProcessEnv }} [options] With another `host`, the app is
 *   still served on 127.0.0.1, so that no test opens a port to the network.
 */
async function open(t, server, { host, env = {} } = {}) {
  const config = { port: 0, ...(host ? { host } : {}) };
  const app = await server.boot({ drivers: [mockBrain()], config, env, listen: !host });
  t.after(() => app.stop());
  let port = Number(app.url && new URL(app.url).port);
  if (host) {
    const own = app.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => own.once('listening', resolve));
    t.after(() => own.close());
    port = own.address().port;
  }
  const [route, body] = server.run;
  return {
    port,
    runs: () => server.runs(app),
    get: (headers, path_ = '/') => send(port, 'GET', path_, headers),
    /** Start a run. */
    run: (headers) => send(port, 'POST', route, { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body),
  };
}

/** @param {{ status: number, text: string }} res @param {string} code */
function assertRefused(res, code, what) {
  assert.equal(res.status, 403, what);
  const { error, message } = JSON.parse(res.text);
  assert.equal(error, code, what);
  assert.match(message, /^[^\n]+$/);
}

for (const [name, server] of Object.entries(SERVERS)) {
  test(`${name} refuses other host names on every route`, async (t) => {
    const app = await open(t, server);
    const evil = `evil.example:${app.port}`;

    for (const route of server.routes) {
      assertRefused(await app.get({ host: evil }, route), 'host_not_allowed', route);
    }
    assertRefused(await app.run({ host: evil, origin: `http://${evil}` }), 'host_not_allowed');
    for (const host of ['localhost.evil.example', '127.0.0.1.evil.example', 'evil@localhost', 'localhost/x', '[::2]']) {
      assertRefused(await app.get({ host }), 'host_not_allowed', host);
    }
    assert.equal(app.runs(), 0);
  });

  test(`${name} accepts the names of this computer with any port`, async (t) => {
    const app = await open(t, server);
    for (const host of ['localhost', 'LOCALHOST:1', `127.0.0.1:${app.port}`, '[::1]:8080']) {
      assert.equal((await app.get({ host })).status, 200, host);
    }
  });

  test(`${name} accepts the names in PIPEOTTER_ALLOWED_HOSTS, and no wildcards`, async (t) => {
    const env = { PIPEOTTER_ALLOWED_HOSTS: 'My.Tunnel.example, other.example:8443,,*.wild.example' };
    const app = await open(t, server, { env });
    for (const host of ['my.tunnel.example', 'my.tunnel.example:444', 'other.example', 'localhost']) {
      assert.equal((await app.get({ host })).status, 200, host);
    }
    for (const host of ['a.wild.example', 'sub.my.tunnel.example']) {
      assertRefused(await app.get({ host }), 'host_not_allowed', host);
    }
    // A proxy may put its own name in Host and leave the browser's in Origin.
    assert.equal((await app.run({ host: 'localhost', origin: 'https://my.tunnel.example' })).status, 202);
  });

  test(`${name} refuses changes from other websites`, async (t) => {
    const app = await open(t, server);
    for (const origin of ['https://evil.example', 'null', '', 'http://localhost.evil.example', 'file://localhost', 'localhost']) {
      assertRefused(await app.run({ origin }), 'origin_not_allowed', origin);
    }
    assert.equal(app.runs(), 0);

    for (const origin of [undefined, `http://127.0.0.1:${app.port}`, 'http://localhost:5173']) {
      assert.equal((await app.run(origin ? { origin } : {})).status, 202, origin);
    }
    assert.equal(app.runs(), 3);
  });

  test(`${name} opened to the network accepts any host name, but no other website`, async (t) => {
    const app = await open(t, server, { host: '0.0.0.0' });
    assert.equal((await app.get({ host: 'box.lan:3000' })).status, 200);
    assert.equal((await app.run({ host: 'box.lan:3000', origin: 'http://box.lan:3000' })).status, 202);
    for (const origin of ['https://evil.example', 'null']) {
      assertRefused(await app.run({ host: 'box.lan:3000', origin }), 'origin_not_allowed', origin);
    }
    assert.equal(app.runs(), 1);
  });

  test(`${name} forbids framing on every response`, async (t) => {
    const app = await open(t, server);
    for (const route of server.routes) {
      for (const host of ['localhost', 'evil.example']) {
        const { headers } = await app.get({ host }, route);
        assert.ok(headers['content-security-policy']?.includes(NO_FRAMES), `${host} ${route}`);
      }
    }
    // Express has a stricter policy of its own for unknown routes.
    const unknown = await app.get({}, '/nope');
    assert.equal(unknown.headers['content-security-policy'], `default-src 'none'; ${NO_FRAMES}`);
    assert.equal((await app.run({})).headers['content-security-policy'], NO_FRAMES);
  });
}

test('an MCP client works, and its responses forbid framing', async (t) => {
  const app = await open(t, SERVERS['a single agent']);
  const seen = [];
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://localhost:${app.port}/mcp`), {
      fetch: async (...args) => {
        const res = await fetch(...args);
        seen.push(res.headers.get('content-security-policy'));
        return res;
      },
    }),
  );
  t.after(() => client.close());

  const result = await client.callTool({ name: 'make', arguments: {} });
  assert.deepEqual(result.content, [{ type: 'text', text: '{"made":true}' }]);
  assert.ok(seen.length > 0 && seen.every((policy) => policy?.includes(NO_FRAMES)), String(seen));
});

test('the address listened on decides, and the configured name is accepted', async (t) => {
  let address = '127.0.0.1';
  const app = express();
  app.use(createGuard({ host: 'my-computer', address: () => address, env: {} }));
  app.use((_req, res) => res.send('in'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const status = async (host) => (await send(server.address().port, 'GET', '/', { host })).status;

  for (const local of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1']) {
    address = local;
    assert.deepEqual([await status('my-computer:1'), await status('evil.example')], [200, 403], local);
  }
  for (const wide of ['0.0.0.0', '::', '192.168.1.7']) {
    address = wide;
    assert.equal(await status('evil.example'), 200, wide);
  }
});
