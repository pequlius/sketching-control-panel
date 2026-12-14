// Tests for camera-linux.js. Run: node --test control/server/camera-linux.test.js
// They use a stand-in for ffmpeg, so they run on any system without a camera.
const test   = require("node:test");
const assert = require("node:assert/strict");
const fs     = require("fs");
const os     = require("os");
const path   = require("path");
const { capturePhoto, findCameras, chooseCamera, largestFormat } = require("./camera-linux");

const tmp = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camera-linux-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const LISTING = `[video4linux2,v4l2 @ 0x55d0] Raw       :     yuyv422 :           YUYV 4:2:2 : 640x480 1920x1080
[video4linux2,v4l2 @ 0x55d0] Compressed:       mjpeg :          Motion-JPEG : 640x480 1920x1080 3264x2448
[video4linux2,v4l2 @ 0x55d0] Compressed: Unsupported :                H.265 : 7680x4320
/dev/video2: Immediate exit requested`;
const CAMS = [{ dev: "/dev/video0", name: "Integrated Webcam" }, { dev: "/dev/video2", name: "IPEVO V4K" }];

test("findCameras: numeric order, without metadata nodes", t => {
  const dir = tmp(t);
  for (const [node, index, name] of [["video10", 0, "Third"], ["video0", 0, "Built-in"], ["video1", 1, "Built-in"], ["video2", 0, "IPEVO V4K"], ["v4l-subdev0", 0, "Sensor"]]) {
    fs.mkdirSync(path.join(dir, node));
    fs.writeFileSync(path.join(dir, node, "index"), `${index}\n`);
    fs.writeFileSync(path.join(dir, node, "name"), `${name}\n`);
  }
  assert.deepEqual(findCameras(dir).map(c => `${c.dev} ${c.name}`), ["/dev/video0 Built-in", "/dev/video2 IPEVO V4K", "/dev/video10 Third"]);
  assert.deepEqual(findCameras(path.join(dir, "missing")), []);
});

test("chooseCamera: name match, else the first", () => {
  assert.equal(chooseCamera(CAMS, "ipevo").dev, "/dev/video2");
  assert.equal(chooseCamera(CAMS, "Logitech").dev, "/dev/video0");
  assert.equal(chooseCamera(CAMS, "").dev, "/dev/video0");
  assert.equal(chooseCamera([], "x"), null);
});

test("largestFormat: largest usable size, mjpeg on a tie", () => {
  assert.deepEqual(largestFormat(LISTING), { format: "mjpeg", size: "3264x2448" });
  assert.deepEqual(largestFormat(LISTING.replace(" 3264x2448", "")), { format: "mjpeg", size: "1920x1080" });
  assert.equal(largestFormat("[v4l2] Raw : yuyv422 : YUYV 4:2:2 : {32-4096, 2}x{32-4096, 2}"), null);
  assert.equal(largestFormat(""), null);
});

/** Stand-in for ffmpeg: lists formats, then answers each photo attempt with `answers`. */
function fake(...answers) {
  const calls = [];
  const run = async args => {
    if (args.includes("-list_formats")) return { err: new Error("exit 1"), stderr: LISTING };
    calls.push(args);
    const stderr = answers.shift();
    if (stderr) return { err: new Error("exit 1"), stderr };
    fs.writeFileSync(args.at(-1), "jpeg");
    return { err: null, stderr: "" };
  };
  return { run, calls };
}

test("capturePhoto: named camera at full resolution", async t => {
  const out = path.join(tmp(t), "a.jpg"), f = fake("");
  assert.deepEqual(await capturePhoto({ out, device: "IPEVO", warmupMs: 500 }, { cameras: CAMS, run: f.run }), { ok: true, path: out, device: "IPEVO V4K" });
  const cmd = f.calls[0].join(" ");
  assert.match(cmd, /-input_format mjpeg -video_size 3264x2448 -i \/dev\/video2 -ss 0\.5 /);
});

test("capturePhoto: falls back to the default size", async t => {
  const out = path.join(tmp(t), "a.jpg"), f = fake("Invalid argument", "");
  assert.equal((await capturePhoto({ out }, { cameras: CAMS, run: f.run })).ok, true);
  assert.equal(f.calls.length, 2);
  assert.ok(!f.calls[1].includes("-video_size"));
});

test("capturePhoto: says what is wrong", async t => {
  const out = path.join(tmp(t), "a.jpg");
  const error = async (run, cameras = CAMS) => (await capturePhoto({ out }, { cameras, run })).error;
  const busy = fake("/dev/video0: Device or resource busy");
  assert.match(await error(busy.run), /in use/);
  assert.equal(busy.calls.length, 1);
  assert.match(await error(fake("/dev/video0: Permission denied").run), /"video" group/);
  assert.match(await error(async () => ({ err: Object.assign(new Error("x"), { code: "ENOENT" }), stderr: "" })), /ffmpeg is not installed/);
  assert.equal(await error(fake().run, []), "no camera found");
});
