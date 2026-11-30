<p align="center">
  <img src="docs/screenshots/icon.png" width="96" alt="Spotframe app icon">
</p>

<h1 align="center">Spotframe</h1>

A Mac app for reviewing the videos Claude renders. Pause on a frame, box the spot you mean, say what should change, and send it to Claude Code. Claude re-renders and opens the new version for you, so you can check each note: Fixed or Still wrong.

<p align="center">
  <img src="https://github.com/user-attachments/assets/0e19a4c8-2143-4ccb-b950-c7f9f56ae174" width="880" alt="Boxing two spots on a launch card and writing notes, sending them to Claude Code, Claude's progress steps, then the new version opening with each earlier note marked Fixed or Still wrong">
</p>

- **Point at the frame, not the timestamp.** Press **N** and drag a box over the part you mean, click a spot, or just type for the whole frame. Every note keeps its timecode and a picture of the frame with your box on it.
- **Talk instead of typing.** The mic button dictates a note.
- **Send once, watch it land.** **Send** hands the notes and an optional message to the Claude Code session the app is attached to. Steps under the button follow Claude: received, working on note 2 of 3, rendering, new version ready.
- **Check the new version against the last.** Claude opens its re-render in the app with your earlier notes beside it. Mark each one Fixed or Still wrong, press **C** to flip to the last render's frame, and send back only what's still wrong.
- **Bring your own skill.** Attach a skill by name or file, such as your video-making skill, and Claude applies the notes with it.
- **Frame-accurate keys.** **Space** plays, **,** and **.** step one frame, **←** **→** jump a second, **⇧** with them jumps five, **⌘B** hides the notes.
- **Everything stays on your Mac.** Notes and frames are plain files in `~/.spotframe/`, which is where Claude reads them.

<p align="center">
  <img src="docs/screenshots/review.png" width="440" alt="Three notes on a launch card: two boxed spots and one on the whole frame, with a message for Claude above Send">
  <img src="docs/screenshots/last-render.png" width="440" alt="The new version open, with the earlier notes marked Fixed, Fixed and Still wrong, and Send offering the one still wrong">
</p>

## Install your own copy

Spotframe is a Claude artifact that you install as a Mac app from the Claude desktop app. Publish your own copy from your own account. An artifact gets file access, dictation and **Send** only for its owner's account, so a copy someone else published can play videos and take notes but can't reach your files or your Claude Code.

### What you need

- A Mac with the [Claude desktop app](https://claude.ai/download), signed in, with Claude Code.
- `git` and Python 3. macOS offers to install both (the Command Line Tools) the first time you run `git`.

### 1. Get the code

```bash
git clone https://github.com/nobodyme/spotframe.git
```

### 2. Publish it

Open the `spotframe` folder in Claude Code and ask:

> Run `make build`, then publish `build/spotframe.html` as a new artifact with `build/sample.mp4` served as `sample.mp4` and the capabilities desktop, room, dictation and comments. Then run `make build URL=<the new artifact's link>` and republish it to that link.

The second build writes your link into the guide Claude reads, so your sessions point at your copy.

### 3. Install the app

1. Open your artifact's link in the Claude desktop app and click **Install as app**. Spotframe appears in Applications and Spotlight.
2. In Spotframe's menu bar, choose **Spotframe → Permissions → Full access**, so it can open Claude's renders and save notes where Claude reads them.
3. Click **Attach skill**, then **Install** next to the Claude guide. New Claude Code sessions then know how to open a video in Spotframe and apply a review.

## Use it

- **Your own video:** click **Open video…**, or drop a file on the window.
- **A video Claude rendered:** ask in any Claude Code session to "show it in Spotframe", and Claude opens it in the app.
- **Send** goes to the Claude Code session the artifact is attached to: the one that published it, or one you attach it to by pasting its link.

## Development

[DEVELOPMENT.md](DEVELOPMENT.md) covers the layout, how the app and Claude talk through files, the end-to-end test (`make verify`) and the README pictures (`make screenshots`).
