/**
 * The `time` option of a clock, which passes only when a test says so. As on a
 * real computer, the clock on the wall can jump while timers go on as before.
 * @param {string} start ISO time.
 */
export function fakeTime(start) {
  let awake = 0;
  let wall = Date.parse(start);
  let waiting = [];
  /** @param {number} ms */
  const move = (ms) => {
    awake += ms;
    wall += ms;
  };
  return {
    time: {
      now: () => wall,
      setTimeout(run, ms) {
        const timer = { at: awake + Math.max(ms, 1), run };
        waiting.push(timer);
        return timer;
      },
      clearTimeout(timer) { waiting = waiting.filter((item) => item !== timer); },
    },
    /** The timers that are on. */
    waiting: () => [...waiting],
    /** Be awake until the clock on the wall shows this. @param {string} iso */
    until(iso) {
      const end = Date.parse(iso);
      for (;;) {
        const [next] = waiting.toSorted((a, b) => a.at - b.at);
        if (!next || wall + next.at - awake > end) break;
        move(next.at - awake);
        waiting = waiting.filter((item) => item !== next);
        next.run();
      }
      move(end - wall);
    },
    /** Sleep, or set the clock: timers do not notice. @param {string} iso */
    jump(iso) { wall = Date.parse(iso); },
  };
}
