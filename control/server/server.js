const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { createNewCase } = require("../scripts/new-case");
const { startMidiPanel } = require("./midi-panel");
const { startSketchInbox } = require("./sketch-inbox");
const { startSessionLog } = require("./session-log");
const { createCamera } = require("./camera-capture");

const app = express();
const PORT = 3333;
const CONFIG_PATH   = path.join(__dirname, "..", "config", "agent-config.json");
const DEFAULT_PATH  = path.join(__dirname, "..", "config", "agent-config.default.json");
const PROMPT_PATH   = path.join(__dirname, "..", "config", "agent-prompt.txt");
const TRIGGER_PATH  = path.join(__dirname, "..", "config", "trigger.json");
const PARAM_KEYS    = ["fidelity", "autonomy", "clarification", "explanations"];

if (!fs.existsSync(CONFIG_PATH)) {
  fs.copyFileSync(DEFAULT_PATH, CONFIG_PATH);
}

app.use(cors({ origin: /^http:\/\/localhost(:\d+)?$/ }));
// Hook events (POST /events) carry whole tool inputs, e.g. a Write's file content
app.use(express.json({ limit: "20mb" }));

// --- helpers ---

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function writeConfig(data) {
  const tmp = CONFIG_PATH + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, CONFIG_PATH);
  fs.writeFileSync(PROMPT_PATH, buildPrompt(data), "utf8");
}

// Used by the MIDI panel: same config + writeConfig() path as PUT /config.
function setParam(key, value) {
  const config = readConfig();
  config.global = { ...config.global, [key]: value };
  config.updated_at = new Date().toISOString();
  writeConfig(config);
}

function getTarget() {
  const config = readConfig();
  return { mode: config.mode, caseId: config.current_case };
}

// Research log: hook events + panel + sketches + decisions -> cases/<case>/session.jsonl
const sessionLog = startSessionLog({
  getTarget,
  getPanel: () => ({ params: readConfig().global, raw: midi.getRaw() }),
  parseMDRs: raw => parseMDRs(raw),
});

// Logging must never interfere with the panel or the camera flow
const quietly = fn => (...args) => { try { fn(...args); } catch (err) { console.warn("Session log:", err.message); } };

const sketches = startSketchInbox({
  getTarget,
  onSketch: quietly((caseId, entry) => sessionLog.logSketch(caseId, entry)),
});

// Capture button: photo from the document camera straight into the active case.
// The photo goes through the sketch inbox (same naming, Admin-mode rule, logs).
const camera = createCamera();
const captureStatus = { state: "idle", ts: null, error: null, device: null, source: null };

async function captureSketch(source) {
  if (camera.isBusy()) return { ok: false, error: "busy" };
  const blocked = sketches.blockedReason();
  if (blocked) {
    // Do not even switch the camera on when the photo would be discarded
    Object.assign(captureStatus, { state: "error", ts: new Date().toISOString(), error: `${blocked} — switch to Case mode to take sketches`, source });
    return { ok: false, error: captureStatus.error };
  }
  Object.assign(captureStatus, { state: "capturing", ts: new Date().toISOString(), error: null, source });
  const shot = await camera.capture();
  if (!shot.ok) {
    Object.assign(captureStatus, { state: "error", ts: new Date().toISOString(), error: shot.error });
    console.warn(`Capture failed: ${shot.error}`);
    quietly(() => sessionLog.logPanel({ source, action: "capture", error: shot.error }))();
    return shot;
  }
  try {
    const result = sketches.ingest(shot.path, { source, device: shot.device });
    Object.assign(captureStatus, result.ok
      ? { state: "done", ts: new Date().toISOString(), error: null, device: shot.device }
      : { state: "error", ts: new Date().toISOString(), error: result.reason });
    return result.ok ? { ok: true, path: result.path, device: shot.device } : { ok: false, error: result.reason };
  } finally {
    fs.rm(shot.path, { force: true }, () => {});
  }
}

const midi = startMidiPanel({
  getParam: key => readConfig().global?.[key],
  setParam,
  onEvent: quietly(entry => sessionLog.logPanel(entry)),
  onAction: (action, { encoder }) => {
    if (action === "capture") captureSketch(`button ${encoder}`).catch(err => console.warn("Capture:", err.message));
  },
});

const FIDELITY_TEXT = {
  1: "WIREFRAME PASS ONLY. Do not implement anything. Produce structural outlines only: component shells, function signatures, placeholder names, empty bodies marked TODO. This output is intentionally incomplete — it is the first layer in an iterative build. When done, write a numbered list of what passes 2, 3, etc. would fill in. Stop. Do not proceed further.",
  2: "MINIMAL STUB. Implement one small working unit — one function, one component, one endpoint — and nothing else. No helpers, no error handling, no edge cases. When done, write one sentence describing exactly what the next step would be. Stop.",
  3: "WORKING IMPLEMENTATION. Complete the request with directly necessary supporting code. Functional and coherent, but nothing beyond what is explicitly needed.",
  4: "SHIPPABLE FEATURE. Implement with tests, types, and directly related utilities. Output should function as a standalone, deployable unit.",
  5: "PRODUCTION-COMPLETE. Full implementation: logic, tests, types, error handling, edge cases, inline documentation, and all related utilities. Treat this as final, reviewed output.",
};

const AUTONOMY_TEXT = {
  1: "LITERAL EXECUTION. Follow the instruction exactly as written, word for word. Do not add anything not explicitly stated. Do not reinterpret. Do not embellish. Output precisely what was asked for — nothing more.",
  2: "CLOSE READING. Follow the instruction closely. Minor implicit gaps may be filled, but signal every fill. Do not add features, ideas, or scope not stated or clearly implied by the instruction.",
  3: "INTENT-DRIVEN. Interpret the spirit of the instruction, not just the letter. Fill reasonable gaps based on likely intent. Note any departure from the literal instruction.",
  4: "LIBERAL INTERPRETATION. Treat the instruction as a brief. Pursue the underlying goal — expand, reframe, or reinterpret if that serves the outcome better. Signal what you changed and why.",
  5: "CREATIVE AGENCY. Treat the instruction as a starting point. Freely add ideas, reinterpret the brief, propose alternatives, and expand scope where it improves the result. The instruction is a direction, not a specification.",
};

const CLARIFICATION_TEXT = {
  1: "NO QUESTIONS. Ever. Pick an interpretation and proceed immediately. Do not acknowledge ambiguity. Do not state assumptions. Produce output.",
  2: "ONE QUESTION MAXIMUM, and only if the entire task is blocked — a missing file, a missing credential, a contradiction that makes any implementation impossible. All other ambiguities: assume and proceed silently.",
  3: "ASK WHEN THE APPROACH FORKS. If an ambiguity would lead to meaningfully different implementations, ask. Otherwise assume, note it briefly, and proceed.",
  4: "STATE YOUR INTERPRETATION FIRST. Before writing any code, write 2–3 sentences on how you understand the task and list your key assumptions. Wait for confirmation before proceeding.",
  5: "MANDATORY PROCEDURE: Step 1 — Restate the task in your own words. Step 2 — List every ambiguity or assumption, however small. Step 3 — Wait for explicit approval. Do not write a single line of code without a go-ahead.",
};

const EXPLANATIONS_TEXT = {
  1: "SILENT. Output the deliverable only. Zero explanatory text. No comments, no summary, nothing outside the code or content itself.",
  2: "ONE SENTENCE after completing the task. Nothing else.",
  3: "BRIEF SUMMARY. 3–5 sentences: what was built and any notable choices made.",
  4: "STRUCTURED SUMMARY after completing work — four labeled sections: (a) What was built, (b) Decisions made, (c) Assumptions, (d) What was deliberately left out.",
  5: "DETAILED LOG. A thorough written account of everything done: each step taken, every decision made and why, alternatives considered and rejected, and what was deliberately left out of scope. No go-aheads required — just document everything.",
};

// The exact text injected for each parameter and level, shown in the GUI.
const PARAM_TEXTS = {
  fidelity:      FIDELITY_TEXT,
  autonomy:      AUTONOMY_TEXT,
  clarification: CLARIFICATION_TEXT,
  explanations:  EXPLANATIONS_TEXT,
};

function buildPrompt(config) {
  const g = config.global;
  const lines = [];

  lines.push(`[FIDELITY] ${FIDELITY_TEXT[g.fidelity ?? 3]}`);
  lines.push(`[AUTONOMY] ${AUTONOMY_TEXT[g.autonomy]}`);
  lines.push(`[CLARIFICATION] ${CLARIFICATION_TEXT[g.clarification]}`);
  lines.push(`[EXPLANATIONS] ${EXPLANATIONS_TEXT[g.explanations ?? 3]}`);
  lines.push(`[DECISION TRACKING] After completing each task, read .claude/skills/design-decision-tracker/SKILL.md and append any design decisions you made to the active case's decisions.md — the case folder named in the [ACTIVE CASE] line below, i.e. cases/<that case>/decisions.md. Only log decisions that involved a real choice between alternatives — structure, layout, data model, libraries, interaction patterns, visual style, or technical architecture. Do this before responding to the user. If there are no meaningful decisions, skip it. Always write MDRs in English, whatever language the user writes in; only the Prompt field quotes the user's words verbatim in their original language.`);

  return lines.join("\n").trim();
}

// --- routes ---

app.get("/config", (req, res) => {
  try {
    res.json(readConfig());
  } catch (err) {
    res.status(500).json({ error: "Could not read config", detail: err.message });
  }
});

app.get("/params/texts", (req, res) => {
  res.json(PARAM_TEXTS);
});

app.put("/config", (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || typeof incoming !== "object") {
      return res.status(400).json({ error: "Invalid body" });
    }
    // Only the four behaviour parameters are stored; unknown keys are dropped
    // and missing ones keep their current value.
    const current = readConfig().global || {};
    const global = {};
    for (const key of PARAM_KEYS) {
      const value = incoming.global?.[key] ?? current[key];
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        return res.status(400).json({ error: `Invalid value for ${key}: must be an integer 1–5` });
      }
      global[key] = value;
    }
    incoming.global = global;
    incoming.updated_at = new Date().toISOString();
    writeConfig(incoming);
    for (const key of PARAM_KEYS) {
      if (global[key] !== current[key]) {
        quietly(() => sessionLog.logPanel({ source: "gui", param: key, value: global[key], previous: current[key] ?? null }))();
      }
    }
    res.json(incoming);
  } catch (err) {
    res.status(500).json({ error: "Could not write config", detail: err.message });
  }
});

app.post("/new-case", (req, res) => {
  try {
    const caseId = createNewCase();
    res.json({ case: caseId, config: readConfig() });
  } catch (err) {
    res.status(500).json({ error: "Could not create case", detail: err.message });
  }
});

app.post("/trigger", (req, res) => {
  try {
    const { agent } = req.body;
    const payload = agent
      ? { agent, triggered: true }
      : { agent: null, triggered: false };
    fs.writeFileSync(TRIGGER_PATH, JSON.stringify(payload, null, 2), "utf8");
    res.json(payload);
  } catch (err) {
    res.status(500).json({ error: "Could not write trigger", detail: err.message });
  }
});

function decisionsPath() {
  try {
    const cfg = readConfig();
    const c = cfg.current_case || "case-01";
    return path.join(__dirname, "..", "..", "cases", c, "decisions.md");
  } catch {
    return path.join(__dirname, "..", "..", "cases", "case-01", "decisions.md");
  }
}

app.get("/decisions", (req, res) => {
  try {
    const raw = fs.readFileSync(decisionsPath(), "utf8");
    res.json({ decisions: parseMDRs(raw) });
  } catch {
    res.json({ decisions: [] });
  }
});

function parseMDRs(raw) {
  return raw
    .split(/^## MDR-/m)
    .slice(1)
    .map(block => {
      const id         = block.match(/^(\d+)/)?.[1] ?? "?";
      const title      = block.match(/^\d+:\s*(.+)/)?.[1]?.trim() ?? "";
      const type       = block.match(/\*\*Type\*\*:\s*([^\n]+?)\s*$/m)?.[1]?.trim() ?? "";
      const derivation = block.match(/\*\*Derivation\*\*:\s*(\w+)/)?.[1] ?? "";
      const prompt     = block.match(/\*\*Prompt\*\*:\s*([^\n]+)/)?.[1]?.trim() ?? "";
      const decision   = block.match(/\*\*Decision\*\*:\s*\n?([^\n*]+)/)?.[1]?.trim()
                     ?? block.match(/\*\*What was decided\*\*:\s*\n?([^\n*]+)/)?.[1]?.trim()  // legacy
                     ?? "";
      const grounds    = block.match(/\*\*Grounds\*\*:\s*([^\n]+)/)?.[1]?.trim() ?? "";
      return { id, title, type, derivation, prompt, decision, grounds };
    });
}

app.post("/report", (req, res) => {
  try {
    const cfg        = readConfig();
    const caseId     = cfg.current_case || "case-01";
    const caseDir    = path.join(__dirname, "..", "..", "cases", caseId);
    const decPath    = path.join(caseDir, "decisions.md");
    const reportPath = path.join(caseDir, "session-report.html");

    const raw  = fs.existsSync(decPath) ? fs.readFileSync(decPath, "utf8") : "";
    const mdrs = parseMDRs(raw);

    const autonomous     = mdrs.filter(d => d.derivation === "Autonomous");
    const interpretation = mdrs.filter(d => d.derivation === "Interpretation");
    const direct         = mdrs.filter(d => d.derivation === "Direct");

    const derivClass = (d) =>
      d.derivation === "Autonomous"     ? "autonomous"
    : d.derivation === "Interpretation" ? "interpretation"
    : "direct";

    const mdrCard = (d) => `
      <div class="card ${derivClass(d)}">
        <div class="card-header">
          <span class="mdr-id">MDR-${d.id}</span>
          <span class="badge badge-${derivClass(d)}">${escHtml(d.derivation || "—")}</span>
          <span class="type">${escHtml(d.type || "—")}</span>
        </div>
        <div class="card-title">${escHtml(d.title)}</div>
        <div class="card-what">${escHtml(d.decision)}</div>
        ${d.prompt ? `<div class="card-prompt">↳ prompt: ${escHtml(d.prompt)}</div>` : ""}
        ${d.grounds && d.grounds !== "—" ? `<div class="card-prompt">↳ grounds: ${escHtml(d.grounds)}</div>` : ""}
      </div>`;

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Session Report — ${caseId}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #f9f7f4; --surface: #fff; --border: #e5e1db;
      --ink: #1a1208; --muted: #8a8070;
      --aut: #dc2626; --itp: #d97706; --dir: #059669;
      --aut-bg: #fef2f2; --itp-bg: #fffbeb; --dir-bg: #f0fdf4;
      --aut-bd: #fca5a5; --itp-bd: #fcd34d; --dir-bd: #86efac;
      --mono: "JetBrains Mono", "Fira Code", monospace;
      --sans: "Inter", system-ui, sans-serif;
    }
    body { background: var(--bg); color: var(--ink); font-family: var(--sans); padding: 48px 24px 80px; }
    .page { max-width: 760px; margin: 0 auto; }
    header { margin-bottom: 40px; border-bottom: 1px solid var(--border); padding-bottom: 24px; }
    .label { font-family: var(--mono); font-size: 0.65rem; letter-spacing: 0.15em; text-transform: uppercase; color: var(--muted); margin-bottom: 6px; }
    h1 { font-size: 1.8rem; font-weight: 700; letter-spacing: -0.02em; }
    .meta { font-size: 0.82rem; color: var(--muted); margin-top: 6px; }
    .summary { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 40px; }
    .stat { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
    .stat-n { font-family: var(--mono); font-size: 1.8rem; font-weight: 700; }
    .stat-n.aut { color: var(--aut); }
    .stat-n.itp { color: var(--itp); }
    .stat-n.dir { color: var(--dir); }
    .section-title { font-family: var(--mono); font-size: 0.68rem; letter-spacing: 0.15em; text-transform: uppercase; color: var(--muted); margin-bottom: 14px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
    .cards { display: flex; flex-direction: column; gap: 10px; margin-bottom: 40px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 18px; border-left: 4px solid var(--border); }
    .card.autonomous     { border-left-color: var(--aut); background: var(--aut-bg); }
    .card.interpretation { border-left-color: var(--itp); background: var(--itp-bg); }
    .card.direct         { border-left-color: var(--dir); background: var(--dir-bg); }
    .card-header { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
    .mdr-id { font-family: var(--mono); font-size: 0.72rem; font-weight: 700; color: var(--muted); }
    .badge { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.08em; text-transform: uppercase; padding: 2px 7px; border-radius: 4px; font-weight: 700; }
    .badge-autonomous     { background: var(--aut-bd); color: var(--aut); }
    .badge-interpretation { background: var(--itp-bd); color: var(--itp); }
    .badge-direct         { background: var(--dir-bd); color: var(--dir); }
    .type { font-size: 0.72rem; color: var(--muted); background: var(--bg); border: 1px solid var(--border); border-radius: 4px; padding: 1px 6px; }
    .card-title { font-weight: 600; font-size: 0.92rem; margin-bottom: 3px; }
    .card-what { font-size: 0.85rem; color: var(--muted); line-height: 1.5; }
    .card-prompt { font-family: var(--mono); font-size: 0.72rem; color: var(--muted); margin-top: 6px; font-style: italic; }
    .empty { color: var(--muted); font-size: 0.9rem; font-style: italic; padding: 16px 0; }
    footer { font-size: 0.72rem; color: var(--muted); font-family: var(--mono); text-align: center; border-top: 1px solid var(--border); padding-top: 20px; margin-top: 40px; }
  </style>
</head>
<body>
<div class="page">
  <header>
    <div class="label">Session Report</div>
    <h1>${caseId}</h1>
    <div class="meta">Generated ${new Date().toLocaleString("en-GB")} &middot; ${mdrs.length} decision${mdrs.length !== 1 ? "s" : ""} logged</div>
  </header>

  <div class="summary">
    <div class="stat">
      <div class="label">Total</div>
      <div class="stat-n">${mdrs.length}</div>
    </div>
    <div class="stat">
      <div class="label">Autonomous</div>
      <div class="stat-n aut">${autonomous.length}</div>
    </div>
    <div class="stat">
      <div class="label">Interpretation</div>
      <div class="stat-n itp">${interpretation.length}</div>
    </div>
    <div class="stat">
      <div class="label">Direct</div>
      <div class="stat-n dir">${direct.length}</div>
    </div>
  </div>

  ${mdrs.length > 0 ? `
  <div class="section-title">Decisions (${mdrs.length}) — in order</div>
  <div class="cards">${mdrs.map(mdrCard).join("")}</div>
  ` : ""}

  ${mdrs.length === 0 ? `<p class="empty">No decisions logged yet.</p>` : ""}

  <footer>sketching-control-panel &middot; ${caseId} &middot; ${new Date().toISOString()}</footer>
</div>
</body>
</html>`;

    fs.writeFileSync(reportPath, html, "utf8");

    // Also build the turn-by-turn timeline (prompts, replies, MDRs, panel adjustments)
    // from the session log. A case without a session log still gets the MDR report.
    exportTimeline(caseId).then(timeline => {
      res.json({ path: reportPath, case: caseId, count: mdrs.length, ...timeline });
    });
  } catch (err) {
    res.status(500).json({ error: "Could not generate report", detail: err.message });
  }
});

const EXPORT_SCRIPT = path.join(__dirname, "..", "scripts", "export-session.js");

/**
 * Runs scripts/export-session.js for a case (same as `npm run export -- <case>`).
 * Resolves to { timeline: true } or { timeline: false, timelineError } – never rejects.
 */
function exportTimeline(caseId) {
  const logFile = path.join(__dirname, "..", "..", "cases", caseId, "session.jsonl");
  if (!fs.existsSync(logFile)) {
    return Promise.resolve({ timeline: false, timelineError: "No session log for this case yet." });
  }
  return new Promise(resolve => {
    execFile(process.execPath, [EXPORT_SCRIPT, caseId], { timeout: 120000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        console.warn(`[report] timeline export failed for ${caseId}:`, (stderr || err.message).trim());
        resolve({ timeline: false, timelineError: (stderr || err.message).trim().split("\n")[0] });
      } else {
        resolve({ timeline: true });
      }
    });
  });
}

function escHtml(s) {
  if (!s) return "";
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

app.get("/report/view", (req, res) => {
  try {
    const cfg        = readConfig();
    const caseId     = cfg.current_case || "case-01";
    const reportPath = path.join(__dirname, "..", "..", "cases", caseId, "session-report.html");
    if (!fs.existsSync(reportPath)) {
      return res.status(404).send("<p>No report yet — click Analyse Session first.</p>");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(fs.readFileSync(reportPath, "utf8"));
  } catch (err) {
    res.status(500).send("<p>Could not read the report.</p>");
  }
});

// The turn-by-turn timeline written by exportTimeline() / npm run export.
app.get("/report/timeline", (req, res) => {
  try {
    const cfg      = readConfig();
    const caseId   = cfg.current_case || "case-01";
    const filePath = path.join(__dirname, "..", "..", "cases", caseId, "export", "timeline.html");
    if (!fs.existsSync(filePath)) {
      return res.status(404).send("<p>No timeline yet — click Analyse Session first.</p>");
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    res.status(500).send("<p>Could not read the timeline.</p>");
  }
});

// Claude Code hook events for the session log (sent by scripts/log-event.js).
// Always answers 204 at once; logging happens afterwards and never fails the hook.
app.post("/events", (req, res) => {
  res.status(204).end();
  sessionLog.handleHookEvent(req.body).catch(() => {});
});

app.get("/midi", (req, res) => {
  res.json(midi.getStatus());
});

app.get("/sketches", (req, res) => {
  res.json({ ...sketches.getStatus(), capture: { ...captureStatus } });
});

// Take a photo with the document camera (same as the capture button on the panel)
app.post("/sketches/capture", async (req, res) => {
  const result = await captureSketch("gui");
  res.status(result.ok ? 201 : result.error === "busy" ? 409 : 422).json(result);
});

app.get("/sketches/latest", (req, res) => {
  const latest = sketches.getStatus().latest;
  if (!latest) return res.status(404).json({ error: "No sketches in the active case" });
  res.sendFile(latest.path);
});

app.get("/config/prompt", (req, res) => {
  try {
    const config = readConfig();
    res.json({
      system_instructions: buildPrompt(config),
      generated_at: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ error: "Could not generate prompt", detail: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Agent Control Server running at http://localhost:${PORT}`);
  try {
    fs.writeFileSync(PROMPT_PATH, buildPrompt(readConfig()), "utf8");
    console.log(`Prompt file written to ${PROMPT_PATH}`);
  } catch (err) {
    console.warn("Could not write prompt file on startup:", err.message);
  }
  if (!fs.existsSync(TRIGGER_PATH)) {
    fs.writeFileSync(TRIGGER_PATH, JSON.stringify({ agent: null, triggered: false }, null, 2), "utf8");
  }
});
