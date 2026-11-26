// Renders public/usage.json as a static SVG card for a GitHub README:
// headline totals plus a contribution-style heatmap of daily tokens.
// Only aggregate numbers go into the card, never project names.
//
//   node scripts/widget.mjs [--out path/to/tokens.svg] [--weeks 53]
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const SRC = path.join(import.meta.dirname, '..', 'public', 'usage.json');
const OUT = path.resolve(opt('out', path.join(import.meta.dirname, '..', 'widget', 'tokens.svg')));
const WEEKS = Number(opt('weeks', 53));

let usage;
try {
  usage = JSON.parse(fs.readFileSync(SRC, 'utf8'));
} catch {
  console.error(`Can't read ${SRC}. Run npm run scan first.`);
  process.exit(1);
}

const sum = (t) => t.input + t.output + t.cacheWrite + t.cacheRead + (t.unsplit || 0);
const byDate = new Map(usage.days.map((d) => [d.date, d]));
const pad = (n) => String(n).padStart(2, '0');
const iso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmt = (n) => {
  for (const [div, s] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) {
    if (n >= div) return `${(n / div).toFixed(n / div >= 100 ? 0 : 1)}${s}`;
  }
  return String(n);
};

// Grid ends on the week containing today; columns are weeks, rows Sun..Sat.
const today = new Date();
today.setHours(0, 0, 0, 0);
const start = new Date(today);
start.setDate(start.getDate() - today.getDay() - (WEEKS - 1) * 7);

const cells = [];
for (let d = new Date(start), i = 0; d <= today; d.setDate(d.getDate() + 1), i++) {
  const day = byDate.get(iso(d));
  cells.push({
    date: iso(d),
    col: Math.floor(i / 7),
    row: d.getDay(),
    month: d.getMonth(),
    first: d.getDate() === 1,
    tokens: day ? sum(day.tokens) : 0,
    active: !!day,
  });
}

// Bucket active days by quartile so one huge day doesn't wash out the rest.
const sorted = cells.filter((c) => c.tokens).map((c) => c.tokens).sort((a, b) => a - b);
const q = (p) => sorted[Math.floor(p * (sorted.length - 1))] ?? 0;
const cuts = [q(0.25), q(0.5), q(0.75)];
const level = (c) => (!c.active ? 0 : !c.tokens ? 1 : 1 + cuts.filter((x) => c.tokens > x).length);

// Headline numbers.
const all = usage.days.reduce((n, d) => n + sum(d.tokens), 0);
const since = new Date(today);
since.setDate(since.getDate() - 29);
const last30 = usage.days.filter((d) => d.date >= iso(since)).reduce((n, d) => n + sum(d.tokens), 0);
const sessions = usage.days.reduce((n, d) => n + d.sessions, 0);
let streak = 0;
for (const d = new Date(today); byDate.has(iso(d)); d.setDate(d.getDate() - 1)) streak++;
if (!streak) {
  // Today may simply not have started yet; count back from yesterday.
  for (const d = new Date(today.getTime() - 864e5); byDate.has(iso(d)); d.setDate(d.getDate() - 1)) streak++;
}
const stats = [
  ['Total tokens', fmt(all)],
  ['Last 30 days', fmt(last30)],
  ['Sessions', sessions.toLocaleString('en-US')],
  ['Active days', String(usage.days.length)],
  ['Streak', `${streak}d`],
];

// Layout.
const CELL = 10, GAP = 3, STEP = CELL + GAP;
const PADX = 20, GRID_X = PADX + 26, GRID_Y = 118;
const W = Math.max(GRID_X + WEEKS * STEP - GAP + PADX, 520);
const H = GRID_Y + 7 * STEP - GAP + 34;
const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const statW = (W - 2 * PADX) / stats.length;
const statSvg = stats
  .map(
    ([label, value], i) =>
      `<g transform="translate(${PADX + i * statW},66)"><text class="v">${value}</text>` +
      `<text class="l" y="18">${label}</text></g>`,
  )
  .join('');

// Label each column that contains the 1st of a month, plus the first column
// when the next label is far enough away not to collide.
const labels = cells.filter((c) => c.first).map((c) => ({ col: c.col, month: c.month }));
if (!labels.length || labels[0].col >= 3) labels.unshift({ col: 0, month: cells[0].month });
const monthSvg = labels
  .map((l) => `<text class="m" x="${GRID_X + l.col * STEP}" y="${GRID_Y - 6}">${MONTHS[l.month]}</text>`)
  .join('');

const daySvg = ['Mon', 'Wed', 'Fri']
  .map((d, i) => `<text class="m" x="${PADX}" y="${GRID_Y + (1 + 2 * i) * STEP + CELL - 1}">${d}</text>`)
  .join('');

const cellSvg = cells
  .map(
    (c) =>
      `<rect class="c${level(c)}" x="${GRID_X + c.col * STEP}" y="${GRID_Y + c.row * STEP}" ` +
      `width="${CELL}" height="${CELL}" rx="2"><title>${c.date}: ${c.active ? fmt(c.tokens) + ' tokens' : 'no activity'}</title></rect>`,
  )
  .join('');

const legendX = W - PADX - 5 * STEP - 30;
const legendY = H - 18;
const legendSvg =
  `<text class="m" x="${legendX - 6}" y="${legendY + CELL - 1}" text-anchor="end">Less</text>` +
  [0, 1, 2, 3, 4]
    .map((l) => `<rect class="c${l}" x="${legendX + l * STEP}" y="${legendY}" width="${CELL}" height="${CELL}" rx="2"/>`)
    .join('') +
  `<text class="m" x="${legendX + 5 * STEP + 3}" y="${legendY + CELL - 1}">More</text>`;

const updated = esc(`Updated ${iso(new Date(usage.generatedAt))}`);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Claude Code token usage: ${fmt(all)} tokens">
<style>
  text { font: 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; fill: #59636e; }
  .bg { fill: #ffffff; stroke: #d1d9e0; }
  .t { font-size: 15px; font-weight: 600; fill: #1f2328; }
  .v { font-size: 20px; font-weight: 600; fill: #1f2328; }
  .l, .m { font-size: 11px; }
  .c0 { fill: #eff2f5; } .c1 { fill: #ffd9bf; } .c2 { fill: #ffb27f; } .c3 { fill: #ff8a3d; } .c4 { fill: #e85d04; }
  @media (prefers-color-scheme: dark) {
    text { fill: #9198a1; }
    .bg { fill: #16181a; stroke: #2c2f32; }
    .t, .v { fill: #f0f6fc; }
    .c0 { fill: #232628; } .c1 { fill: #4a2a14; } .c2 { fill: #8a4211; } .c3 { fill: #c85a0e; } .c4 { fill: #ff6d10; }
  }
</style>
<rect class="bg" x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="6"/>
<text class="t" x="${PADX}" y="30">Claude Code tokens</text>
<text class="m" x="${W - PADX}" y="30" text-anchor="end">${updated}</text>
${statSvg}
${monthSvg}${daySvg}
${cellSvg}
${legendSvg}
</svg>
`;

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, svg);
console.log(`Wrote ${OUT} (${fmt(all)} tokens, ${usage.days.length} active days)`);
