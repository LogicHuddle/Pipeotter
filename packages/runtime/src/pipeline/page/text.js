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

/** What changed about the steps, to be read out: each as its id and the words. */
export function stepNews(before, after) {
  return after.steps.flatMap((step, i) => {
    const was = before.steps[i];
    const now = stepStatus(after, step);
    if (!was || now === 'pending' || now === stepStatus(before, was)) return [];
    return [[step.id, 'Step ' + (i + 1) + ', ' + step.id + ': ' + WORDS[now]]];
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
