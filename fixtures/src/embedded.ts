// SPDX-License-Identifier: Apache-2.0
/**
 * Documents with large drawings and whole web pages in them, raw in the Markdown, 15 to 110 KB
 * each. Generated, not committed (ADR-0075). The bakery is invented.
 *
 * The same bytes everywhere: a random generator with whole numbers, no locale, no clock, `\n` only.
 */

type Random = (below: number) => number;

/** mulberry32 */
function random(seed: number): Random {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const pick = <T>(r: Random, from: readonly T[]): T => from[r(from.length)] as T;
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const words = (list: string) => list.split(' ');

const THINGS = words(
  'oven flour butter yeast rye wheat oats honey salt dough tray rack counter shelf basket mixer apron crust loaf bun',
);
const ACTIONS = words('order weigh mix knead rest fold shape proof score bake cool slice wrap label stack sell count');
const VIETNAMESE = [
  'Lò nướng được bật từ bốn giờ sáng để kịp mẻ bánh đầu tiên.',
  'Bột lúa mạch cần nghỉ thêm hai mươi phút khi trời lạnh.',
  'Mỗi khay chứa mười hai ổ, xếp cách nhau hai ngón tay.',
  'Thứ bảy tiệm mở cửa muộn hơn vì cả nhóm học làm bánh ngọt.',
  'Người trực ghi lại số ổ còn thừa trước khi khóa cửa.',
  'Mật ong và muối được cân riêng, không đong bằng thìa.',
];

const label = (r: Random) => `${pick(r, ACTIONS)} ${pick(r, THINGS)}`;
function sentence(r: Random, length: number): string {
  const text = times(length, (i) => pick(r, i % 2 ? THINGS : ACTIONS)).join(' ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}
/** 1234567 becomes 1,234,567 without asking for a locale. */
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
/** A coordinate with the many decimals that drawing tools write. */
const decimal = (r: Random, whole: number) => `${whole}.${1000 + r(9000)}${1000 + r(9000)}${1 + r(9)}`;

function markdownTable(r: Random, rows: number, vietnamese = false): string[] {
  const head = vietnamese ? '| Việc | Người trực | Số ổ |' : '| Step | Who | Loaves |';
  const people = vietnamese ? ['An', 'Bình', 'Cúc', 'Dũng'] : ['Ada', 'Ben', 'Cleo', 'Dov'];
  return [
    head,
    '|---|:---:|---:|',
    ...times(rows, () => {
      const step = vietnamese ? pick(r, ['Nhào bột', 'Ủ bột', 'Nướng bánh', 'Gói bánh']) : label(r);
      return `| ${step} | ${pick(r, people)} | ${grouped(r(4000))} |`;
    }),
    '',
  ];
}

interface Diagram {
  seed: number;
  boxes: number;
  texts: number;
  arrows: number;
  /** Length of the first line, which holds the metadata. */
  firstLine: number;
  /**
   * The title, too, stands on that line. Otherwise it begins a line, and as `title` is on the list
   * of block names, Markdown ends the paragraph there and begins a block of HTML.
   */
  titleInside?: boolean;
  marker?: boolean;
  mask?: boolean;
  /** A box and its texts on one line. */
  compact?: boolean;
}

const FONT = 'font-family:system-ui, -apple-system, sans-serif;font-size:';

/**
 * A drawing of boxes and arrows, 15 to 76 KB. It starts like no block of HTML does for Markdown:
 * `svg` is not on the list of block names, and the line goes on after the tag.
 */
function diagram(o: Diagram): string[] {
  const r = random(o.seed);
  const height = 120 + Math.ceil(o.boxes / 3) * 130;
  const shade = () => `rgb(${200 + r(50)}, ${190 + r(50)}, ${170 + r(50)})`;
  const style = (fill: string, rest: string) =>
    `fill:${fill};stroke:${pick(r, ['none', 'rgb(120, 96, 60)'])};color:rgb(40, 34, 26);stroke-width:0.5px;stroke-linecap:butt;stroke-linejoin:miter;opacity:1;${rest}`;
  const text = (x: string, y: string, size: number) =>
    `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="central" style="${style('rgb(40, 34, 26)', `${FONT}${size}px;font-weight:${pick(r, [400, 500])};text-anchor:middle;dominant-baseline:central`)}">${pick(r, [label(r), `${label(r)} &amp; ${pick(r, THINGS)}`, `${1 + r(9)} * ${1 + r(40)} min`, `${pick(r, ACTIONS)}_${pick(r, THINGS)}`])}</text>`;

  const gap = `gaps-${o.seed}`;
  const spots = times(o.boxes, (i) => ({ x: 30 + (i % 3) * 215, y: 60 + Math.floor(i / 3) * 130 }));
  const groups = spots.flatMap(({ x, y }, i) => {
    const count = Math.floor(o.texts / o.boxes) + (i < o.texts % o.boxes ? 1 : 0);
    const parts = [
      `<g style="${style('rgb(0, 0, 0)', `${FONT}16px;font-weight:400;text-anchor:start;dominant-baseline:auto`)}">`,
      `<rect x="${decimal(r, x)}" y="${decimal(r, y)}" width="190" height="96" rx="8" stroke-width="0.5" style="${style(shade(), `${FONT}16px;font-weight:400;text-anchor:start;dominant-baseline:auto`)}"/>`,
      ...times(count, (n) => text(decimal(r, x + 95), decimal(r, y + 14 + n * 15), n ? 12 : 14)),
      '</g>',
    ];
    return o.compact ? [parts.join('')] : parts;
  });
  const arrows = times(o.arrows, (i) => {
    const { x, y } = spots[i % spots.length] as { x: number; y: number };
    const end = o.marker ? ' marker-end="url(#arrow)"' : '';
    const hidden = o.mask && i % 2 === 0 ? ` mask="url(#${gap})"` : '';
    return `<line x1="${decimal(r, x + 95)}" y1="${decimal(r, y + 96)}" x2="${decimal(r, x + 95)}" y2="${decimal(r, y + 126)}"${end}${hidden} style="${style('none', 'stroke:rgb(120, 96, 60)')}"/>`;
  });
  const defs = [
    ...(o.marker
      ? [
          '<marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></marker>',
        ]
      : []),
    ...(o.mask
      ? [
          `<mask id="${gap}" maskUnits="userSpaceOnUse"><rect x="0" y="0" width="680" height="${height}" fill="white"/>`,
          ...times(o.texts, () => {
            const at = `x="${decimal(r, r(600))}" y="${decimal(r, r(height))}"`;
            return `<rect ${at} width="${decimal(r, 40 + r(90))}" height="19" fill="black" rx="2"/>`;
          }),
          '</mask>',
        ]
      : []),
  ];

  const start = `<svg width="100%" viewBox="0 0 680 ${height}" role="img" style="display:block;max-width:680px" xmlns="http://www.w3.org/2000/svg" xmlns:c2pa="http://c2pa.org/manifest"><metadata><c2pa:manifest>`;
  const stop = '</c2pa:manifest></metadata>';
  const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const title = `<title style="${style('rgb(0, 0, 0)', '')}">How to ${label(r)}</title>`;
  const desc = `<desc style="${style('rgb(0, 0, 0)', '')}">${sentence(r, 14)}</desc>`;
  const inside = o.titleInside ? title + desc : '';
  const length = o.firstLine - start.length - stop.length - inside.length;
  const filler = times(length, () => base64[r(64)]).join('');
  return [
    `${start}${filler}${stop}${inside}`,
    ...(o.titleInside ? [] : [title, desc]),
    ...(defs.length ? ['<defs>', ...defs, '</defs>'] : []),
    ...arrows,
    ...groups,
    '</svg>',
    '',
  ];
}

/** Rules for the page itself; a document that holds it must not take them over. */
const PAGE_RULES = `*, *::before, *::after {
box-sizing: border-box;
}
html {
font-size: 17px;
scroll-behavior: smooth;
}
body {
margin: 0;
padding: 24px;
background: rgb(250, 240, 214);
color: rgb(70, 40, 10);
font-family: Georgia, serif;
line-height: 1.9;
}
h2 {
color: rgb(160, 40, 40);
text-transform: uppercase;
letter-spacing: 0.2em;
}
@keyframes rise {
from {
transform: translateY(6px);
opacity: 0;
}
to {
transform: none;
opacity: 1;
}
}`;

/** A stylesheet of about `bytes` with what a design system has, one declaration a line. */
function stylesheet(seed: number, bytes: number): string[] {
  const r = random(seed);
  const color = () => `#${times(6, () => '0123456789abcdef'[r(16)]).join('')}`;
  const variables = () => times(60, (i) => `--${THINGS[i % 20]}-${1 + Math.floor(i / 20)}: ${color()};`);
  const reference = () => `var(--${pick(r, THINGS)}-${1 + r(3)})`;
  const declaration = () =>
    pick(r, [
      () => `background: ${reference()};`,
      () => `background: linear-gradient(${r(360)}deg, ${reference()}, ${reference()});`,
      () => `color: ${reference()};`,
      () => `border: ${1 + r(3)}px solid ${reference()};`,
      () => `padding: ${r(24)}px calc(${r(20)}px + ${1 + r(3)}%);`,
      () => `transition: background ${100 + r(300)}ms ease, transform ${100 + r(300)}ms ease;`,
      () => `animation: rise ${200 + r(600)}ms ease-out both;`,
      () => `transform: translate(${r(8)}px, ${r(8)}px) scale(1.0${r(9)});`,
      () => `display: ${pick(r, ['grid', 'flex', 'inline-flex', 'block'])};`,
      () => `grid-template-columns: repeat(${1 + r(6)}, minmax(0, 1fr));`,
      () => `overflow: ${pick(r, ['hidden', 'auto', 'visible'])};`,
      () => `position: ${pick(r, ['relative', 'absolute', 'sticky', 'fixed'])};`,
      () => `z-index: ${r(90)};`,
      () => `font-size: ${11 + r(12)}px !important;`,
      () => `border-radius: ${r(18)}px;`,
    ])();
  const lines = [':root {', ...variables(), '}', '@media (prefers-color-scheme: dark) {', ':root {', ...variables(), '}', '}', ...PAGE_RULES.split('\n')];
  let size = lines.join('\n').length;
  for (let i = 0; size < bytes; i++) {
    const name = `.${pick(r, THINGS)}-${pick(r, ACTIONS)}-${i}`;
    const rule = [
      `${name}${pick(r, ['', '', ':hover', '::before', '::after', ' > a', ':not(:last-child)'])} {`,
      ...times(5 + r(6), declaration),
      '}',
    ];
    const all = i % 12 ? rule : [`@media (min-width: ${400 + r(900)}px) {`, ...rule, '}'];
    lines.push(...all);
    size += all.join('\n').length + 1;
  }
  return lines;
}

const CHART_JS = '<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js"></script>';
const ICONS = 'https://cdn.jsdelivr.net/npm/bootstrap-icons@1.11.3/font/bootstrap-icons.min.css';

/** A whole page: its head with the large stylesheet, and `body`. */
function page(seed: number, cssBytes: number, body: string[]): string[] {
  const tag = `<html lang="en" data-theme="light" style="${times(12, (i) => `--size-${i}: ${4 + i * 2}px; --tone-${i}: ${10 + i}%`).join('; ')}">`;
  return [
    '<!doctype html>',
    tag,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<link id="icons" rel="stylesheet" href="${ICONS}" media="print" onload="this.media='all'">`,
    `<noscript><link id="icons" rel="stylesheet" href="${ICONS}"></noscript>`,
    '<style>',
    ...stylesheet(seed, cssBytes),
    '</style>',
    '<style>',
    '.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; }',
    '</style>',
    '</head>',
    '<body>',
    '<svg width="0" height="0" aria-hidden="true" style="position:absolute"><defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke"/></marker></defs></svg>',
    `<div id="plan-${seed}">`,
    ...body,
    '</div>',
    '</body>',
    '</html>',
    '',
  ];
}

/** Kind A: numbers, four tabs with 15 tables, and two charts that are drawn when their tab opens. */
function tabPage(seed: number, name: string): string[] {
  const r = random(seed);
  const tabs = ['costs', 'staff', 'orders', 'charts'];
  const table = (rows: number, columns: number) => [
    '<table>',
    `<thead><tr>${times(columns, () => `<th>${pick(r, THINGS)}</th>`).join('')}</tr></thead>`,
    '<tbody>',
    ...times(rows, (i) => {
      const cells = times(columns, (c) => `<td>${c ? grouped(r(90_000)) : label(r)}</td>`).join('');
      return `<tr${i === rows - 1 ? ' class="subtotal"' : ''}>${cells}</tr>`;
    }),
    '</tbody>',
    '</table>',
  ];
  const panel = (tab: string, content: string[]) => [
    `<div class="tab-panel${tab === 'costs' ? ' active' : ''}" id="${name}-${tab}">`,
    ...content,
    ...times(3, () => `<div class="note"><strong>Note.</strong> ${sentence(r, 70)}</div>`),
    '</div>',
  ];
  const canvas = (id: string) =>
    `<div class="chart"><canvas id="${name}-${id}" role="img" aria-label="Loaves for each ${id}">Loaves for each ${id}: ${times(4, () => grouped(r(900))).join(', ')}.</canvas></div>`;
  const chart = (id: string, labels: string) =>
    [
      `  new Chart(document.getElementById('${name}-${id}'), {`,
      "    type: 'bar',",
      '    data: {',
      `      labels: ${labels},`,
      '      datasets: [',
      ...['Rye', 'Wheat', 'Oats'].map(
        (kind) =>
          `        { label: '${kind}', data: [${times(5, () => 100 + r(900)).join(', ')}], backgroundColor: dark ? '#${'56789a'[r(6)]}85' : '#${'bcdef'[r(5)]}a7', borderWidth: 0 },`,
      ),
      '      ],',
      '    },',
      '    options: {',
      '      responsive: true,',
      '      maintainAspectRatio: false,',
      '      scales: {',
      '        x: { stacked: true, ticks: { color: ink }, grid: { display: false } },',
      '        y: { stacked: true, ticks: { color: ink, callback: (v) => v.toLocaleString() }, grid: { color: line } },',
      '      },',
      '      plugins: {',
      '        legend: { labels: { color: ink } },',
      "        tooltip: { callbacks: { label: (c) => c.dataset.label + ': ' + c.parsed.y.toLocaleString() } },",
      '      },',
      '    },',
      '  });',
    ].join('\n');
  return page(seed, 92_000, [
    '<style>',
    '.tab-panel { display: none; }\n.tab-panel.active { display: block; }\n.metrics { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }\n.subtotal td { font-weight: 600; }\n.chart { position: relative; height: 260px; }',
    '</style>',
    '<div class="metrics">',
    ...times(4, () => `<div class="metric"><span>${label(r)}</span><strong>${grouped(r(90_000))}</strong></div>`),
    '</div>',
    '<div class="tabs">',
    ...tabs.map(
      (tab) =>
        `<button class="tab${tab === 'costs' ? ' active' : ''}" onclick="openPanel('${name}-${tab}')">${tab}</button>`,
    ),
    '</div>',
    ...panel('costs', times(5, (i) => table(6 + (i % 2), 3)).flat()),
    ...panel('staff', times(5, (i) => table(6 + (i % 2), 3)).flat()),
    ...panel('orders', times(5, () => table(5, 3)).flat()),
    ...panel('charts', [canvas('week'), canvas('month')]),
    CHART_JS,
    '<script>',
    'let drawn = false;',
    'function openPanel(id) {',
    "  document.querySelectorAll('.tab').forEach((tab) => tab.classList.remove('active'));",
    "  document.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.remove('active'));",
    "  document.getElementById(id).classList.add('active');",
    "  event.target.classList.add('active');",
    `  if (id === '${name}-charts') setTimeout(drawCharts, 0);`,
    '}',
    'function drawCharts() {',
    '  if (drawn) return;',
    '  drawn = true;',
    "  const dark = matchMedia('(prefers-color-scheme: dark)').matches;",
    "  const ink = dark ? '#e8dcc6' : '#46280a';",
    "  const line = dark ? '#ffffff22' : '#00000018';",
    chart('week', "['Mon', 'Tue', 'Wed', 'Thu', 'Fri']"),
    chart('month', "['Jan', 'Feb', 'Mar', 'Apr', 'May']"),
    '}',
    '</script>',
  ]);
}

/** Kind B: a legend and one chart, with top-level names of its own. */
function chartPage(seed: number, name: string, type: 'line' | 'bar'): string[] {
  const r = random(seed);
  const data = () => `[${times(12, () => 20 + r(400)).join(', ')}]`;
  return page(seed, 102_500, [
    '<div class="legend" style="display:flex;gap:16px">',
    ...['Rye', 'Wheat', 'Oats'].map(
      (kind) =>
        `<span style="display:inline-flex;align-items:center;gap:6px"><span style="width:10px;height:10px;border-radius:2px;background:rgb(${r(255)}, ${r(255)}, ${r(255)})"></span><span style="font-size:12px">${kind}</span></span>`,
    ),
    '</div>',
    `<div style="position:relative;height:280px"><canvas id="${name}-chart" role="img" aria-label="${sentence(r, 6)}">${sentence(r, 12)}</canvas></div>`,
    CHART_JS,
    '<script>',
    `const ${name}Rye = ${data()};`,
    `const ${name}Wheat = ${data()};`,
    `const ${name}Oats = ${data()};`,
    `new Chart(document.getElementById('${name}-chart'), {`,
    `  type: '${type}',`,
    '  data: {',
    `    labels: ${name}Rye.map((_, hour) => hour + ':00'),`,
    '    datasets: [',
    ...['Rye', 'Wheat', 'Oats'].map(
      (kind) => `      { label: '${kind}', data: ${name}${kind}, borderWidth: 2, tension: 0.3 },`,
    ),
    '    ],',
    '  },',
    '  options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } },',
    '});',
    '</script>',
  ]);
}

/** Markdown before, between and after the blocks: a heading, text, sometimes a table, a list. */
function prose(r: Random, title: string, paragraphs: number, rows = 0, vietnamese = false): string[] {
  return [
    `## ${title}`,
    '',
    ...times(paragraphs, () => [
      vietnamese ? times(2 + r(3), () => pick(r, VIETNAMESE)).join(' ') : `${sentence(r, 12)} **${label(r)}** and *${pick(r, THINGS)}* come next. ${sentence(r, 18)}`,
      '',
    ]).flat(),
    ...(rows ? markdownTable(r, rows, vietnamese) : []),
    ...times(4, () => `- ${sentence(r, 8)}`),
    '',
  ];
}

const EIGHT: Omit<Diagram, 'seed'>[] = [
  { boxes: 8, texts: 18, arrows: 6, firstLine: 10_400, mask: true, titleInside: true },
  { boxes: 10, texts: 18, arrows: 7, firstLine: 8_800, titleInside: true },
  { boxes: 6, texts: 13, arrows: 5, firstLine: 8_800, marker: true, compact: true, titleInside: true },
  { boxes: 3, texts: 7, arrows: 2, firstLine: 8_800, compact: true, titleInside: true },
  { boxes: 4, texts: 9, arrows: 3, firstLine: 8_800, marker: true, compact: true, titleInside: true },
  { boxes: 5, texts: 14, arrows: 4, firstLine: 8_800, marker: true, compact: true, titleInside: true },
  { boxes: 12, texts: 21, arrows: 9, firstLine: 11_000, mask: true, titleInside: true },
  { boxes: 4, texts: 22, arrows: 0, firstLine: 8_700, compact: true, titleInside: true },
];

const documents: Record<string, () => string[]> = {
  'embedded-diagram.md': () => {
    const r = random(1);
    return [
      '# One large diagram',
      '',
      ...prose(r, 'Before the diagram', 6),
      ...diagram({ seed: 10, boxes: 20, texts: 92, arrows: 26, firstLine: 9_300, marker: true, mask: true }),
      ...prose(r, 'After the diagram', 8, 8),
    ];
  },
  'embedded-diagrams.md': () => {
    const r = random(2);
    return [
      '# Tám sơ đồ của tiệm bánh',
      '',
      ...EIGHT.flatMap((shape, i) => [
        ...prose(r, `Sơ đồ ${i + 1}`, 22, 25, true),
        ...diagram({ seed: 20 + i, ...shape }),
      ]),
      ...prose(r, 'Kết thúc', 3, 0, true),
    ];
  },
  'embedded-page-tabs.md': () => {
    const r = random(3);
    return [
      '# A page with tabs',
      '',
      ...prose(r, 'Before the page', 8, 14),
      ...tabPage(30, 'plan'),
      ...prose(r, 'After the page', 10, 14),
    ];
  },
  'embedded-pages-charts.md': () => {
    const r = random(4);
    return [
      '# Four pages with a chart each',
      '',
      ...prose(r, 'Before the pages', 10, 26),
      ...['north', 'east', 'south', 'west'].flatMap((name, i) => [
        ...chartPage(40 + i, name, i % 2 ? 'bar' : 'line'),
        ...prose(r, `After the ${name} page`, 8, 20),
      ]),
    ];
  },
  'embedded-pages-tabs-twice.md': () => {
    const r = random(5);
    return [
      '# Two pages that use the same names',
      '',
      ...prose(r, 'Before the pages', 4),
      ...tabPage(50, 'spring'),
      ...prose(r, 'Between the pages', 4),
      ...tabPage(51, 'autumn'),
      ...prose(r, 'After the pages', 4),
    ];
  },
};

export const embeddedFiles = Object.keys(documents);

export function embeddedDocument(file: string): string {
  const make = documents[file];
  if (!make) throw new Error(`no generated fixture ${file}`);
  return make().join('\n');
}
