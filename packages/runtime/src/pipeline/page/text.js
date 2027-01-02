// Values, events and answers as plain words. No DOM in here.

export const WORDS = {
  pending: 'Not started',
  queued: 'In line',
  running: 'Running',
  waiting: 'Waiting for you',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  changed: 'Out of date',
};

/** What to show for a step. A run that could not be saved fails with its step still marked as running. */
export function stepStatus(run, step) {
  if (step.status === 'done' && step.changed) return 'changed';
  if (run.status === 'failed' && (step.status === 'running' || step.status === 'waiting')) return 'stopped';
  return step.status === 'running' && step.inLine ? 'queued' : step.status;
}

/** The place of the running step to tell about: one that works, before one in line. */
export function stepAtWork(steps) {
  const working = steps.findIndex((step) => step.status === 'running' && !step.inLine);
  return working >= 0 ? working : steps.findIndex((step) => step.status === 'running');
}

/**
 * The run that the list of pipelines shows for each pipeline: the newest one
 * that waits for a person, so that its question is not missed, or else the newest.
 */
export function shownRuns(runs) {
  const shown = new Map();
  for (const run of runs) {
    const known = shown.get(run.pipeline);
    const waits = run.status === 'waiting';
    const knownWaits = Boolean(known) && known.status === 'waiting';
    if (!known || (waits === knownWaits ? known.createdAt < run.createdAt : waits)) shown.set(run.pipeline, run);
  }
  return shown;
}

// ---------- a doer and a reviewer ----------
const reviewsOf = (step) => step.reviews || [];
const nextRound = (step) => 'again, round ' + (reviewsOf(step).length + 1);

/** A model without the name of its driver: "claude-code/opus" becomes "opus". */
export function shortModel(model) { return String(model || '').split('/').pop(); }

/** Whether a round or a verdict is about the output the step has now, and not about one before a change. */
function isOfOutput(step, { runId, output }) { return runId === step.runId && output === step.output; }

function roundOfOutput(step) { return reviewsOf(step).find((round) => isOfOutput(step, round)); }

/** What the reviewer said about the output the step has now. */
function verdictOnOutput(step) {
  const found = roundOfOutput(step) || (step.verdict && isOfOutput(step, step.verdict) ? step.verdict : null);
  if (!found) return WORDS.pending;
  return found.passed ? 'Passed' : 'Did not pass';
}

/** Whether the newest review has given no verdict, as it is open, failed or said neither PASS nor FAIL. */
function isReviewOpen(step) {
  return Boolean(step.reviewId) && !reviewsOf(step).some((round) => round.reviewId === step.reviewId);
}

function checkState(step, status) {
  if (status === 'running') return 'Reviewing';
  if (status === 'pending') return step.verdict && !step.verdict.passed ? 'Sent it back' : WORDS.pending;
  if (status === 'failed' && step.error && step.error.code === 'check_failed') return 'Did not pass';
  if (status === 'changed') return WORDS.pending; // It judged other work than there is now.
  return status === 'done' ? verdictOnOutput(step) : WORDS[status];
}

function reviewerState(step, status) {
  const last = reviewsOf(step).at(-1);
  const earlier = last && !last.passed ? 'Sent it back' : WORDS.pending;
  if (status === 'running' || status === 'queued') {
    if (!step.reviewing) return earlier;
    return status === 'queued' ? WORDS.queued : 'Reviewing';
  }
  if (status === 'done' || status === 'changed') return verdictOnOutput(step);
  if (step.error && step.error.code === 'check_failed') return 'Did not pass';
  return isReviewOpen(step) ? WORDS[status] : earlier;
}

function doerState(step, status) {
  const atWork = status === 'running' || status === 'queued';
  const handedIn = atWork ? step.reviewing : isReviewOpen(step) || Boolean(step.error && step.error.code === 'check_failed');
  if (handedIn || status === 'changed') return WORDS.done;
  if (status !== 'running') return WORDS[status];
  return reviewsOf(step).length ? 'Working ' + nextRound(step) : 'Working';
}

/** The model that does the work of a step: a skill can have its own. The reviewer's is always that of the agent. */
export function doerModel(definition, agent) {
  const skill = definition.kind === 'skill' && agent?.skills?.find((item) => item.name === definition.name);
  return (skill || agent || {}).model;
}

/**
 * Who works on a step, with which model, and how far they are. Only for a step
 * with a review, and for a check, which is the work of the reviewer alone.
 * @param agent The one in the project; undefined if it is gone.
 * @param run Undefined before any run.
 * @returns {Array<{ who: 'Doer' | 'Reviewer', model: string, state: string }> | null}
 */
export function roles(definition, step, agent, run) {
  const isCheck = definition.kind === 'check';
  if (!isCheck && !definition.review) return null;
  const status = run ? stepStatus(run, step) : 'pending';
  // A run of a version that kept no verdict: nobody can tell what the check said.
  if (isCheck && ['done', 'changed'].includes(status) && step.verdict === undefined) return null;
  const judge = { who: 'Reviewer', model: shortModel(agent && agent.reviewer), state: (isCheck ? checkState : reviewerState)(step, status) };
  return isCheck ? [judge] : [{ who: 'Doer', model: shortModel(doerModel(definition, agent)), state: doerState(step, status) }, judge];
}

/**
 * The rounds since the step was last started, newest first. `work` is what was
 * judged, or null if that is the output the step shows anyway. `outdated` tells
 * that no round was about that output.
 */
export function rounds(step) {
  const all = reviewsOf(step);
  const list = all.map((round, i) => {
    const isLast = i === all.length - 1 && round.runId === step.attempts.at(-1);
    return {
      number: i + 1,
      at: round.at,
      verdict: round.passed ? 'Passed' : isLast ? 'Did not pass' : 'Sent it back',
      notes: round.notes,
      work: round.output === step.output ? null : round.output,
    };
  });
  return { list: list.reverse(), outdated: step.status === 'done' && all.length > 0 && !roundOfOutput(step) };
}

/** The step at work in words: who does it, and the agent run to follow. */
export function whoWorks(definition, step) {
  const byReviewer = definition.kind === 'check' || Boolean(step.reviewing);
  if (step.inLine) return { title: step.id, text: 'In line. ' + (step.reviewing ? 'The reviewer starts' : 'Starts') + ' when its agent is free.' };
  let title = step.id;
  if (byReviewer) title += ': the reviewer is checking it';
  else if (definition.review) title += reviewsOf(step).length ? ': the doer is working ' + nextRound(step) : ': the doer is working';
  return { title: title, text: 'Working now', live: step.reviewing ? step.reviewId : step.runId };
}

/** What a step is doing, to be read out. */
function newsOf(run, step) {
  const status = stepStatus(run, step);
  if (status === 'running' && step.reviewing) return 'The reviewer is checking it';
  if (status === 'running' && reviewsOf(step).length) return 'The doer is working ' + nextRound(step);
  return WORDS[status];
}

/** What changed about the steps, to be read out: each as its id and the words. */
export function stepNews(before, after) {
  return after.steps.flatMap((step, i) => {
    const was = before.steps[i];
    const now = newsOf(after, step);
    if (!was || now === WORDS.pending || now === newsOf(before, was)) return [];
    return [[step.id, 'Step ' + (i + 1) + ', ' + step.id + ': ' + now]];
  });
}

export function money(usd) {
  if (!(usd > 0)) return '$0.00';
  return usd < 0.01 ? '<$0.01' : '$' + usd.toFixed(2);
}

export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
}

export function clock(iso, withSeconds) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const time = { hour: '2-digit', minute: '2-digit' };
  if (withSeconds) return date.toLocaleTimeString([], { ...time, second: '2-digit', hour12: false });
  if (date.toDateString() === new Date().toDateString()) return date.toLocaleTimeString([], time);
  return date.toLocaleString([], { month: 'short', day: 'numeric', ...time });
}

// ---------- schedules ----------
const DAY_MS = 24 * 60 * 60 * 1000;

/** A day and its time where the browser is. Only the next six days go by their name, as one later has the name of today. */
function dayAndTime(at, now) {
  const dayOf = (date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
  const days = dayOf(at) - dayOf(now);
  const near = { '-1': 'yesterday', 0: 'today', 1: 'tomorrow' }[days];
  const time = at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (near) return near + ' ' + time;
  if (days > 0 && days < 7) return at.toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + time;
  const year = at.getFullYear() === now.getFullYear() ? undefined : 'numeric';
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: year }) + ', ' + time;
}

/**
 * What a pipeline does by itself, in words.
 * @param {{ next: string | null, paused: boolean, skipped: { at: string, reason: string } | null }} schedule
 * @param {Date} now
 */
export function scheduleWords({ next, paused, skipped }, now) {
  let words = 'No run starts by itself until the problem in the changed files is fixed.';
  if (paused) words = 'The schedule is paused. No run starts by itself.';
  else if (next) words = 'Next run: ' + dayAndTime(new Date(next), now);
  return {
    next: words,
    skipped: skipped ? 'Skipped ' + dayAndTime(new Date(skipped.at), now) + ': ' + skipped.reason.replace(/[.\s]*$/, '.') : '',
  };
}

export function startedWords(run) { return run.startedBy === 'schedule' ? 'Started by the schedule' : ''; }

/**
 * Whether the pipeline of a run still does the same as the pipeline now, however they look.
 * A tool that only the pipeline now allows is no difference, as a run never gets more.
 */
export function sameWork(before, now) {
  const work = (pipeline) => JSON.stringify([
    Object.keys(pipeline.input), pipeline.output,
    pipeline.steps.map((step) => [step.id, step.agent, step.kind, step.name, step.input, step.files, step.beside, step.mayAsk, step.review, step.backTo, step.tries]),
  ]);
  return work(before) === work(now) && (before.allow || []).every((tool) => now.allow.includes(tool));
}

/** What to know after saving a step that may now use these tools without asking. */
export function allowedWords(tools) {
  if (!tools.length) return '';
  const one = tools.length === 1;
  return tools.join(' and ') + ' in this step ' + (one ? 'runs' : 'run') + ' without asking, as "allow" in the file names ' + (one ? 'it' : 'them') + '.';
}

export function bytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

export function asText(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function looksProse(text) {
  const first = text.trim()[0];
  return first !== undefined && first !== '{' && first !== '[';
}

/** What happened, in plain words. Pieces of one thought and newer plans become one row. */
export function describeEvents(list) {
  const rows = new Map();
  for (const event of list) {
    const row = describeEvent(event);
    if (!row) continue;
    const known = rows.get(row.key);
    if (known && event.type === 'thinking') known.text += row.text;
    else if (known) Object.assign(known, row);
    else rows.set(row.key, { at: event.at, ...row });
  }
  for (const row of rows.values()) if (row.key.startsWith('think') && !looksProse(row.text)) row.text = '';
  return [...rows.values()];
}

/**
 * The agent runs whose events a step shows: those of all tries and reviews, or
 * only of the newest try if nobody reviews it.
 * @returns {Array<{ runId: string, who: 'Doer' | 'Reviewer' | '' }>}
 */
export function activityRuns(definition, step) {
  const reviews = step.reviewRuns || [];
  if (!definition.review && !reviews.length) return step.runId ? [{ runId: step.runId, who: '' }] : [];
  return [...step.attempts.map((runId) => ({ runId: runId, who: 'Doer' })), ...reviews.map((runId) => ({ runId: runId, who: 'Reviewer' }))];
}

/**
 * What happened in a step, by agent run in the order they started. Each run
 * counts its events from 1, so the keys of the rows have its id.
 * @param {Map<string, object[]>} events By agent run.
 */
export function describeActivity(definition, step, events) {
  return activityRuns(definition, step)
    .filter(({ runId }) => events.has(runId))
    .map(({ runId, who }) => {
      const list = events.get(runId);
      return { runId: runId, who: who, at: list[0].at, rows: describeEvents(list).map((row) => ({ ...row, key: runId + row.key })) };
    })
    .filter(({ rows }) => rows.length > 0)
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

function describeEvent(event) {
  const tool = String(event.tool || 'a tool');
  const row = (label, text, bad) => ({ key: 'seq' + event.seq, label: label, text: text == null ? '' : text, bad: Boolean(bad) });
  switch (event.type) {
    case 'thinking':
      if (event.role && event.role !== 'maker') return null;
      return { ...row('Thinking', String(event.text || '')), key: 'think' + (event.callId == null ? event.seq : event.callId) };
    case 'answer': return row('Wrote the answer');
    case 'plan': {
      const steps = Array.isArray(event.steps) ? event.steps : [];
      const marks = { done: '✓ ', current: '→ ', failed: '! ' };
      const goals = steps.map((item, i) => (marks[item && item.state] || '· ') + String((item && item.goal) || i + 1));
      return { ...row('Made a plan', goals.join('\n')), key: 'plan' };
    }
    case 'step':
      return event.state === 'done'
        ? row('Finished part ' + event.stepId + ' of the plan', event.summary)
        : row('Started part ' + event.stepId + ' of the plan');
    case 'decide': return row((event.final ? 'Decided: ' : 'Suggested: ') + String(event.question || ''), asText(event.proposal));
    case 'tool_call': return row('Using ' + tool, asText(event.args));
    case 'tool_result':
      if (event.denied) return row(tool + ' was not allowed', String(event.denied.reason || ''), true);
      return row(tool + (event.ok ? ' finished' : ' failed'), asText(event.preview), !event.ok);
    case 'check': return row(event.approved ? 'Checked: good' : 'Checked: needs another try', String(event.feedback || ''));
    case 'signoff': return row((event.preapproved ? 'Was allowed ahead of time to use ' : 'Asked you to sign off ') + tool);
    case 'compact': return row('Shortened its notes to go on');
    case 'build': {
      const made = Array.isArray(event.files) ? event.files : [];
      return row('Made ' + made.length + (made.length === 1 ? ' file' : ' files'), made.map(String).join('\n'));
    }
    case 'error': return row('Stopped with an error', String(event.message || ''), true);
    default: return null;
  }
}

/**
 * The pieces of one line: `**bold**` and `` `code` `` are marked, all else stays as it is.
 * @param {string} line
 * @returns {Array<{ text: string, kind: 'plain' | 'bold' | 'code' }>}
 */
function spans(line) {
  return line.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((text) => {
    if (/^\*\*[^*]+\*\*$/.test(text)) return { text: text.slice(2, -2), kind: 'bold' };
    if (/^`[^`]+`$/.test(text)) return { text: text.slice(1, -1), kind: 'code' };
    return { text: text, kind: 'plain' };
  });
}

/**
 * The few marks that Claude likes to use in an answer: headings, lists, bold and code.
 * @param {string} text
 * @returns {Array<{ kind: 'heading' | 'bullets' | 'numbers' | 'paragraph' | 'code', start?: number, lines: Array<ReturnType<typeof spans>> }>}
 */
export function parseProse(text) {
  const blocks = [];
  let open = null;
  let fence = null;
  const add = (kind, line, extra) => {
    if (!open || open.kind !== kind) {
      open = { kind: kind, lines: [], ...extra };
      blocks.push(open);
    }
    open.lines.push(line);
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      fence = fence ? null : { kind: 'code', lines: [] };
      if (fence) blocks.push(fence);
      open = null;
      continue;
    }
    if (fence) { fence.lines.push([{ text: line, kind: 'plain' }]); continue; }
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
    const number = /^\s*(\d+)[.)]\s+(.+)$/.exec(line);
    if (heading) { open = null; add('heading', spans(heading[1])); open = null; }
    else if (bullet) add('bullets', spans(bullet[1]));
    else if (number) add('numbers', spans(number[2]), { start: Number(number[1]) });
    else if (line.trim()) add('paragraph', spans(line));
    else if (open && open.kind === 'paragraph') open = null;
  }
  return blocks;
}
