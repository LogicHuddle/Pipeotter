// Shared with the loader, which checks the `icon` of a step against STEP_ICONS.

/** Line drawings in a box of 24 by 24. */
export const ICONS = {
  spark: 'M12 3v18M3 12h18M6 6l12 12M18 6 6 18',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M16 16l5 5',
  pen: 'M4 20l1-5L16 4l4 4L9 19z',
  shield: 'M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6zM9 12l2 2 4-4',
  tap: 'M7 2h10v20H7zM11 18h2',
  flag: 'M5 21V4h13l-3 4 3 4H5',
  map: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14',
  quote: 'M4 7h6v6c0 3-2 4-4 4M14 7h6v6c0 3-2 4-4 4M4 7v6h6M14 7v6h6',
  film: 'M3 5h18v14H3zM8 5v14M16 5v14M3 12h18',
  image: 'M3 4h18v16H3zM3 16l5-5 5 5 3-3 5 4M15 8h.01',
  mic: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3M5 11a7 7 0 0 0 14 0M12 18v3',
  chat: 'M4 5h16v11H10l-5 4v-4H4z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6',
  chart: 'M4 4v16h16M9 16v-5M13 16V8M17 16v-3',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18',
  play: 'M7 4l13 8-13 8z',
  book: 'M4 4h7v16H4zM11 4h3v16M17 5l3 15',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  heart: 'M12 20S4 15 4 9a4 4 0 0 1 8-1 4 4 0 0 1 8 1c0 6-8 11-8 11',
  bug: 'M8 8h8v7a4 4 0 0 1-8 0zM9 8a3 3 0 0 1 6 0M3 12h5M16 12h5M4 6l4 3M20 6l-4 3M4 20l4-3M20 20l-4-3',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
  check: 'M5 12l5 5L20 7',
  x: 'M6 6l12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
  left: 'M15 5l-7 7 7 7',
  right: 'M9 5l7 7-7 7',
  stop: 'M6 6h12v12H6z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
};

/** The icons a step may use; the others belong to the page itself. */
export const STEP_ICONS = [
  'spark', 'search', 'pen', 'shield', 'tap', 'flag', 'map', 'quote',
  'film', 'image', 'mic', 'chat', 'eye', 'chart', 'globe', 'play',
  'book', 'list', 'heart', 'bug', 'refresh', 'check',
];
