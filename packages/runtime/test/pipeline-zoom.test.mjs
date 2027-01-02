import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inPixels, keepPoint, wheelFactor } from '../src/pipeline/page/zoom.js';

const PIXELS = 0;
const LINES = 1;
const PAGES = 2;
const wheel = (values) => wheelFactor({ deltaX: 0, deltaY: 0, deltaMode: PIXELS, ctrlKey: false, shiftKey: false, ...values });
const isNear = (found, wanted, within = 1e-9) => assert.ok(Math.abs(found - wanted) <= within, `${found} is not ${wanted}`);

test('scrolling up zooms in and scrolling down zooms out', () => {
  for (const ctrlKey of [false, true]) {
    assert.ok(wheel({ deltaY: -10, ctrlKey }) > 1);
    assert.ok(wheel({ deltaY: 10, ctrlKey }) < 1);
    assert.equal(wheel({ ctrlKey }), 1);
  }
});

test('one turn of a wheel zooms as much in lines as in pixels, and pages count too', () => {
  isNear(wheel({ deltaY: 3, deltaMode: LINES }), wheel({ deltaY: 100 }), 0.01);
  assert.ok(wheel({ deltaY: -1, deltaMode: PAGES }) > wheel({ deltaY: -1, deltaMode: LINES }));
  assert.ok(wheel({ deltaY: 1, deltaMode: PAGES }) < wheel({ deltaY: 1, deltaMode: LINES }));
});

test('lines and pages are told in pixels', () => {
  assert.equal(inPixels(40, PIXELS), 40);
  assert.equal(inPixels(-3, LINES), -99);
  assert.equal(inPixels(1, PAGES), 800);
});

test('many small events zoom as much as one large one', () => {
  isNear(wheel({ deltaY: -4 }) ** 25, wheel({ deltaY: -100 }));
});

test('it takes several turns of a wheel to go from one limit to the other', () => {
  const turn = wheel({ deltaY: -100 });
  assert.ok(0.35 * turn ** 5 < 1.5);
  assert.ok(0.35 * turn ** 15 > 1.5);
});

test('one event changes the zoom by at most a quarter', () => {
  for (const values of [{ deltaY: 5000 }, { deltaY: 9, deltaMode: PAGES }, { deltaY: 120, ctrlKey: true }]) {
    assert.ok(wheel(values) >= 0.75, JSON.stringify(values));
    assert.ok(wheel({ ...values, deltaY: -values.deltaY }) <= 1.25, JSON.stringify(values));
  }
});

test('opposite events cancel out', () => {
  for (const ctrlKey of [false, true]) {
    for (const deltaY of [1, 7.5, 100, 5000]) isNear(wheel({ deltaY, ctrlKey }) * wheel({ deltaY: -deltaY, ctrlKey }), 1);
  }
});

test('a pinch gives small numbers and still zooms', () => {
  assert.ok(wheel({ deltaY: -5, ctrlKey: true }) > wheel({ deltaY: -5 }));
  // Ctrl says that it is a pinch, whatever else is true.
  assert.ok(wheel({ deltaX: 9, deltaY: -5, ctrlKey: true, shiftKey: true }) > 1);
});

test('a scroll that is mainly sideways, or with Shift, does not zoom', () => {
  assert.equal(wheel({ deltaX: 20, deltaY: 5 }), 1);
  assert.equal(wheel({ deltaX: -20, deltaY: 5 }), 1);
  assert.equal(wheel({ deltaY: 100, shiftKey: true }), 1);
  assert.ok(wheel({ deltaX: 5, deltaY: 20 }) < 1);
});

test('the point under the pointer stays in place', () => {
  const zooms = [0.35, 1, 1.5];
  for (const offset of [0, 120]) {
    for (const from of zooms) {
      for (const to of zooms) {
        const [scroll, point] = [800, 310];
        const inPipeline = (scroll + point - offset) / from;
        const after = keepPoint({ scroll, point, offset, from, to });
        isNear(offset + inPipeline * to - after, point, 0.5);
      }
    }
  }
  assert.equal(keepPoint({ scroll: 100, point: 50, offset: 0, from: 1, to: 1.5 }), 175);
});
