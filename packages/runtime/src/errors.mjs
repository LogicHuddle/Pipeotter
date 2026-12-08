/** @typedef {import('zod').ZodError} ZodError */

export class AgentInvalid extends Error {
  /** @param {string[]} problems */
  constructor(problems) {
    super(problems.join('\n'));
    this.name = 'AgentInvalid';
    /** @type {'agent_invalid'} */
    this.code = 'agent_invalid';
    /** @type {string[]} */
    this.problems = problems;
  }
}

export class QueueFullError extends Error {
  constructor(message = 'queue is full') {
    super(message);
    this.name = 'QueueFullError';
    /** @type {'queue_full'} */
    this.code = 'queue_full';
  }
}

export class JournalDivergence extends Error {
  /**
   * @param {*} expected
   * @param {*} actual
   */
  constructor(expected, actual) {
    super('journal divergence');
    this.name = 'JournalDivergence';
    /** @type {'journal_divergence'} */
    this.code = 'journal_divergence';
    this.expected = expected;
    this.actual = actual;
  }
}

export class BrainError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ retryable?: boolean }} [opts]
   */
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.name = 'BrainError';
    this.code = code;
    this.retryable = retryable;
  }
}

export class ToolFailed extends Error {
  /** @param {*} result */
  constructor(result) {
    super(typeof result?.message === 'string' ? result.message : 'tool failed');
    this.name = 'ToolFailed';
    /** @type {'tool_failed'} */
    this.code = 'tool_failed';
    this.result = result;
  }
}

export class ProtocolError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
    /** @type {'protocol'} */
    this.code = 'protocol';
  }
}