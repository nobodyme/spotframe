<p align="center">
  <img src="docs/screenshots/icon.png" width="96" alt="Spotframe app icon">
</p>

<h1 align="center">Spotframe</h1>

<p align="center">
  <strong>Frame-accurate video review for macOS</strong>
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> ·
  <a href="#install">Install</a> ·
  <a href="#using-spotframe">Using Spotframe</a> ·
  <a href="#keyboard-shortcuts">Shortcuts</a> ·
  <a href="#development">Development</a>
</p>

<p align="center">
  <img src="https://github.com/user-attachments/assets/0e19a4c8-2143-4ccb-b950-c7f9f56ae174" width="880" alt="Spotframe workflow: boxing spots on a rendered video frame, writing notes, sending them to Claude Code, watching live progress steps, and checking the re-rendered version with Fixed or Still wrong">
</p>

---

> [!WARNING]
> Spotframe is in early development and is not yet stable. Expect rough edges and breaking changes.

Iterating on a video with an AI assistant usually means pasting screenshots, guessing timestamps and typing *"no, the callout slightly to the left."*

Spotframe replaces that with a native review deck: you mark the frame, and Claude gets a precise visual brief. It is a [Claude artifact](https://claude.ai) that you can install as a Mac app from the Claude Desktop, so, you can directly open a video from mac, or ask claude to open a generated video via Spotframe. There's no separate server or account required.


## How it works

1. **Mark it.** Pause on a frame and drag a box over the part you mean, or just type to note the whole frame. <kbd>N</kbd> also lets you click a spot. Each note saves its timecode, box coordinates and a marked-up snapshot.
2. **Send it.** Add an optional message (and a skill, if your project has one) and press **Send**. Progress shows under the button: received → working on note 2 of 3 → rendering → ready. If Claude needs an answer first, its question shows there and you can reply without leaving Spotframe.
3. **Check it.** The new render opens with your previous notes under **Last render**. Flip between old and new frames, mark each note **Fixed** or **Still wrong** (and say what's still wrong, if you like), and send back only what still needs work.

**Also:**

- Frame stepping, `0.5×` / `0.25×` playback, and a filmstrip scrubber with note markers
- Notes sidebar shown as thumbnails or text, or hidden entirely
- A Mac menu bar (File → Open Video… ⌘O, Open Recent, View, Help) and right-click menus on notes
- While Claude works, a menu bar item shows where it is; when the new version is ready and you're in another app, a notification says how many notes to check, and the Dock icon keeps the count
- Videos it can't play, or too big to read, open as a playable copy made with ffmpeg (`brew install ffmpeg`)
- Several videos at once: the Claude Code session Spotframe sends to can hand each video to a session of its own, and Claude never interrupts you: a video it sends opens by itself only when you have nothing in progress, and otherwise waits in a bar at the top until you open it
- A video switcher on the file name in the title bar (⌘P): what needs you, what Claude is working on, and videos with notes you haven't sent. ⌘] opens the next one that needs you, and each video comes back where you left it
- File → Clear Old Reviews… moves reviews you haven't touched in 30 days to the Trash
- Help → Report a Bug… opens a bug report on this repo's Issues with the build and macOS version filled in
- Attach a Claude skill by name, or a local `.md` / `.txt` file, so edits follow your project's conventions
- Everything stays local as plain JSON and JPG files in `~/.spotframe/`, which is where Claude reads your review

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
Run `make build`, then publish `build/spotframe.html` as a new artifact with the capabilities desktop, dictation and comments. Then run `make build URL=<the new artifact's link>` and republish it to that link.
```

The second build embeds your artifact's link into Spotframe's built-in Claude guide so future sessions always point to your own copy.

### Step 3 — Install the Mac app

1. Open your new artifact link in the **Claude desktop app** and click **Install as app**. Spotframe will appear in **Applications** and **Spotlight**.
2. On Spotframe's start screen, click **Turn on** beside **Turn on file access**, then **Allow**, so it can open Claude's renders and save notes to `~/.spotframe/`. (The menu bar has the same switch: **Spotframe → Permissions → Full access**.)
3. The start screen then offers **Let Claude Code pick up your reviews**: click **Set up**, then **Allow**. It installs the Spotframe guide and its helper in `~/.claude/skills/spotframe/`, and adds three rules to `~/.claude/settings.json` so Claude Code reads and writes Spotframe's review files without asking: `Read(~/.spotframe/**)`, `Edit(~/.spotframe/**)` and `Bash(sh ~/.claude/skills/spotframe/spotframe.sh *)`. Your other settings stay as they are. After that, a new Spotframe version that changes the guide or helper updates them itself; it asks again only if it needs a new rule.
4. Claude still asks before it changes your project or renders a new version. For hands-off reviews, run the Claude Code session you send reviews to in **Auto** mode.

## Using Spotframe

- **A video Claude rendered:** ask Claude to *"show it in Spotframe"*.
- **Any local video:** click **Open video** or drop a file on the window.
- **Where Send goes:** to the Claude Code session Spotframe is attached to: the one that published it, or any session you attach with `/artifacts` or by pasting your Spotframe link. Click the line above the Send button to see which. With no session attached, Send becomes **Copy for Claude**: paste what it copies into any Claude Code chat.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>Space</kbd> or <kbd>K</kbd> | Play / pause |
| <kbd>N</kbd> | Add a note (drag a box or click a spot). Dragging on the picture boxes an area without it |
| <kbd>Return</kbd> | Save the note (<kbd>⇧</kbd> <kbd>Return</kbd> for a new line in it) |
| <kbd>Esc</kbd> | Cancel the note, or close a dialog |
| <kbd>,</kbd> / <kbd>.</kbd> | Step back / forward one frame |
| <kbd>←</kbd> / <kbd>→</kbd> | Jump back / forward 1 second |
| <kbd>⇧</kbd> <kbd>←</kbd> / <kbd>⇧</kbd> <kbd>→</kbd> | Jump back / forward 5 seconds |
| <kbd>C</kbd> | Compare with the last render |
| <kbd>⌘</kbd> <kbd>Return</kbd> | Send, from the message box |
| <kbd>⌘</kbd> <kbd>O</kbd> | Open video |
| <kbd>⌘</kbd> <kbd>P</kbd> | Switch video |
| <kbd>⌘</kbd> <kbd>]</kbd> | Next video that needs you |
| <kbd>⌘</kbd> <kbd>B</kbd> | Show / hide the notes sidebar |

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for the project layout, the `~/.spotframe/` file protocol between Spotframe and Claude, running the headless end-to-end test suite (`make verify`), and regenerating the app icon and README workflow GIF (`make screenshots`).
