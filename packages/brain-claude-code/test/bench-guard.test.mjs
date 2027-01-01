import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../hooks/bench-guard.mjs', import.meta.url));

/**
 * @param {object} [extra]
 */
function hookEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '',
    ...extra,
  };
}

/**
 * @param {string | object} stdin
 * @param {object} env
 */
function runHook(stdin, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(typeof stdin === 'string' ? stdin : JSON.stringify(stdin));
  });
}

/**
 * @param {import('node:test').TestContext} t
 */
async function tempRoot(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pipeotter-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * @param {{ code: number | null, stdout: string, stderr: string }} result
 */
function assertDeny(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'outside_bench',
    },
  });
}

/**
 * @param {{ code: number | null, stdout: string, stderr: string }} result
 */
function assertAllow(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
}

test('allows write inside bench (no output)', async (t) => {
  const bench = await tempRoot(t);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: 'a.txt', content: 'hi' },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'files' }));
  assertAllow(result);
});

test('denies write outside with outside_bench JSON', async (t) => {
  const bench = await tempRoot(t);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: '../outside.txt', content: 'no' },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'files' }));
  assertDeny(result);
});

test('denies symlink escape', async (t) => {
  const root = await tempRoot(t);
  const bench = path.join(root, 'bench');
  const outside = path.join(root, 'outside');
  await mkdir(bench);
  await mkdir(outside);
  await symlink(outside, path.join(bench, 'link'));
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path.join(bench, 'link', 'secret.txt'), content: 'x' },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'files' }));
  assertDeny(result);
});

test('read mode denies Write', async (t) => {
  const bench = await tempRoot(t);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: path.join(bench, 'a.txt'), content: 'hi' },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'read' }));
  assertDeny(result);
});

test('read mode allows Read inside PIPEOTTER_READ_DIRS', async (t) => {
  const root = await tempRoot(t);
  const bench = path.join(root, 'bench');
  const skill = path.join(root, 'skill');
  await mkdir(bench);
  await mkdir(skill);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: path.join(skill, 'SKILL.md') },
  }, hookEnv({
    PIPEOTTER_BENCH: bench,
    PIPEOTTER_HANDS: 'read',
    PIPEOTTER_READ_DIRS: skill,
  }));
  assertAllow(result);
});

test('malformed stdin → deny', async () => {
  const result = await runHook('not-json{', hookEnv({ PIPEOTTER_BENCH: '/tmp' }));
  assertDeny(result);
});

test('read mode denies Read outside bench and read dirs', async (t) => {
  const root = await tempRoot(t);
  const bench = path.join(root, 'bench');
  const skill = path.join(root, 'skill');
  await mkdir(bench);
  await mkdir(skill);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: path.join(root, 'notes.txt') },
  }, hookEnv({
    PIPEOTTER_BENCH: bench,
    PIPEOTTER_HANDS: 'read',
    PIPEOTTER_READ_DIRS: skill,
  }));
  assertDeny(result);
});

test('files mode denies Write inside a read dir outside the bench', async (t) => {
  const root = await tempRoot(t);
  const bench = path.join(root, 'bench');
  const skill = path.join(root, 'skill');
  await mkdir(bench);
  await mkdir(skill);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: path.join(skill, 'SKILL.md') },
  }, hookEnv({
    PIPEOTTER_BENCH: bench,
    PIPEOTTER_HANDS: 'files',
    PIPEOTTER_READ_DIRS: skill,
  }));
  assertDeny(result);
});

test('allows Glob inside bench', async (t) => {
  const bench = await tempRoot(t);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Glob',
    tool_input: { pattern: '**/*.txt', path: bench },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'files' }));
  assertAllow(result);
});

test('denies glob pattern that climbs out of the bench', async (t) => {
  const bench = await tempRoot(t);
  const result = await runHook({
    cwd: bench,
    hook_event_name: 'PreToolUse',
    tool_name: 'Glob',
    tool_input: { pattern: '../*', path: bench },
  }, hookEnv({ PIPEOTTER_BENCH: bench, PIPEOTTER_HANDS: 'files' }));
  assertDeny(result);
});
