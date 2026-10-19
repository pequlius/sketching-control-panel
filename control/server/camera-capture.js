// Takes a photo with a camera attached to this computer, for the capture
// button on the MIDI panel. Uses scripts/capture-photo.ps1 (Windows' built-in
// WinRT MediaCapture), so no extra software is needed.
//
// Settings: config/camera.json (copied from camera.default.json on first use)
//   device:   part of the camera's name, e.g. "IPEVO"; "" = first camera
//   warmupMs: time for auto exposure to settle before the photo
const fs   = require("fs");
const os   = require("os");
const path = require("path");
const { execFile } = require("child_process");

const SETTINGS_PATH         = path.join(__dirname, "..", "config", "camera.json");
const SETTINGS_DEFAULT_PATH = path.join(__dirname, "..", "config", "camera.default.json");
const SCRIPT_PATH           = path.join(__dirname, "..", "scripts", "capture-photo.ps1");
const TIMEOUT_MS            = 20000;

function loadSettings() {
  if (!fs.existsSync(SETTINGS_PATH)) fs.copyFileSync(SETTINGS_DEFAULT_PATH, SETTINGS_PATH);
  const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  return {
    device: typeof s.device === "string" ? s.device : "",
    warmupMs: Number.isInteger(s.warmupMs) && s.warmupMs >= 0 ? s.warmupMs : 800,
  };
}

/** Run the capture script; resolves with its JSON result (never rejects). */
function runScript(args) {
  return new Promise(resolve => {
    if (process.platform !== "win32") {
      return resolve({ ok: false, error: "camera capture is only supported on Windows" });
    }
    execFile("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT_PATH, ...args],
      { windowsHide: true, timeout: TIMEOUT_MS },
      (err, stdout) => {
        const line = String(stdout).trim().split(/\r?\n/).pop() || "";
        try {
          return resolve(JSON.parse(line));
        } catch {
          return resolve({ ok: false, error: err ? (err.killed ? "camera timed out" : err.message) : "no result from camera" });
        }
      });
  });
}

function createCamera() {
  let busy = false;

  /**
   * Take one photo into a temporary file.
   * @returns {Promise<{ ok: true, path: string, device: string } | { ok: false, error: string }>}
   *          path is a temp file the caller must delete.
   */
  async function capture() {
    if (busy) return { ok: false, error: "busy" };
    busy = true;
    try {
      let settings;
      try {
        settings = loadSettings();
      } catch (err) {
        return { ok: false, error: `camera.json: ${err.message}` };
      }
      const out = path.join(os.tmpdir(), `scp-capture-${process.pid}-${Date.now()}.jpg`);
      const args = ["-Out", out, "-WarmupMs", String(settings.warmupMs)];
      if (settings.device) args.push("-Device", settings.device);
      const result = await runScript(args);
      if (result.ok && !fs.existsSync(out)) return { ok: false, error: "camera reported success but wrote no file" };
      return result.ok ? { ok: true, path: out, device: result.device } : { ok: false, error: friendlyError(result.error) };
    } finally {
      busy = false;
    }
  }

  /** Names of the cameras Windows offers. */
  async function listDevices() {
    const r = await runScript(["-List"]);
    return r.ok ? r.devices || [] : [];
  }

  return { capture, listDevices, isBusy: () => busy };
}

/** Turn WinRT errors into something a researcher can act on. */
function friendlyError(msg = "") {
  if (/0xC00D3704|in use|being used|används|lack of hardware resources|hårdvaruresurser/i.test(msg)) return "camera is in use by another app (close Camera / IPEVO Visualizer / Teams / Zoom)";
  if (/0x80070005|access is denied|nekad/i.test(msg)) return "camera access denied (Windows privacy settings: allow desktop apps to use the camera)";
  if (/no camera found/i.test(msg)) return "no camera found";
  return msg || "unknown camera error";
}

module.exports = { createCamera, friendlyError };
