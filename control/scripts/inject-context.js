#!/usr/bin/env node
/**
 * UserPromptSubmit hook.
 * Reads `mode` and `current_case` from agent-config.json and injects the
 * appropriate context at the start of every prompt:
 *
 *   - admin mode: a short banner noting that control-system work is
 *     unrestricted and the behaviour parameters do not apply.
 *   - case mode:  the compiled [KONTROLLPANEL] instructions plus an
 *     [ACTIVE CASE] restriction naming the folder the agent may edit.
 *
 * Run from the project root: `node control/scripts/inject-context.js`.
 */
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const ROOT   = path.join(__dirname, "..", "..");
const CONFIG = path.join(ROOT, "control", "config", "agent-config.json");
const PROMPT = path.join(ROOT, "control", "config", "agent-prompt.txt");
const BUILD  = path.join(ROOT, "control", "scripts", "build-prompt.js");

function emit(ctx) {
  if (!ctx) { console.log("{}"); return; }
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: ctx,
    },
  }));
}

let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { /* defaults below */ }

const mode        = cfg.mode === "case" ? "case" : "admin";
const currentCase = cfg.current_case || "case-01";

if (mode === "admin") {
  emit(
    "[ADMIN MODE]\n" +
    "You are working on the control system itself (control panel, server, " +
    "scripts, root-level files). The kontrollpanel behaviour parameters do " +
    "NOT apply to this work — proceed as a normal engineering assistant. " +
    "File edits are unrestricted."
  );
} else {
  if (!fs.existsSync(PROMPT)) {
    try { cp.execFileSync("node", [BUILD], { stdio: "ignore" }); } catch { /* fall through */ }
  }
  let prompt = "";
  try { prompt = fs.readFileSync(PROMPT, "utf8"); } catch { /* empty */ }

  const restriction =
    `\n\n[ACTIVE CASE: ${currentCase}]\n` +
    `Work only inside cases/${currentCase}/. Treat the control panel, server, ` +
    `scripts, and root-level files as read-only — do not modify them. If a ` +
    `request requires changing them, stop and tell the user to switch to ` +
    `Admin mode in the control panel.`;

  const sketches = newSketches(currentCase);
  recordAnnouncement(currentCase, sketches.files);
  emit("[KONTROLLPANEL]\n" + prompt + restriction + sketches.text);
}

// For session logging: note which sketches this prompt announced (possibly
// none) in cases/<case>/.announcements.jsonl. The logging hook runs in
// parallel with this one, so the server reads this record instead of guessing.
// Never affects the context emitted above.
function recordAnnouncement(caseId, files) {
  try {
    let sessionId = null;
    if (!process.stdin.isTTY) {
      try { sessionId = JSON.parse(fs.readFileSync(0, "utf8")).session_id ?? null; } catch { /* no input */ }
    }
    const caseDir = path.join(ROOT, "cases", caseId);
    if (!fs.existsSync(caseDir)) return;
    fs.appendFileSync(
      path.join(caseDir, ".announcements.jsonl"),
      JSON.stringify({ ts: new Date().toISOString(), session_id: sessionId, files }) + "\n",
      "utf8"
    );
  } catch { /* logging must never break the prompt */ }
}

// Lists sketches added to the case since the previous prompt and marks them
// as announced in cases/<case>/sketches/.announced.json.
// Returns the context text and the announced file paths.
function newSketches(caseId) {
  const dir   = path.join(ROOT, "cases", caseId, "sketches");
  const state = path.join(dir, ".announced.json");
  let files;
  try {
    files = fs.readdirSync(dir).filter(n => /\.(jpe?g|png)$/i.test(n)).sort();
  } catch {
    return { text: "", files: [] };
  }
  let announced = [];
  try { announced = JSON.parse(fs.readFileSync(state, "utf8")).announced || []; } catch { /* first time */ }

  const fresh = files.filter(n => !announced.includes(n));
  if (fresh.length === 0) return { text: "", files: [] };
  try {
    fs.writeFileSync(state, JSON.stringify({ announced: [...announced, ...fresh] }, null, 2), "utf8");
  } catch { /* still announce; worst case they are announced again */ }

  const text = (
    `\n\n[NEW SKETCHES]\n` +
    `The user has added ${fresh.length} physical sketch${fresh.length > 1 ? "es" : ""} ` +
    `(photographed on paper) to this case since the previous prompt:\n` +
    fresh.map(n => `- ${path.join(dir, n)}`).join("\n") +
    `\nBefore acting on this prompt, open each file with the Read tool and look at it. ` +
    `The sketches are part of the user's input for this prompt.`
  );
  return { text, files: fresh.map(n => path.join(dir, n)) };
}
