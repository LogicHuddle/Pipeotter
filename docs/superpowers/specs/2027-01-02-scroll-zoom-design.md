# Scroll to zoom: design

Date: 2027-01-02. Approved by the owner as part 4 of the plan "parallel runs, reviewer, schedules,
zoom". Points marked *(my call)* were settled while writing this down.

## Intent

The owner wants to scroll in and out of a pipeline, as in a drawing program or a map.

## What it does

- The mouse wheel, a two-finger scroll and a pinch on a trackpad zoom while the pointer is over the
  pipeline. The point under the pointer stays where it is, as far as the edges allow.
- Dragging the background with the mouse moves around, as today. Shift and the wheel, or a scroll
  that is mainly sideways, also moves sideways *(my call)*.
- On a touch screen one finger scrolls, as today, and two fingers zoom *(my call)*.
- **−**, **Fit** and **+** stay. They keep the middle of the view in place. The limits stay 0.35 and
  1.5.
- Keyboard scrolling of the view stays as it is.
- Only the pipeline zooms. Scrolling in the details, a dialog, the list of runs or a text field works
  as always, and a pinch over the pipeline never zooms the whole page.
- A zoom chosen by a person stays while the run goes on. Another pipeline starts fitted to the width,
  as today.
