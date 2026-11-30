# Spotframe

A Mac app for reviewing rendered videos with Claude. Pause anywhere, box the part of the frame you mean, write or dictate what should change, and send the notes to the Claude Code session the app is attached to. Claude re-renders and sends the new version back, and you mark each earlier note Fixed or Still wrong.

It is a Claude artifact installed as a desktop app: https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6

## Layout

| Path | What |
|---|---|
| `src/app.html` | The app: one page, no build step beyond folding in the guide |
| `src/skill.md` | The `spotframe` skill: how a Claude session opens videos in the app and applies reviews. The app's "Claude guide" installs it to `~/.claude/skills/spotframe/` |
| `src/sample.mp4` | The "Try a sample clip" video |
| `scripts/build.py` | Writes `build/spotframe.html` (the page to publish), `build/SKILL.md` and `build/sample.mp4` |
| `tests/e2e/` | The end-to-end test |

## How the app talks to Claude

| Direction | How |
|---|---|
| Claude → app | Claude writes `~/.spotframe/open.json` with a video path; the app opens it and answers in `status.json` |
| App → Claude | Send posts a review comment on the artifact; the platform delivers it to the attached Claude Code session. Fallbacks: the chat beside the app, then a copied prompt |
| Notes | `~/.spotframe/reviews/<video>-<size>/review.json` and `frames/*.jpg` |
| Progress | Claude writes `reviews/<id>/progress.json`; the app shows it as steps under Send |

## Testing

```bash
npm install --offline   # Playwright, from the local npm cache
make verify             # build, then the end-to-end test
```

Two layers. Each catches what the other can't.

| Layer | Command | Catches | Blind to |
|---|---|---|---|
| End-to-end | `make e2e` (~30 s, headless) | Every feature, driven with real mouse and keys in Chromium: opening videos, notes (box, spot, whole frame), edit, delete, Clear all, frame stepping and shortcuts, both seek bars, Frames/Text, ⌘B, skills, Send and its states, Claude's progress steps, a new version from Claude, Last render checks and Compare, the switch confirmations, the file-access banner, the browser-tab mode. Checks the screen, the files on disk and what would be sent to Claude | The real Claude desktop runtime |
| Manual | The list below, in the installed app | What only the desktop app and the platform do | Nothing, but it's slow |

The end-to-end test swaps the Claude desktop runtime (`window.claude`) for a stand-in, `tests/e2e/fake-claude.js`: file access goes to a throwaway folder, Allow answers yes, and Send is recorded instead of posted. Everything else is the real page in a real browser. It writes `build/e2e/report.md`, screenshots and a video per session, and exits 0 only if every check passed. It never touches your screen.

When you fix a bug, add the check that would have caught it to `tests/e2e/run.mjs` first, and see it fail.

### Manual checks (installed app)

Run these after a change that touches them, and after a platform update:

- [ ] File access: after publishing a new version, the app asks again; **Turn on file access** (or Spotframe → Permissions → Full access) turns it on.
- [ ] A video Claude sends opens on its own (or asks first when notes are open).
- [ ] Send reaches the attached Claude Code session as one comment, the first time after asking to allow comments.
- [ ] Choose skill file… opens the Finder dialog.
- [ ] The Dock icon and title-bar logo match after a restart.
- [ ] Dictation (fn twice) types into the note field.

## Publishing

`make build`, then publish `build/spotframe.html` (with `build/sample.mp4` as `sample.mp4`) to the artifact URL above, and copy `build/SKILL.md` to `~/.claude/skills/spotframe/SKILL.md`.
