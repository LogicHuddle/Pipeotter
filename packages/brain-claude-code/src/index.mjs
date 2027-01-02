/**
 * Claude Code brain driver (`claude -p`).
 *
 * CLI facts follow Appendix A, verified 2026-12-08 against Claude Code 2.1.339.
 * This environment has no `claude` binary, so the flags were not re-checked here.
 * No differences from Appendix A are recorded.
 */
import childProcess from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { BrainError, createLogger } from '@pipeotter/runtime/internal';

const log = createLogger();

const DEFAULT_GUARD = fileURLToPath(new URL('../hooks/bench-guard.mjs', import.meta.url));
const KILL_GRACE_MS = 5000;
const DEFAULT_TIMEOUT_MS = 300000;

// USER and LOGNAME let the CLI find a macOS keychain login, so a local
// 'claude' login works without exporting a token.
const PASSTHROUGH = ['PATH', 'HOME', 'LANG', 'USER', 'LOGNAME', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];

const RETRYABLE_TEXT = /overloaded|rate.?limit|timed? ?out|ECONNRESET|ETIMEDOUT/i;
const AUTH_TEXT = /login|invalid api key|authentication|unauthori[sz]ed|oauth/i;
// The CLI refused its own arguments (bad flag or schema): retrying cannot help.
const CLI_USAGE_TEXT = /is not a valid JSON Schema|unknown option|error: option|invalid value for/i;

/**
 * JSON Schema for `--json-schema`. The CLI validates it with a draft-07
 * validator and rejects the 2020-12 `$schema` URI that zod emits, so the
 * `$schema` key is dropped.
 * @param {import('zod').ZodType} schema
 */
export function toCliJsonSchema(schema) {
  const { $schema, ...rest } = /** @type {Record<string, unknown>} */ (z.toJSONSchema(schema));
  return rest;
}

const MEDIA = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * @param {string} guardPath
 */
function settingsJson(guardPath) {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: 'Read|Write|Edit|Glob',
          hooks: [
            {
              type: 'command',
              command: `node ${JSON.stringify(guardPath)}`,
            },
          ],
        },
      ],
    },
  });
}

/**
 * @param {object} req
 * @returns {string[]}
 */
function readDirList(req) {
  if (!Array.isArray(req?.readDirs)) return [];
  return req.readDirs.filter((dir) => typeof dir === 'string' && dir.length > 0);
}

/**
 * @param {object} req
 * @param {{ guardPath?: string }} [opts]
 * @returns {string[]}
 */
export function buildArgs(req, { guardPath = DEFAULT_GUARD } = {}) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', req?.model ?? '',
    '--system-prompt', req?.system ?? '',
  ];

  const readDirs = readDirList(req);
  const web = req?.web === true ? ['WebSearch', 'WebFetch'] : [];
  const tools = (/** @type {string[]} */ ...names) => [...names, ...web].join(',');
  if (req?.hands === 'files') {
    args.push('--tools', tools('Read', 'Write', 'Edit', 'Glob'), '--permission-mode', 'acceptEdits');
    if (readDirs.length > 0) args.push('--add-dir', ...readDirs);
    args.push('--settings', settingsJson(guardPath));
  } else if (readDirs.length > 0) {
    args.push('--tools', tools('Read', 'Glob'), '--add-dir', ...readDirs, '--settings', settingsJson(guardPath));
  } else {
    args.push('--tools', tools());
  }
  // Nobody is there to answer a permission question.
  if (web.length > 0) args.push('--allowedTools', web.join(','));

  args.push('--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands');

  if (req?.role === 'checker' || req?.role === 'fast') {
    args.push('--no-session-persistence');
  } else if (req?.role === 'maker' && req?.session) {
    args.push('--resume', String(req.session));
  }

  if (req?.schema) {
    args.push('--json-schema', JSON.stringify(toCliJsonSchema(req.schema)));
  }

  if (Array.isArray(req?.attachments) && req.attachments.length > 0) {
    args.push('--input-format', 'stream-json');
  }

  return args;
}

/**
 * Child env: a short allow-list plus bench hook variables when the hook runs.
 *
 * @param {object} req
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {Record<string, string>}
 */
export function buildEnv(req, env = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of PASSTHROUGH) {
    const value = env?.[key];
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }

  const readDirs = readDirList(req);
  const files = req?.hands === 'files';
  const readMode = !files && readDirs.length > 0;
  if ((files || readDirs.length > 0) && typeof req?.cwd === 'string' && req.cwd.length > 0) {
    out.PIPEOTTER_BENCH = req.cwd;
  }
  if (readDirs.length > 0) out.PIPEOTTER_READ_DIRS = readDirs.join(path.delimiter);
  if (files) out.PIPEOTTER_HANDS = 'files';
  else if (readMode) out.PIPEOTTER_HANDS = 'read';
  return out;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * @param {AsyncIterable<string>} lines
 * @param {(evt: { kind: 'thinking', text: string } | { kind: 'usage', usage: object }) => void} [onEvent]
 */
export async function parseStream(lines, onEvent) {
  const acc = {
    text: '',
    data: undefined,
    session: /** @type {string | null} */ (null),
    usage: { inputTokens: 0, outputTokens: 0, costUsd: /** @type {number | null} */ (null) },
    isError: false,
    apiErrorStatus: /** @type {number | null} */ (null),
    denials: /** @type {unknown[]} */ ([]),
    sawResult: false,
  };

  for await (const line of lines) {
    const trimmed = String(line).trim();
    if (!trimmed) continue;
    /** @type {Record<string, any>} */
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      log.debug('claude stream non-json', { line: trimmed.slice(0, 200) });
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;

    if (msg.type === 'rate_limit_event') {
      log.debug('claude rate_limit_event');
      continue;
    }

    if (
      msg.type === 'stream_event'
      && msg.event?.type === 'content_block_delta'
      && msg.event?.delta?.type === 'text_delta'
    ) {
      const text = typeof msg.event.delta.text === 'string' ? msg.event.delta.text : '';
      onEvent?.({ kind: 'thinking', text });
      continue;
    }

    if (msg.type !== 'result') continue;

    acc.sawResult = true;
    acc.text = typeof msg.result === 'string' ? msg.result : '';
    acc.data = msg.structured_output === undefined ? undefined : msg.structured_output;
    acc.session = typeof msg.session_id === 'string' ? msg.session_id : null;
    acc.isError = msg.is_error === true;
    acc.apiErrorStatus = typeof msg.api_error_status === 'number' ? msg.api_error_status : null;
    acc.denials = Array.isArray(msg.permission_denials) ? msg.permission_denials : [];
    const usage = msg.usage ?? {};
    acc.usage = {
      inputTokens: num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens),
      outputTokens: num(usage.output_tokens),
      costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null,
    };
    onEvent?.({ kind: 'usage', usage: acc.usage });
  }

  return acc;
}

/**
 * @param {{ exitCode?: number | null, isError?: boolean, apiErrorStatus?: number | null, text?: string, stderr?: string, sawResult?: boolean }} info
 * @returns {{ retryable: boolean, code: 'brain_unavailable' | 'brain_auth' }}
 */
export function classifyError({
  exitCode = null,
  isError = false,
  apiErrorStatus = null,
  text = '',
  stderr = '',
  sawResult = false,
} = {}) {
  const status = typeof apiErrorStatus === 'number' ? apiErrorStatus : null;
  const blob = `${text ?? ''}\n${stderr ?? ''}`;
  const retryableStatus = status === 429
    || status === 529
    || (status != null && status >= 500 && status <= 599);

  if (CLI_USAGE_TEXT.test(blob)) {
    return { retryable: false, code: 'brain_unavailable' };
  }
  if (retryableStatus || RETRYABLE_TEXT.test(blob)) {
    return { retryable: true, code: 'brain_unavailable' };
  }
  if (status === 401 || status === 403 || AUTH_TEXT.test(blob)) {
    return { retryable: false, code: 'brain_auth' };
  }
  // No result line and a non-zero exit means the process died before a result.
  // `isError` is true only on a result line; a missing line is `sawResult`.
  if (sawResult !== true && isError !== true && exitCode != null && exitCode !== 0) {
    return { retryable: true, code: 'brain_unavailable' };
  }
  return { retryable: false, code: 'brain_unavailable' };
}

/**
 * @param {string} filePath
 */
function mediaType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA[ext] ?? 'application/octet-stream';
}

/**
 * @param {object} req
 */
async function stdinPayload(req) {
  const attachments = Array.isArray(req?.attachments) ? req.attachments : [];
  if (attachments.length === 0) return String(req?.prompt ?? '');

  const content = [{ type: 'text', text: String(req?.prompt ?? '') }];
  for (const item of attachments) {
    if (!item || item.type !== 'image' || typeof item.path !== 'string') {
      throw new BrainError('brain_unavailable', 'unsupported attachment', { retryable: false });
    }
    let data;
    try {
      data = (await readFile(item.path)).toString('base64');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new BrainError('brain_unavailable', message, { retryable: false });
    }
    content.push({
      type: 'image',
      source: {
        type: 'base64',
        media_type: mediaType(item.path),
        data,
      },
    });
  }
  return `${JSON.stringify({
    type: 'user',
    message: { role: 'user', content },
  })}\n`;
}

/**
 * @param {{ stdin: NodeJS.WritableStream }} child
 * @param {string} payload
 */
function writeStdin(child, payload) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    child.stdin.once('error', onError);
    child.stdin.write(payload);
    child.stdin.end(() => {
      child.stdin.removeListener('error', onError);
      resolve(undefined);
    });
  });
}

/**
 * @param {import('node:stream').Stream | undefined} stream
 */
function destroyQuiet(stream) {
  if (stream && typeof stream.destroy === 'function') {
    try { stream.destroy(); } catch { /* already closed */ }
  }
}

/**
 * @param {object} req
 * @param {{ text: string, data: unknown, session: string | null, usage: { inputTokens: number, outputTokens: number, costUsd: number | null }, isError: boolean, apiErrorStatus: number | null, sawResult: boolean }} parsed
 * @param {string} stderr
 * @param {number} exitCode
 */
function toAskResult(req, parsed, stderr, exitCode) {
  const failed = exitCode !== 0 || parsed.isError === true || parsed.sawResult !== true;
  if (failed) {
    const classified = classifyError({
      exitCode,
      isError: parsed.isError,
      apiErrorStatus: parsed.apiErrorStatus,
      text: parsed.text,
      stderr,
      sawResult: parsed.sawResult,
    });
    const message = parsed.text || stderr || 'claude exited without a result';
    throw new BrainError(classified.code, message, { retryable: classified.retryable });
  }

  /** @type {{ text: string, session: string | null, usage: { inputTokens: number, outputTokens: number, costUsd: number | null }, data?: unknown }} */
  const result = {
    text: parsed.text,
    session: req?.role === 'checker' || req?.role === 'fast' ? null : parsed.session,
    usage: parsed.usage,
  };
  if (req?.schema && parsed.data !== undefined) result.data = parsed.data;
  return result;
}

/**
 * @param {object} req
 * @param {{ bin: string, spawn: typeof childProcess.spawn, env: NodeJS.ProcessEnv, guardPath: string }} deps
 */
async function askWith(req, { bin, spawn, env, guardPath }) {
  const args = buildArgs(req, { guardPath });
  const child = spawn(bin, args, {
    cwd: req?.cwd,
    env: buildEnv(req, env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', (chunk) => { stderr += chunk; });
  for (const stream of [child.stdout, child.stderr, child.stdin]) {
    stream?.on?.('error', () => {});
  }

  let exited = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let killTimer = null;
  let stopped = false;
  const stopChild = () => {
    if (stopped || exited) return;
    stopped = true;
    try { child.kill('SIGTERM'); } catch { /* already exited */ }
    killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }, KILL_GRACE_MS);
    if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();
  };

  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      exited = true;
      if (killTimer) clearTimeout(killTimer);
      resolve(typeof code === 'number' ? code : 0);
    });
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const parsedPromise = parseStream(rl, req?.onEvent);

  const timeoutMs = typeof req?.timeoutMs === 'number' ? req.timeoutMs : DEFAULT_TIMEOUT_MS;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timeoutId;
  /** @type {(() => void) | null} */
  let onAbort = null;

  const abortPromise = new Promise((_, reject) => {
    onAbort = () => {
      stopChild();
      reject(new BrainError('brain_unavailable', 'aborted'));
    };
    if (req?.signal?.aborted) onAbort();
    else if (req?.signal) req.signal.addEventListener('abort', onAbort, { once: true });
  });

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      stopChild();
      reject(new BrainError('brain_unavailable', 'timeout', { retryable: true }));
    }, timeoutMs);
  });

  const workPromise = (async () => {
    const payload = await stdinPayload(req);
    await writeStdin(child, payload);
    const [parsed, exitCode] = await Promise.all([parsedPromise, exitPromise]);
    return { parsed, exitCode };
  })();

  workPromise.catch(() => {});
  abortPromise.catch(() => {});
  timeoutPromise.catch(() => {});

  try {
    const { parsed, exitCode } = /** @type {{ parsed: Awaited<typeof parsedPromise>, exitCode: number }} */ (
      await Promise.race([workPromise, abortPromise, timeoutPromise])
    );
    return toAskResult(req, parsed, stderr, exitCode);
  } catch (err) {
    stopChild();
    if (err instanceof BrainError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    throw new BrainError('brain_unavailable', message, { retryable: code !== 'ENOENT' });
  } finally {
    clearTimeout(timeoutId);
    if (onAbort && req?.signal) req.signal.removeEventListener('abort', onAbort);
    try { rl.close(); } catch { /* already closed */ }
    destroyQuiet(child.stdout);
    destroyQuiet(child.stderr);
    destroyQuiet(child.stdin);
  }
}

/**
 * @param {{ bin?: string, spawn?: typeof childProcess.spawn, env?: NodeJS.ProcessEnv, guardPath?: string }} [options]
 */
export function createClaudeCodeBrain({
  bin = 'claude',
  spawn = childProcess.spawn,
  env = process.env,
  guardPath = DEFAULT_GUARD,
} = {}) {
  return {
    name: 'claude-code',
    /**
     * @param {object} req
     */
    ask(req) {
      return askWith(req, { bin, spawn, env, guardPath });
    },
  };
}
