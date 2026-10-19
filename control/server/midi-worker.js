// Child process that owns the native MIDI port (started by midi-panel.js).
//
// Windows' MIDI driver can crash the whole process when a port whose device
// has been unplugged is closed. Keeping all native MIDI calls here means such
// a crash only takes down this worker; the server notices and starts a new one.
//
// Messages to the parent:
//   { type: "status", connected, port, error }
//   { type: "cc", channel, controller, value }
//   { type: "note", channel, note, velocity }   (note off = velocity 0)
const POLL_MS = 2000;

let easymidi;
try {
  easymidi = require("easymidi");
} catch (err) {
  process.send({ type: "status", connected: false, port: null, error: `easymidi not available: ${err.message}` });
  process.exit(0);
}

const portName = process.argv[2] || "Intech Grid";
let input = null;
let openPort = null;

function send(msg) {
  if (process.connected) process.send(msg);
}

function poll() {
  let ports;
  try {
    ports = easymidi.getInputs();
  } catch (err) {
    send({ type: "status", connected: false, port: null, error: err.message });
    return;
  }
  const match = ports.find(p => p.includes(portName));

  if (openPort && match !== openPort) {
    // Device gone (or renamed). Do not close the port: that is what crashes.
    // Exit instead; the parent reports "disconnected" and starts a fresh worker.
    send({ type: "status", connected: false, port: null, error: null, unplugged: openPort });
    process.exit(0);
  }

  if (!openPort && match) {
    try {
      input = new easymidi.Input(match);
    } catch (err) {
      send({ type: "status", connected: false, port: null, error: `could not open "${match}": ${err.message}` });
      return;
    }
    openPort = match;
    input.on("cc", msg => send({ type: "cc", channel: msg.channel, controller: msg.controller, value: msg.value }));
    input.on("noteon", msg => send({ type: "note", channel: msg.channel, note: msg.note, velocity: msg.velocity }));
    input.on("noteoff", msg => send({ type: "note", channel: msg.channel, note: msg.note, velocity: 0 }));
    send({ type: "status", connected: true, port: match, error: null });
  }

  if (!openPort && !match) send({ type: "status", connected: false, port: null, error: null });
}

// Stop when the server goes away
process.on("disconnect", () => process.exit(0));

poll();
setInterval(poll, POLL_MS);
