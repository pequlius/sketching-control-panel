# Sketching Control Panel

An experimental system for exploring sketching with AI: how designers can keep an agent's output provisional and open, rather than letting it arrive prematurely finished. Built as part of HCI research into human–AI collaboration in design work.

---

## What it does

The system lets you configure how a Claude Code agent behaves before and during a task — without editing prompts manually. You control four global behavioural dimensions through a browser-based GUI, and changes take effect on the agent's next step.

It also has a **mode switch** (Admin / Case). In **Case mode** the agent is steered by the behaviour parameters and may only edit files inside the active case folder. In **Admin mode** you build and configure the control system itself, with no restrictions.

A decision tracker automatically logs the design decisions the agent makes during each case session to a `decisions.md` file in that case folder — making visible how much the AI decides on its own.

---

## Getting started

### 1. Install dependencies

Run this once after cloning:

```bash
cd control && npm install
cd server && npm install
cd ../gui && npm install
```

### 2. Start the system

Double-click **`start.bat`** in the root folder, or from the `control/` directory:

```bash
npm start
```

This starts both services in parallel:

| Service | URL |
|---------|-----|
| API server | `http://localhost:3333` |
| Control panel GUI | `http://localhost:5173` |

Open **http://localhost:5173** in your browser.

> **Important:** Open Claude Code at the **project root**, not inside a case
> folder. The hooks in the root `.claude/settings.json` only load from
> the root, and opening inside a case folder creates stray `.claude/`
> directories there. Use the **Mode** switch (not the working directory) to
> focus on a single case.

### Linux

The server, GUI, hooks, EF44 panel and session logging use the same code on Linux; only these things differ. Linux support has not been tried on many machines yet.

- **Start** with `npm start` in `control/` instead of `start.bat`, and create cases with **+ New case** or `npm run new-case`.
- **Capture button:** needs `ffmpeg` (for example `sudo apt install ffmpeg`). Your user must be allowed to use the camera, on some systems by being in the `video` group.
- **Sketch inbox:** set `"folder"` in `control/config/sketch-inbox.json` to the folder your photos are saved in, for example `"~/sketches"`.
- **EF44 panel:** needs ALSA (`libasound2`), which desktop distributions normally have. If the panel is not found, run `npm run midi-learn` in `control/` to see its port name, and put part of that name in `midi-map.json`.

---

## Typical workflow

1. Double-click `start.bat` to launch the server and GUI.
2. Open Claude Code **at the project root** (not inside a case folder).
3. In the control panel at **http://localhost:5173**, click the **gear icon** → **+ New case** to create a fresh case folder. It becomes the active case and switches you to **Case mode**.
4. Set the behaviour parameters for the session with the sliders.
5. Work the case from the root. The agent is restricted to the active case folder; adjust parameters anytime — changes are picked up at the start of each new prompt.
6. To modify the control system itself, switch to **Admin mode** (no restart needed).
7. Review `decisions.md` in the case folder to see what decisions the agent made autonomously.
8. Run `npm run reset` in `control/` between sessions to restore defaults.

---

## The control panel

The GUI lets you configure agent behaviour without touching any files. Changes are saved automatically (500 ms debounce). The bottom bar shows sync state (green = saved, yellow = saving, red = server unreachable) and the current mode / active case.

The main view stays focused on the behaviour **parameters** and the **decision log**. Administrative controls live behind the **gear icon** (top-right), which opens a Settings panel containing the **mode switch** (Admin / Case) and case management — including a **+ New case** button that creates the next case folder, makes it active, and switches to Case mode without leaving the browser.

### Parameters

Four sliders, each on a scale of 1–5:

| Parameter | Low (1) | High (5) | What it controls |
|-----------|---------|----------|-----------------|
| **Fidelity** | Sketch | Complete | How finished the output is per prompt. Low = wireframe outlines and stubs only. High = production-ready in one pass. |
| **Autonomy** | Strict | Free | How freely the agent interprets instructions. Low = word-for-word execution, nothing added or reinterpreted. High = treats the instruction as a brief and freely adds ideas, reframes the problem, and expands scope. |
| **Clarification** | Assumes | Asks | Whether the agent clarifies before starting. Low = picks an interpretation and proceeds. High = mandatory restatement and approval before writing anything. |
| **Explanations** | Silent | Detailed | How much the agent documents its work. Low = output only. High = thorough log of every step and decision. |

---

## The physical panel (Intech Studio EF44)

The four faders on an EF44 drive the four parameters, left to right: Fidelity, Autonomy, Clarification, Explanations. The server reads the panel over USB MIDI, so it works with the GUI closed. The GUI picks up fader changes within a second and shows the MIDI connection in the bottom bar.

- **Plug and play.** The server starts normally without the EF44 and connects within a few seconds when it is plugged in (and reconnects after unplugging).
- **Quantization.** Each fader's 0–127 range is split into five equal zones with a few steps of hysteresis at the borders, so a fader resting on a border does not flicker. The config is only written when the value actually changes.
- **Last touched wins.** The faders are not motorized. After a change in the GUI the fader stays where it was; the next time it is moved, it sets the value again, even if that jumps.
- **Gesture log.** Every fader message is appended to `control/logs/panel.jsonl` (timestamp, fader, raw value, quantized value) for analysis after a session.

### Mapping file

The mapping lives in `control/config/midi-map.json`, copied from `midi-map.default.json` on first run. It holds the port name substring, the MIDI channel (`0` = accept any channel, the default; or 1–16, as shown in Grid Editor), the fader CC numbers and which parameter each drives, and the encoder push notes / turn CCs, and which encoder push triggers the capture button. Restart the server after editing it.

### MIDI learn

```bash
cd control && npm run midi-learn
```

Lists the MIDI inputs and prints every incoming message (type, channel, controller/note, value, and what it maps to in `midi-map.json`). Use it to verify the mapping, or to find the new numbers after changing the device configuration in Grid Editor. If it cannot open the port, another program has it open exclusively — stop the server or close Grid Editor and try again.

---

## Sketch inbox

Physical sketches get into a case through a camera app (Windows Camera, IPEVO Visualizer) that saves a photo each time you press its button. The server watches that save folder:

1. When a new `.jpg`, `.jpeg` or `.png` appears and has finished writing, it is **copied** (not moved) to `cases/<active case>/sketches/` with an ISO timestamp name, e.g. `2026-09-26T13-34-25-041Z.jpg`.
2. At your next prompt, the context hook lists the sketches added since the previous prompt and tells the agent to open them with the Read tool before acting.
3. The GUI shows a thumbnail of the latest sketch in the active case.

Only photos taken after the server started are picked up; older photos in the folder are left alone. In **Admin mode** (or with no active case) new photos are ignored and the GUI says so. Each sketch is logged to `control/logs/panel.jsonl` (timestamp, original path, new path).

The folder is set in `control/config/sketch-inbox.json` (copied from `sketch-inbox.default.json` on first run). The default `"auto"` asks Windows where the Camera app saves photos: the Camera Roll known folder, normally `Pictures\Camera Roll` in your user folder. To use IPEVO Visualizer, set it to that app's save folder, for example:

```json
{ "folder": "%USERPROFILE%\\Documents\\IPEVO Visualizer", "extensions": [".jpg", ".jpeg", ".png"] }
```

Changes are picked up within a second, no restart needed. The server runs normally if the folder does not exist.

### Capture button

Pressing **encoder 1** on the EF44 (or **Take photo** in the GUI) takes a photo with the document camera and puts it straight into the active case, through the same path as the watched folder: same naming, same Admin-mode rule, same logging. The camera app does not need to be open — in fact it must not be, since only one program can use a camera at a time.

- On Windows it uses the built-in camera API (`control/scripts/capture-photo.ps1`), so nothing needs installing. On Linux it uses `ffmpeg` (`control/server/camera-linux.js`). A photo takes about 2–3 seconds at the camera's full resolution.
- The camera is chosen in `control/config/camera.json` (copied from `camera.default.json`): `"device"` is part of the camera's name (default `"IPEVO"`; with `""` or no match, the first camera is used), `"warmupMs"` the time auto exposure gets before the photo.
- Which encoder captures is set in `midi-map.json` (`"action": "capture"` on an encoder).
- In Admin mode the button does nothing except show a message in the GUI; the camera is not switched on.
- If it fails (camera in use, no access), the GUI shows why.

To list the cameras: on Windows `powershell -ExecutionPolicy Bypass -File control/scripts/capture-photo.ps1 -List`, on Linux `cat /sys/class/video4linux/*/name`.

---

## Session logging (research)

Every case session is logged for later analysis, without changing what participants see or how the agent behaves. The control server is the single logger: Claude Code hooks send it events, and it joins each event with its own state at that moment (panel values, raw fader positions, active case, sketches).

> **Pseudonymisation.** Case names are used as participant or group identifiers — use pseudonyms such as `G1`, `G2`, never real names. Session data contains participants' prompt texts and photos of their sketches; handle `cases/` accordingly.

### What is logged

Everything for a case ends up in `cases/<case>/session.jsonl`, one JSON line per event. Every line has `ts`, `event`, `session_id`, `turn`, `mode` and `case`, plus:

| Event | Fields |
|---|---|
| `session_start` / `session_end` | `source` / `reason` from Claude Code |
| `prompt` | full prompt text; `panel` (the four values and latest raw fader values 0–127); `sketches_announced` to the agent in this prompt. Starts a new turn. |
| `tool` | tool name, `file`, a short `summary`; for Write/Edit only the size of the change (content lives in the snapshots); `sketch_read: true` when a sketch is read |
| `turn_end` | path of the transcript copy and the snapshot commit id |
| `notification` | a background-task notification that Claude Code submitted through the prompt hook; not a participant prompt, so it stays in the current turn |
| `subagent_end` | `agent_type` |
| `panel` | a parameter change from a fader or the GUI, or MIDI (dis)connect |
| `sketch` | a photo captured by the sketch inbox |
| `decision` | a new MDR in `decisions.md` (id, title, type, derivation) |

At every turn end (Claude Code's `Stop` hook) the server also:

- copies the Claude Code transcript to `cases/<case>/transcripts/<session_id>.jsonl` (overwritten each turn, so nothing depends on `SessionEnd`);
- commits the case folder to a separate snapshot repository in `cases/<case>/.snapshots` (commit message `turn <n>`), so every turn's files can be restored: `git --git-dir=cases/<case>/.snapshots --work-tree=<dir> checkout <commit> -- .`

In **Admin mode** or with no active case nothing is logged. `control/logs/panel.jsonl` still gets every raw fader message.

### How it stays invisible

The hooks in `.claude/settings.json` run `control/scripts/log-event.js` as **async** command hooks: they never delay a turn, write nothing to stdout or stderr (on `UserPromptSubmit` stdout would become agent context), give up after 400 ms and always exit 0. If the server is not running they fail silently. (HTTP hooks were not used because Claude Code shows a "hook error" notice when their server is unreachable.) `inject-context.js` remains the only hook whose output reaches the agent; it additionally records which sketches it announced in `cases/<case>/.announcements.jsonl`.

### Export

```bash
cd control && npm run export -- <case>
```

Or click **ANALYSE SESSION** under *Decision log* in the GUI: it runs the same export for the active case and opens the timeline in a new tab. If the case has no session log yet, or the export fails, it opens a summary of the MDRs instead.

Both write to `cases/<case>/export/`:

- `timeline.csv` — one row per event: turn, time, event type, prompt text, the four parameter values, sketches announced, sketches read, files changed, decisions, snapshot commit, the agent's final reply (on turn-end rows), detail.
- `timeline.html` — a self-contained page with one block per turn, for reviewing a session with the participant: panel adjustments made before the prompt, the prompt and panel values, sketch thumbnails marked *announced* / *read* / *captured*, the agent's reply (and any questions it asked), files changed, the full MDRs, and how long the agent worked.

---

## Decision tracking

Each case session has a `decisions.md` file that records design decisions in MDR (Micro Decision Record) format. The case agent populates this file automatically after each completed task (per the `[DECISION TRACKING]` instruction injected into the prompt) — no manual triggering needed.

The purpose is to make visible **how many small decisions the AI makes relative to what the user actually asked for**. Each MDR captures:

- **Type** — Functionality, User Experience, Infrastructure, or Content & Scope
- **Derivation** — Direct (user named it), Interpretation (a reading of a stated goal), or Autonomous (the prompt was silent)
- **Prompt** — the fragment of user input the decision traces back to
- **Decision** — what was concretely chosen
- **Grounds** — what the choice rests on (prompt, a sketch, an earlier MDR, existing code, a named convention, or `None` for the agent's own default). It deliberately gives no "why": an explanation written after the fact makes a default look intended and cannot be checked. Older logs may have a **Rationale** field instead; the export labels it as post hoc.

---

## Managing cases

### Create a new case

The easiest way is from the GUI: click the **gear icon** → **+ New case**. This creates the folder, sets it as the active case, and switches to Case mode.

You can also do it from the command line — double-click **`new-case.bat`**, or from `control/`:

```bash
npm run new-case
```

Creates the next numbered folder under `cases/` (e.g. `cases/case-04/`), copies the behaviour contract template into it as `CLAUDE.md`, and creates an empty `decisions.md`. It also sets `current_case` in the config, so the new case immediately becomes the active one for **Case mode**. No `.claude/` folder is created in the case — all hooks live in the root.

### Reset config to defaults

```bash
cd control && npm run reset
```

Copies `agent-config.default.json` over `agent-config.json` and regenerates `agent-prompt.txt`.

---
---

# Technical reference

Everything below describes the internals — useful for modifying the control system, not needed for day-to-day use.

## Modes: Admin vs Case

The panel has two modes, switched with the **MODE** toggle in the Settings panel. The mode is stored as `"mode"` in `agent-config.json` and read fresh on every prompt — so switching takes effect on your **next message, in the same session** (no restart needed).

| | **Case mode** | **Admin mode** |
|---|---|---|
| Purpose | Run a study case, steered by the panel | Build / configure the control system itself |
| Injected context | `[KONTROLLPANEL]` parameters + `[ACTIVE CASE]` label | A short `[ADMIN MODE]` banner; parameters do **not** apply |
| File edits | **Restricted** to `cases/<current_case>/` | Unrestricted |
| Which case | Set by `current_case` (the last case `new-case` created) | n/a |

### How the restriction is enforced

Two hooks in the root `.claude/settings.json` do the work, both reading `agent-config.json` on every call:

1. **`inject-context.js`** (UserPromptSubmit) — injects the mode-appropriate context before each prompt. In Case mode it appends an `[ACTIVE CASE: case-XX]` block telling the agent to stay inside that folder.
2. **`guard-write.js`** (PreToolUse on `Write`/`Edit`/`MultiEdit`) — a hard guard. In Case mode it **denies** any edit whose resolved path falls outside `cases/<current_case>/` (path traversal included). In Admin mode it allows everything.

The injection is a soft instruction; the guard is the enforced backstop. Reads are never blocked — only edits.

This replaces the older pattern of `cd`-ing into a case folder, which created stray `.claude/` directories and risked per-folder work trees.

## How the agent reads the config

Each case folder contains a `CLAUDE.md` file that Claude Code reads when working in the project. The behaviour configuration itself is delivered two ways:

1. **Injected automatically** as `[KONTROLLPANEL]` context at the start of every prompt by the `inject-context.js` hook (Case mode only).
2. **Compiled to disk** as `control/config/agent-prompt.txt` by the server on every save and on startup — a fallback the agent can read directly if the injected context is ever absent.

No network call is needed, so it works on any machine, including those where newer Claude versions restrict HTTP access. If neither source is available the agent falls back to built-in defaults and states this at the start of the response.

## Project structure

```
sketching-control-panel/
├── cases/                               # One folder per session (gitignored)
│   └── case-01/
│       ├── CLAUDE.md                    # Behaviour contract for this case
│       ├── sketches/                    # Photographed sketches from the sketch inbox
│       ├── session.jsonl                # Research session log (all events for the case)
│       ├── transcripts/                 # Claude Code transcript copies, one per session
│       ├── .snapshots/                  # Per-turn snapshot repository (separate git dir)
│       ├── export/                      # timeline.csv / timeline.html (npm run export)
│       └── decisions.md                 # Auto-generated decision log (MDR format)
│
├── control/                             # The control system
│   ├── CLAUDE.case-template.md          # Template copied into new cases
│   ├── config/
│   │   ├── agent-config.json            # Live config incl. mode + current_case (gitignored)
│   │   ├── agent-config.default.json    # Default values
│   │   ├── sketch-inbox.json            # Sketch inbox folder (gitignored, copied from sketch-inbox.default.json)
│   │   ├── camera.json                  # Capture-button camera (gitignored, copied from camera.default.json)
│   │   ├── midi-map.json                # EF44 mapping (gitignored, copied from midi-map.default.json)
│   │   └── agent-prompt.txt             # Compiled instructions (gitignored, read by agent)
│   ├── gui/                             # React + Vite frontend
│   │   └── src/App.jsx
│   ├── logs/panel.jsonl                 # Fader gestures and sketches log (gitignored)
│   ├── server/
│   │   ├── server.js                    # Express API (port 3333)
│   │   ├── session-log.js               # Research log: hook events + panel + sketches + decisions
│   │   ├── sketch-inbox.js              # Watches the camera folder, copies photos into the case
│   │   ├── camera-capture.js            # Capture button: photo from the document camera
│   │   ├── camera-linux.js              # Linux part of the capture button (ffmpeg)
│   │   ├── midi-panel.js                # EF44 MIDI input: faders → parameters
│   │   └── midi-worker.js               # Child process owning the native MIDI port (crash-isolated)
│   └── scripts/
│       ├── new-case.js                  # Creates a new numbered case folder
│       ├── build-prompt.js              # Compiles agent-prompt.txt (server + hook fallback)
│       ├── inject-context.js            # UserPromptSubmit hook: injects mode-aware context
│       ├── guard-write.js               # PreToolUse hook: blocks edits outside the case in Case mode
│       ├── log-event.js                 # Silent async hook: forwards events to POST /events
│       ├── export-session.js            # npm run export -- <case>
│       ├── capture-photo.ps1            # Takes one photo via Windows' camera API
│       ├── midi-learn.js                # Prints incoming MIDI messages (npm run midi-learn)
│       └── reset.js                     # Resets config to defaults
│
├── .claude/                             # Loaded once, from the project root
│   ├── settings.json                    # Hooks: context injection, write guard, session logging
│   ├── agents/                          # Sub-agent definitions
│   └── skills/                          # design-decision-tracker skill
│
├── start.bat                            # Starts server + GUI (Windows)
└── new-case.bat                         # Creates a new case folder (Windows)
```

## API reference

The server exposes endpoints on `http://localhost:3333` used by the GUI:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/config` | Returns the full config JSON |
| `PUT` | `/config` | Saves a new config and regenerates `agent-prompt.txt` |
| `POST` | `/events` | Claude Code hook events for the session log (always 204) |
| `GET` | `/midi` | MIDI panel status: `connected`, `port` |
| `GET` | `/sketches` | Sketch inbox status: watched folder, latest sketch, last ignored photo |
| `POST` | `/sketches/capture` | Take a photo with the document camera into the active case |
| `GET` | `/sketches/latest` | The latest sketch image in the active case |
| `GET` | `/config/prompt` | Returns compiled system instructions as plain text |
| `GET` | `/decisions` | Returns parsed MDR entries from the current case |
| `POST` | `/new-case` | Creates the next case folder, sets it as `current_case`, returns the new config |
| `POST` | `/report` | Generates the MDR summary and, if there is a session log, the timeline export for the current case |
| `GET` | `/report/view` | Serves the generated MDR summary |
| `GET` | `/report/timeline` | Serves the exported `timeline.html` for the current case |
