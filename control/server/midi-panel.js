// Reads the EF44 over USB MIDI and turns fader movements into parameter values.
// Config writes are delegated to the server (setParam), so the panel uses the
// same writeConfig() path as the GUI.
//
// The native MIDI port lives in a child process (midi-worker.js): closing a
// port after the device is unplugged can crash the process on Windows, and
// that must never take the server down with it.
const fs   = require("fs");
const path = require("path");
const { fork } = require("child_process");

const MAP_PATH         = path.join(__dirname, "..", "config", "midi-map.json");
const MAP_DEFAULT_PATH = path.join(__dirname, "..", "config", "midi-map.default.json");
const LOG_DIR          = path.join(__dirname, "..", "logs");
const LOG_PATH         = path.join(LOG_DIR, "panel.jsonl");

const WORKER_PATH      = path.join(__dirname, "midi-worker.js");

const RESTART_MS = 2000;     // delay before starting a new worker after one exits
const ZONE       = 128 / 5;  // five equal zones over 0–127
const HYSTERESIS = 3;        // MIDI steps past a zone border before the value changes
const TAKEOVER   = 3;        // steps a fader must move to take back a value set elsewhere

function loadMap() {
  if (!fs.existsSync(MAP_PATH)) fs.copyFileSync(MAP_DEFAULT_PATH, MAP_PATH);
  return JSON.parse(fs.readFileSync(MAP_PATH, "utf8"));
}

function zoneOf(raw) {
  return Math.min(5, Math.floor(raw / ZONE) + 1);
}

// Quantize 0–127 to 1–5, holding the previous value until the fader is
// HYSTERESIS steps past the border, so a fader resting on a border is stable.
function quantize(raw, prev) {
  const z = zoneOf(raw);
  if (prev == null || z === prev) return z;
  if (z > prev) return raw < (z - 1) * ZONE + HYSTERESIS ? z - 1 : z;
  return raw >= z * ZONE - HYSTERESIS ? z + 1 : z;
}

let logStream = null;
function log(entry) {
  if (!logStream) {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    logStream = fs.createWriteStream(LOG_PATH, { flags: "a" });
  }
  logStream.write(JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

/**
 * @param {object}   opts
 * @param {function} opts.getParam  (key) => current integer value in the config
 * @param {function} opts.setParam  (key, value) => writes the config via writeConfig()
 * @param {function} [opts.onEvent] (entry) => called for value changes and (dis)connects
 * @param {function} [opts.onAction] (action, { encoder }) => an encoder push bound to an action
 *                                   in midi-map.json (e.g. "capture") was pressed
 */
function startMidiPanel({ getParam, setParam, onEvent = () => {}, onAction = () => {} }) {
  // messages/lastMessage count all incoming traffic, mapped or not, so /midi
  // shows whether the device sends anything at all
  const status = { connected: false, port: null, error: null, messages: 0, lastMessage: null };

  const map     = loadMap();
  // channel 0 in midi-map.json means omni (accept any channel).
  // Otherwise Grid Editor shows 1–16; easymidi uses 0–15.
  const channel = map.channel ? map.channel - 1 : null;
  const faders  = new Map(map.faders.map((f, i) => [f.cc, {
    index: i + 1, param: f.param, raw: null, zone: null, anchorRaw: null,
  }]));

  // Warn once per channel/number about traffic the map ignores: a Grid profile
  // on another channel otherwise looks exactly like a dead panel
  const reported = new Set();
  function reportUnmapped(kind, msg, num) {
    const key = `${kind}:${msg.channel}:${num}`;
    if (reported.has(key)) return;
    reported.add(key);
    const why = channel !== null && msg.channel !== channel ? ` (map expects channel ${map.channel})` : "";
    console.warn(`MIDI: ignoring ${kind} ${num} on channel ${msg.channel + 1}${why}`);
    log({ event: "unmapped", kind, channel: msg.channel + 1, number: num });
  }

  function onCC(msg) {
    const onChannel = channel === null || msg.channel === channel;
    const f = onChannel ? faders.get(msg.controller) : null;
    if (!f) {
      // Encoder turns on the right channel are expected and not bound yet
      const isEncoderTurn = onChannel && (map.encoders || []).some(e => e.turn_cc === msg.controller);
      if (!isEncoderTurn) reportUnmapped("CC", msg, msg.controller);
      return;
    }

    const prevZone = f.zone;
    f.raw  = msg.value;
    f.zone = quantize(msg.value, prevZone);

    // "Last touched wins": write when the fader crosses into a new zone, or
    // when it is moved noticeably after the value was changed from the GUI.
    let written = false;
    const current = getParam(f.param);
    if (f.zone !== current) {
      const moved = f.anchorRaw == null || Math.abs(f.raw - f.anchorRaw) >= TAKEOVER;
      if (f.zone !== prevZone || moved) {
        setParam(f.param, f.zone);
        written = true;
        f.anchorRaw = f.raw;
      }
    } else {
      f.anchorRaw = f.raw;
    }

    log({ fader: f.index, param: f.param, raw: f.raw, value: f.zone, written });
    if (written) onEvent({ source: "fader", fader: f.index, param: f.param, raw: f.raw, value: f.zone });
  }

  // Encoder pushes bound to an action, by note number
  const actions = new Map((map.encoders || [])
    .map((e, i) => [e.push_note, { encoder: i + 1, action: e.action }])
    .filter(([note, a]) => Number.isInteger(note) && typeof a.action === "string" && a.action));

  function onNote(msg) {
    if (!(msg.velocity > 0)) return;  // presses only, not releases
    const bound = (channel === null || msg.channel === channel) ? actions.get(msg.note) : null;
    if (!bound) return reportUnmapped("note", msg, msg.note);
    log({ event: "button", encoder: bound.encoder, note: msg.note, action: bound.action });
    onAction(bound.action, { encoder: bound.encoder });
  }

  function setConnected(port) {
    Object.assign(status, { connected: true, port, error: null });
    console.log(`MIDI: connected to "${port}"`);
    log({ event: "connected", port });
    onEvent({ source: "midi", event: "connected", port });
  }

  function setDisconnected() {
    if (!status.connected) return;
    const port = status.port;
    Object.assign(status, { connected: false, port: null });
    console.log(`MIDI: "${port}" disconnected`);
    log({ event: "disconnected", port });
    onEvent({ source: "midi", event: "disconnected", port });
  }

  let worker = null;
  let stopping = false;

  function startWorker() {
    // silent: the native driver prints noise such as "no MIDI input devices"
    worker = fork(WORKER_PATH, [map.port], { silent: true });
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on("message", msg => {
      if (msg.type === "cc" || msg.type === "note") {
        status.messages++;
        status.lastMessage = { ...msg, channel: msg.channel + 1, ts: new Date().toISOString() };
      }
      if (msg.type === "cc") return onCC(msg);
      if (msg.type === "note") return onNote(msg);
      if (msg.type === "status") {
        if (msg.connected && !status.connected) setConnected(msg.port);
        if (!msg.connected) setDisconnected();
        if (msg.error && msg.error !== status.error) console.warn(`MIDI: ${msg.error}`);
        status.error = msg.error || null;
      }
    });
    worker.on("exit", () => {
      // Unplugged device, or a crash in the native driver: start over
      worker = null;
      setDisconnected();
      if (!stopping) setTimeout(startWorker, RESTART_MS).unref();
    });
  }

  startWorker();
  process.on("exit", () => { stopping = true; if (worker) worker.kill(); });

  // Latest raw 0–127 value per parameter (null until that fader has moved)
  function getRaw() {
    const raw = {};
    for (const f of faders.values()) raw[f.param] = f.raw;
    return raw;
  }

  return { getStatus: () => ({ ...status }), getRaw };
}

module.exports = { startMidiPanel, quantize, loadMap };
