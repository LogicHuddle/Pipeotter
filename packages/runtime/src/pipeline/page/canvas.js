// Draws the cards of a pipeline and the lines between them.
import { button, el, icon, setText, svg } from './dom.js';
import { makeLanes, usedBy } from './layout.js';
import { WORDS } from './text.js';
import { keepPoint, wheelAction } from './zoom.js';

const PER_LANE = 4;
const MIN_FIT = 0.63;
const MIN_ZOOM = 0.35;
const MAX_ZOOM = 1.5;
const HOT = '#ec9a3c';
const COLD = '#4b4842';

/** How the state of a doer or reviewer stands out; the others are quiet. */
const ROLE_LOOKS = { Reviewing: 'now', 'Waiting for you': 'now', Passed: 'good', 'Sent it back': 'bad', 'Did not pass': 'bad', Failed: 'bad' };

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const add = (a, b) => ({ x: a.x + b.x, y: a.y + b.y });
const pointer = (ev) => ({ x: ev.clientX, y: ev.clientY });

/**
 * @param {{ view: HTMLElement, sizer: HTMLElement, world: HTMLElement, onPick: (id: string) => void, onLayout: () => void }} options
 *   `view` scrolls, `sizer` has the size after zooming, and `world` holds the cards.
 *   `onLayout` has to draw again: the window became narrow or wide.
 */
export function createCanvas({ view, sizer, world, onPick, onLayout }) {
  const narrow = matchMedia('(max-width: 700px)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');
  const lines = svg('svg', { class: 'lines', 'aria-hidden': 'true' });
  let builtKey = '';
  let linesKey = '';
  /** The cards by id, in the order they run. */
  let cards = new Map();
  /** Their ids in columns; those of one column run together. */
  let order = [];
  let steps = [];
  let picked = '';
  /** The zoom a person chose; 0 fits the width. */
  let chosen = 0;
  let zoom = 1;
  /** Where the view was last told to scroll to. Browsers round it, and many small steps would add up. */
  let exact = { x: 0, y: 0 };
  /** While the mouse drags the background: its last place, and what it holds, from the start of what scrolls. */
  let held = null;

  function makeCard(id, info) {
    const node = button('node', null, () => onPick(id));
    const box = el('span', 'node-icon');
    box.append(icon(info.icon));
    const words = el('span', 'node-words');
    const text = el('span', 'node-text');
    const figures = el('span', 'node-figures');
    words.append(el('span', 'node-title', info.title), text, figures);
    const badge = el('span', 'badge');
    badge.setAttribute('aria-hidden', 'true');
    const state = el('span', 'sr');
    const roles = el('span', 'roles');
    node.append(box, words, roles, badge, state);
    node.dataset.id = id;
    const wrap = el('div', 'spot');
    wrap.append(node);
    if (info.tool) {
      const tool = el('div', 'tool');
      const round = el('span', 'tool-icon');
      round.append(icon(info.tool.icon));
      tool.append(round, el('span', '', info.tool.name));
      wrap.append(tool);
    }
    return { wrap: wrap, node: node, text: text, figures: figures, badge: badge, state: state, roles: roles, rolesKey: '', status: '', lane: 0, tool: wrap.querySelector('.tool-icon') };
  }

  /** One line for the doer or the reviewer: who, with which model, and how far. */
  function makeRole({ who, model, state }) {
    const look = state.startsWith('Working') ? 'now' : ROLE_LOOKS[state] || '';
    const line = el('span', 'role');
    const name = el('span', 'role-who', who + ' ');
    if (model) name.append(el('span', 'role-model', model));
    line.append(name, ' ', el('span', 'role-state ' + look, state));
    return line;
  }

  function build(infos) {
    cards = new Map();
    order = [];
    const lanes = makeLanes(steps, narrow.matches ? Infinity : PER_LANE);
    const nodes = lanes.map(({ title, columns }, index) => {
      const lane = el('section', 'lane' + (index % 2 && !narrow.matches ? ' back' : ''));
      if (title) lane.append(el('h3', '', title));
      const row = el('div', 'row');
      for (const ids of columns) {
        const column = el('div', 'column' + (ids.length > 1 ? ' together' : ''));
        for (const id of ids) {
          const card = makeCard(id, infos.get(id));
          card.lane = index;
          cards.set(id, card);
          column.append(card.wrap);
        }
        order.push(ids);
        row.append(column);
      }
      lane.append(row);
      return lane;
    });
    world.classList.toggle('tall', narrow.matches);
    world.replaceChildren(...nodes, lines);
    linesKey = '';
  }

  const BADGES = { done: () => icon('check'), failed: () => icon('x'), waiting: () => 'You', stopped: () => '!', changed: () => '!', queued: () => '…' };

  function update(card, info) {
    setText(card.text, info.text || '');
    setText(card.figures, info.figures || '');
    card.figures.hidden = !info.figures;
    const key = JSON.stringify(info.roles || []);
    card.roles.hidden = !info.roles;
    if (card.rolesKey !== key) {
      card.rolesKey = key;
      card.roles.replaceChildren(...(info.roles || []).map(makeRole));
    }
    if (card.status !== info.status) {
      card.status = info.status;
      card.node.className = 'node ' + info.status;
      card.badge.className = 'badge ' + info.status;
      const make = BADGES[info.status];
      card.badge.replaceChildren(...(make ? [make()] : []));
      card.badge.hidden = !make && info.status !== 'running';
    }
    setText(card.state, info.say || WORDS[info.status] || '');
  }

  /** Place of a node in the world, before zooming. */
  function box(node) {
    let x = 0;
    let y = 0;
    for (let at = node; at && at !== world; at = at.offsetParent) { x += at.offsetLeft; y += at.offsetTop; }
    return { l: x, t: y, r: x + node.offsetWidth, b: y + node.offsetHeight, cx: x + node.offsetWidth / 2, cy: y + node.offsetHeight / 2 };
  }

  /** The line from one card to the next one. */
  function nextPath(a, b, laneA, laneB, alone) {
    if (narrow.matches) return `M${a.cx} ${a.b}V${b.t - 5}`;
    const way = laneA % 2 ? -1 : 1;
    const from = way > 0 ? a.r : a.l;
    if (laneA === laneB) {
      const to = (way > 0 ? b.l : b.r) - way * 5;
      // Cards differ in height, and a line that is only slightly crooked looks like a mistake.
      if (alone) return `M${from} ${(a.cy + b.cy) / 2}H${to}`;
      const mid = (from + to) / 2;
      return `M${from} ${a.cy}C${mid} ${a.cy} ${mid} ${b.cy} ${to} ${b.cy}`;
    }
    // Out of the row, down, and into the next one, which runs the other way.
    const to = (way > 0 ? b.r : b.l) + way * 5;
    const edge = way > 0 ? Math.max(a.r, b.r) + 34 : Math.min(a.l, b.l) - 34;
    const turn = 14 * way;
    return `M${from} ${a.cy}H${edge - turn}Q${edge} ${a.cy} ${edge} ${a.cy + 14}V${b.cy - 14}Q${edge} ${b.cy} ${edge - turn} ${b.cy}H${to}`;
  }

  /** The line from a card to one further on that uses it. */
  function usePath(a, b) {
    if (narrow.matches) return `M${a.r} ${a.cy}C${a.r + 44} ${a.cy} ${b.r + 44} ${b.cy} ${b.r + 5} ${b.cy}`;
    const from = b.t > a.b ? { y: a.b, bend: a.b + 56 } : { y: a.t, bend: a.t - 56 };
    return `M${a.cx} ${from.y}C${a.cx} ${from.bend} ${b.cx} ${b.t - 56} ${b.cx} ${b.t - 5}`;
  }

  function marker(id, color) {
    return svg('marker', { id: id, viewBox: '0 0 8 8', refX: 6.5, refY: 4, markerWidth: 6, markerHeight: 6, orient: 'auto' },
      svg('path', { d: 'M1 1l5.5 3L1 7', fill: 'none', stroke: color, 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
  }

  function drawLines() {
    const ids = [...cards.keys()];
    const places = new Map(ids.map((id) => [id, box(cards.get(id).node)]));
    const key = JSON.stringify([picked, still.matches, ids.map((id) => [cards.get(id).status, places.get(id)])]);
    if (key === linesKey) return;
    linesKey = key;
    const drawn = [svg('defs', {}, marker('to-hot', HOT), marker('to-cold', COLD))];
    const line = (d, hot, dashes) => drawn.push(svg('path', {
      d: d, fill: 'none', stroke: hot ? HOT : COLD, 'stroke-width': 2.2, 'stroke-linecap': 'round',
      'marker-end': `url(#${hot ? 'to-hot' : 'to-cold'})`, ...(dashes ? { 'stroke-dasharray': '2 6' } : {}),
    }));
    const isDone = (card) => card.status === 'done' || card.status === 'changed';
    const link = (from, id, alone) => {
      const before = cards.get(from);
      const card = cards.get(id);
      const d = nextPath(places.get(from), places.get(id), before.lane, card.lane, alone);
      line(d, isDone(before) && card.status !== 'pending');
      if (card.status === 'running' && !still.matches) {
        drawn.push(svg('circle', { r: 5, fill: '#f4f0e8' }, svg('animateMotion', { dur: '1.1s', repeatCount: 'indefinite', path: d })));
      }
    };
    order.forEach((column, i) => {
      const earlier = order[i - 1];
      if (!earlier) return;
      // Below each other, a group is one block with one line in and one out.
      if (narrow.matches) link(earlier[earlier.length - 1], column[0], true);
      else for (const from of earlier) for (const id of column) link(from, id, earlier.length === 1 && column.length === 1);
    });
    ids.forEach((id) => {
      const card = cards.get(id);
      if (card.tool) {
        const a = places.get(id);
        const b = box(card.tool);
        drawn.push(svg('path', { d: `M${a.cx} ${a.b}V${b.t}`, stroke: isDone(card) || card.status === 'running' ? HOT : COLD, 'stroke-width': 1.8 }));
      }
    });
    // What the chosen card uses, or is used by, beyond the card next to it.
    for (const step of steps) {
      for (const used of usedBy(step)) {
        if (!places.has(used) || (picked !== step.id && picked !== used)) continue;
        const columnOf = (id) => order.findIndex((column) => column.includes(id));
        if (columnOf(step.id) - columnOf(used) === 1) continue;
        line(usePath(places.get(used), places.get(step.id)), isDone(cards.get(used)) && cards.get(step.id).status !== 'pending', true);
      }
    }
    // Where a check or approval sends work back to.
    for (const { id, backTo } of steps) {
      if (backTo && places.has(backTo) && (picked === id || picked === backTo)) line(usePath(places.get(id), places.get(backTo)), false, true);
    }
    lines.replaceChildren(...drawn);
  }

  function scale() {
    const width = world.offsetWidth;
    zoom = chosen || clamp(view.clientWidth / width, MIN_FIT, 1);
    world.style.transform = `scale(${zoom})`;
    sizer.style.width = width * zoom + 'px';
    sizer.style.height = world.offsetHeight * zoom + 'px';
  }

  function resize() {
    if (!world.offsetWidth) return;
    scale();
    drawLines();
  }

  /** How far the view is scrolled, before the browser rounded it. */
  function scrolled() {
    const now = { x: view.scrollLeft, y: view.scrollTop };
    return { x: Math.abs(exact.x - now.x) < 1 ? exact.x : now.x, y: Math.abs(exact.y - now.y) < 1 ? exact.y : now.y };
  }

  /** Scroll, and let a mouse that drags hold what is under it then. */
  function scrollTo(place) {
    exact = place;
    view.scrollTo(place.x, place.y);
    if (held) held.grip = add(held.mouse, scrolled());
  }

  /** Where the view is on the screen, and where the pipeline starts in what it scrolls. */
  function measure() {
    const frame = view.getBoundingClientRect();
    const inner = sizer.getBoundingClientRect();
    return { frame: frame, offset: { x: inner.x - frame.x + view.scrollLeft, y: inner.y - frame.y + view.scrollTop } };
  }

  /**
   * Zoom, and keep what was at `before` on the screen at `at`, as far as the edges allow.
   * The lines are part of what is scaled, so nothing is drawn again.
   * @param {number} wanted
   * @param {{ x: number, y: number }} at
   * @param {{ x: number, y: number }} [before]
   */
  function zoomTo(wanted, at, before = at) {
    if (!world.offsetWidth) return;
    const from = zoom;
    chosen = clamp(wanted, MIN_ZOOM, MAX_ZOOM);
    if (chosen === from && before === at) return;
    const old = measure();
    const scroll = scrolled();
    scale();
    const now = measure();
    const place = (axis) => {
      const kept = keepPoint({ scroll: scroll[axis], point: before[axis] - old.frame[axis], offset: old.offset[axis], from: from, to: zoom });
      // A pipeline that is narrower than the view is centred, so it starts somewhere else now.
      return kept + now.offset[axis] - old.offset[axis] + before[axis] - at[axis];
    };
    scrollTo({ x: place('x'), y: place('y') });
  }

  /** Zoom around the middle of the view. */
  function zoomMiddle(wanted) {
    const frame = view.getBoundingClientRect();
    zoomTo(wanted, { x: frame.x + view.clientWidth / 2, y: frame.y + view.clientHeight / 2 });
  }

  narrow.addEventListener('change', onLayout);
  const watch = new ResizeObserver(resize);
  watch.observe(view);
  watch.observe(world);

  // Dragging the background moves the view; a finger scrolls it anyway.
  view.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType !== 'mouse' || ev.button || ev.target.closest('button')) return;
    held = { mouse: pointer(ev), grip: add(pointer(ev), scrolled()) };
    const move = (at) => {
      held.mouse = pointer(at);
      exact = { x: held.grip.x - at.clientX, y: held.grip.y - at.clientY };
      view.scrollTo(exact.x, exact.y);
    };
    const end = () => {
      held = null;
      view.classList.remove('dragging');
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
    };
    view.classList.add('dragging');
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });

  // Pinches count in all of the stage: the buttons and the box of what goes on now lie over the pipeline.
  const stage = view.parentElement;
  /** A page that is zoomed in itself keeps its pinches, or nobody could zoom it out again. */
  const isPageZoomed = () => visualViewport.scale > 1.01;
  const markZoomed = () => stage.classList.toggle('page-zoomed', isPageZoomed());
  markZoomed();
  visualViewport.addEventListener('resize', markZoomed);
  // After a reload the page can be zoomed in already, without a resize.
  addEventListener('load', markZoomed);

  // Safari tells of a pinch on a trackpad with events of its own, where others send a wheel event with Ctrl.
  let gestureScale = 0;
  stage.addEventListener('wheel', (ev) => {
    if (!ev.cancelable || (ev.ctrlKey ? isPageZoomed() : !view.contains(ev.target))) return;
    // Once the browser may scroll by itself, it does not let the page have the rest of that scroll.
    ev.preventDefault();
    const { factor, sideways } = wheelAction(ev);
    if (sideways) {
      const now = scrolled();
      scrollTo({ x: now.x + sideways, y: now.y });
    } else if (factor !== 1 && !(ev.ctrlKey && gestureScale)) zoomTo(zoom * factor, pointer(ev));
  }, { passive: false });

  // One finger scrolls, which the browser does. Two fingers zoom, and move what is between them.
  let fingers = null;
  let pinched = false;
  const findFingers = (ev) => {
    const [a, b] = [...ev.touches].filter((touch) => stage.contains(touch.target));
    if (!b || isPageZoomed()) return null;
    return { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2, apart: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) };
  };
  stage.addEventListener('touchstart', (ev) => {
    fingers = findFingers(ev);
    pinched = Boolean(fingers);
    if (fingers && ev.cancelable) ev.preventDefault();
  }, { passive: false });
  stage.addEventListener('touchmove', (ev) => {
    const now = findFingers(ev);
    if (!now || !fingers) return;
    // When one finger was scrolling already, the browser goes on with that and moves the view itself.
    if (ev.cancelable) ev.preventDefault();
    zoomTo(zoom * now.apart / fingers.apart, now, ev.cancelable ? fingers : now);
    fingers = now;
  }, { passive: false });
  for (const name of ['touchend', 'touchcancel']) {
    stage.addEventListener(name, (ev) => {
      fingers = findFingers(ev);
      // The last finger of a pinch does not press what is under it.
      if (pinched && ev.cancelable) ev.preventDefault();
    });
  }

  stage.addEventListener('gesturestart', (ev) => {
    if (isPageZoomed()) return;
    ev.preventDefault();
    gestureScale = ev.scale;
  });
  stage.addEventListener('gesturechange', (ev) => {
    if (isPageZoomed()) return;
    ev.preventDefault();
    // On a phone Safari sends these as well, for the fingers handled above.
    if (!gestureScale || fingers) return;
    zoomTo(zoom * ev.scale / gestureScale, pointer(ev));
    gestureScale = ev.scale;
  });
  stage.addEventListener('gestureend', () => { gestureScale = 0; });

  return {
    /**
     * @param {string} key Changes with what is shown.
     * @param {Array<{ id: string, stage?: string, beside?: boolean, backTo?: string, input: unknown, files?: string[] }>} newSteps
     * @param {Map<string, { icon: string, title: string, text: string, status: string, figures?: string, say?: string, roles?: Array<{ who: string, model: string, state: string }> | null, tool?: { icon: string, name: string } }>} infos
     * @param {string} newPicked
     */
    draw(key, newSteps, infos, newPicked) {
      steps = newSteps;
      picked = newPicked;
      const shape = key + narrow.matches + JSON.stringify([...infos].map(([id, info]) => [id, info.icon, info.title, info.tool]))
        + JSON.stringify(steps.map((step) => [step.stage, step.beside]));
      if (shape !== builtKey) {
        builtKey = shape;
        build(infos);
      }
      for (const [id, card] of cards) {
        update(card, infos.get(id));
        card.node.setAttribute('aria-pressed', String(id === picked));
      }
      resize();
    },
    /** @param {string} id */
    reveal(id) {
      const card = cards.get(id);
      if (card) card.wrap.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    /** @param {string} id */
    focus(id) {
      const card = cards.get(id);
      if (card) card.node.focus({ preventScroll: true });
      return Boolean(card);
    },
    /** @param {number} change 0 fits the width again. */
    zoomBy(change) {
      zoomMiddle(change ? zoom + change : Math.min(1, view.clientWidth / world.offsetWidth));
    },
    /** Fit what is there now, such as after the details opened. */
    resize: resize,
    /** A new pipeline starts at the top, fitting the width. */
    reset() {
      chosen = 0;
      view.scrollTo(0, 0);
    },
  };
}
