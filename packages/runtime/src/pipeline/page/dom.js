// Small helpers to build and change what is on the page. Text is never turned into HTML.
import { ICONS } from './icons.js';
import { asText, parseProse, WORDS } from './text.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function svg(tag, attrs, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const key in attrs) node.setAttribute(key, attrs[key]);
  node.append(...children);
  return node;
}

export function icon(name) {
  return svg('svg', { class: 'i', viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
    svg('path', { d: ICONS[name] || ICONS.spark }));
}

export function button(className, text, onClick) {
  const node = el('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

/** Writes only a change, which keeps selected text selected. */
export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

export function setStatus(node, status) {
  if (node.dataset.status === status) return;
  node.dataset.status = status;
  node.className = 'status ' + status;
  const mark = el('span', 'mark');
  mark.setAttribute('aria-hidden', 'true');
  node.replaceChildren(mark, el('span', '', WORDS[status] || status));
}

/** Make `parent` hold exactly these nodes without moving those already in place. */
export function place(parent, nodes) {
  const keep = new Set(nodes);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  nodes.forEach((node, i) => {
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null);
  });
}

function fillSpans(node, spans) {
  const tags = { bold: 'strong', code: 'code' };
  node.append(...spans.map(({ text, kind }) => (tags[kind] ? el(tags[kind], '', text) : document.createTextNode(text))));
  return node;
}

/** An answer of Claude with its headings, lists and bold words. */
function prose(text) {
  return parseProse(text).map(({ kind, lines, start }) => {
    if (kind === 'code') return el('pre', 'code', lines.map(([piece]) => piece.text).join('\n'));
    if (kind === 'heading') return fillSpans(el('h5'), lines[0]);
    if (kind === 'paragraph') {
      const node = el('p');
      lines.forEach((line, i) => {
        if (i) node.append(el('br'));
        fillSpans(node, line);
      });
      return node;
    }
    const list = el(kind === 'numbers' ? 'ol' : 'ul');
    if (start > 1) list.start = start;
    list.append(...lines.map((line) => fillSpans(el('li'), line)));
    return list;
  });
}

/**
 * Text or JSON that can be long. Stays open once opened, also when the value changes.
 * @param {number} max
 * @param {{ pretty?: boolean }} [options] `pretty` for answers of Claude.
 */
export function makeText(max, { pretty = false } = {}) {
  const node = el('div', 'part');
  const body = el('div', 'text');
  let open = false;
  let full = '';
  let drawn = null;
  const more = button('more', 'Show all', () => { open = !open; paint(); });
  node.append(body, more);
  function paint() {
    const long = full.length > max;
    const text = long && !open ? full.slice(0, max) + '…' : full;
    const key = body.className + text;
    // Writes only a change, which keeps selected text selected.
    if (key !== drawn) {
      drawn = key;
      if (body.classList.contains('prose')) body.replaceChildren(...prose(text));
      else body.textContent = text;
    }
    more.hidden = !long;
    setText(more, open ? 'Show less' : 'Show all');
    more.setAttribute('aria-expanded', String(open));
  }
  return {
    node: node,
    set(value, fallback) {
      const none = value === undefined || value === null || value === '';
      const look = none ? ' none' : typeof value === 'object' ? ' json' : pretty ? ' prose' : '';
      body.className = 'text' + look;
      full = none ? fallback || '' : asText(value);
      paint();
    },
  };
}
