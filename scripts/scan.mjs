// Scans Claude Code transcripts and writes per-day token totals to public/usage.json.
// Days older than the transcript retention window are filled in from the
// stats cache that /stats keeps, which has less detail.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = process.env.CLAUDE_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects');
const STATS_CACHE = path.join(path.dirname(ROOT), 'stats-cache.json');
const OUT = path.join(import.meta.dirname, '..', 'public', 'usage.json');
const CONCURRENCY = 8;
const TOP_PROJECTS = 4;
const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

async function parseFile(file) {
  // A message with several content blocks is written once per block with the
  // same id and usage, so key by message id and let the last line win.
  const messages = new Map();
  const tools = new Map();
  let cwd = null;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!cwd) {
      const m = CWD_RE.exec(line);
      if (m) {
        try {
          cwd = JSON.parse(`"${m[1]}"`);
        } catch {}
      }
    }
    if (!line.includes('"usage"')) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = rec.message;
    const u = msg?.usage;
    if (rec.type !== 'assistant' || !u || !rec.timestamp || msg.model === '<synthetic>') continue;
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (block?.type === 'tool_use') tools.set(block.id, rec.timestamp);
    }
    messages.set(msg.id || rec.uuid, {
      ts: rec.timestamp,
      model: msg.model,
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
    });
  }
  let first = null;
  for (const m of messages.values()) if (!first || m.ts < first) first = m.ts;
  return { file, cwd, messages, tools, first };
}

async function pool(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i]);
      }
    }),
  );
  return results;
}

// Calendar day in the local timezone, as YYYY-MM-DD.
function localDay(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

if (!fs.existsSync(ROOT)) {
  console.error(`No transcripts found at ${ROOT}`);
  process.exit(1);
}

const started = Date.now();
const files = walk(ROOT);
const parsed = (await pool(files, parseFile)).filter((f) => f.messages.size);
// Resumed sessions copy earlier messages into a new file; walk files oldest
// first so each message is counted once.
parsed.sort((a, b) => a.first.localeCompare(b.first));

const home = os.homedir();
const split = (file) => path.relative(ROOT, file).split(path.sep);

// Name each project by the cwd its top-level transcripts ran in.
const projectNames = new Map();
for (const { file, cwd } of parsed) {
  const [dir, ...rest] = split(file);
  if (cwd && (!projectNames.has(dir) || rest.length === 1)) {
    projectNames.set(dir, cwd.replace(home, '~'));
  }
}

const seen = new Set();
const seenTools = new Set();
const days = new Map();

for (const { file, messages, tools } of parsed) {
  const [dir, first] = split(file);
  const project = projectNames.get(dir) || dir;
  // Subagent transcripts live under <session>/…, so they count as the parent session.
  const sessionId = `${dir}/${first.replace(/\.jsonl$/, '')}`;

  for (const [id, m] of messages) {
    if (seen.has(id)) continue;
    seen.add(id);
    const date = localDay(m.ts);
    let day = days.get(date);
    if (!day) {
      day = {
        date,
        messages: 0,
        toolCalls: 0,
        tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
        sessions: new Set(),
        models: {},
        projects: {},
      };
      days.set(date, day);
    }
    const total = m.input + m.output + m.cacheWrite + m.cacheRead;
    day.messages++;
    day.sessions.add(sessionId);
    for (const k in day.tokens) day.tokens[k] += m[k];
    day.models[m.model] = (day.models[m.model] || 0) + m.output;
    day.projects[project] = (day.projects[project] || 0) + total;
  }
  for (const [id, ts] of tools) {
    if (seenTools.has(id)) continue;
    seenTools.add(id);
    const day = days.get(localDay(ts));
    if (day) day.toolCalls++;
  }
}

const byValue = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]);
const sumValues = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
const exactDays = new Map(
  [...days.values()].map((d) => [
    d.date,
    {
      date: d.date,
      estimated: false,
      sessions: d.sessions.size,
      toolCalls: d.toolCalls,
      tokens: { ...d.tokens, unsplit: 0 },
      model: byValue(d.models)[0][0],
      projects: byValue(d.projects)
        .slice(0, TOP_PROJECTS)
        .map(([name, total]) => ({ name, total })),
    },
  ]),
);

// The stats cache keeps daily history after transcripts are cleaned up: activity
// counts for every day, and (for part of the range) one token total per model.
// It buckets by UTC day, so its days can be offset from ours by the UTC offset.
function historyDays() {
  let cache;
  try {
    cache = JSON.parse(fs.readFileSync(STATS_CACHE, 'utf8'));
  } catch {
    return { history: [], ratio: 1 };
  }
  const activity = new Map((cache.dailyActivity ?? []).map((d) => [d.date, d]));
  const tokens = new Map((cache.dailyModelTokens ?? []).map((d) => [d.date, d.tokensByModel]));

  // The cache counts a message's usage once per content block, so its totals
  // run high. Calibrate against the days we can also count exactly.
  const ratios = [];
  for (const [date, byModel] of tokens) {
    const exact = exactDays.get(date);
    const cached = sumValues(byModel);
    if (exact && cached) ratios.push(sumValues(exact.tokens) / cached);
  }
  ratios.sort((a, b) => a - b);
  const ratio = ratios.length ? Math.min(1, ratios[Math.floor(ratios.length / 2)]) : 1;

  // Per-day token totals only start partway through the history, but the
  // lifetime per-model totals cover all of it. Spread what the daily totals
  // miss over the earlier days that only have activity, by message count.
  const leftover = {};
  for (const [model, u] of Object.entries(cache.modelUsage ?? {})) {
    leftover[model] =
      (u.inputTokens || 0) + (u.outputTokens || 0) +
      (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0);
  }
  for (const byModel of tokens.values()) {
    for (const [model, n] of Object.entries(byModel)) leftover[model] = (leftover[model] || 0) - n;
  }
  const gapTotal = Object.values(leftover).reduce((a, n) => a + Math.max(0, n), 0);
  const gapModel = byValue(leftover)[0]?.[0] ?? null;
  const firstTokenDay = [...tokens.keys()].sort()[0] ?? '9999';
  const gapDays = [...activity.values()].filter((a) => a.date < firstTokenDay && !tokens.has(a.date));
  const gapMessages = gapDays.reduce((n, a) => n + (a.messageCount || 0), 0);
  const gapShare = (date) => {
    const a = activity.get(date);
    if (!gapMessages || date >= firstTokenDay || !a) return 0;
    return (gapTotal * (a.messageCount || 0)) / gapMessages;
  };

  const history = [];
  for (const date of new Set([...activity.keys(), ...tokens.keys()])) {
    const byModel = tokens.get(date);
    const estimate = Math.round((byModel ? sumValues(byModel) : gapShare(date)) * ratio);
    const exact = exactDays.get(date);
    // Keep the exact count unless most of that day's transcripts are already gone.
    if (exact && sumValues(exact.tokens) * 1.5 >= estimate) continue;
    const a = activity.get(date);
    history.push({
      date,
      estimated: true,
      sessions: Math.max(a?.sessionCount ?? 0, exact?.sessions ?? 0),
      toolCalls: Math.max(a?.toolCallCount ?? 0, exact?.toolCalls ?? 0),
      tokens: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, unsplit: estimate },
      model: byModel ? byValue(byModel)[0][0] : estimate ? gapModel : null,
      projects: [],
    });
  }
  return { history, ratio };
}

const { history, ratio } = historyDays();
for (const d of history) exactDays.set(d.date, d);
const result = [...exactDays.values()].sort((a, b) => a.date.localeCompare(b.date));

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), days: result }));

const total = result.reduce((n, d) => n + sumValues(d.tokens), 0);
console.log(
  `Scanned ${files.length} files in ${((Date.now() - started) / 1000).toFixed(1)}s: ` +
    `${result.length} active days` +
    (result.length ? ` (${result[0].date} to ${result.at(-1).date})` : '') +
    `, ${history.length} from the stats cache (token scale ${ratio.toFixed(2)})` +
    `, ${total.toLocaleString()} tokens`,
);
