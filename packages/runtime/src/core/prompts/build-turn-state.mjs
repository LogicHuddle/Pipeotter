import { joinSections, planMarker, summaryEntries } from './text.mjs';

/**
 * @param {Array<{ id: string, goal: string, status?: 'done' | 'current' | 'pending' | 'failed' }> | null | undefined} plan
 * @param {{ id?: string } | null | undefined} current
 * @param {Set<string>} doneIds
 * @returns {string | null}
 */
function planSection(plan, current, doneIds) {
  if (plan == null) return null;
  if (plan.length === 0) return '# Plan\n(no plan yet)';
  const lines = plan.map((step) => `${planMarker(step, current, doneIds)} ${step.id}. ${step.goal}`);
  return `# Plan\n${lines.join('\n')}`;
}

/**
 * @param {unknown} stepSummaries
 * @returns {string | null}
 */
function finishedSection(stepSummaries) {
  const lines = summaryEntries(stepSummaries).map((entry) => `- ${entry.id}: ${entry.summary}`);
  if (lines.length === 0) return null;
  return `# Finished steps\n${lines.join('\n')}`;
}

/**
 * @param {{ text?: string, full?: boolean } | string | null | undefined} lastResult
 * @returns {string | null}
 */
function latestSection(lastResult) {
  if (lastResult == null || lastResult === '') return null;
  if (typeof lastResult === 'string') return `# Latest result\n${lastResult}`;
  if (lastResult.text == null || lastResult.text === '') return null;
  const suffix = lastResult.full ? '' : ' (summarised)';
  return `# Latest result${suffix}\n${lastResult.text}`;
}

/**
 * @param {string | null | undefined} feedback
 * @returns {string | null}
 */
function feedbackSection(feedback) {
  if (feedback == null || feedback === '') return null;
  return `# Checker feedback\n${feedback}`;
}

/**
 * User prompt for a maker turn.
 * `plan: null` omits the Plan section (freeform). `plan: []` shows `(no plan yet)`.
 *
 * @param {{
 *   task: string,
 *   plan?: Array<{ id: string, goal: string, status?: 'done' | 'current' | 'pending' | 'failed' }> | null,
 *   stepSummaries?: unknown,
 *   current?: { id: string, goal: string } | null,
 *   lastResult?: { text?: string, full?: boolean } | string | null,
 *   feedback?: string | null,
 *   instruction: string,
 * }} input
 * @returns {string}
 */
export function buildTurnState({
  task,
  plan,
  stepSummaries,
  current,
  lastResult,
  feedback,
  instruction,
}) {
  const doneIds = new Set(summaryEntries(stepSummaries).map((entry) => entry.id));
  return joinSections([
    `# Task\n${task}`,
    planSection(plan, current, doneIds),
    finishedSection(stepSummaries),
    latestSection(lastResult),
    feedbackSection(feedback),
    `# Now\n${instruction}`,
  ]);
}
