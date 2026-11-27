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

// ---------------------------------------------------------------- agent replies

// Claude Code's own transcripts (copied by the session log at every turn end).
// Subagent (sidechain) entries are left out: the participant never saw them.
const transcripts = new Map();  // session_id -> [user/assistant entries]
try {
  const dir = path.join(caseDir, "transcripts");
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".jsonl"))) {
    const entries = [];
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if ((e.type === "user" || e.type === "assistant") && !e.isSidechain && e.message) entries.push(e);
    }
    transcripts.set(path.basename(f, ".jsonl"), entries);
  }
} catch { /* no transcripts in this case */ }

// The copy is made at each turn end, so a turn that never ended (interrupted,
// window closed) is missing from it. Claude Code's own transcript on this
// computer may still have it: use that when it is more complete.
{
  const projects = path.join(require("os").homedir(), ".claude", "projects");
  const sessions = new Set(events.map(e => e.session_id).filter(Boolean));
  let dirs = [];
  try { dirs = fs.readdirSync(projects); } catch { /* not on the machine the study ran on */ }
  for (const sid of sessions) {
    for (const d of dirs) {
      const file = path.join(projects, d, `${sid}.jsonl`);
      if (!fs.existsSync(file)) continue;
      const entries = [];
      for (const line of fs.readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if ((e.type === "user" || e.type === "assistant") && !e.isSidechain && e.message) entries.push(e);
        } catch { /* partial line */ }
      }
      if (entries.length > (transcripts.get(sid) || []).length) transcripts.set(sid, entries);
    }
  }
}

/** Text the participant typed, or null for tool results, injected context etc. */
function typedText(e) {
  if (e.type !== "user" || e.isMeta) return null;
  const c = e.message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c) || c.some(b => b.type === "tool_result")) return null;
  const t = c.filter(b => b.type === "text").map(b => b.text).join("\n");
  return t || null;
}

const usedEntries = new Map();  // session_id -> Set of matched entry indexes

/** Where a logged prompt is in its transcript: same text close in time, or else the closest typed entry. */
function findPrompt(entries, used, prompt) {
  const at = Date.parse(prompt.ts);
  const text = String(prompt.prompt || "").trim();
  let best = -1, bestScore = Infinity;
  entries.forEach((e, i) => {
    if (used.has(i)) return;
    const typed = typedText(e);
    if (typed == null) return;
    const dt = at - Date.parse(e.timestamp);  // the hook reaches the server just after the transcript entry
    if (dt < -5000 || dt > 60000) return;
    const score = Math.abs(dt) + (typed.trim() === text ? 0 : 1e6);
    if (score < bestScore) { best = i; bestScore = score; }
  });
  return best;
}

/**
 * What the agent said in reply to a prompt: its text blocks, the questions it
 * asked with AskUserQuestion (and the answers), and how many tools it used.
 * Returns null when the transcript does not cover the prompt.
 */
function replyTo(prompt) {
  const entries = transcripts.get(prompt.session_id);
  if (!entries) return null;
  if (!usedEntries.has(prompt.session_id)) usedEntries.set(prompt.session_id, new Set());
  const used = usedEntries.get(prompt.session_id);
  const start = findPrompt(entries, used, prompt);
  if (start < 0) return null;
  used.add(start);

  const texts = [], questions = new Map();
  let tools = 0;
  for (let i = start + 1; i < entries.length; i++) {
    const e = entries[i];
    if (typedText(e) != null) break;  // the participant's next prompt
    const content = Array.isArray(e.message.content) ? e.message.content : [];
    for (const b of content) {
      if (e.type === "assistant" && b.type === "text" && b.text.trim()) texts.push({ ts: e.timestamp, text: b.text.trim() });
      if (e.type === "assistant" && b.type === "tool_use") {
        tools++;
        if (b.name === "AskUserQuestion") {
          const qs = (b.input && Array.isArray(b.input.questions) ? b.input.questions : []).map(q => q.question).filter(Boolean);
          questions.set(b.id, { ts: e.timestamp, questions: qs, answer: null });
        }
      }
      if (e.type === "user" && b.type === "tool_result" && questions.has(b.tool_use_id)) {
        const c = b.content;
        questions.get(b.tool_use_id).answer = typeof c === "string" ? c
          : Array.isArray(c) ? c.filter(x => x.type === "text").map(x => x.text).join("\n") : "";
      }
    }
  }
  return { texts, questions: [...questions.values()], tools };
}

const replies = new Map();  // prompt event -> reply (or null)
for (const e of events) if (e.event === "prompt") replies.set(e, replyTo(e));

const finalText = reply => (reply && reply.texts.length ? reply.texts[reply.texts.length - 1].text : "");

// ---------------------------------------------------------------- decision log

/** Every MDR in decisions.md with all its "**Field**: value" lines (values may continue on following lines). */
function readDecisionLog() {
  let raw;
  try { raw = fs.readFileSync(path.join(caseDir, "decisions.md"), "utf8"); } catch { return new Map(); }
  const mdrs = new Map();
  for (const block of raw.split(/^## MDR-/m).slice(1)) {
    const lines = block.split(/\r?\n/);
    const head = lines[0].match(/^(\d+):?\s*(.*)$/);
    if (!head) continue;
    const fields = [];
    let cur = null;
    for (const line of lines.slice(1)) {
      const m = line.match(/^\*\*(.+?)\*\*:\s*(.*)$/);
      if (m) { cur = { key: m[1].trim(), value: m[2].trim() }; fields.push(cur); continue; }
      if (cur && line.trim() && !/^(#|<!--|---)/.test(line.trim())) cur.value += (cur.value ? "\n" : "") + line.trim();
    }
    mdrs.set(head[1], { id: head[1], title: head[2].trim(), fields });
  }
  return mdrs;
}

const decisionLog = readDecisionLog();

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

const promptOfTurn = new Map(events.filter(e => e.event === "prompt").map(e => [e.turn, e]));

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
    agent_reply: e.event === "turn_end" ? finalText(promptOfTurn.get(e.turn) && replies.get(promptOfTurn.get(e.turn))) : "",
    detail: detailOf(e),
  };
});

// ---------------------------------------------------------------- CSV

const COLUMNS = ["turn", "time", "event", "prompt", ...PARAMS, "sketches_announced", "sketches_read",
  "files_changed", "decisions", "snapshot", "agent_reply", "detail"];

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
const turnEnds = new Map();  // turn -> last turn_end
for (const e of events) if (e.event === "turn_end") turnEnds.set(e.turn, e);

// Panel changes and photos taken after a reply prepare the next prompt: show
// them at the top of that turn rather than at the bottom of the previous one.
// Before the first prompt (turn 0) counts the same way.
const lastTurn = Math.max(0, ...turns.keys());
function placeOf(e) {
  const t = Number.isInteger(e.turn) ? e.turn : 0;
  const end = turnEnds.get(t);
  const afterReply = t === 0 || (end && Date.parse(e.ts) >= Date.parse(end.ts));
  if (!afterReply) return { turn: t, slot: "during" };
  return t < lastTurn ? { turn: t + 1, slot: "before" } : { turn: t, slot: "after" };
}

// Fader movements in quick succession form one adjustment ("autonomy 2 → 4").
const BURST_GAP_MS = 10000;
const bursts = [];  // { turn, slot, start, end, sources, changes: Map(param -> { from, to, moves }) }
{
  const state = Object.fromEntries(PARAMS.map(p => [p, null]));
  let open = null;
  for (const e of events) {
    if (e.event === "prompt" && e.panel && e.panel.params) Object.assign(state, e.panel.params);
    if (e.event !== "panel" || !e.param) continue;
    const place = placeOf(e);
    const ts = Date.parse(e.ts);
    if (!open || open.turn !== place.turn || open.slot !== place.slot || ts - open.end > BURST_GAP_MS) {
      open = { ...place, start: ts, end: ts, sources: new Set(), changes: new Map() };
      bursts.push(open);
    }
    open.end = ts;
    open.sources.add(e.source || "?");
    const from = e.previous ?? state[e.param];
    if (!open.changes.has(e.param)) open.changes.set(e.param, { from, to: e.value, moves: 0 });
    const c = open.changes.get(e.param);
    c.to = e.value;
    c.moves++;
    state[e.param] = e.value;
  }
}

const sketchesPlaced = new Map();  // turn -> sketch events shown there
for (const e of events) {
  if (e.event !== "sketch") continue;
  const { turn } = placeOf(e);
  if (!sketchesPlaced.has(turn)) sketchesPlaced.set(turn, []);
  sketchesPlaced.get(turn).push(e);
}

const clock = ts => new Date(ts).toLocaleTimeString("sv-SE");
function duration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor(s / 60) % 60).padStart(2, "0")} min`;
}

function burstItem(b) {
  const parts = [...b.changes.entries()].map(([p, c]) => {
    const moved = c.moves > 1 ? ` <span class="dim">(${c.moves} steps)</span>` : "";
    const change = c.from == null ? `set to <b>${esc(c.to)}</b>`
      : c.from === c.to ? `adjusted, back to <b>${esc(c.to)}</b>`
      : `${esc(c.from)} → <b>${esc(c.to)}</b>`;
    return `<span style="color:${PARAM_COLORS[p] || "inherit"}">${esc(p)}</span> ${change}${moved}`;
  });
  return `<li>${esc(clock(b.start))} — ${parts.join(" · ")} <span class="dim">(${esc([...b.sources].join(", "))})</span></li>`;
}

function decisionCard(e) {
  const mdr = decisionLog.get(e.mdr);
  const fields = mdr ? mdr.fields : [
    { key: "Type", value: e.type || "" }, { key: "Derivation", value: e.derivation || "" }, { key: "Decision", value: e.decision || "" },
  ];
  const get = k => (fields.find(f => f.key.toLowerCase() === k) || {}).value || "";
  const rest = fields.filter(f => !["type", "derivation"].includes(f.key.toLowerCase()) && f.value && f.value !== "—");
  const type = get("type"), deriv = get("derivation");
  return `<article class="mdr">
      <h4>MDR-${esc(e.mdr)} <span>${esc(mdr ? mdr.title : e.title)}</span></h4>
      <div>${type ? `<span class="tag">${esc(type)}</span>` : ""}${deriv ? ` <span class="tag deriv-${esc(deriv.toLowerCase())}">${esc(deriv)}</span>` : ""}</div>
      <dl>${rest.map(f => `<dt>${esc(f.key)}${
        // Older logs: the agent's own after-the-fact explanation, not a record of what drove the choice
        f.key.toLowerCase() === "rationale" ? " (post hoc)" : ""}</dt><dd>${esc(f.value)}</dd>`).join("")}</dl>
    </article>`;
}

function replySection(prompt) {
  if (!prompt) return "";
  const reply = replies.get(prompt);
  if (!reply) return `<h3>Agent reply</h3><p class="dim">Not in the copied transcript (the turn may not have finished).</p>`;
  const asked = reply.questions.map(q => `<div class="asked"><b>Agent asked:</b> ${esc(q.questions.join(" / "))}${
    q.answer != null ? `<br><b>Answer:</b> ${esc(q.answer)}` : ""}</div>`).join("");
  if (!reply.texts.length) return `<h3>Agent reply</h3>${asked}<p class="dim">No text, ${reply.tools} tool calls.</p>`;
  const last = reply.texts[reply.texts.length - 1];
  const earlier = reply.texts.slice(0, -1);
  return `<h3>Agent reply</h3>${asked}
    ${earlier.length ? `<details><summary>${earlier.length} earlier message${earlier.length > 1 ? "s" : ""} while working</summary>${
      earlier.map(t => `<div class="interim"><span class="dim">${esc(clock(t.ts))}</span> ${esc(t.text)}</div>`).join("")}</details>` : ""}
    <div class="reply">${esc(last.text)}</div>`;
}

function turnBlock(turn, evs) {
  // Turn 0 holds only what happened before the first prompt, which is shown in turn 1
  if (turn === 0 && lastTurn > 0) return "";

  const prompt = evs.find(e => e.event === "prompt");
  const end = turnEnds.get(turn);
  const read = new Set(evs.filter(e => e.event === "tool" && e.sketch_read).map(e => e.file));
  const announced = prompt ? prompt.sketches_announced || [] : [];
  const captured = (sketchesPlaced.get(turn) || []).map(e => e.path);
  const sketchPaths = [...new Set([...announced, ...read, ...captured])];
  const changed = [...new Set(evs.filter(e => e.event === "tool" && CHANGE_TOOLS.has(e.tool) && e.file).map(e => e.file))];
  const decisions = evs.filter(e => e.event === "decision");
  const tools = evs.filter(e => e.event === "tool");
  const turnBursts = slot => bursts.filter(b => b.turn === turn && b.slot === slot);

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

  const prevEnd = turnEnds.get(turn - 1);
  const timing = [
    prompt && prevEnd && `${duration(Date.parse(prompt.ts) - Date.parse(prevEnd.ts))} after previous reply`,
    prompt && end && `agent worked ${duration(Date.parse(end.ts) - Date.parse(prompt.ts))}`,
  ].filter(Boolean).join(" · ");

  return `
  <section class="turn">
    <header>
      <h2>${prompt ? `Turn ${turn}` : "Before first prompt"}</h2>
      <span class="meta">${esc(time(prompt ? prompt.ts : evs[0].ts))}${end && end.snapshot ? ` · snapshot <code>${esc(end.snapshot)}</code>` : ""}</span>
    </header>
    ${timing ? `<p class="dim timing">${esc(timing)}</p>` : ""}
    ${list("Panel before this prompt", turnBursts("before").map(burstItem))}
    ${prompt ? `<blockquote>${esc(prompt.prompt)}</blockquote><div class="pills">${pills}</div>` : ""}
    ${sketches ? `<h3>Sketches</h3><div class="sketches">${sketches}</div>` : ""}
    ${list(end ? "Panel changes while the agent worked" : "Panel changes after this prompt (the turn never ended)", turnBursts("during").map(burstItem))}
    ${replySection(prompt)}
    ${list("Files changed", changed.map(f => `<li><code>${esc(f)}</code></li>`))}
    ${decisions.length ? `<h3>Decisions (${decisions.length})</h3>${decisions.map(decisionCard).join("")}` : ""}
    ${tools.length ? `<p class="dim">${tools.length} tool call${tools.length > 1 ? "s" : ""}: ${esc([...new Set(tools.map(t => t.tool))].join(", "))}</p>` : ""}
    ${list("Panel after the last reply", turnBursts("after").map(burstItem))}
  </section>`;
}

// MDRs in decisions.md that no turn logged (written before logging started, or after the last turn ended)
const loggedMdrs = new Set(events.filter(e => e.event === "decision").map(e => e.mdr));
const unloggedMdrs = [...decisionLog.values()].filter(m => !loggedMdrs.has(m.id));
function unloggedBlock() {
  if (!unloggedMdrs.length) return "";
  return `
  <section class="turn">
    <header><h2>Decisions not tied to a turn</h2></header>
    <p class="dim">In decisions.md but not logged during a turn: written before session logging started, or after the last turn ended.</p>
    ${unloggedMdrs.map(m => decisionCard({ mdr: m.id, title: m.title })).join("")}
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
  .timing { margin: 4px 0 0; font-size: 12px; }
  .reply { white-space: pre-wrap; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 14px; }
  details { margin: 0 0 8px; }
  summary { cursor: pointer; color: #4b5563; font-size: 12px; }
  .interim { white-space: pre-wrap; border-left: 2px solid #e5e7eb; padding: 2px 10px; margin: 6px 0; font-size: 13px; }
  .asked { background: #fef9c3; border-radius: 10px; padding: 8px 12px; margin: 0 0 8px; white-space: pre-wrap; }
  .mdr { border: 1px solid #e5e7eb; border-radius: 12px; padding: 10px 14px; margin: 8px 0; }
  .mdr h4 { margin: 0 0 4px; font-size: 14px; }
  .mdr h4 span { font-weight: 500; }
  .mdr dl { margin: 6px 0 0; display: grid; grid-template-columns: max-content 1fr; gap: 2px 12px; }
  .mdr dt { color: #4b5563; font-size: 12px; padding-top: 1px; }
  .mdr dd { margin: 0; white-space: pre-wrap; }
  .tag.deriv-autonomous { background: #fee2e2; }
  .tag.deriv-interpretation { background: #fef3c7; }
  .tag.deriv-direct { background: #dcfce7; }
  code { font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>Session timeline — ${esc(caseId)}</h1>
  <p class="dim">${events.length} events · ${[...turns.keys()].filter(t => t > 0).length} turns · exported ${esc(time(new Date().toISOString()))}</p>
  ${[...turns.entries()].sort((a, b) => a[0] - b[0]).map(([t, evs]) => turnBlock(t, evs)).join("\n")}
  ${unloggedBlock()}
</main>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, "timeline.html"), html, "utf8");

console.log(`Exported ${events.length} events (${turns.size} turn blocks) to ${path.relative(ROOT, outDir)}/`);
console.log("  timeline.csv\n  timeline.html");
