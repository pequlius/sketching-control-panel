#!/usr/bin/env node
/**
 * PreToolUse hook for Bash / PowerShell.
 * Refuses commands that would leave the session's working directory outside
 * the project root. In the desktop app a `cd` in one command persists to the
 * next, and once the session sits in a subfolder the other hooks (which are
 * started with relative paths) can no longer run: the [KONTROLLPANEL]
 * context silently disappears and relative paths like cases/<case>/... point
 * into nested folders.
 *
 * Temporary moves are allowed:
 *   Bash:        (cd control && node ...)      subshell, ends with the command
 *   PowerShell:  Push-Location x; ...; Pop-Location
 *   Any:         cd x && ... && cd <project root>
 *
 * Never blocks on its own errors: anything unexpected allows the command.
 * Run from the project root: `node control/scripts/guard-cd.js`
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");

// Compare paths from Git Bash (/c/Users/...), Windows (C:\Users\...) and POSIX alike
function normalize(p) {
  let s = String(p).replace(/\\/g, "/");
  const m = s.match(/^\/([a-zA-Z])(\/|$)/);
  if (m) s = `${m[1]}:/${s.slice(3)}`;
  s = path.posix.normalize(s).replace(/\/+$/, "");
  return process.platform === "win32" || /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
}

function resolveDir(cwd, target) {
  const t = String(target).replace(/\\/g, "/");
  const winAbs = /^[a-zA-Z]:\//.test(t) || /^\/[a-zA-Z](\/|$)/.test(t);
  if (winAbs || t.startsWith("/")) return normalize(t);
  return normalize(path.posix.join(normalize(cwd), t));
}

function unquote(s) {
  s = s.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  return s;
}

/**
 * Split a command into top-level segments on ; && || | & and newlines,
 * respecting quotes. For Bash, text inside ( ) and $( ) is skipped: those run
 * in a subshell and cannot move the session.
 */
function segments(cmd, { skipSubshells }) {
  const out = [];
  let cur = "", quote = null, depth = 0;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) quote = null;
      if (depth === 0) cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; if (depth === 0) cur += c; continue; }
    if (skipSubshells && c === "(") { depth++; continue; }
    if (skipSubshells && c === ")" && depth > 0) { depth--; continue; }
    if (depth > 0) continue;
    // PowerShell script blocks do not scope the location, so { } just separate commands
    const psBlock = !skipSubshells && (c === "{" || c === "}");
    if (c === ";" || c === "|" || c === "&" || c === "\n" || c === "\r" || psBlock) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      continue;
    }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// First word plus the rest, after leading VAR=value assignments (Bash)
function splitWord(seg) {
  const s = seg.replace(/^(\s*[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+)+/, "");
  const m = s.match(/^(\S+)\s*([\s\S]*)$/);
  return m ? [m[1], m[2].trim()] : ["", ""];
}

const BASH_CD = new Set(["cd", "pushd", "popd"]);
const PS_SET  = new Set(["cd", "chdir", "sl", "set-location"]);
const PS_PUSH = new Set(["pushd", "push-location"]);
const PS_POP  = new Set(["popd", "pop-location"]);

/**
 * Where would the session end up after `command`?
 * @returns {{ moves: boolean, end: string }} end is normalized; moves = a directory command was seen
 */
function simulate(command, tool, cwd) {
  const ps = /powershell/i.test(tool);
  // Heredoc / here-string bodies are data, not commands (a line "cd x" in a
  // file being written must not count)
  command = ps
    ? command.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "@@")
    : command.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2[ \t]*(?=\n|$)/g, "<<HEREDOC");
  let dir = normalize(cwd);
  const stack = [];
  let moves = false;

  for (const seg of segments(command, { skipSubshells: !ps })) {
    const [word, rest] = splitWord(seg);
    const w = word.toLowerCase();

    if (!ps && BASH_CD.has(w)) {
      moves = true;
      if (w === "popd") { dir = stack.length ? stack.pop() : dir; continue; }
      const arg = unquote(rest.replace(/^(-[LPe@]+\s+)+/, ""));
      if (w === "pushd") stack.push(dir);
      // bare cd / cd ~ / cd - : somewhere that is not the project root
      dir = !arg || arg === "~" || arg.startsWith("~/") || arg === "-" ? "<elsewhere>" : resolveDir(dir, arg);
      continue;
    }

    if (ps && (PS_SET.has(w) || PS_PUSH.has(w) || PS_POP.has(w))) {
      moves = true;
      if (PS_POP.has(w)) { dir = stack.length ? stack.pop() : dir; continue; }
      const arg = unquote(rest.replace(/^-(Path|LiteralPath)\s+/i, ""));
      if (PS_PUSH.has(w)) stack.push(dir);
      dir = !arg || arg === "~" || arg === "-" ? "<elsewhere>" : resolveDir(dir, arg);
    }
  }
  return { moves, end: dir };
}

/** Decide for one tool call. @returns {string|null} reason to deny, or null to allow */
function check({ command, tool, cwd, root = ROOT }) {
  if (typeof command !== "string" || !command) return null;
  const { moves, end } = simulate(command, tool, cwd || root);
  if (!moves || end === normalize(root)) return null;
  return (
    "This command would leave the session outside the project root, which " +
    "stops the control-panel hooks from running. Use full paths instead, or " +
    "keep the folder change inside the command: Bash `(cd dir && ...)` in " +
    "parentheses, PowerShell `Push-Location dir; ...; Pop-Location`, or " +
    "options like `git -C dir` / `npm --prefix dir`."
  );
}

if (require.main === module) {
  try {
    const raw = fs.readFileSync(0, "utf8");
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const reason = check({
      command: payload.tool_input && payload.tool_input.command,
      tool: payload.tool_name || "",
      cwd: payload.cwd,
    });
    if (reason) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
      }));
    }
  } catch { /* never block on our own errors */ }
  process.exit(0);
}

module.exports = { check, simulate, normalize };
