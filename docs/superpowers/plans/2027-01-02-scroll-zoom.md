# Scroll to zoom: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Scrolling or pinching over a pipeline zooms in and out at the pointer.

**Architecture:** Pure functions in a new file turn a wheel event into a zoom factor and keep a point in place. `canvas.js` uses them for the wheel, for two fingers and for the buttons.

**Tech Stack:** Plain JavaScript in the browser without a build step, `node:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-02-scroll-zoom-design.md`

## Global Constraints

- Zoom stays between 0.35 and 1.5.
- The point under the pointer stays in place, except where the edge of the pipeline does not allow it.
- One finger scrolls, dragging with the mouse moves, and the keyboard scrolls, as before.
- Nothing outside the pipeline view changes how it scrolls.
- Plain, simple English. Never name upstream or reference projects in code, docs or commits.

## Review Focus

1. A mouse wheel gives steps of 100 or more, or counts lines (`deltaMode` 1), and a trackpad gives many small ones: both feel even, and one turn of the wheel does not jump to a limit.
2. The pipeline is smaller than the view, so it is centred and cannot scroll: zooming does not make it jump.
3. The page draws again several times a second while a run works: zoom and place stay.
4. At a limit, further scrolling changes nothing, and the page behind does not scroll or zoom either.
5. A two-finger touch that starts on a card zooms and does not open the card.

---

### Task 1: Zoom at the pointer

**Files:**
- Create: `packages/runtime/src/pipeline/page/zoom.js`, `packages/runtime/test/pipeline-zoom.test.mjs`
- Modify: `packages/runtime/src/pipeline/page/canvas.js`, `page.css` (only what touch and centring need), the list of page files the server sends if there is one, `README.md` (one sentence)

**Interfaces:**
- Produces: `wheelFactor({ deltaX, deltaY, deltaMode, ctrlKey, shiftKey }): number`, 1 when the event should scroll sideways instead; `keepPoint({ scroll, point, offset, from, to }): number`, the new scroll place along one axis, where `offset` is where the pipeline starts in the scrolled content.

- [ ] **Step 1: Failing tests** for both functions: wheel up zooms in and down zooms out; lines and pages count like pixels; one event changes the zoom by at most a quarter; opposite events cancel out; sideways and shift give 1; the point stays within half a pixel for zoom 0.35, 1 and 1.5, with and without an offset.
- [ ] **Step 2: Implement** both and use them in `canvas.js` with a `wheel` listener that is not passive, two-finger touch, and `zoomBy`.
- [ ] **Step 3: Browser check** at 1440 and 390 px, with every line of Review Focus and the spec.
- [ ] **Step 4: Run every test in the repository except `*.live.test.mjs`, in parallel parts. Commit** as `feat(runtime): scroll and pinch to zoom a pipeline`.
