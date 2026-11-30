<p align="center">
  <img src="docs/screenshots/icon.png" width="96" alt="Spotframe app icon">
</p>

<h1 align="center">Spotframe</h1>

<p align="center">
  <strong>Frame-accurate visual review for AI-rendered videos on macOS.</strong><br>
  Pause on a frame, box the exact spot, write what should change, and send the round to Claude Code—then verify the re-render side by side.
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> ·
  <a href="#features">Features</a> ·
  <a href="#install">Install</a> ·
  <a href="#using-spotframe">Using Spotframe</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="https://github.com/user-attachments/assets/0e19a4c8-2143-4ccb-b950-c7f9f56ae174" width="880" alt="Spotframe workflow: boxing spots on a rendered video frame, writing notes, sending them to Claude Code, watching live progress steps, and checking the re-rendered version with Fixed or Still wrong">
</p>

---

## Why Spotframe?

Iterating on product demos and code-rendered videos with an AI assistant usually turns into a messy chat thread—pasting screenshots, guessing timestamps, and explaining *"no, the callout slightly to the left."*

Spotframe gives you a calm, native-feeling macOS review deck built specifically for the **review → AI fixes → compare → repeat** loop. Instead of describing visual edits in prose, you mark the video directly and hand Claude Code an exact visual brief.

## How it works

### 1. Pinpoint what needs to change
Scrub to the exact frame, press **N**, and drag a box over the element you mean—or click a spot, or type directly for a whole-frame note (e.g. *"move this callout up"*, *"hold this beat half a second longer"*, *"use brand green here"*). Every note records its timecode (`HH:MM:SS:FF`), normalized box coordinates, and a snapshot of the frame with your box drawn on it.

### 2. Send the round to Claude Code
Add an optional overall message for the round and, if you want, attach a custom skill (like your project's video-making guide). Click **Send to Claude** and follow live progress right under the button—`received`, `working on note 2 of 3`, `rendering`, and `new version ready`.

### 3. Compare and verify
When Claude finishes re-rendering, it opens the new version straight into Spotframe with your previous notes lined up under **Last render**. Press **C** to flip between the old and new frame, mark each item **Fixed** or **Still wrong**, add any new notes, and send back only what still needs work.

## Features

- **Exact visual context** — Box a region, click a spot, or note the whole frame. Claude sees the exact timecode and a marked-up frame image for every note.
- **Round-by-round verification** — Previous notes stay attached to the new render so you can mark each one **Fixed** or **Still wrong** and toggle before/after frames with **C**.
- **Live progress tracking** — Follow Claude's progress step by step in the sidebar without switching windows.
- **Pro-grade playback deck** — Step frame by frame (`,` / `.`), switch between a minimal seek bar and a filmstrip scrubber with color-coded note markers, and slow playback down to `0.5×` or `0.25×`.
- **Clean, distraction-free UI** — Switch the notes sidebar between **Frames** (thumbnails) and **Text**, or press **⌘B** to hide the sidebar and focus on the picture.
- **Bring your own skill** — Attach a Claude skill by name or choose a local instruction file (`.md` / `.txt`) so Claude applies edits using your project's conventions.
- **Local-first by design** — Everything stays on your Mac as plain JSON and JPG files inside `~/.spotframe/`, which is where Claude reads your review.

## Install

> [!NOTE]
> Spotframe is a Claude artifact installed as a standalone Mac app via the Claude desktop app. Because Claude only grants local file access and **Send** to an artifact's owner, you'll publish your own copy from your Claude account—it takes about two minutes.

### Prerequisites

- A Mac with the [Claude desktop app](https://claude.ai/download), signed in, with **Claude Code**
- `git` and Python 3 *(macOS prompts to install Xcode Command Line Tools the first time you run `git`)*

### Step 1 — Get the code

```bash
git clone https://github.com/nobodyme/spotframe.git
cd spotframe
```

### Step 2 — Build and publish your copy

Open the `spotframe` folder in Claude Code and send this prompt:

```text
Run `make build`, then publish `build/spotframe.html` as a new artifact with `build/sample.mp4` served as `sample.mp4` and the capabilities desktop, room, dictation and comments. Then run `make build URL=<the new artifact's link>` and republish it to that link.
```

The second build embeds your artifact's link into Spotframe's built-in Claude guide so future sessions always point to your own copy.

### Step 3 — Install the Mac app

1. Open your new artifact link in the **Claude desktop app** and click **Install as app**. Spotframe will appear in **Applications** and **Spotlight**.
2. In Spotframe's menu bar, choose **Spotframe → Permissions → Full access** so it can open Claude's renders and save notes to `~/.spotframe/`.
3. Click **Attach skill** in the top-right bar, then click **Install** next to the Spotframe guide. New Claude Code sessions will now know how to open videos in Spotframe and apply your reviews automatically.

## Using Spotframe

- **Review a video Claude rendered:** In any Claude Code session, ask Claude to *"show it in Spotframe"*—Spotframe opens the file automatically.
- **Review any local video:** Click **Open video…**, drag and drop a video onto the window, or click **Try a sample clip** to explore the interface right away.
- **Where Send goes:** **Send to Claude** delivers your notes to the Claude Code session Spotframe is attached to (the session that published it, or any session you attach using `/artifacts` or by pasting your Spotframe link into chat). Click the status indicator above **Send to Claude** anytime to see the active connection.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>Space</kbd> | Play / pause |
| <kbd>N</kbd> | Add a note (drag a box or click a spot) |
| <kbd>,</kbd> / <kbd>.</kbd> | Step back / forward one frame |
| <kbd>←</kbd> / <kbd>→</kbd> | Jump back / forward 1 second |
| <kbd>⇧</kbd> <kbd>←</kbd> / <kbd>⇧</kbd> <kbd>→</kbd> | Jump back / forward 5 seconds |
| <kbd>C</kbd> | Compare with the last render |
| <kbd>⌘</kbd> <kbd>B</kbd> | Show / hide the notes sidebar |
| <kbd>Return</kbd> | Save note (<kbd>⌘</kbd> <kbd>Return</kbd> in message box sends to Claude) |

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for the project layout, the `~/.spotframe/` file protocol between Spotframe and Claude, running the headless end-to-end test suite (`make verify`), and regenerating the app icon and README workflow GIF (`make screenshots`).
