# Developing Spotframe

Spotframe is one HTML page published as a Claude artifact and installed as a desktop app. The original is https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6 ; [README.md](README.md) says how to publish your own.

## Layout

| Path | What |
|---|---|
| `src/app.html` | The app: one page, no build step beyond folding in the guide |
| `src/skill.md` | The `spotframe` skill: how a Claude session opens videos in the app and applies reviews. The app's Claude Code setup installs it to `~/.claude/skills/spotframe/` |
| `src/spotframe.sh` | The helper the guide runs to open a video (waiting longer while the app makes a review copy) and wait for Send, so a review round needs one permission rule instead of a prompt per command. Setup installs it next to the guide |
| `scripts/build.py` | Writes `build/spotframe.html` (the page to publish, with the guide, the helper and the build's commit folded in; a `+` after the commit means uncommitted changes), `build/SKILL.md` and `build/spotframe.sh`. `make build URL=<artifact link>` points the guide at that copy |
| `scripts/screenshots.mjs` | Redraws `docs/screenshots/icon.png` and records `build/workflow.gif` and `.mp4` |
| `tests/e2e/` | The end-to-end test. `harness.mjs` (server, throwaway home folder, browser session) is shared with the screenshots |

## How the app talks to Claude

| Direction | How |
|---|---|
| Claude → app | Claude runs the helper (`spotframe.sh open`), which writes `~/.spotframe/open.json` with a video path; the app answers in `status.json` (`loading` or `copying` on the way, which the helper prints if it stops waiting first, then `loaded`, `queued` (waiting in the bar: see [Opening a video](#opening-a-video)) or `error`; `loaded` and `queued` carry a `message` when the review named in `previous` wasn't found: it opens without Last render, and waiting it's offered as "Claude sent <name>"). The `review` id in a `loaded` answer always names a review that exists: a video Claude opens gets its `review.json` at once, notes or not) and removes `open.json`. Only these requests are answered: an open from the bar, the switcher or the person's own pick writes nothing there. `open.json` holds one request at a time: the helper writes its own only once the one before is gone (`set -C`, so two helpers can't both write), and prints only an answer whose `path` is its video, read after its request was picked up; it never deletes `status.json`. So two sessions can open videos at the same moment |
| App → Claude | Send posts a review comment on the artifact; the platform delivers it to the attached Claude Code session. It goes only once `review.json` and every note's frame picture are saved (a frame that failed before is tried once more): if saving fails, nothing is posted or marked sent, and the line over the message box says why ("File access is off. Not sent.", the error bar saying why with its Turn on; otherwise "Couldn't save your notes. Not sent."). A second Send says what changed since the one before: notes marked `[new]` or `[edited]`, listed first so a long review's 4 KiB cut never drops them, and the deleted ones under "Withdrawn since the last Send"; one with only a message says nothing else changed, and leaves out the notes Claude already has. While Claude needs you (`blocked`), the message box is a reply box, with a draft of its own (a message being written waits, and comes back once the question is answered or gone). A reply draft belongs to one question (`fn:replyTo`): once that question is gone or changed it is dropped, so the next question starts empty; but while you type an answer (`S.held`, from the first key until you send it, empty the box or leave it), the question stays on screen and the box stays the reply box, whatever Claude does meanwhile (`replying()`); the same the other way round, while you type a message (`S.writing`) a question shows above the box and the box stays the message box until you send, empty or leave it: Send reply posts a comment starting "Spotframe reply on the review of", with Claude's question, the answer and any changed notes after it. With no session attached: `done.json` for a session running the helper's wait, and a copied prompt: "Apply the Spotframe review in <folder>", then the text a comment would carry, with no length limit (a later copy says what changed, as a second Send does) |
| Notes | `~/.spotframe/reviews/<video>-<size>/review.json` and `frames/*.jpg`. A new version's review names the one it answers (`previous`) and lists under Last render what Claude was sent from it (`sentNotes`): its notes as its last Send had them (`lastSent`: a note added after that Send stays with that version, unsent, and one changed since shows the words Claude has; a copied prompt counts as sent), then the notes it carried. A re-render saved over the same file leaves no way back to the version it replaced, so that version's notes never sent come along as the new version's own new notes, with their frame pictures, and so does its message; the question an open asks says so (`opts.same`), and that changed notes, deletions and marks don't come along. It copies those not yet marked fixed (`carried`, each with `from`: the review that has its frame), so a note is listed under Last render until it's fixed, however many rounds that takes; each carried note has `seen`, where it stood on this version (`{ version, check, reason }`, `check` `"still-wrong"` or null for not checked, `reason` what the person said is still wrong, if anything). `previous.reasons` holds those reasons by note id: after Still wrong, a Last render card shows one optional line for it, kept as it's typed (so it counts as unsent at once and survives a reload; Esc puts back what was there when the field was entered), removed with the mark. `root` is the film the version belongs to: the first version's review id (a first version is its own root; a new version takes the root of the review it answers), so the renders of one film form one family however they branch. `version` is the video's version number, shown as v1, v2…, in the order the person gets them across the whole family: 1 for a first video; a new version gets one more than the highest number given in its film (`numberFor`, with the highest per root kept in `localStorage` `fn:top`), and keeps it once given; null (no number shown) for a new version whose earlier review wasn't found. The chip, `review.json`, the ready bar, the switcher, the notification and the menu bar line all take it from `numberFor`. A render answering any review of the film on screen is a new version of it (`answersScreen(prev, root)`): it opens by itself when nothing is in progress, and the open asks about what is unsent. `lastSent` is what the last Send told Claude: each note's id, timecode, first words and signature (time, box, text), the checks and their reasons, and `changes` (null on a first Send): the ids of the notes that Send added and reworded, of the notes whose mark or reason it changed, and the notes it withdrew, which Claude reads when the comment couldn't list them all. What is unsent is what differs from it (`unsent()`, pure), plus the message typed and a note written but not added yet: everything Send would send (`unsentNow()`, `hasUnsent()`). Send's label, the question an open asks, `inProgress`, the switcher's rows, the panel dot, the sent marks and the next Send's [new], [edited] and withdrawn notes all come from that one definition, so a note added and deleted again, or a check turned on and off, leaves nothing to send. A second render answering the same review starts with the Fixed and Still wrong marks (and reasons) made on the one before it, and with what of them that render sent (`previous.told`, read by `toldLast()` until this version sends anything), so marks Claude already has aren't unsent again. An older version's notes to check stop keeping it under Yours once a newer version of the film has opened (the newest carries what wasn't checked); real unsent work on it still does. A `review.json` that can't be read is copied to `review-unreadable-<time>.json` beside it before the next save writes over it, and the error bar says so; if the review a version answers can't be read, or is gone (cleared as old, say: the bar then says it couldn't be found, not that it couldn't be read), its `carried` and `version` are kept as they were |
| Dock badge | The earlier notes still to check on every video that needs you: the version on screen, new versions waiting in the bar, and versions left with checks to make; notes from one review count once |
| Progress | Claude writes `reviews/<id>/progress.json`; the app shows it under Send as a five-part bar and a line for the current stage. A new version you haven't sent anything from yet also shows reports on the review it answers, once they're newer than it: that's Claude working on a note sent after it rendered that version |
| Threads | `~/.spotframe/threads.json`: the Claude Code session that works on each video, written by the attached session when it hands a review on ("One session per video" in the guide). Shown in Where Send goes |
| Switcher | Lists the rounds in `fn:rounds` (new versions waiting in the bar, and rounds Claude is on), the video on screen, and videos left with anything Send would send (said in Send's words: "1 Still wrong mark not sent", "message not sent") or a new version's notes still to check (`fn:pending`). One row per video, in the most urgent group it belongs to, its line joining what else it has left ("Sent, not picked up yet · message not sent"). The menu bar item's title counts the same groups: needs you (Claude's question, a new version waiting), working, sent. Each video's frame and selected note are kept in `fn:place` |
| Rounds | A sent review is followed until its new version opens, on screen or not (`localStorage` `fn:rounds`, one record per review: [Rounds](#rounds)); a new version for a video not on screen waits in a bar and `status.json` says `queued` |
| Review copies | `~/.spotframe/copies/<review id>.mp4`: an H.264 copy ffmpeg makes of a video the app can't play or read. `status.json` says `copying` meanwhile. Without ffmpeg, a file whose first bytes aren't a video container (`looksLikeVideo`), or an empty one, is "empty or damaged", not one that needs ffmpeg |

## Rounds

A round is one review's trip to Claude and back. `S.rounds` holds one record per review that is out with Claude, on screen or not: `{ id, name, path, phase, via, since, report, stage, reply, answer, said, prompt, before }` (`said`: the review's message, kept until a new one replaces it, or the reply, shown above the progress as "You said"; `reply`: the Send was an answer to Claude's question, so the stages Claude reached stay filled under "Reply sent"). Every change goes through `roundEvent(id, event)`, which runs the pure `nextRound(was, event)`, saves, makes the side effects (`roundEffects`: notifications) and redraws (`renderRounds`: the progress under Send, the ready bar, the menu bar item, the switcher, and the dot on the notes button while the notes are hidden; a round on screen that starts needing you opens hidden notes). Opening another video changes no record: a round goes on until its new version opens. The screen shows `shownRound()`: the record of the video on screen, or, until something is sent from a new version, the record of the review it answers.

| Phase | Means |
|---|---|
| `sending` | Send pressed, the comment or `done.json` not written yet; `before` is the record as it was, and what the screen shows meanwhile |
| `out` | Sent, no report from Claude yet. `via` says how: `code` (a comment to Claude Code) or `copy` (a prompt to paste, `done.json`) |
| `working`, `blocked`, `rendered` | Claude's last report (`report`): working on it, needs you (`error`), says its new version is ready (shown as the last stage still going, until that version opens) |
| `opened` | Its new version opened, and follows this record. Nothing shows under Send then (the toast and Last render say it); reports newer than that open (a late note) move it back to `working` and show |
| `waiting` | Its new version arrived while another video was on screen: it waits in the bar (`answer`). A video Claude sent that answers no review waits the same way, kept under its path with `answer.of` null: the bar says "Claude sent <name>" |

| Event | From | Does |
|---|---|---|
| `send(reply)` | any | `sending`, `since` now; a reply keeps the `stage` Claude reached |
| `sent(via)` | `sending` | `out`. At start, a Send a reload or quit cut off counts as sent (`via` unknown) |
| `sendFailed(here)` | `sending` | back to `before` on screen; ended off screen |
| `report(pr)` | `out` … `opened` | ignored if older than `since` or already seen; otherwise the phase its step names |
| `watch` | none | `opened` with no report: a version with nothing sent watches the review it answers |
| `answer` | any | `waiting` |
| `answerOpened(late)` | any | its new version opened: `opened`, bar entry gone; after a late Send (Send notes first), the round goes on as it was |
| `drop` | any | what waits in the bar is gone (a video that answers no review opened, the bar's × pressed, or its file gone when opened): over, or back to the round it was |
| `end` | any | over: a Send from a new version ends the round it watched, and a round off screen ends after a day without a word, unless it is a copied prompt no one has reported on. A version waiting in the bar stays |

"Sent" and "copied" (`#foot[data-state]`) are not stored: `renderFoot` works them out from `via` and `report`. With no session attached nothing is sent: the button reads "Copy for Claude (…)", and a round that went out `via: "copy"` shows one line, "Copied. Paste it into a Claude Code chat.", the button reads Copy again (`prompt`, what was copied), and no sent marks on its notes, until Claude's first report on it (`copiedOnly(r)`). Copy for Claude beside a Send that couldn't reach Claude Code copies the same way, but that Send still hasn't gone (`S.sendFail.copied`): until Claude reports on the copy, the line over the message box says so and Send keeps its label, and tries again with what that Send had. From that report until the round ends, the line over the message box reads "Picked up by Claude Code". Off screen it isn't sent either: the switcher lists it under Yours as "Copied for Claude, not pasted yet", the menu bar item doesn't count it, and it doesn't end after a day.

## Overlays

At most one dialog, sheet or popover is open, and `S.overlay` says which: `null`, or `{ kind, close(result), focus() }` with `kind` one of `confirm`, `setup`, `keys` (the three modals), `switch`, `skill`, `route` (popovers). `overlay(next, result)` is the only thing that changes it: it shows that overlay, hides the others (and sets `aria-expanded` on a popover's button), and tells the one it replaces how it ended, `"replaced"` or the `result` passed to `overlay(null, result)` (`"cancel"` by default). Never read or write the `hidden` of these elements; read `S.overlay`. It also gives the keyboard back: the first of a run of overlays remembers the text field you were typing in (`back`), and when the last one closes the keyboard goes back there, or to the player, unless what closed it already moved it somewhere outside the overlay.

`ask({ title, body, ok, danger, add, send, focus })` opens the confirm dialog and returns a promise of the answer: `"ok"`, `"add"`, `"send"`, `"cancel"` (Cancel, Esc, or its video leaving the screen) or `"replaced"`. `confirmDelete`, `askOpen` and `clearOldReviews` just await it; the three buttons are wired once. In `askOpen`, "Add note first" saves a half-written note and asks again with what is now unsent, and its Send button reads as Send itself does (`sendState()`) plus "first", once no note is half written (Send adds a written note first, so it counts in Send's label). `askOpen` also sets `refill` (`render()` calls it, so the dialog says what is true after a note is saved under it). Only opens the person starts ask: nothing Claude sends raises a dialog.

`overlayKey` is the first thing the document keydown handler asks. A modal swallows every key, closes on Esc and keeps Tab inside; the switcher takes its arrows; Esc closes a popover. One `pointerdown` listener closes a popover when the click is outside it and its button. Under a modal the Mac menu's items do nothing (the two Help sheets still swap).

## Opening a video

Every open goes through `openVideo(req)`: `req` is `{ path | file, name, previous, by, sent }`, `by` is `"claude"` (from `open.json`) or `"person"` (Open Video…, a drop, Open Recent, a switcher row, the bar's Open). The order of intent decides: `openVideo` numbers the request when it's made, and one requested later overtakes one still loading.

Nothing Claude sends asks a question or moves the keyboard. The inbox (`inbox`, reading `open.json`) opens Claude's video by itself only when `inProgress()` is false: nothing unsent on the video on screen (notes, marks, the message), no note or edit being written or box aimed, no text field in use, no dialog, sheet or popover, no other open. A new version of a review that isn't on screen waits too. Waiting means `offerReady`: the bar entry is recorded (`roundEvent`, saved) before Claude is told `queued`. The person opens it from the bar or the switcher when ready, and that open, like any they start, asks about unsent work through `askOpen`; there (`waits`) Cancel reads Not now, and the question says Not now leaves it in the bar.

The open has three parts:

- `buildScreen(req)` reads everything the new screen needs (the file, a review copy if it needs one, the frame rate, `review.json`, the review it answers) and writes to nothing global, so a half-open screen can't exist.
- Then, for an open Claude asked for, `inProgress()` is asked again: if the person started something while it loaded, it waits in the bar (`waits`). For an open the person started, if a note was written while it loaded, `ask()` asks before it's lost; Add note first saves it on the video it was written on, then starts the open again through `askOpen` (`reopen`), so a note now unsent on a version being replaced is asked about in the same words, and stays with that version (the switcher lists it under Yours as not sent): the new version, read again, lists only what Claude was sent.
- `commitScreen(next)` is one synchronous block: it leaves the old screen (an open edit saved, its place remembered) and assigns the new one. `S.screenN` counts the screens: code that awaits and then touches the screen keeps the number and checks it afterwards. `S.playerN` is the screen whose video the player has loaded; until then there is no place to remember.

A video dropped anywhere on the window opens through `openPicked`, as Open Video… does (asking first about a note being written); a drop on a dialog or sheet does nothing, and no drop navigates the window away. `buildScreen` reads `review.json` through `readReview`, which throws for a file whose notes, carried notes, `previous` or `lastSent` don't have the shape the app writes, so such a file is handled exactly as one that can't be parsed. Saved lists and maps in `localStorage` (`fn:rounds`, `fn:pending`, `fn:place`, `fn:recent`) of the wrong shape read as empty.

`finishOpen(req, out)` says how it ended, once: `loaded`, `overtaken`, `kept` (the person kept the video on screen), `waits` (Claude's video found the person in the middle of something), `cancelled` (the person pressed Cancel while its playable copy was made: `req.cancel()` ends the open at once and stops ffmpeg, as an overtaken open's ffmpeg is stopped too) or `error`. It writes the final answer in `status.json` only for `by: "claude"`, puts what Claude sent that didn't open in the bar (`offerReady`, its `queued` message saying why), shows a failure in the error bar (`alertMsg`, technical detail to the console and to `status.json`) and drops rows whose file is gone (a bar entry whose file is gone says to ask Claude to render it again). The same bar, cleared by the next open, says when a video's notes couldn't be read or the review it answers wasn't found. `S.opening` is the open in progress. A file waiting in the bar opens as that new version however it's opened. `tick` doesn't wait for an open, so Claude's progress and requests are read while a video loads.

## Note taking

`S.note` is the one value for where a note being written stands, and `note(ev)` the one function that changes it: the pure `nextNote(was, ev)` picks the next state and `renderNote` derives the rest (the drawing cursor, the note field's highlight, the box, the timecode label with "box", "spot" or "frame", the note field's hint, and focus only when the event names it). Every state but `none` holds the draft `{t, rect}` (`rect` null is the whole frame) and, while dictating into it, `dict: {base}`: the text before the phrase being heard, so a phrase that arrives after the note was saved or cancelled is dropped. The text lives only in the note field. Editing a saved note (`S.edit`) is separate. Code outside note taking reads it through `hasDraft()` and the read-only `S.mode` (`idle`, `draw`, `compose`).

| Event | none | aiming | dragging | writing |
|---|---|---|---|---|
| `write` (field, Add, mic; release; Return while aiming) | writing | writing | writing | writing |
| `aim` (N) | aiming | | | aiming |
| `drag` (a press that moves, or a press while aiming) | dragging | dragging | | dragging |
| `aside` (every seek and step, select a note, Esc while aiming or dragging, a cancelled drag) | | none, or writing if text | none, or writing if text | none, or writing if text |
| `cancel` (Esc in the field, save, play, another video) | | none | none | none |
| `dictate` (mic, typing while dictating) / `heard` (a finished phrase) | | sets / extends the draft's dictation base | same | same |
| `restore` (the video opens with a note kept from before a quit) | writing | | | |

`write` with a box or `null` re-pins the draft to the frame on screen; without one it keeps the draft. The draft's box shows only while its frame is on screen, and while dragging the field already says "box". A blank cell leaves the state as it is.

What is being written survives a reload or quit per video, as the message draft (`fn:msg:<id>`) does: `keepWriting()` saves the note being written (text, frame, box) and the open edit (`S.edit`) to `fn:writing:<id>` after every note event and edit change; `commitScreen` reads it back (`writingKept()`), puts the edit back at once and the note through `restore` once the player has the video. Saved, cancelled or left (the open asked first), it's gone. The mic is off while an edit box is open: dictation writes new notes. Clear all leaves the note being written alone.

## File access and the start screen

`S.access` says where the app stands before a video can be opened, `{ state }` plus, in a browser, `install`. `access(state, detail)` is the only writer and `renderStart()` the only painter of the start card (title, text, button, steps), from `S.access` and `S.setup`; an open in progress puts what it's doing in the title. Everything else reads it: `filesOn()` (`reading` or `ready`) says whether a video can be opened, so the drop guard, Open video and the Mac menu ask it, and the access check stops polling once it's true.

| State | Means | Card |
|---|---|---|
| `starting` | nothing known yet | Starting… |
| `browser` | no desktop app; `install` is `available`, `installed` (elsewhere) or `unavailable` | Install as app; open it from Applications; open it in the Claude desktop app |
| `asking`, `denied` | file access not given yet (`prompt`, or `unavailable` while the window loads), or turned off | Turn on file access, then the setup to come and Open a video, waiting |
| `reading` | file access on, the Claude Code setup not read yet | Starting…, so no step shows that might not apply |
| `ready` | setup read | the setup step if it needs you, then Open video; with nothing to decide, the plain drop screen |

Only a step the person must take is numbered: the optional Claude Code setup has an empty mark and a damaged settings file a "!", and each card has one filled button, the step that is on now.

`init` moves to `browser` or starts `setupAccess`, which asks for the access state now, every 3 s and on focus until it's on; Turn on (`turnOnAccess`) asks the desktop app. Access granted runs `startDesktop`: `reading`, then `ready` once `refreshSetup` has run. Access turned off while the app runs is noticed only when a save fails (`saveFailed`): the error bar says file access is off, with the same Turn on (`requestAccess`), and once it's on again (that button, or the window coming forward) the bar goes and the failed saves run again. Meanwhile (`accessOff()`) the line over the message box reads "File access is off. Not sent." in orange, and Send is off with its label, until access is back. Claude's requests and progress aren't read meanwhile, and nothing says so.

## Testing

```bash
npm install --offline   # Playwright, from the local npm cache
make verify             # build, then the end-to-end test
```

Three layers. Each catches what the others can't.

| Layer | Command | Catches | Blind to |
|---|---|---|---|
| End-to-end | `make e2e` (~30 s, headless) | Every feature, driven with real mouse and keys in Chromium: opening videos, notes (box, spot, whole frame, dictated), edit, delete, Clear all, frame stepping and shortcuts, both seek bars, Frames/Text, ⌘B, skills, Send and its states, Claude's progress steps, a new version from Claude, Last render checks and Compare, the switch confirmations, the start screens without file access (installed app and browser tab), the frame rate read from the video's header (24 and 29.97 fps fixtures), review copies, the Mac menus, notifications, Dock badge and menu bar item, the video switcher and picking up where you left off. Checks the screen, the files on disk and what would be sent to Claude | The real Claude desktop runtime |
| Live round | `node tests/live/review.mjs plan.json out-dir`, then a real Claude Code session (below) | What Claude does with a real review: reading the guide, progress, rendering, opening its new version in the installed app, a second Send, the next round, one session per video | Clicks in the installed app, and the comment channel (Send is recorded, then passed to the session by hand) |
| Manual | The list below, in the installed app | What only the desktop app and the platform do | Nothing, but it's slow |

The end-to-end test swaps the Claude desktop runtime (`window.claude`) for a stand-in, `tests/e2e/fake-claude.js`: file access goes to a throwaway folder, Allow answers yes, Send is recorded instead of posted, and the test speaks for dictation. Everything else is the real page in a real browser. It writes `build/e2e/report.md`, screenshots and a video per session, and exits 0 only if every check passed. It never touches your screen.

When you fix a bug, add the check that would have caught it to `tests/e2e/run.mjs` first, and see it fail.

### UX walkthrough

`tests/ux/capture.mjs` walks the app through every state a person can be in (start screens, setup, notes, Send and Claude's progress, new versions, the switcher, dialogs, errors; the tightest ones again at 960×600) and saves one PNG of each, with `index.md` saying what each shows and how it was reached. A reviewer looks at every picture for confusing UX, and a pull request that changes what is on screen includes before and after pictures. It uses the same stand-in runtime as the end-to-end test, so it is headless and touches nothing of yours. The films it opens are ffmpeg test patterns, made once into `build/ux-films/`.

```bash
make ux                                   # build, then ~2.5 min: build/ux/NNN-name.png and index.md
ONLY=A,C node tests/ux/capture.mjs        # just those parts (A start, C notes, E Send, F new versions, ...), into build/ux-partial/
OUT=build/ux-before node tests/ux/capture.mjs   # into another folder: do this on the base commit, then again on yours
node tests/ux/pair.mjs build/ux-before build/ux build/ux-pairs   # side-by-side PNGs and pairs.md
```

It exits 0 only if every scene reached its state, and names the ones that didn't. Pictures are paired by scene name (the part after the number), so keep a scene's name when its state stays the same. A new state in the app gets a scene in the same pull request; a state that is gone loses its scene.

### Live rounds

A live round runs a real review through real Claude Code sessions, with the installed app open:

1. `tests/live/review.mjs` drives the built page headlessly with real mouse and keyboard input and writes a real review: for each Send, `out-dir/send-N/review/` (review.json and frames) and `out-dir/send-N/comment.txt` (what the app would send to Claude). The plan format is at the top of the script.
2. Copy `send-N/review/` to `~/.spotframe/reviews/<id>/` and give the comment text to a Claude Code session, as the inbox would: a new session per video the first time, `SendMessage` to that session after.
3. Watch `~/.spotframe/reviews/<id>/progress.json` and `~/.spotframe/status.json`: the session reports its stages and opens its new version in the installed app.

It needs a small project the session can render. The first live rounds found what the stand-in runtime couldn't: a session doesn't know the exact time (so progress is timed by the file's save time), a second Send that arrives mid-turn waits for the turn to end (so its render answers the same review as the one before it), and how the review comment reads to a session that has nothing else.

### Manual checks (installed app)

Run these after a change that touches them, and after a platform update:

- [ ] File access: after publishing a new version, the app asks again; **Turn on file access** (or Spotframe → Permissions → Full access) turns it on.
- [ ] A video Claude sends opens on its own, or waits in the bar while notes are unsent or a note is being written.
- [ ] Send reaches the attached Claude Code session as one comment, the first time after asking to allow comments.
- [ ] Choose skill file… opens the Finder dialog.
- [ ] The Dock icon and title-bar logo match after a restart.
- [ ] The traffic lights sit level with the logo in the 60 px title bar (the window reloads once the first time a version with new window options opens), and the video starts level with the notes panel.
- [ ] In full screen (⌃⌘F), including on a Mac with a notch, the logo slides to the left edge; leaving full screen slides it back beside the traffic lights.
- [ ] Dictation (fn twice) types into the note field.
- [ ] The first Send asks to allow notifications and the menu bar item. While Claude works, the menu bar item shows the stage; with Spotframe in the background, a new version shows a notification and the Dock badge counts notes to check.
- [ ] The File, Edit, View, Window and Help menus show; ⌘O opens the Mac file chooser, ⌘C / ⌘V work in the note field, and ⌘B toggles the notes once.
- [ ] Right-clicking a note shows its menu; Copy Timecode and Show Frame in Finder work.
- [ ] Help → Report a Bug… opens the GitHub bug form in the browser with the build and macOS version filled in.
- [ ] A ProRes or HEVC file opens as a review copy when ffmpeg is installed.
- [ ] With reviews of two videos sent, the attached session starts one thread per video and records it in `threads.json`; Where Send goes names it; a thread's new version for the video not on screen shows in the bar.
- [ ] File → Clear Old Reviews… lists reviews older than 30 days and moves them to the Trash.
- [ ] ⌘P and Go → Switch Video… open the switcher once per press; ⌘] opens the next video that needs you once per press.

## README pictures

```bash
make screenshots        # ~2 min, needs ffmpeg
```

Renders a made-up "Lumen" launch card in two versions, then drives the real page with the test's stand-in runtime and plays Claude's part through the files it would write: notes, Send, progress, the new version, the checks, and the Send that takes what is still wrong back. Writes `docs/screenshots/icon.png` (as the app draws it for the Dock) and the round as `build/workflow.gif` (up to 1536 wide, stepped down until it's under GitHub's 10 MB upload limit, so it autoplays in the README) and an HD `build/workflow.mp4` (2720 wide). Neither goes in the repo: drag the GIF into a GitHub comment or the README editor to upload it, and use the `https://github.com/user-attachments/assets/...` link it gives as the README's `<img src>`. It also scans the recording for one-frame flashes, the one check here that sees pixels: a flash the app causes is a bug, so fix it and add the end-to-end check that would have caught it. Rerun after a visible change: commit the icon, and upload the new GIF.

## Publishing

`make build URL=<artifact link>`, then publish `build/spotframe.html` (capabilities desktop, dictation and comments) to that link, and click **Set up…** on the app's start screen (or Help → Set Up Claude Code…). By hand instead: copy `build/SKILL.md` and `build/spotframe.sh` to `~/.claude/skills/spotframe/`, and add the three rules the setup sheet lists to `permissions.allow` in `~/.claude/settings.json`. Without `URL`, the build is for the original.
