#!/usr/bin/env node
/**
 * Exports a case's session log for analysis.
 *
 *   npm run export -- <case>        (from control/)
 *
 * Reads cases/<case>/session.jsonl and writes to cases/<case>/export/:
 *   timeline.csv   one row per event
 *   timeline.html  one block per turn, self-contained (sketches embedded)
 */
const fs   = require("fs");
const path = require("path");

const ROOT   = path.join(__dirname, "..", "..");
const PARAMS = ["fidelity", "autonomy", "clarification", "explanations"];
const PARAM_COLORS = { fidelity: "#f97316", autonomy: "#8b5cf6", clarification: "#0ea5e9", explanations: "#10b981" };
const CHANGE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function usage(msg) {
  if (msg) console.error(msg);
  console.error("Usage: npm run export -- <case>     e.g. npm run export -- case-02");
  process.exit(1);
}

const caseId = process.argv[2];
if (!caseId) usage();
if (!/^[\w.-]+$/.test(caseId)) usage(`Invalid case name: ${caseId}`);
const caseDir = path.join(ROOT, "cases", caseId);
const logFile = path.join(caseDir, "session.jsonl");
if (!fs.existsSync(logFile)) usage(`No session log at ${path.relative(ROOT, logFile)}`);

// ---------------------------------------------------------------- read

const events = [];
fs.readFileSync(logFile, "utf8").split("\n").forEach((line, i) => {
  if (!line.trim()) return;
  try {
    events.push(JSON.parse(line));
  } catch {
    console.warn(`Skipping malformed line ${i + 1}`);
  }
});

// ---------------------------------------------------------------- derive rows

/** Parameter values as known at each event: prompt snapshots, updated by panel changes. */
const current = Object.fromEntries(PARAMS.map(p => [p, null]));

function detailOf(e) {
  switch (e.event) {
    case "session_start": return e.source ? `source: ${e.source}` : "";
    case "session_end":   return e.reason ? `reason: ${e.reason}` : "";
    case "subagent_end":  return e.agent_type || "";
    case "notification":  return e.kind || "";
    case "tool": {
      const parts = [e.tool];
      if (e.summary) parts.push(e.summary);
      if (e.change) parts.push(Object.entries(e.change).map(([k, v]) => `${k}=${v}`).join(" "));
      return parts.join(" · ");
    }
    case "panel":
      if (e.param) return `${e.param} → ${e.value} (${e.source}${e.raw != null ? `, raw ${e.raw}` : ""})`;
      return [e.source, e.midi_event, e.port].filter(Boolean).join(" ");
    case "sketch":   return e.original || "";
    case "turn_end": return [e.transcript && `transcript: ${e.transcript}`, e.snapshot_error, e.transcript_error].filter(Boolean).join(" · ");
    default:         return "";
  }
}

const rows = events.map(e => {
  if (e.event === "prompt" && e.panel && e.panel.params) Object.assign(current, e.panel.params);
  if (e.event === "panel" && e.param && PARAMS.includes(e.param)) current[e.param] = e.value;
  return {
    turn: e.turn ?? "",
    time: e.ts || "",
    event: e.event || "",
    prompt: e.event === "prompt" ? e.prompt || "" : "",
    ...Object.fromEntries(PARAMS.map(p => [p, current[p] ?? ""])),
    sketches_announced: (e.sketches_announced || []).join("; "),
    sketches_read: e.event === "tool" && e.sketch_read ? e.file : "",
    files_changed: e.event === "tool" && CHANGE_TOOLS.has(e.tool) && e.file ? e.file : "",
    decisions: e.event === "decision" ? `MDR-${e.mdr}: ${e.title}` : "",
    snapshot: e.snapshot || "",
    detail: detailOf(e),
  };
});

// ---------------------------------------------------------------- CSV

const COLUMNS = ["turn", "time", "event", "prompt", ...PARAMS, "sketches_announced", "sketches_read",
  "files_changed", "decisions", "snapshot", "detail"];

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const outDir = path.join(caseDir, "export");
fs.mkdirSync(outDir, { recursive: true });
const csv = [COLUMNS.join(","), ...rows.map(r => COLUMNS.map(c => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
// BOM so Excel opens UTF-8 (å, ä, ö) correctly
fs.writeFileSync(path.join(outDir, "timeline.csv"), "﻿" + csv, "utf8");

// ---------------------------------------------------------------- HTML

const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const time = ts => (ts ? new Date(ts).toLocaleString("sv-SE") : "");

/** Embed an image as a data URI so the page is self-contained. */
function dataUri(relPath) {
  try {
    const abs = path.join(ROOT, relPath);
    const ext = path.extname(abs).toLowerCase();
    const mime = ext === ".png" ? "image/png" : "image/jpeg";
    return `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}`;
  } catch {
    return null;
  }
}

// Group events by turn (turn 0 = before the first prompt)
const turns = new Map();
for (const e of events) {
  const t = Number.isInteger(e.turn) ? e.turn : 0;
  if (!turns.has(t)) turns.set(t, []);
  turns.get(t).push(e);
}

function turnBlock(turn, evs) {
  const prompt = evs.find(e => e.event === "prompt");
  const end = [...evs].reverse().find(e => e.event === "turn_end");
  const read = new Set(evs.filter(e => e.event === "tool" && e.sketch_read).map(e => e.file));
  const announced = prompt ? prompt.sketches_announced || [] : [];
  const captured = evs.filter(e => e.event === "sketch").map(e => e.path);
  const sketchPaths = [...new Set([...announced, ...read, ...captured])];
  const changed = [...new Set(evs.filter(e => e.event === "tool" && CHANGE_TOOLS.has(e.tool) && e.file).map(e => e.file))];
  const decisions = evs.filter(e => e.event === "decision");
  const panelChanges = evs.filter(e => e.event === "panel" && e.param);
  const tools = evs.filter(e => e.event === "tool");

  const params = prompt && prompt.panel ? prompt.panel.params || {} : {};
  const raw = prompt && prompt.panel ? prompt.panel.raw || {} : {};

  const pills = PARAMS.map(p => `
      <span class="pill" style="--c:${PARAM_COLORS[p]}">${esc(p)} <b>${esc(params[p] ?? "–")}</b>${
        raw[p] != null ? `<small>raw ${esc(raw[p])}</small>` : ""}</span>`).join("");

  const sketches = sketchPaths.map(p => {
    const src = dataUri(p);
    const tags = [announced.includes(p) && "announced", read.has(p) && "read", captured.includes(p) && "captured"].filter(Boolean);
    return `<figure>${src ? `<img src="${src}" alt="">` : `<div class="missing">missing</div>`}
        <figcaption>${esc(path.basename(p))}<br>${tags.map(t => `<span class="tag ${t}">${t}</span>`).join(" ")}</figcaption></figure>`;
  }).join("");

  const list = (title, items) => items.length ? `<h3>${title}</h3><ul>${items.join("")}</ul>` : "";

  return `
  <section class="turn">
    <header>
      <h2>${turn === 0 ? "Before first prompt" : `Turn ${turn}`}</h2>
      <span class="meta">${esc(time(prompt ? prompt.ts : evs[0].ts))}${end && end.snapshot ? ` · snapshot <code>${esc(end.snapshot)}</code>` : ""}</span>
    </header>
    ${prompt ? `<blockquote>${esc(prompt.prompt)}</blockquote><div class="pills">${pills}</div>` : ""}
    ${sketches ? `<h3>Sketches</h3><div class="sketches">${sketches}</div>` : ""}
    ${list("Panel changes", panelChanges.map(e => `<li>${esc(time(e.ts))} — ${esc(e.param)} → <b>${esc(e.value)}</b> (${esc(e.source)})</li>`))}
    ${list("Files changed", changed.map(f => `<li><code>${esc(f)}</code></li>`))}
    ${list("Decisions", decisions.map(e => `<li><b>MDR-${esc(e.mdr)}</b> ${esc(e.title)} <span class="dim">— ${esc(e.type)} · ${esc(e.derivation)}</span></li>`))}
    ${tools.length ? `<p class="dim">${tools.length} tool call${tools.length > 1 ? "s" : ""}: ${esc([...new Set(tools.map(t => t.tool))].join(", "))}</p>` : ""}
  </section>`;
}

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Session timeline — ${esc(caseId)}</title>
<style>
  body { margin: 0; background: #f5f4f0; color: #1f2937; font: 14px/1.55 system-ui, "Segoe UI", sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 32px 16px 64px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .dim, .meta { color: #4b5563; }
  .turn { background: #fff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 18px 20px; margin: 16px 0; }
  .turn header { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }
  h2 { font-size: 16px; margin: 0; }
  h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; margin: 16px 0 6px; }
  blockquote { margin: 12px 0; padding: 10px 14px; background: #f9fafb; border-left: 3px solid #111827; white-space: pre-wrap; }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill { border: 1px solid var(--c); color: #1f2937; border-radius: 999px; padding: 2px 10px; font-size: 12px; }
  .pill b { color: var(--c); }
  .pill small { color: #6b7280; margin-left: 6px; }
  .sketches { display: flex; flex-wrap: wrap; gap: 12px; }
  figure { margin: 0; width: 180px; }
  figure img { width: 180px; height: 135px; object-fit: cover; border-radius: 10px; border: 1px solid #e5e7eb; display: block; }
  .missing { width: 180px; height: 135px; display: grid; place-items: center; background: #f3f4f6; border-radius: 10px; color: #6b7280; }
  figcaption { font-size: 11px; color: #4b5563; margin-top: 4px; word-break: break-all; }
  .tag { display: inline-block; border-radius: 6px; padding: 0 6px; font-size: 11px; background: #e5e7eb; color: #1f2937; }
  .tag.announced { background: #dbeafe; }
  .tag.read { background: #dcfce7; }
  ul { margin: 0; padding-left: 20px; }
  code { font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>Session timeline — ${esc(caseId)}</h1>
  <p class="dim">${events.length} events · ${[...turns.keys()].filter(t => t > 0).length} turns · exported ${esc(time(new Date().toISOString()))}</p>
  ${[...turns.entries()].sort((a, b) => a[0] - b[0]).map(([t, evs]) => turnBlock(t, evs)).join("\n")}
</main>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, "timeline.html"), html, "utf8");

console.log(`Exported ${events.length} events (${turns.size} turn blocks) to ${path.relative(ROOT, outDir)}/`);
console.log("  timeline.csv\n  timeline.html");
