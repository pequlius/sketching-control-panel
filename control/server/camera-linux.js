// Takes a photo on Linux, for camera-capture.js: the counterpart of
// scripts/capture-photo.ps1. Finds cameras through sysfs (Video4Linux) and
// takes the photo with ffmpeg, which must be installed.
const fs   = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const SYSFS         = "/sys/class/video4linux";
const LIST_TIMEOUT  = 5000;
const PHOTO_TIMEOUT = 15000;

/** Cameras as [{ dev: "/dev/video0", name }], in device order. */
function findCameras(sysfs = SYSFS) {
  let nodes;
  try { nodes = fs.readdirSync(sysfs); } catch { return []; }
  const read = (node, file) => {
    try { return fs.readFileSync(path.join(sysfs, node, file), "utf8").trim(); } catch { return ""; }
  };
  return nodes
    .filter(n => /^video\d+$/.test(n))
    .sort((a, b) => a.slice(5) - b.slice(5))
    // A webcam also has a metadata node with the same name; index 0 is the picture
    .filter(n => ["", "0"].includes(read(n, "index")))
    .map(n => ({ dev: `/dev/${n}`, name: read(n, "name") || n }));
}

/** First camera whose name contains `wanted`; otherwise the first camera (as on Windows). */
function chooseCamera(cameras, wanted = "") {
  const w = wanted.toLowerCase();
  return (w && cameras.find(c => c.name.toLowerCase().includes(w))) || cameras[0] || null;
}

/**
 * Largest picture in the output of `ffmpeg -list_formats all`, whose lines look like
 *   [video4linux2,v4l2 @ 0x55] Compressed:       mjpeg :          Motion-JPEG : 1280x720 1920x1080
 * At equal size mjpeg wins: raw video that large is often only a few frames per second.
 * @returns {{ format: string, size: string } | null}
 */
function largestFormat(listing) {
  let best = null;
  for (const line of String(listing).split(/\r?\n/)) {
    const m = line.match(/\b(Raw|Compressed)\s*:\s*(\S+)\s*:.*?:((?:\s+\d+x\d+)+)\s*$/);
    if (!m || m[2] === "Unsupported") continue;
    const format = m[2];
    for (const size of m[3].trim().split(/\s+/)) {
      const [w, h] = size.split("x").map(Number);
      const area = w * h;
      if (!best || area > best.area || (area === best.area && format === "mjpeg" && best.format !== "mjpeg")) {
        best = { format, size, area };
      }
    }
  }
  return best && { format: best.format, size: best.size };
}

/** ffmpeg arguments for one photo. The frames during the warm-up are read and thrown away. */
function photoArgs({ dev, out, warmupMs, format }) {
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
    "-f", "v4l2", ...(format ? ["-input_format", format.format, "-video_size", format.size] : []), "-i", dev,
    "-ss", String(warmupMs / 1000), "-frames:v", "1", "-pix_fmt", "yuvj420p", "-q:v", "2", "-update", "1", out,
  ];
}

function ffmpeg(args, timeout) {
  return new Promise(resolve => {
    execFile("ffmpeg", args, { timeout, killSignal: "SIGKILL" }, (err, stdout, stderr) => resolve({ err, stderr: String(stderr) }));
  });
}

function explain({ err, stderr }) {
  if (err && err.code === "ENOENT") return "ffmpeg is not installed (for example: sudo apt install ffmpeg)";
  if (/resource busy/i.test(stderr)) return "camera is in use by another app";
  if (/permission denied/i.test(stderr)) return "camera access denied (add your user to the \"video\" group and log in again)";
  if (err && err.killed) return "camera timed out";
  return stderr.trim().split(/\r?\n/).pop() || (err && err.message) || "no photo from camera";
}

/**
 * Same result as the Windows script.
 * @returns {Promise<{ ok: true, path: string, device: string } | { ok: false, error: string }>}
 */
async function capturePhoto({ out, device = "", warmupMs = 800 }, { cameras = findCameras(), run = ffmpeg } = {}) {
  const camera = chooseCamera(cameras, device);
  if (!camera) return { ok: false, error: "no camera found" };

  // Always "fails", since it only lists; the formats are on stderr
  const listing = await run(["-hide_banner", "-nostdin", "-f", "v4l2", "-list_formats", "all", "-i", camera.dev], LIST_TIMEOUT);
  if (listing.err && listing.err.code === "ENOENT") return { ok: false, error: explain(listing) };

  // Cameras start at a low default resolution: ask for the largest, then settle for the default
  const format = largestFormat(listing.stderr);
  let result;
  for (const f of format ? [format, null] : [null]) {
    result = await run(photoArgs({ dev: camera.dev, out, warmupMs, format: f }), PHOTO_TIMEOUT + warmupMs);
    if (!result.err && fs.existsSync(out)) return { ok: true, path: out, device: camera.name };
    if (/resource busy|permission denied/i.test(result.stderr)) break;
  }
  try { fs.unlinkSync(out); } catch { /* nothing was written */ }
  return { ok: false, error: explain(result) };
}

module.exports = { capturePhoto, findCameras, chooseCamera, largestFormat, photoArgs };
