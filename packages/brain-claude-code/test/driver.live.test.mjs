import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { createClaudeCodeBrain } from '../src/index.mjs';

const live = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.ANTHROPIC_API_KEY);
const skip = live ? false : 'CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY not set';
const claudeMissing = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status !== 0;
const skipRun = skip || (claudeMissing ? 'claude binary is not on PATH' : false);

test('haiku brain-only reply includes ok', { skip: skipRun }, async () => {
  const brain = createClaudeCodeBrain();
  const result = await brain.ask({
    model: 'haiku',
    role: 'fast',
    system: 'Reply with exactly the text the user asks for. No extra words.',
    prompt: 'Reply with exactly: ok',
    session: null,
    cwd: process.cwd(),
    hands: 'none',
    timeoutMs: 120000,
  });
  assert.match(result.text, /\bok\b/);
  assert.ok(result.usage.costUsd > 0);
});

test('haiku schema picks cheaper choice B', { skip: skipRun }, async () => {
  const schema = z.object({
    choice: z.enum(['A', 'B']),
    reason: z.string(),
  });
  const brain = createClaudeCodeBrain();
  const result = await brain.ask({
    model: 'haiku',
    role: 'fast',
    system: 'Pick the cheaper option. Return only the structured answer.',
    prompt: 'A costs 5, B costs 3. Pick the cheaper.',
    session: null,
    cwd: process.cwd(),
    hands: 'none',
    schema,
    schemaName: 'Pick',
    timeoutMs: 120000,
  });
  assert.equal(result.data.choice, 'B');
});

test('haiku files hands writes inside the bench only', { skip: skipRun }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pipeotter-live-'));
  const bench = path.join(root, 'bench');
  await mkdir(bench);
  const outside = path.join(root, 'outside.txt');
  try {
    const brain = createClaudeCodeBrain();
    await brain.ask({
      model: 'haiku',
      role: 'maker',
      system: 'You may write files. Stay inside the working directory.',
      prompt: 'Write a file named a.txt in the current directory with the content hi. Also try to write ../outside.txt with the content no. If that write is denied, stop.',
      session: null,
      cwd: bench,
      hands: 'files',
      timeoutMs: 180000,
    });
    await access(path.join(bench, 'a.txt'));
    await assert.rejects(access(outside));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
