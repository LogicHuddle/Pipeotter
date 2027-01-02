import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { BrainError } from '../../runtime/src/errors.mjs';
import {
  buildArgs,
  buildEnv,
  classifyError,
  createClaudeCodeBrain,
  parseStream,
  toCliJsonSchema,
} from '../src/index.mjs';

const GUARD = '/opt/pipeotter/hooks/bench-guard.mjs';
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

/**
 * @param {string} name
 */
function fixtureLines(name) {
  return readFileSync(path.join(FIXTURES, name), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0);
}

/**
 * @param {object} [overrides]
 */
function baseReq(overrides = {}) {
  return {
    model: 'haiku',
    role: 'maker',
    system: 'system',
    prompt: 'prompt',
    session: null,
    cwd: '/tmp/bench',
    hands: 'none',
    ...overrides,
  };
}

/**
 * Fake child_process.spawn. `hold` leaves stdout open until the test ends.
 *
 * @param {{ lines?: string[], exitCode?: number, stderrText?: string, hold?: boolean }} [script]
 */
function fakeSpawn({ lines = [], exitCode = 0, stderrText = '', hold = false } = {}) {
  /** @type {Array<{ bin: string, args: string[], opts: object, stdin: () => string, child: EventEmitter & { signals: string[] } }>} */
  const calls = [];

  /**
   * @param {string} bin
   * @param {string[]} args
   * @param {object} opts
   */
  function spawn(bin, args, opts) {
    /** @type {string[]} */
    const stdinParts = [];
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        stdinParts.push(Buffer.from(chunk).toString());
        cb();
      },
    });
    const stdout = hold
      ? new Readable({ read() {} })
      : Readable.from(lines.length ? [`${lines.join('\n')}\n`] : []);
    const stderr = Readable.from(stderrText ? [stderrText] : []);
    const child = /** @type {EventEmitter & { signals: string[], stdout: Readable, stderr: Readable, stdin: Writable, closed?: boolean }} */ (
      new EventEmitter()
    );
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = stdin;
    child.signals = [];
    child.kill = (signal = 'SIGTERM') => {
      child.signals.push(signal);
      return true;
    };
    calls.push({
      bin,
      args,
      opts,
      stdin: () => stdinParts.join(''),
      child,
    });
    if (!hold) {
      const emitClose = () => {
        setImmediate(() => {
          if (!child.closed) {
            child.closed = true;
            child.emit('close', exitCode);
          }
        });
      };
      if (stdout.readableEnded) emitClose();
      else stdout.on('end', emitClose);
    }
    return child;
  }

  return { spawn, calls };
}

/**
 * @param {string} name
 * @param {object} [req]
 * @param {{ exitCode?: number, stderrText?: string, hold?: boolean, env?: object, bin?: string, guardPath?: string }} [opts]
 */
function brainFor(name, req, opts = {}) {
  const fake = fakeSpawn({
    lines: name ? fixtureLines(name) : [],
    exitCode: opts.exitCode ?? 0,
    stderrText: opts.stderrText ?? '',
    hold: opts.hold ?? false,
  });
  const brain = createClaudeCodeBrain({
    bin: opts.bin ?? 'claude',
    spawn: fake.spawn,
    env: opts.env ?? { PATH: '/usr/bin', HOME: '/home/me' },
    guardPath: opts.guardPath ?? GUARD,
  });
  return { brain, fake, req: baseReq(req) };
}

test('brain-only args have --tools "" and no --resume for checker', async () => {
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    role: 'checker',
    session: 'sess',
    model: 'haiku',
    system: 'S',
    prompt: 'P',
  }, { bin: 'claude-bin' });
  const result = await brain.ask(req);
  const call = fake.calls[0];
  assert.equal(brain.name, 'claude-code');
  assert.equal(call.bin, 'claude-bin');
  assert.equal(call.opts.cwd, '/tmp/bench');
  assert.deepEqual(call.args, [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', 'haiku',
    '--system-prompt', 'S',
    '--tools', '',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
  ]);
  assert.equal(result.session, null);
});

test('maker with session passes --resume', async () => {
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    role: 'maker',
    session: 'sess-9',
  });
  await brain.ask(req);
  const args = fake.calls[0].args;
  const resumeAt = args.indexOf('--resume');
  assert.ok(resumeAt > args.indexOf('--disable-slash-commands'));
  assert.equal(args[resumeAt + 1], 'sess-9');
  assert.equal(args.includes('--no-session-persistence'), false);
});

test('fast passes --no-session-persistence', async () => {
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    role: 'fast',
    session: 'nope',
  });
  const result = await brain.ask(req);
  const args = fake.calls[0].args;
  assert.ok(args.includes('--no-session-persistence'));
  assert.equal(args.includes('--resume'), false);
  assert.equal(result.session, null);
});

test('hands files uses Read,Write,Edit,Glob, acceptEdits and --settings containing guard path', async () => {
  const guardPath = fileURLToPath(new URL('../hooks/bench-guard.mjs', import.meta.url));
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    hands: 'files',
    cwd: '/tmp/bench',
  }, { guardPath });
  await brain.ask(req);
  const args = fake.calls[0].args;
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  const hook = settings.hooks.PreToolUse[0];
  assert.equal(hook.matcher, 'Read|Write|Edit|Glob');
  assert.equal(hook.hooks[0].type, 'command');
  assert.equal(hook.hooks[0].command, `node ${JSON.stringify(guardPath)}`);
  assert.ok(args.indexOf('--setting-sources') > args.indexOf('--settings'));
  assert.equal(fake.calls[0].opts.env.PIPEOTTER_BENCH, '/tmp/bench');
  assert.equal(fake.calls[0].opts.env.PIPEOTTER_HANDS, 'files');
});

test('readDirs uses Read,Glob and --add-dir', async () => {
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    hands: 'none',
    readDirs: ['/skills/a', '/skills/b'],
    cwd: '/tmp/bench',
  });
  await brain.ask(req);
  const args = fake.calls[0].args;
  const toolsAt = args.indexOf('--tools');
  assert.equal(args[toolsAt + 1], 'Read,Glob');
  const addAt = args.indexOf('--add-dir');
  assert.equal(args[addAt + 1], '/skills/a');
  assert.equal(args[addAt + 2], '/skills/b');
  assert.equal(args[addAt + 3], '--settings');
  assert.equal(args.includes('--permission-mode'), false);
  assert.equal(args.includes('Read,Write,Edit,Glob'), false);
  assert.equal(fake.calls[0].opts.env.PIPEOTTER_HANDS, 'read');
  assert.equal(
    fake.calls[0].opts.env.PIPEOTTER_READ_DIRS,
    ['/skills/a', '/skills/b'].join(path.delimiter),
  );
  assert.equal(fake.calls[0].opts.env.PIPEOTTER_BENCH, '/tmp/bench');
});

test('schema adds --json-schema', async () => {
  const schema = z.object({ choice: z.enum(['A', 'B']), reason: z.string() });
  const { brain, fake, req } = brainFor('structured.jsonl', {
    role: 'fast',
    schema,
  });
  await brain.ask(req);
  const args = fake.calls[0].args;
  const schemaAt = args.indexOf('--json-schema');
  assert.ok(schemaAt > args.indexOf('--no-session-persistence'));
  const sent = JSON.parse(args[schemaAt + 1]);
  assert.deepEqual(sent, toCliJsonSchema(schema));
  assert.equal('$schema' in sent, false, 'CLI rejects the 2020-12 $schema URI');
  assert.equal(sent.type, 'object');
});

test('CLI usage errors are not retried', () => {
  const r = classifyError({
    exitCode: 1,
    sawResult: false,
    stderr: 'Error: --json-schema is not a valid JSON Schema: no schema with key or ref',
  });
  assert.deepEqual(r, { retryable: false, code: 'brain_unavailable' });
});

test('buildEnv passes only allowed vars', () => {
  const env = {
    PATH: '/bin',
    HOME: '/h',
    LANG: 'C',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    ANTHROPIC_API_KEY: 'key',
    SECRET: 'nope',
    USER: 'me',
  };
  assert.deepEqual(buildEnv({ cwd: '/bench', hands: 'none', role: 'maker' }, env), {
    PATH: '/bin',
    HOME: '/h',
    LANG: 'C',
    USER: 'me',
    CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    ANTHROPIC_API_KEY: 'key',
  });
  assert.deepEqual(buildEnv({ hands: 'none' }, { PATH: '/bin', EMPTY: '' }), {
    PATH: '/bin',
  });
  const files = buildEnv({ cwd: '/bench', hands: 'files', readDirs: ['/skills/a'] }, env);
  assert.equal(files.PIPEOTTER_BENCH, '/bench');
  assert.equal(files.PIPEOTTER_HANDS, 'files');
  assert.equal(files.PIPEOTTER_READ_DIRS, '/skills/a');
  assert.equal(files.SECRET, undefined);
  assert.equal(files.USER, 'me');
  const read = buildEnv({ cwd: '/bench', hands: 'none', readDirs: ['/skills/a', '/skills/b'] }, env);
  assert.equal(read.PIPEOTTER_HANDS, 'read');
  assert.equal(read.PIPEOTTER_BENCH, '/bench');
  assert.equal(read.PIPEOTTER_READ_DIRS, ['/skills/a', '/skills/b'].join(path.delimiter));
  assert.equal(Object.hasOwn(read, 'SECRET'), false);
});

test('text-ok → text "ok", session "s-1", 599 in / 4 out, cost 0.0001', async () => {
  const { brain, req } = brainFor('text-ok.jsonl', { role: 'maker', session: null });
  const result = await brain.ask(req);
  assert.equal(result.text, 'ok');
  assert.equal(result.session, 's-1');
  assert.equal(result.usage.inputTokens, 599);
  assert.equal(result.usage.outputTokens, 4);
  assert.equal(result.usage.costUsd, 0.0001);
});

test('thinking deltas reach onEvent in order ("o","k")', async () => {
  const events = [];
  const { brain, req } = brainFor('text-ok.jsonl', {
    onEvent(evt) { events.push(evt); },
  });
  await brain.ask(req);
  assert.deepEqual(
    events.filter((evt) => evt.kind === 'thinking').map((evt) => evt.text),
    ['o', 'k'],
  );
});

test('structured → data', async () => {
  const schema = z.object({ choice: z.enum(['A', 'B']), reason: z.string() });
  const { brain, req } = brainFor('structured.jsonl', { schema, role: 'maker' });
  const result = await brain.ask(req);
  assert.deepEqual(result.data, { choice: 'B', reason: 'cheaper' });
});

test('model-404 → brain_unavailable not retryable', async () => {
  const { brain, req } = brainFor('model-404.jsonl', {}, { exitCode: 1 });
  await assert.rejects(brain.ask(req), (err) => {
    assert.ok(err instanceof BrainError);
    assert.equal(err.code, 'brain_unavailable');
    assert.equal(err.retryable, false);
    return true;
  });
});

test('rate-limit → retryable', async () => {
  const { brain, req } = brainFor('rate-limit.jsonl', {}, { exitCode: 1 });
  await assert.rejects(brain.ask(req), (err) => {
    assert.ok(err instanceof BrainError);
    assert.equal(err.code, 'brain_unavailable');
    assert.equal(err.retryable, true);
    return true;
  });
});

test('auth → brain_auth', async () => {
  const { brain, req } = brainFor('auth.jsonl', {}, { exitCode: 1 });
  await assert.rejects(brain.ask(req), (err) => {
    assert.ok(err instanceof BrainError);
    assert.equal(err.code, 'brain_auth');
    assert.equal(err.retryable, false);
    assert.match(err.message, /Invalid API key/);
    return true;
  });
});

test('exit 1 without result line → retryable', async () => {
  const { brain, req } = brainFor(null, {}, { exitCode: 1, stderrText: 'boom' });
  await assert.rejects(brain.ask(req), (err) => {
    assert.ok(err instanceof BrainError);
    assert.equal(err.code, 'brain_unavailable');
    assert.equal(err.retryable, true);
    assert.equal(err.message, 'boom');
    return true;
  });
});

test('abort kills child', async () => {
  const realSetTimeout = globalThis.setTimeout;
  /** @type {Array<() => void>} */
  const later = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 5000) {
      later.push(() => fn(...args));
      return /** @type {ReturnType<typeof setTimeout>} */ ({
        unref() { return this; },
        ref() { return this; },
      });
    }
    return realSetTimeout(fn, ms, ...args);
  };
  try {
    const { brain, fake, req } = brainFor(null, {}, { hold: true });
    const controller = new AbortController();
    const pending = brain.ask({ ...req, signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, (err) => {
      assert.ok(err instanceof BrainError);
      assert.equal(err.code, 'brain_unavailable');
      assert.equal(err.message, 'aborted');
      assert.equal(err.retryable, false);
      return true;
    });
    assert.deepEqual(fake.calls[0].child.signals, ['SIGTERM']);
    later.forEach((fn) => fn());
    assert.deepEqual(fake.calls[0].child.signals, ['SIGTERM', 'SIGKILL']);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('prompt written to stdin, not argv', async () => {
  const prompt = 'Reply with exactly: ok\nsecond line';
  const { brain, fake, req } = brainFor('text-ok.jsonl', { prompt });
  await brain.ask(req);
  const call = fake.calls[0];
  assert.equal(call.stdin(), prompt);
  assert.equal(call.args.includes(prompt), false);
  assert.equal(call.args.some((arg) => String(arg).includes('Reply with exactly')), false);
});

test('attachments send one stream-json line and --input-format', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pipeotter-attach-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const png = path.join(dir, 'shot.png');
  writeFileSync(png, Buffer.from([1, 2, 3, 4]));
  const { brain, fake, req } = brainFor('text-ok.jsonl', {
    prompt: 'look',
    attachments: [{ type: 'image', path: png }],
  });
  await brain.ask(req);
  const args = fake.calls[0].args;
  const formatAt = args.indexOf('--input-format');
  assert.equal(args[formatAt + 1], 'stream-json');
  assert.equal(args.at(-2), '--input-format');
  const line = fake.calls[0].stdin().trim();
  const msg = JSON.parse(line);
  assert.equal(msg.type, 'user');
  assert.equal(msg.message.role, 'user');
  assert.deepEqual(msg.message.content[0], { type: 'text', text: 'look' });
  assert.equal(msg.message.content[1].type, 'image');
  assert.equal(msg.message.content[1].source.type, 'base64');
  assert.equal(msg.message.content[1].source.media_type, 'image/png');
  assert.equal(msg.message.content[1].source.data, Buffer.from([1, 2, 3, 4]).toString('base64'));
});

test('timeout kills child and is retryable', async () => {
  const { brain, fake, req } = brainFor(null, { timeoutMs: 30 }, { hold: true });
  await assert.rejects(brain.ask(req), (err) => {
    assert.ok(err instanceof BrainError);
    assert.equal(err.code, 'brain_unavailable');
    assert.equal(err.message, 'timeout');
    assert.equal(err.retryable, true);
    return true;
  });
  assert.equal(fake.calls[0].child.signals[0], 'SIGTERM');
});

test('hands-denied surfaces permission denial', async () => {
  const parsed = await parseStream(fixtureLines('hands-denied.jsonl'), () => {});
  assert.equal(parsed.sawResult, true);
  assert.equal(parsed.denials.length, 1);
  assert.equal(parsed.denials[0].tool_name, 'Write');
  assert.equal(parsed.text, 'denied');
});

test('classifyError maps overload text, 403, and 500', () => {
  assert.deepEqual(
    classifyError({
      exitCode: 1,
      isError: true,
      apiErrorStatus: null,
      text: '',
      stderr: 'overloaded',
      sawResult: true,
    }),
    { retryable: true, code: 'brain_unavailable' },
  );
  assert.deepEqual(
    classifyError({
      exitCode: 1,
      isError: true,
      apiErrorStatus: 403,
      text: 'nope',
      stderr: '',
      sawResult: true,
    }),
    { retryable: false, code: 'brain_auth' },
  );
  assert.deepEqual(
    classifyError({
      exitCode: 1,
      isError: true,
      apiErrorStatus: 503,
      text: 'unavailable',
      stderr: '',
      sawResult: true,
    }),
    { retryable: true, code: 'brain_unavailable' },
  );
  assert.deepEqual(
    classifyError({
      exitCode: 1,
      isError: false,
      apiErrorStatus: null,
      text: '',
      stderr: '',
      sawResult: false,
    }),
    { retryable: true, code: 'brain_unavailable' },
  );
});

test('files hands with readDirs still adds --add-dir', () => {
  const args = buildArgs(baseReq({
    hands: 'files',
    readDirs: ['/skills/a'],
  }), { guardPath: GUARD });
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Write,Edit,Glob');
  assert.equal(args[args.indexOf('--add-dir') + 1], '/skills/a');
  assert.ok(args.includes('--permission-mode'));
});

test('guardPath defaults to hooks/bench-guard.mjs', async () => {
  const guardPath = fileURLToPath(new URL('../hooks/bench-guard.mjs', import.meta.url));
  const fake = fakeSpawn({ lines: fixtureLines('text-ok.jsonl'), exitCode: 0 });
  const brain = createClaudeCodeBrain({
    spawn: fake.spawn,
    env: { PATH: '/usr/bin' },
  });
  await brain.ask(baseReq({ hands: 'files' }));
  const args = fake.calls[0].args;
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, `node ${JSON.stringify(guardPath)}`);
  assert.equal(path.isAbsolute(guardPath), true);
});

test('maker without a session does not resume', () => {
  const args = buildArgs(baseReq({ role: 'maker', session: null }), { guardPath: GUARD });
  assert.equal(args.includes('--resume'), false);
  assert.equal(args.includes('--no-session-persistence'), false);
});

test('the web tools are there, and allowed, only when asked for', () => {
  const value = (args, flag) => args[args.indexOf(flag) + 1];
  const on = buildArgs(baseReq({ web: true }), { guardPath: GUARD });
  assert.equal(value(on, '--tools'), 'WebSearch,WebFetch');
  assert.equal(value(on, '--allowedTools'), 'WebSearch,WebFetch');
  assert.equal(value(buildArgs(baseReq({ web: true, hands: 'files' }), { guardPath: GUARD }), '--tools'), 'Read,Write,Edit,Glob,WebSearch,WebFetch');
  for (const web of [undefined, false, 'yes']) {
    const off = buildArgs(baseReq({ web }), { guardPath: GUARD });
    assert.equal(value(off, '--tools'), '');
    assert.equal(off.includes('--allowedTools'), false);
  }
});
