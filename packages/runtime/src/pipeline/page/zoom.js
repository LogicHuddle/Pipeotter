// How far to zoom, and where to scroll to then. No DOM in here.

/** Pixels in a line or a page of scrolling. Three lines are one turn of a wheel, as are about 100 pixels. */
const LINE = 33;
const PAGE = 800;
const PER_PIXEL = 0.0015;
/** A pinch on a trackpad comes as a wheel event with Ctrl and small numbers. */
const PER_PINCH = 0.01;
const MOST = Math.log(1.25);

/**
 * @param {number} delta
 * @param {number} mode The `deltaMode` of the event.
 */
export function inPixels(delta, mode) {
  return delta * ([1, LINE, PAGE][mode] || 1);
}

/**
 * How much one wheel event zooms; 1 when it should scroll sideways instead.
 * Firefox only tells lines from pixels when `deltaMode` is read first.
 * @param {{ deltaMode: number, deltaX: number, deltaY: number, ctrlKey: boolean, shiftKey: boolean }} event
 */
export function wheelFactor({ deltaMode, deltaX, deltaY, ctrlKey, shiftKey }) {
  if (!ctrlKey && (shiftKey || Math.abs(deltaX) > Math.abs(deltaY))) return 1;
  const change = -inPixels(deltaY, deltaMode) * (ctrlKey ? PER_PINCH : PER_PIXEL);
  return Math.exp(Math.min(MOST, Math.max(-MOST, change)));
}

/**
 * What one wheel event does: zoom by `factor`, or move `sideways` by some pixels.
 * @param {{ deltaMode: number, deltaX: number, deltaY: number, ctrlKey: boolean, shiftKey: boolean }} event
 */
export function wheelAction({ deltaMode, deltaX, deltaY, ctrlKey, shiftKey }) {
  const factor = wheelFactor({ deltaMode, deltaX, deltaY, ctrlKey, shiftKey });
  const isWide = Math.abs(deltaX) > Math.abs(deltaY);
  if (ctrlKey || !(shiftKey || isWide)) return { factor: factor, sideways: 0 };
  // With Shift, some systems turn the scroll sideways themselves and others do not.
  return { factor: factor, sideways: inPixels(isWide ? deltaX : deltaY, deltaMode) };
}

/**
 * Where to scroll to along one axis, so that what is at `point` stays there.
 * @param {{ scroll: number, point: number, offset: number, from: number, to: number }} place
 *   `point` is measured from the edge of the view, and `offset` is where the pipeline
 *   starts in what scrolls. `from` and `to` are the zoom before and after.
 */
export function keepPoint({ scroll, point, offset, from, to }) {
  return ((scroll + point - offset) / from) * to + offset - point;
}
