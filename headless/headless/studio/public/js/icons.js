// Small, local line icons. Each is decorative; its control supplies the accessible name.
const paths = {
  moon: 'M20.5 15A9 9 0 0 1 9 3.5a9.1 9.1 0 1 0 11.5 11.5Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  close: 'M6 6l12 12M6 18 18 6',
  check: 'm4 12 5 5L20 6',
  arrowUp: 'M12 20V4m-7 7 7-7 7 7',
  arrowDown: 'M12 4v16m-7-7 7 7 7-7',
  chevronDown: 'm6 9 6 6 6-6',
  chevronRight: 'm9 6 6 6-6 6',
  chevronLeft: 'm15 6-6 6 6 6',
  chevronUp: 'm6 15 6-6 6 6',
  more: 'M5 12h.2M12 12h.2M19 12h.2',
  menu: 'M4 6h16M4 12h16M4 18h16',
  fit: 'M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M8 9h8v6H8z',
  maximize: 'M4 10V4h6m4 0h6v6M4 14v6h6m4 0h6v-6',
  minimize: 'M10 4v6H4m16 0h-6V4M4 14h6v6m4 0v-6h6',
  search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  zoomIn: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5M7 10.5h7m-3.5-3.5v7',
  zoomOut: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5M7 10.5h7',
  move: 'M3 12h18M12 3v18M6 9l-3 3 3 3M9 6l3-3 3 3M18 9l3 3-3 3M9 18l3 3 3-3',
  eye: 'M2 12Q12-4 22 12 12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  tag: 'M3 4v8l9 9 9-9-9-9H4zM8 8h.1',
  grid: 'M8 3v18M16 3v18M3 8h18M3 16h18',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
  upload: 'M12 15V3m-5 5 5-5 5 5M4 16v4h16v-4',
  refresh: 'M20 5v5h-5M4 19v-5h5M4 9a8.5 8.5 0 0 1 16 1M20 15a8.5 8.5 0 0 1-16-1',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9.1 9a3 3 0 1 1 4.4 2.7Q12 12.5 12 14m0 3h.1',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v5m0-9h.1',
  alert: 'M11 4a1.2 1.2 0 0 1 2 0l9 15a1.2 1.2 0 0 1-1 1.5H3A1.2 1.2 0 0 1 2 19ZM12 9v5m0 3h.1',
  layers: 'm2 7 10-5 10 5-10 5Zm0 5 10 5 10-5M2 17l10 5 10-5',
  rays: 'M2 5h7l13 7-13 7H2m0-7h20M9 3v18',
  crosshair: 'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 1v6m0 10v6M1 12h6m10 0h6',
  layout: 'M3 4h18v16H3zM9 4v10M3 14h12m0-10v16',
  sidebar: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16',
  inspector: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM15 4v16',
  sliders:
    'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M11 6a2 2 0 1 0-4 0 2 2 0 1 0 4 0M17 12a2 2 0 1 0-4 0 2 2 0 1 0 4 0M11 18a2 2 0 1 0-4 0 2 2 0 1 0 4 0',
  settings:
    'M10 2h4l.7 2.7 2 .9 2.4-1.3 2 3.5-2 2V14l2 2-2 3.5-2.5-1.1-2 .9L14 22h-4l-.7-2.7-2-.9-2.4 1.1-2-3.5 2-2V9.8l-2-2 2-3.5 2.4 1.3 2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  lens: 'M12 2C5 6 5 18 12 22c7-4 7-16 0-20ZM2 12h5m10 0h5',
  surface: 'M10 3C5 8 5 16 10 21h5V3ZM2 12h4m9 0h7',
  image: 'M4 4l12 8L4 20m0-8h12m3-9v18',
  source: 'M3 12h3m0-6 2 2m-2 10 2-2M12 4v16m2-11 7-4m-7 7h7m-7 3 7 4',
  object: 'm12 2 9 5v10l-9 5-9-5V7ZM3 7l9 5 9-5M12 12v10',
  aperture:
    'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM6 4l8 0 6 10m-9-10-6 10m12-5H3m14 11H9L3 10m10 10 6-10m-12 5h14',
  edit: 'M4 16 16 4q1.5-1.5 3 0l1 1q1.5 1.5 0 3L8 20l-5 1Zm10-10 4 4',
  trash: 'M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15m-9 4v7m4-7v7',
  table: 'M3 4h18v16H3zM3 9h18M3 14h18M9 9v11m6-11v11',
  play: 'M6 4a1 1 0 0 1 1.5-.9l13 8a1 1 0 0 1 0 1.8l-13 8A1 1 0 0 1 6 20z',
  chart: 'M4 3v17h17M8 16v-5m5 5V6m5 10V9',
  spot: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM9 9h.1m3 3h.1m3 3h.1m-6 0h.1m6-6h.1',
  wave: 'M2 12Q7-4 12 12T22 12',
  scan: 'M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5M2 12h20',
  undo: 'M9 5 3 11l6 6M3 11h11q7 0 7 8',
  redo: 'm15 5 6 6-6 6m6-6H10q-7 0-7 8',
  save: 'M4 3h12l5 5v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM8 3v6h7V3M7 21v-8h10v8',
  folder: 'M3 17V5h7l2 3h8v3M3 19l3-8h16l-3 8z',
  file: 'M5 3h9l5 5v13H5ZM14 3v6h5M9 13h6m-6 4h4',
  messages: 'M5 4h14q2 0 2 2v10q0 2-2 2H9l-5 3v-3q-1 0-1-2V6q0-2 2-2ZM8 9h8m-8 4h5',
  keyboard: 'M2 5h20v14H2zM6 9h.1m4 0h.1m4 0h.1m4 0h.1M6 12h.1m4 0h.1m4 0h.1m4 0h.1M9 15h6',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
};

export function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const path = document.createElementNS(ns, 'path');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', name === 'play' ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'more' ? '3.2' : '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
