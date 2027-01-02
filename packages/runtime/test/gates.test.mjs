import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { createBench } from '../src/bench/local.mjs';
import { createGates } from '../src/core/gates.mjs';
import { defineTool } from '../src/define.mjs';

/**
 * @param {object} [options]
 * @param {string} [options.name]
 * @param {boolean} [options.reversible]
 * @param {import('zod').ZodType} [options.schema]
 * @param {(ctx: { args: unknown, sh: Function, bench: string, signal: AbortSignal | undefined }) => unknown} [options.run]
 */
function makeTool({
  name = 'do-thing',
  reversible = true,
  schema = z.object({ x: z.number() }),
  run,
} = {}) {
  let calls = 0;
  const tool = defineTool({
    name,
    description: 'test tool',
    inputSchema: schema,
    reversible,
    async run(ctx) {
      calls += 1;
      if (run) return run(ctx);
      return { ran: true };
    },
  });
  return {
    ...tool,
    get calls() {
      return calls;
    },
  };
}

/**
 * @param {(ctx: { bench: ReturnType<typeof createBench>, benchDir: string, root: string }) => Promise<void>} fn
 */
async function withBench(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-gates-'));
  const bench = createBench({ root });
  const benchDir = await bench.forJob('run-1');
  try {
    await fn({ bench, benchDir, root });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('irreversible without signoff handler is denied', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const irreversibleTool = makeTool({ reversible: false });
    const r = await createGates({ bench }).execute(irreversibleTool, {
      args: { x: 1 },
      benchDir,
    });
    assert.deepEqual([r.ok, r.reason], [false, 'signoff_denied']);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.message, 'no sign-off handler configured');
    assert.equal(irreversibleTool.calls, 0);
  });
});

test("only exact 'signed' permits", async () => {
  await withBench(async ({ bench, benchDir }) => {
    for (const decision of ['yes', 'Signed', true]) {
      const tool = makeTool({ reversible: false });
      const r = await createGates({
        bench,
        signoff: async () => decision,
      }).execute(tool, { args: { x: 1 }, benchDir });
      assert.equal(r.ok, false);
      assert.equal(r.error, 'gate_denied');
      assert.equal(r.reason, 'signoff_denied');
      assert.equal(tool.calls, 0);
    }

    const tool = makeTool({ reversible: false });
    const r = await createGates({
      bench,
      signoff: async () => 'signed',
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, { ran: true });
    assert.equal(tool.calls, 1);
  });
});

test('signoff receives tool name and parsed args', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const schema = z.object({
      x: z.number(),
      y: z.string().default('hi'),
    });
    /** @type {unknown} */
    let got;
    const tool = makeTool({ name: 'write-note', reversible: false, schema });
    const r = await createGates({
      bench,
      signoff: async (info) => {
        got = info;
        return 'signed';
      },
    }).execute(tool, {
      args: { x: 1, extra: true },
      benchDir,
      context: { who: 'maker' },
    });
    assert.equal(r.ok, true);
    assert.deepEqual(got, {
      tool: 'write-note',
      args: { x: 1, y: 'hi' },
      context: { who: 'maker' },
    });

    /** @type {unknown} */
    let defaultContext;
    const again = makeTool({ reversible: false });
    await createGates({
      bench,
      signoff: async (info) => {
        defaultContext = info.context;
        return 'signed';
      },
    }).execute(again, { args: { x: 1 }, benchDir });
    assert.deepEqual(defaultContext, {});
  });
});

test('lockdown beats per-tool allow', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ name: 'wipe', reversible: false });
    let signoffCalls = 0;
    const r = await createGates({
      bench,
      lockdown: true,
      policies: { wipe: 'allow' },
      signoff: async () => {
        signoffCalls += 1;
        return 'signed';
      },
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.reason, 'lockdown');
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
    assert.equal(tool.calls, 0);
    assert.equal(signoffCalls, 0);
  });
});

test('reversible tools run under lockdown', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ reversible: true });
    const r = await createGates({
      bench,
      lockdown: true,
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.value, { ran: true });
    assert.equal(tool.calls, 1);
  });
});

test('per-tool allow skips signoff', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ name: 'wipe', reversible: false });
    let signoffCalls = 0;
    const r = await createGates({
      bench,
      policies: { wipe: 'allow' },
      signoff: async () => {
        signoffCalls += 1;
        return 'signed';
      },
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, true);
    assert.equal(tool.calls, 1);
    assert.equal(signoffCalls, 0);
  });
});

test('policy signoff requires sign-off', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ name: 'echo', reversible: true });
    const denied = await createGates({
      bench,
      policies: { echo: 'signoff' },
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(denied.ok, false);
    assert.equal(denied.error, 'gate_denied');
    assert.equal(denied.reason, 'signoff_denied');
    assert.equal(denied.message, 'no sign-off handler configured');
    assert.equal(tool.calls, 0);

    const again = makeTool({ name: 'echo', reversible: true });
    const allowed = await createGates({
      bench,
      policies: { echo: 'signoff' },
      signoff: async () => 'signed',
    }).execute(again, { args: { x: 1 }, benchDir });
    assert.equal(allowed.ok, true);
    assert.equal(again.calls, 1);
  });
});

test('policy deny', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ reversible: true });
    let signoffCalls = 0;
    const r = await createGates({
      bench,
      policies: { 'do-thing': 'deny' },
      signoff: async () => {
        signoffCalls += 1;
        return 'signed';
      },
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.reason, 'policy_denied');
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
    assert.equal(tool.calls, 0);
    assert.equal(signoffCalls, 0);
  });
});

test('defaultPolicy deny', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ reversible: true });
    const r = await createGates({
      bench,
      defaultPolicy: 'deny',
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.reason, 'policy_denied');
    assert.equal(tool.calls, 0);
  });
});

test('explicit allow overrides defaultPolicy deny', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ name: 'echo', reversible: true });
    const r = await createGates({
      bench,
      defaultPolicy: 'deny',
      policies: { echo: 'allow' },
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, true);
    assert.equal(tool.calls, 1);
  });
});

test('defaultPolicy deny rejects tool named constructor', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ name: 'constructor', reversible: true });
    const r = await createGates({
      bench,
      defaultPolicy: 'deny',
    }).execute(tool, { args: { x: 1 }, benchDir });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.reason, 'policy_denied');
    assert.equal(tool.calls, 0);

    const irreversible = makeTool({ name: 'constructor', reversible: false });
    let signoffCalls = 0;
    const afterSign = await createGates({
      bench,
      defaultPolicy: 'deny',
      signoff: async () => {
        signoffCalls += 1;
        return 'signed';
      },
    }).execute(irreversible, { args: { x: 1 }, benchDir });
    assert.equal(afterSign.ok, false);
    assert.equal(afterSign.error, 'gate_denied');
    assert.equal(afterSign.reason, 'policy_denied');
    assert.equal(irreversible.calls, 0);
    assert.equal(signoffCalls, 1);
  });
});

test('invalid args → invalid_input, run not called', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const schema = z.object({
      a: z.string(),
      b: z.number(),
      c: z.boolean(),
      d: z.string(),
    });
    const tool = makeTool({ schema });
    const r = await createGates({ bench }).execute(tool, {
      args: {},
      benchDir,
    });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'gate_denied');
    assert.equal(r.reason, 'invalid_input');
    assert.equal(
      r.message,
      [
        'a: Invalid input: expected string, received undefined',
        'b: Invalid input: expected number, received undefined',
        'c: Invalid input: expected boolean, received undefined',
      ].join('; '),
    );
    assert.equal(tool.calls, 0);

    const nested = z.object({
      p: z.string().min(100),
    });
    const escaping = makeTool({ schema: nested });
    const early = await createGates({ bench }).execute(escaping, {
      args: { p: '../x' },
      benchDir,
    });
    assert.equal(early.reason, 'invalid_input');
    assert.match(early.message, /^p: /);
    assert.equal(escaping.calls, 0);
  });
});

test('outside_bench for ../ and absolute paths in nested args', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const schema = z.object({
      label: z.string(),
      files: z.array(z.object({ path: z.string() })),
    });

    const dotdot = makeTool({ schema });
    const escaped = await createGates({ bench }).execute(dotdot, {
      args: {
        label: 'note',
        files: [{ path: 'notes/a.txt' }, { path: '../secret' }],
      },
      benchDir,
    });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.error, 'gate_denied');
    assert.equal(escaped.reason, 'outside_bench');
    assert.match(escaped.message, /\.\.\/secret/);
    assert.equal(dotdot.calls, 0);

    const absolute = makeTool({ schema });
    const abs = await createGates({ bench }).execute(absolute, {
      args: { label: 'note', files: [{ path: '/etc/passwd' }] },
      benchDir,
    });
    assert.equal(abs.reason, 'outside_bench');
    assert.match(abs.message, /\/etc\/passwd/);
    assert.equal(absolute.calls, 0);

    const homeish = makeTool({ schema });
    const tilde = await createGates({ bench }).execute(homeish, {
      args: { label: 'note', files: [{ path: '~/outside' }] },
      benchDir,
    });
    assert.equal(tilde.reason, 'outside_bench');
    assert.match(tilde.message, /~\/outside/);
    assert.equal(homeish.calls, 0);

    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-gates-out-'));
    try {
      const link = path.join(benchDir, 'link');
      await fs.symlink(outside, link);
      const viaLink = makeTool({ schema });
      const linked = await createGates({ bench }).execute(viaLink, {
        args: { label: 'note', files: [{ path: path.join(link, 'x') }] },
        benchDir,
      });
      assert.equal(linked.reason, 'outside_bench');
      assert.equal(viaLink.calls, 0);

      const relativeLink = makeTool({ schema });
      const relativeLinked = await createGates({ bench }).execute(relativeLink, {
        args: { label: 'note', files: [{ path: 'link/x' }] },
        benchDir,
      });
      assert.equal(relativeLinked.ok, false);
      assert.equal(relativeLinked.error, 'gate_denied');
      assert.equal(relativeLinked.reason, 'outside_bench');
      assert.equal(relativeLink.calls, 0);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }

    const inside = path.join(benchDir, 'inside.txt');
    await fs.writeFile(inside, 'ok');
    const kept = makeTool({ schema });
    const allowed = await createGates({ bench }).execute(kept, {
      args: { label: 'note', files: [{ path: inside }] },
      benchDir,
    });
    assert.equal(allowed.ok, true);
    assert.equal(kept.calls, 1);

    await fs.mkdir(path.join(benchDir, 'sub'));
    const stayed = makeTool({ schema });
    const insideDotdot = await createGates({ bench }).execute(stayed, {
      args: { label: 'note', files: [{ path: 'sub/../inside.txt' }] },
      benchDir,
    });
    assert.equal(insideDotdot.ok, true);
    assert.equal(stayed.calls, 1);

    const relative = makeTool({ schema });
    const plain = await createGates({ bench }).execute(relative, {
      args: { label: 'note', files: [{ path: 'notes/a.txt' }] },
      benchDir,
    });
    assert.equal(plain.ok, true);
    assert.equal(relative.calls, 1);
  });
});

test('rehearsal never calls run', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({ reversible: true });
    const r = await createGates({ bench, rehearsal: true }).execute(tool, {
      args: { x: 1 },
      benchDir,
    });
    assert.deepEqual(r, {
      ok: false,
      error: 'gate_denied',
      reason: 'rehearsal',
      message: 'would run do-thing with {"x":1}',
    });
    assert.equal(tool.calls, 0);

    const irreversible = makeTool({ name: 'wipe', reversible: false });
    let signoffCalls = 0;
    const blocked = await createGates({
      bench,
      rehearsal: true,
      signoff: async () => {
        signoffCalls += 1;
        return 'no';
      },
    }).execute(irreversible, { args: { x: 1 }, benchDir });
    assert.equal(blocked.reason, 'signoff_denied');
    assert.equal(irreversible.calls, 0);
    assert.equal(signoffCalls, 1);

    const afterSign = makeTool({ name: 'wipe', reversible: false });
    const dry = await createGates({
      bench,
      rehearsal: true,
      signoff: async () => 'signed',
    }).execute(afterSign, { args: { x: 1 }, benchDir });
    assert.equal(dry.reason, 'rehearsal');
    assert.equal(dry.message, 'would run wipe with {"x":1}');
    assert.equal(afterSign.calls, 0);
  });
});

test('tool throwing → tool_error value (no throw)', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const tool = makeTool({
      reversible: true,
      run() {
        throw new Error('disk full');
      },
    });
    const r = await createGates({ bench }).execute(tool, {
      args: { x: 1 },
      benchDir,
    });
    assert.deepEqual(r, {
      ok: false,
      error: 'tool_error',
      message: 'disk full',
    });
  });
});

test('run receives sh bound to bench', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const ac = new AbortController();
    /** @type {{ args: unknown, bench: string, signal: AbortSignal | undefined } | undefined} */
    let seen;
    const tool = makeTool({
      reversible: true,
      async run(ctx) {
        seen = ctx;
        const { code, stdout } = await ctx.sh(process.execPath, [
          '-e',
          'process.stdout.write(process.cwd())',
        ]);
        assert.equal(code, 0);
        return stdout;
      },
    });
    const r = await createGates({ bench }).execute(tool, {
      args: { x: 1 },
      benchDir,
      signal: ac.signal,
    });
    assert.equal(r.ok, true);
    // Compare real paths: on macOS the temp dir /var is a symlink to /private/var.
    assert.equal(r.value, await fs.realpath(benchDir));
    assert.ok(seen);
    assert.equal(seen.bench, benchDir);
    assert.equal(seen.signal, ac.signal);
    assert.deepEqual(seen.args, { x: 1 });
    assert.equal(tool.calls, 1);
  });
});

test('no tool starts once the signal has aborted during the path check', async () => {
  await withBench(async ({ bench, benchDir }) => {
    const schema = z.object({ file: z.string() });
    const cases = [
      { options: {}, tool: makeTool({ schema }) },
      { options: { policies: { 'do-thing': 'allow' } }, tool: makeTool({ schema, reversible: false }) },
      { options: { signoff: () => 'signed' }, tool: makeTool({ schema, reversible: false }) },
    ];
    for (const { options, tool } of cases) {
      const stopping = new AbortController();
      const gates = createGates({
        ...options,
        bench: {
          contains(...args) {
            stopping.abort();
            return bench.contains(...args);
          },
        },
      });

      // Thrown, not returned: a result would be journaled as the tool's answer.
      await assert.rejects(
        gates.execute(tool, { args: { file: 'out/a.txt' }, benchDir, signal: stopping.signal }),
        { name: 'AbortError' },
      );
      assert.equal(tool.calls, 0);
    }
  });
});
