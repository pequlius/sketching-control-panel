#!/usr/bin/env node
/**
 * Session-logging hook (SessionStart, UserPromptSubmit, PostToolUse, Stop,
 * SubagentStop, SessionEnd). Forwards the hook's JSON to the control server,
 * which decides what to log.
 *
 * Must be invisible: never writes to stdout (on UserPromptSubmit that would
 * become agent context) or stderr, never fails, and gives up after 400 ms.
 * Registered as an async command hook, so it never delays the turn either.
 *
 * Not an HTTP hook on purpose: when the server is down, an HTTP hook shows a
 * "hook error" notice in the transcript; this script just exits 0.
 */
const http = require("http");

const TIMEOUT_MS = 400;
const done = () => process.exit(0);

// Last-resort guard: whatever happens, exit quietly within the time budget.
setTimeout(done, TIMEOUT_MS + 100).unref();
process.on("uncaughtException", done);

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; });
process.stdin.on("error", done);
process.stdin.on("end", () => {
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    return done();
  }
  // Tool output can be huge (whole files, images) and is not logged
  delete event.tool_response;
  const body = JSON.stringify(event);

  const req = http.request({
    host: "127.0.0.1",
    port: 3333,
    path: "/events",
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    timeout: TIMEOUT_MS,
  }, res => {
    res.resume();
    res.on("end", done);
  });
  req.on("timeout", () => { req.destroy(); done(); });
  req.on("error", done);
  req.end(body);
});
