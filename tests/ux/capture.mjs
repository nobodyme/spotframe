// The UX capture walk: every state a person can be in, one PNG each, in walk order.
//   python3 scripts/build.py && node tests/ux/capture.mjs     → build/ux/NNN-name.png and build/ux/index.md (OUT=<dir> for another folder)
//   ONLY=A,C node tests/ux/capture.mjs                         → just those parts, into build/ux-partial/
// Exits 0 only if every scene reached its state, and prints the ones that didn't.
// Review only. It drives build/spotframe.html headless with the e2e stand-in runtime; nothing in src/ or tests/e2e/ changes.
import fs from "node:fs";
import path from "node:path";
import {
  start, shutdown, shot, finish, OUT, BUILD, RULES, film, filmAs, openVideo, drag, seekTo, boxNote, frameNote, settle, noteCount,
  toastText, waitToast, clickMenu, menuText, writeOpen, waitStatus, writeProgress, progressShown, reviewIdFor, readJSON,
  visible, text, sleep, until, need, makeHome, setUpHome,
} from "./lib.mjs";

fs.mkdirSync(OUT, { recursive: true });
const only = process.env.ONLY ? process.env.ONLY.split(",") : null;
const wanted = (part) => !only || only.includes(part);
const failures = [], pageErrors = [];
async function run(part, name, fn) {
  if (!wanted(part)) return;
  console.log(`\n== ${part} ${name}`);
  try { await fn(); } catch (e) { failures.push(`${part} ${name}: ${e.message.split("\n")[0]}`); console.log("FAILED", part, name, e.message); }
}
const done = async (s, label) => { if (s.errors.length) pageErrors.push(`${label}: ${s.errors.join(" | ")}`); await s.close(); };
const SMALL = { width: 960, height: 600 }, FULL = { width: 1360, height: 860 };
async function small(page, fn) { await page.setViewportSize(SMALL); await sleep(450); await fn(); await page.setViewportSize(FULL); await sleep(350); }
const drop = (page, name, type, fromPath = null) => page.evaluate(async ([name, type, fromPath]) => {
  let bytes = new Uint8Array(64);
  if (fromPath) { const r = await window.__fsBridge("readFile", fromPath, null); bytes = Uint8Array.from(atob(r.value), (c) => c.charCodeAt(0)); }
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], name, { type }));
  document.getElementById("stage").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
}, [name, type, fromPath]);
const deselect = async (page) => { await page.focus("#stage"); await page.keyboard.press("Escape"); await sleep(120); };
const sendAndWait = async (page) => { await page.click("#sendBtn"); await until(async () => /^Sent|^Check|^All fixed|^Copy for Claude$|^Copy again$/.test(await text(page, "#sendBtn")), 6000); await sleep(200); };
const waitAlert = (page, re, ms = 8000) => until(async () => re.test(await text(page, "#bannerText")), ms, 50).then((ok) => { if (!ok) throw new Error("never saw the alert " + re); });
const hideToast = (page) => page.evaluate(() => { document.getElementById("toast").hidden = true; });
const setCfg = (page, o) => page.evaluate((o) => Object.assign(window.__SF_CONFIG, o), o);
const setFocus = (page, on) => page.evaluate((on) => { document.hasFocus = () => on; }, on);
const stepsOf = (page) => page.$$eval("#startList li", (lis) => lis.map((li) => li.textContent));

const LONG = "The caption runs past the safe area on the right and the last two words are cut off on a phone. Shorten it to one line, or drop the font size a step and wrap after “harbour”. Also the drop shadow under it is much heavier than on the title card, which makes it look like a different template. Match the title card.";

/* ====================================================================== A. Start screens */
const A = (...a) => shot("A", ...a);
const B = (...a) => shot("B", ...a);

await run("A", "starting", async () => {
  // The desktop runtime takes a moment to answer on a real launch; here it's held for 5 s so the first screen can be seen.
  const s = await start({ access: "granted" }, { extraInit: `(() => { const u = window.claude.use; window.claude.use = async (n) => { await new Promise((r) => setTimeout(r, 5000)); return u(n); }; })();` });
  await A(s.page, "starting", "The first thing on screen at launch, before the desktop runtime has answered: “Starting…”.", "opening the app with the runtime's answer held back 5 s (on a real launch this shows for a moment).");
  await done(s, "starting");
});

await run("A", "reading the setup", async () => {
  // File access is on and the Claude Code setup is being read: still the quiet Starting… card, no steps yet.
  const SKILL_FILE = "~/.claude/skills/spotframe/SKILL.md";
  const s = await start({ access: "granted", hold: [SKILL_FILE] }, { setUp: false });
  await until(() => s.page.evaluate((p) => window.__sf.waiting(p) > 0, SKILL_FILE));
  await A(s.page, "starting-reading-setup", "File access is on and the Claude Code setup is being read: the same quiet “Starting…”, no steps or buttons.", "opening the app with the read of the installed guide held back.");
  await s.page.evaluate((p) => window.__sf.release(p), SKILL_FILE);
  await done(s, "reading the setup");
});

await run("A", "access off", async () => {
  const s = await start({ access: "prompt" }, { setUp: false });
  await until(async () => (await stepsOf(s.page)).length === 3);
  await A(s.page, "first-run-access-off", "First run, file access not given yet: two numbered steps with the optional setup between them unnumbered; Turn on is the one filled button.", "opening the installed app for the first time (access “prompt”, Claude Code never set up).");
  await small(s.page, () => shot("K", s.page, "small-first-run-access-off", "First run, file access not given yet, in the smallest window.", "resizing to 960×600."));
  await done(s, "access off");
});

await run("A", "access denied", async () => {
  const s = await start({ access: "denied" }, { setUp: false });
  await until(async () => (await stepsOf(s.page)).length === 3);
  await A(s.page, "access-denied", "File access was denied earlier: the first step says “It's off.”", "opening the app with file access denied.");
  await done(s, "access denied");
});

await run("A", "access again after update", async () => {
  const s = await start({ access: "prompt" }, { extraInit: `localStorage.setItem("fn:setupAt", "1");` });
  await until(async () => (await stepsOf(s.page)).length === 2);
  await A(s.page, "access-off-after-update", "After an app update that asks for file access again, with Claude Code set up before: two steps.", "opening a new version (access “prompt”) in a home where setup was done earlier.");
  await done(s, "access again");
});

await run("A", "never set up → set up", async () => {
  const s = await start({ access: "granted" }, { setUp: false });
  const { page } = s;
  await until(async () => (await stepsOf(page)).length === 2);
  await A(page, "access-on-claude-never-set-up", "File access on, Claude Code never set up: the optional setup row, unnumbered, with Not now / Set up…, then step 1 Open a video, the one filled button.", "opening the app with access granted and no Spotframe rules or guide in ~/.claude.");
  await small(page, () => shot("K", page, "small-access-on-claude-never-set-up", "File access on, Claude Code never set up, in the smallest window.", "resizing to 960×600."));
  await page.click('#startList button:has-text("Set up…")');
  await until(() => visible(page, "#setup"));
  await B(page, "setup-sheet", "The setup sheet as first opened.", "pressing Set up… on the start screen.");
  await page.click("#scriptMore");
  await page.click("#guideMore");
  await sleep(150);
  await B(page, "setup-sheet-guide-shown", "The setup sheet with the guide preview opened as well (top of the sheet).", "pressing “Show the guide ›”.");
  await small(page, () => shot("K", page, "small-setup-sheet-expanded", "The setup sheet with both parts opened, in the smallest window.", "resizing to 960×600."));
  await page.click("#setupWrite");
  await waitToast(page, /set up for Spotframe/);
  await A(page, "claude-code-set-up", "Just after Allow: a toast confirms, and the start screen is the plain drop screen.", "pressing Allow in the setup sheet.");
  await hideToast(page);
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  await until(() => visible(page, "#setup"));
  await B(page, "setup-sheet-ready", "The setup sheet when everything is in place.", "choosing Help → Set Up Claude Code….");
  await done(s, "never set up");
});

await run("A", "plain start", async () => {
  const s = await start();
  await until(() => visible(s.page, "#emptyOpen"));
  await sleep(300);
  await A(s.page, "start-set-up", "The start screen with nothing left to decide: the plain drop screen.", "opening the app with access on and Claude Code set up.");
  await done(s, "plain start");
});

await run("A", "setup skipped", async () => {
  const s = await start({ access: "granted" }, { setUp: false });
  await until(async () => (await stepsOf(s.page)).length === 2);
  await s.page.click('#startList button:has-text("Not now")');
  await until(() => visible(s.page, "#emptyOpen"));
  await A(s.page, "setup-skipped-start", "After Not now: the plain drop screen, nothing else.", "pressing Not now on the setup step.");
  await openVideo(s.page, filmAs(s.home, "harbor-launch.mp4", film("harbor-v1")));
  await s.page.click("#skillBtn");
  await sleep(200);
  await A(s.page, "setup-skipped-skill-menu", "Where a skipped setup can be found again, once a video is open: the last row of the Attach skill menu.", "opening a video after Not now, then pressing Attach skill.");
  await done(s, "setup skipped");
});

await run("A", "one new permission", async () => {
  const home = makeHome();
  setUpHome(home, RULES.slice(0, 2));
  const s2 = await start({ access: "granted" }, { home, setUp: false });
  await until(async () => (await stepsOf(s2.page)).length === 2);
  await A(s2.page, "one-new-permission", "An update that needs one permission the earlier setup didn't have: an optional row with Review…, then Open video….", "opening the app in a home whose Claude Code settings have two of the three Spotframe rules.");
  await small(s2.page, () => shot("K", s2.page, "small-one-new-permission", "One new permission, in the smallest window.", "resizing to 960×600."));
  await s2.page.click('#startList button:has-text("Review…")');
  await until(() => visible(s2.page, "#setup"));
  await B(s2.page, "setup-sheet-one-new", "The setup sheet when one permission is new: that card is outlined and tagged New.", "pressing Review… on the start screen.");
  await done(s2, "one new permission");
});

await run("A", "settings invalid", async () => {
  const home = makeHome();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/settings.json"), "{ not json");
  const s = await start({ access: "granted" }, { home, setUp: false });
  await until(async () => (await stepsOf(s.page)).length === 2);
  await A(s.page, "settings-invalid", "Claude Code's settings file is damaged (isn't valid JSON): a notice marked “!”, saying to ask Claude Code to repair it, with OK.", "opening the app in a home whose ~/.claude/settings.json is broken.");
  await small(s.page, () => shot("K", s.page, "small-settings-invalid", "The damaged settings notice, in the smallest window.", "resizing to 960×600."));
  await clickMenu(s.page, ["Help", "Set Up Claude Code…"]);
  await until(() => visible(s.page, "#setup"));
  await B(s.page, "setup-sheet-settings-invalid", "The setup sheet when the settings file can't be added to: no Allow, one OK.", "Help → Set Up Claude Code… (the start screen's row has only OK).");
  await done(s, "settings invalid");
});

await run("A", "setup can't write", async () => {
  const home = makeHome();
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/skills"), "a file where the skills folder should be");
  const s = await start({ access: "granted" }, { home, setUp: false });
  await until(async () => (await stepsOf(s.page)).length === 2);
  await s.page.click('#startList button:has-text("Set up…")');
  await until(() => visible(s.page, "#setup"));
  await s.page.click("#setupWrite");
  await until(async () => (await text(s.page, "#setupState")).startsWith("Couldn't"), 3000);
  await B(s.page, "setup-sheet-write-failed", "Setup couldn't write its files: the footer says so in plain words and the button reads Try again.", "pressing Allow in a home where ~/.claude/skills can't be written (a file is in the way).");
  await done(s, "setup can't write");
});

await run("A", "file access lost", async () => {
  // File access turned off while a video is open: the next save says so, with Turn on.
  const s = await start({ access: "granted" }); const { page, home } = s;
  await openVideo(page, filmAs(home, "harbor-launch.mp4", film("harbor-v1"))); await settle(page);
  await page.evaluate(() => window.__sf.setAccess("denied"));
  await page.click("#cText"); await page.keyboard.insertText("The logo sits too low here"); await page.keyboard.press("Enter");
  await waitAlert(page, /file access is off/);
  await A(page, "access-lost-bar", "File access was turned off while the app ran: the error bar says notes can't be saved, with Turn on; the line over the message box turns orange, “File access is off. Not sent.”, and Send is off with its label.", "turning file access off with a video open, then adding a note.");
  await small(page, () => shot("K", page, "small-access-lost-bar", "The file-access-off bar, in the smallest window.", "resizing to 960×600."));
  // Turned on again, then off and not noticed yet: Send is on, and pressing it is what finds out.
  await page.evaluate(() => window.__sf.setAccess("granted")); await page.click("#bannerBtn");
  await need(until(async () => !(await visible(page, "#banner")) && !(await page.isDisabled("#sendBtn")), 4000), "the bar gone and Send on");
  await sleep(1000); // the saves that failed run again first
  await page.evaluate(() => window.__sf.setAccess("denied"));
  await page.click("#sendBtn");
  await waitAlert(page, /file access is off/);
  await need(until(async () => (await text(page, "#routeFail")) === "File access is off. Not sent.", 4000), "the line “File access is off. Not sent.”"); await settle(page);
  await A(page, "send-access-off", "Send with file access off: nothing is posted; the bar says why, with its one Turn on; the line over the message box reads “File access is off. Not sent.” in orange, and Send goes off, keeping its label.", "turning file access on again, then off, and pressing Send.");
  await small(page, () => shot("K", page, "small-send-access-off", "Send with file access off, in the smallest window.", "resizing to 960×600."));
  await done(s, "file access lost");
});

await run("A", "browser tab", async () => {
  let s = await start({ installed: false, comments: false }, { setUp: false });
  await until(async () => (await text(s.page, "#emptyTitle")).startsWith("Install"));
  await A(s.page, "browser-tab-install", "The page in a Claude browser tab that can install it: “Install Spotframe as an app to start”.", "opening the page in the desktop app's browser tab, not installed (runtime present, no file access).");
  await done(s, "browser tab");
  s = await start({ desktop: false, comments: false }, { setUp: false });
  await until(async () => (await text(s.page, "#emptyTitle")).startsWith("Open Spotframe in"));
  await A(s.page, "no-desktop-runtime", "No desktop runtime at all (claude.ai in a web browser).", "opening the page where the runtime has no desktop capability.");
  await done(s, "no desktop");
});

/* ====================================================================== C. A video open, notes */
const C = (...a) => shot("C", ...a);
const K = (...a) => shot("K", ...a);

await run("C", "notes", async () => {
  const s = await start(); const { page, home } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1"));
  await openVideo(page, V); await settle(page);
  await C(page, "video-open-no-notes", "A video just opened, no notes: the note field under the picture, the empty notes panel, Send off.", "Open video… and choosing harbor-launch.mp4.");
  await seekTo(page, 1.5);
  await page.focus("#stage"); await page.keyboard.press("n"); await sleep(250);
  await C(page, "add-note-mode", "After pressing N: the picture dims and the note field says how to aim.", "pressing N on the paused video.");
  await small(page, () => shot("K", page, "small-add-note-mode", "After pressing N, in the smallest window: the aiming hint in the note field.", "resizing to 960×600."));
  await drag(page, [0.33, 0.25], [0.62, 0.6], { release: false });
  await page.mouse.up(); await sleep(200);
  await C(page, "box-drawn-note-field", "The box is drawn and the note field is active, nothing typed yet (“box · 00:00:01:15”).", "letting go of the mouse.");
  await page.keyboard.insertText("The logo sits too low here, move it into the top third");
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 1); await settle(page);
  await C(page, "one-note", "One note saved: it's selected in the list, its box stays on the picture, Send reads “Send 1 note”.", "pressing Return.");
  // spot note
  await seekTo(page, 2.5);
  await page.focus("#stage"); await page.keyboard.press("n");
  { const b = await page.locator("#ov").boundingBox(); await page.mouse.click(b.x + b.width * 0.72, b.y + b.height * 0.38); }
  await sleep(150); await hideToast(page);
  await page.keyboard.insertText("This dot flickers for two frames");
  await C(page, "spot-note-typed", "A spot note: N, then one click, gives a small box around the spot.", "pressing N and clicking once on the picture, then typing.");
  await page.keyboard.press("Enter"); await until(async () => (await noteCount(page)) === 2);
  // whole frame
  await seekTo(page, 3.2);
  await page.click("#cText");
  await page.keyboard.insertText("The whole shot feels too dark next to the one before");
  await sleep(100);
  await C(page, "whole-frame-note-typed", "A whole-frame note being written (“frame · 00:00:03:06”): the picture gets a violet edge.", "clicking the note field and typing, without drawing a box.");
  await page.click("#cText"); await page.keyboard.press("Enter"); await until(async () => (await noteCount(page)) === 3);
  await hideToast(page);
  await seekTo(page, 3.8);
  await page.click("#cText"); await page.keyboard.press("Enter");
  await waitToast(page, /Write what should change/);
  await C(page, "empty-note-refused", "Return in an empty note field: a toast asks for text.", "clicking the note field and pressing Return with nothing typed.");
  await page.keyboard.press("Escape"); await hideToast(page);
  await boxNote(page, 4.2, LONG, [0.55, 0.62], [0.95, 0.9]);
  await seekTo(page, 5.0);
  await page.click("#cText");
  for (const [i, line] of ["Three things in this shot:", "1. the caption is cut off on the right", "2. the fade starts too early", "3. the music drops out for a beat"].entries()) {
    if (i) await page.keyboard.press("Shift+Enter");
    await page.keyboard.insertText(line);
  }
  await sleep(150);
  await C(page, "multi-line-note-typed", "A note with four lines being written: the note field grows and the picture shrinks to make room.", "typing with Shift+Return between lines.");
  await page.keyboard.press("Enter"); await until(async () => (await noteCount(page)) === 5);
  await deselect(page); await page.evaluate(() => { document.getElementById("scroll").scrollTop = 0; }); await settle(page);
  await C(page, "five-notes", "Five notes, none selected: a boxed one, a spot, a whole-frame one, a long one and a four-line one.", "saving five notes, then Esc to deselect.");
  await small(page, async () => { await settle(page); await K(page, "small-five-notes", "Five notes in the smallest window.", "resizing to 960×600."); });
  await page.locator("#noteList > li").nth(1).hover(); await sleep(200);
  await C(page, "note-hover", "The mouse over the second note: Edit and Delete appear at its top right.", "moving the mouse over a note.");
  await page.locator("#noteList > li").nth(3).click(); await sleep(250); await settle(page);
  await page.locator("#noteList > li").nth(3).scrollIntoViewIfNeeded();
  await C(page, "long-note-selected", "The long note selected: its text shows in full and the playhead jumps to its frame.", "clicking the long note.");
  await page.locator("#noteList > li").nth(0).scrollIntoViewIfNeeded();
  await page.locator("#noteList > li").nth(0).hover();
  await page.locator("#noteList > li").nth(0).locator('button[title="Edit"]').click(); await sleep(200);
  await C(page, "note-editing", "A note being edited in place, with Cancel and Save.", "pressing the pencil on the first note.");
  await page.locator("#noteList .editrow button", { hasText: "Cancel" }).click();
  await page.click('.seg [data-view="text"]'); await sleep(400); await settle(page);
  await C(page, "notes-text-view", "The notes in Text view (no thumbnails); the long note is still selected.", "pressing Text at the top of the notes panel.");
  await deselect(page);
  await page.click('.seg [data-view="frames"]'); await sleep(400);
  await page.keyboard.press("Meta+b"); await sleep(400); await settle(page);
  await C(page, "notes-hidden", "The notes panel hidden: the Send button and Claude's progress go with it, and the notes button at the bottom left carries a violet dot (notes not sent).", "pressing ⌘B.");
  await page.keyboard.press("Meta+b"); await sleep(400);
  { const b = await page.locator("#seek").boundingBox(); await page.mouse.move(b.x + b.width * 0.62, b.y + b.height / 2); }
  await sleep(200);
  await C(page, "seek-bar-hover", "The mouse over the simple seek bar: a timecode chip, no picture.", "moving the mouse over the seek bar.");
  await page.click('[data-seek="film"]');
  await until(() => page.evaluate(() => document.getElementById("stripCanvas").classList.contains("ready")), 30000);
  await sleep(2500);
  { const b = await page.locator("#seek").boundingBox(); await page.mouse.move(b.x + b.width * 0.62, b.y + b.height / 2); }
  await sleep(300);
  await C(page, "filmstrip-hover", "The filmstrip seek bar with the hover preview: a frame picture and its timecode.", "switching to the filmstrip (button at the right of the transport row) and moving the mouse over it.");
  await settle(page);
  // Full screen: the page reads it from the window's place and size, as the e2e test fakes it.
  await page.evaluate(() => {
    Object.defineProperty(window, "screenY", { configurable: true, get: () => 32 });
    Object.defineProperty(screen, "width", { configurable: true, get: () => 1512 });
    Object.defineProperty(screen, "height", { configurable: true, get: () => 982 });
  });
  await page.setViewportSize({ width: 1512, height: 950 }); await sleep(800); await settle(page);
  await shot("J", page, "full-screen", "Full screen on a 14-inch MacBook Pro (1512×950 below the notch): the logo slides to the left edge where the traffic lights were.", "faking the window's place and size the way tests/e2e/run.mjs does; the screenshot is 1512×950.");
  await done(s, "notes");
});

await run("C", "very long note, writing kept, long name", async () => {
  const s = await start(); const { page, home } = s;
  const V = filmAs(home, "Quarterly-launch-film_FINAL_final_v7_colour-graded_for-the-keynote-stage-export-v2.mp4", film("harbor-v1"));
  await openVideo(page, V); await settle(page);
  await small(page, async () => { await settle(page); await K(page, "small-long-file-name", "A long file name in the smallest window: its start shortens with “…”, its end (“-export-v2.mp4”) shows.", "opening a video with an 86-character name, at 960×600."); });
  await frameNote(page, 1, "Hold the opening card a beat longer");
  await seekTo(page, 2);
  await page.click("#cText"); await page.keyboard.insertText("L".repeat(3000)); await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 2); await settle(page);
  await C(page, "very-long-note-selected", "A 3,000-character note just saved (so selected): it shows in a box that scrolls, and the first note stays in sight.", "pasting 3,000 characters into the note field and pressing Return.");
  await small(page, async () => { await settle(page); await K(page, "small-very-long-note-selected", "The same in the smallest window.", "resizing to 960×600."); });
  await deselect(page); await settle(page);
  await C(page, "very-long-note", "The same note, not selected: four lines, then cut.", "Esc to deselect.");
  await seekTo(page, 3);
  await drag(page, [0.2, 0.2], [0.45, 0.5], { release: false });
  await C(page, "box-being-dragged", "A box being dragged, the button still held: the note field already says “box” and asks what should change.", "pressing on the paused picture and dragging, before letting go.");
  await page.mouse.up();
  await page.keyboard.insertText("The logo sits too close to the edge");
  const first = page.locator("#noteList > li").first();
  await first.hover(); await first.locator('button[title="Edit"]').click();
  await first.locator("textarea").fill("Hold the opening card two beats longer");
  await page.reload(); await until(() => page.evaluate(() => document.title === "Spotframe"));
  await openVideo(page, V); await sleep(500); await settle(page);
  if ((await page.inputValue("#cText")) !== "The logo sits too close to the edge") throw new Error("the note being written didn't come back");
  await C(page, "writing-kept-after-reopen", "After a quit, the video opened again: the note being written is back with its box, and the open edit with its text.", "drawing a box and typing a note, editing another, then reloading and opening the video again.");
  await done(s, "very long note");
});

await run("C", "dictation", async () => {
  const s = await start({ access: "granted" }, { extraInit: `(() => { const L = {}; const dict = { onPartial: (f) => { L.p = f; }, onFinal: (f) => { L.f = f; }, onState: (f) => { L.s = f; }, start: async () => { L.s({ state: "listening" }); setTimeout(() => L.p({ text: "make the title a bit bigger and" }), 300); }, stop: async () => { L.s({ state: "idle" }); } }; const u = window.claude.use; window.claude.use = async (n) => (n === "dictation" ? dict : u(n)); })();` });
  const { page, home } = s;
  await openVideo(page, filmAs(home, "harbor-launch.mp4", film("harbor-v1"))); await seekTo(page, 2); await settle(page);
  await page.click("#micBtn"); await sleep(600);
  await C(page, "dictating", "Dictation on: the mic button in the note field turns orange and words appear as they're heard.", "pressing the mic button, with a stand-in for the dictation capability (the e2e stand-in has none).");
  await done(s, "dictation");
});

await run("C", "forty notes", async () => {
  const s = await start(); const { page, home } = s;
  await openVideo(page, filmAs(home, "lantern-teaser.mp4", film("lantern-v2")));
  const words = ["Trim two frames off the head", "Lantern glow clips to white", "Title enters late", "Hold this beat longer", "Colour shifts green here", "Subtitle overlaps the lantern", "Cut feels abrupt", "Logo too small", "Too much grain", "Fade is uneven"];
  for (let i = 0; i < 40; i++) {
    const t = 0.1 + i * 0.19, txt = words[i % words.length] + (i % 7 === 3 ? ", and check it against the storyboard frame for this scene" : "");
    if (i % 3 === 0) await boxNote(page, t, txt, [0.1 + (i % 5) * 0.12, 0.2], [0.35 + (i % 5) * 0.12, 0.55]);
    else await frameNote(page, t, txt);
  }
  await deselect(page); await page.evaluate(() => { document.getElementById("scroll").scrollTop = 0; }); await settle(page);
  await C(page, "forty-notes", "Forty notes in Frames view (the list scrolls; the seek bar carries forty markers).", "saving forty notes on an 8-second video.");
  await small(page, async () => { await settle(page); await K(page, "small-forty-notes", "Forty notes in the smallest window.", "resizing to 960×600."); });
  await done(s, "forty notes");
});

/* ====================================================================== D. Attach skill */
const D = (...a) => shot("D", ...a);
await run("D", "skill menu", async () => {
  let s = await start(); let { page, home } = s;
  await openVideo(page, filmAs(home, "harbor-launch.mp4", film("harbor-v1"))); await settle(page);
  await page.click("#skillBtn"); await sleep(250);
  await D(page, "skill-menu-empty", "The Attach skill menu with no skill attached and no other skills installed.", "pressing Attach skill.");
  await page.keyboard.insertText("video-rev");
  await D(page, "skill-menu-typing", "A skill name being typed.", "typing in the name field.");
  await page.keyboard.insertText("iew"); await page.keyboard.press("Enter");
  await waitToast(page, /will use/);
  await hideToast(page);
  await page.click("#skillBtn"); await sleep(250);
  await D(page, "skill-menu-attached", "The menu reopened with that skill attached.", "pressing the Skill button again.");
  await done(s, "skill menu");
  const h2 = makeHome();
  for (const n of ["video-generation", "hyperframes", "brand-voice", "media-use", "captions", "colour-grade", "house-style", "storyboard", "sound-mix", "title-cards", "lower-thirds", "export-presets", "review-checklist", "voiceover"]) fs.mkdirSync(path.join(h2, ".claude/skills", n), { recursive: true });
  s = await start({ access: "granted", pickPath: "/Users/sam/Documents/brand/video-style/SKILL.md" }, { home: h2 }); ({ page, home } = s);
  await openVideo(page, filmAs(home, "harbor-launch.mp4", film("harbor-v1"))); await settle(page);
  await page.click("#skillBtn"); await sleep(400);
  await D(page, "skill-menu-suggestions", "The menu when Claude Code has other skills installed: up to twelve are offered as chips.", "pressing Attach skill in a home with fourteen skills in ~/.claude/skills.");
  await page.click("#skillPick");
  await waitToast(page, /will use/);
  await hideToast(page);
  await page.click("#skillBtn"); await sleep(300);
  await D(page, "skill-menu-file-attached", "A skill file attached: the button names its folder and the menu shows the full path.", "Choose skill file… and picking a SKILL.md in the Finder dialog.");
  await page.fill("#skillName", "motion-graphics-house-style-2026-final"); await page.keyboard.press("Enter");
  await sleep(300); await hideToast(page); await settle(page);
  await D(page, "skill-long-name", "A skill with a long name: the button cuts it off.", "typing a long name and pressing Return.");
  await done(s, "skill menu 2");
});

/* ====================================================================== E. Send */
const E = (n) => (...a) => shot("E" + n, ...a);
const threeNotes = async (page) => {
  await boxNote(page, 1.5, "The logo sits too low here, move it into the top third", [0.33, 0.25], [0.62, 0.6]);
  await frameNote(page, 3.2, "The whole shot feels too dark next to the one before");
  await boxNote(page, 4.6, "Caption is cut off on the right", [0.55, 0.62], [0.95, 0.9]);
  await deselect(page);
};

// The two states that only come with real silence run alongside the rest of the walk.
const slow = [];
if (wanted("E")) slow.push((async () => {
  const E8 = E(8);
  try {
    const s = await start({ access: "granted", route: "no_session" }); const { page, home } = s;
    const CV = filmAs(home, "harbor-launch.mp4", film("harbor-v1"));
    await openVideo(page, CV);
    await threeNotes(page); await settle(page);
    await E8(page, "no-session-attached", "No Claude Code session has the app attached: the line over the message box reads “No Claude Code session attached”, Send still reads “Send 3 notes”.", "opening the app while the runtime answers “no_session” for sending to Claude.");
    await page.click("#routeBtn"); await sleep(300);
    await E8(page, "no-session-popover", "The info popover for that state.", "pressing the “No Claude Code session attached” line.");
    await page.keyboard.press("Escape");
    await page.click("#sendBtn"); await sleep(700); await settle(page);
    await E8(page, "copy-route-sent", "Copy for Claude pressed: one line, “Copied. Paste it into a Claude Code chat.”, and the main button reads “Copy again”; no ✓ on the notes.", "pressing Copy for Claude in that state.");
    await small(page, async () => { await settle(page); await E8(page, "small-copy-route-sent", "The same in the smallest window.", "resizing to 960×600."); });
    writeProgress(s.sf, reviewIdFor(CV), "received", "Read 3 notes"); await progressShown(page, "Claude has it"); await sleep(300); await settle(page);
    await E8(page, "copy-route-picked-up", "A session waiting on Spotframe reports: the copied line turns into Claude's progress, the notes get their ✓, the line over the message box reads “Picked up by Claude Code” with a blue dot, and Send reads “Sent ✓ · add a note or message to copy again”.", "Claude writing step “received”.");
    await done(s, "copy route");
  } catch (e) { failures.push("E copy route: " + e.message.split("\n")[0]); }
})());
if (wanted("E")) slow.push((async () => {
  try {
    const s = await start(); const { page, home } = s;
    await openVideo(page, filmAs(home, "harbor-launch.mp4", film("harbor-v1")));
    await threeNotes(page);
    await sendAndWait(page);
    await sleep(62000); await settle(page);
    await E(3)(page, "delivered-no-update", "A minute after Send with no word from Claude: an orange line says it was delivered and to check that session.", "waiting 62 s after Send (real time) without Claude writing any progress.");
    await done(s, "silent");
  } catch (e) { failures.push("E silent: " + e.message.split("\n")[0]); }
})());

await run("E", "send and progress", async () => {
  const E1 = E(1), E2 = E(2), E4 = E(4);
  const s = await start(); const { page, home, sf } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), id = reviewIdFor(V);
  await openVideo(page, V);
  await threeNotes(page); await settle(page);
  await page.click("#routeBtn"); await sleep(300);
  await E1(page, "where-send-goes", "The info popover on “Sends to Claude Code”.", "pressing the “Sends to Claude Code ⓘ” line over the message box.");
  await page.keyboard.press("Escape");
  await page.click("#msgText");
  await page.keyboard.insertText("These are all about the harbour scene. Keep the music as it is.");
  await settle(page);
  await E1(page, "ready-to-send-with-message", "Three notes and a message, ready to send: “Send 3 notes + message”.", "typing in the message box.");
  await setCfg(page, { sendDelay: 2500 });
  await page.click("#sendBtn"); await sleep(400);
  await E1(page, "sending", "While the Send is going out: the button reads “Sending…”.", "pressing Send (the stand-in holds the answer 2.5 s).");
  await until(async () => /^Sent/.test(await text(page, "#sendBtn")), 6000); await setCfg(page, { sendDelay: 0 }); await sleep(300); await settle(page);
  await E2(page, "sent-waiting", "Sent: each note gets a green ✓, the button reads “Sent ✓ · add a note or message to send again”, and the progress bar starts at “Sent”.", "the Send completing.");
  writeProgress(sf, id, "received", "Read 3 notes and your message"); await progressShown(page, "Claude has it");
  await E2(page, "progress-received", "Stage 2 of 5: “Claude has it”.", "Claude writing progress.json with step “received”.");
  writeProgress(sf, id, "working", "Moving the logo up in scene 2"); await progressShown(page, "Working on your notes");
  await E2(page, "progress-working", "Stage 3 of 5: “Working on your notes”.", "Claude writing step “working”.");
  writeProgress(sf, id, "rendering", "Rendering 180 frames"); await progressShown(page, "Rendering a new version");
  await E2(page, "progress-rendering", "Stage 4 of 5: “Rendering a new version”.", "Claude writing step “rendering”.");
  writeProgress(sf, id, "working", "Re-timing the caption in scene 3 so it clears the safe area on phones, then matching its drop shadow to the title card's, then checking both against the two other captions in the film so all three use the same template before rendering again");
  await until(async () => (await text(page, "#steps .pdetail")).startsWith("Re-timing")); await sleep(200);
  await E2(page, "progress-long-detail", "A long progress detail: three lines, then cut with “…”.", "Claude writing a 240-character detail (the guide asks for under 80).");
  writeProgress(sf, id, "error", "Two logo files in assets/: logo-white.svg and logo-gold.svg. Which one should the title card use?");
  await progressShown(page, "Claude needs you");
  await E4(page, "claude-needs-you", "Claude is stuck: “Claude needs you” in orange with its question and “Answer here or in Claude Code.” above the reply box (“Reply to Claude…”), with “Send reply” off under it.", "Claude writing step “error” with a question.");
  await page.click("#msgText"); await page.keyboard.insertText("Use the gold one, it matches the end card."); await settle(page);
  await E4(page, "claude-needs-you-reply-typed", "A reply typed: Send reads “Send reply”.", "typing in the message box.");
  await small(page, async () => { await settle(page); await E4(page, "small-claude-needs-you-reply-typed", "The same in the smallest window.", "resizing to 960×600."); });
  await page.click("#sendBtn"); await until(async () => /^Sent/.test(await text(page, "#sendBtn")), 4000); await sleep(400); await settle(page);
  await E4(page, "reply-sent", "The reply went: “Reply sent / Waiting for Claude to carry on”, the stages Claude reached still filled, with “You said: …” above it.", "pressing Send reply.");
  writeProgress(sf, id, "ready", "out/harbor-launch-v2.mp4"); await progressShown(page, "Claude says it's done"); await sleep(200);
  await E4(page, "progress-ready-not-opened", "Claude says the new version is ready but hasn't opened it in the app: the last stage still going, “Claude says it's done. Waiting for the new version to open.”", "Claude writing step “ready” without running the helper that opens the video.");
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 61000; });
  await need(until(async () => /Still not here/.test(await text(page, "#steps .pdetail")), 4000), "the line “Still not here?”"); await sleep(200); await settle(page);
  await E4(page, "ready-still-not-here", "A minute after Claude said it's done, with no new version: the line turns orange and says “Still not here? Ask Claude to open it in Spotframe.”", "moving the page's clock a minute on after step “ready”.");
  await page.evaluate(() => { Date.now = window.__realNow; });
  // A second Send
  await boxNote(page, 2.4, "One more: the gull crosses the title, mask it out", [0.2, 0.15], [0.5, 0.45]);
  await deselect(page); await settle(page);
  await E4(page, "second-send-new-note", "A note added after Send: it says “Not sent” where the others have their ✓, and Send reads “Send 1 new note”.", "writing a fourth note after the review was sent.");
  await sendAndWait(page);
  await page.locator("#noteList > li").nth(0).hover();
  await page.locator("#noteList > li").nth(0).locator('button[title="Edit"]').click();
  await page.keyboard.insertText(" (about 40 px)");
  await page.locator("#noteList .editrow button", { hasText: "Save" }).click(); await sleep(300);
  await deselect(page); await settle(page);
  await E4(page, "send-after-edit", "A sent note edited afterwards: its ✓ becomes “Changed” and Send reads “Send 1 changed note”.", "editing the first note after Send.");
  await done(s, "send and progress");
});

await run("E", "no update for N min", async () => {
  const s = await start(); const { page, home, sf } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), id = reviewIdFor(V);
  await openVideo(page, V);
  await threeNotes(page);
  await sendAndWait(page);
  // Claude reports, then seven minutes pass: the page's clock is moved on (the app times a report by its save time).
  writeProgress(sf, id, "rendering", "Rendering 180 frames"); await progressShown(page, "Rendering a new version");
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 7 * 60000; });
  await need(until(async () => /^No update since then/.test(await text(page, "#steps .pdetail")), 4000), "the line “No update since then”"); await sleep(300); await settle(page);
  await E(3)(page, "no-update-for-7-min", "Claude's last report is seven minutes old (“7 min ago” beside the stage): the detail turns orange, says to check that session, then gives the last update.", "Claude writing step “rendering”, then moving the page's clock 7 minutes on.");
  await done(s, "stale");
});

await run("E", "reply held", async () => {
  const s = await start(); const { page, home, sf } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), V2 = filmAs(home, "harbor-launch-v2.mp4", film("harbor-v2")), id = reviewIdFor(V);
  await openVideo(page, V);
  await threeNotes(page);
  await sendAndWait(page);
  writeProgress(sf, id, "error", "Two logo files in assets/: logo-white.svg and logo-gold.svg. Which one should the title card use?");
  await progressShown(page, "Claude needs you");
  await page.click("#msgText"); await page.keyboard.insertText("Use the gold one");
  writeOpen(sf, V2, id); await waitStatus(sf, ["queued"]);
  await need(until(() => visible(page, "#readyBar"), 4000), "the ready bar"); await settle(page);
  await E(4)(page, "reply-held-new-version-arrived", "Claude's new version arrives while you type an answer: it waits in the bar, and the question and the reply box stay as they were under your fingers.", "typing a reply, then Claude opening its new version.");
  await done(s, "reply held");
});

await run("E", "refused, consent, thread", async () => {
  const s = await start(); const { page, home, sf } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1"));
  fs.writeFileSync(path.join(sf, "threads.json"), JSON.stringify({ [V]: { name: "harbor-launch review", session: "local_1" } }));
  await openVideo(page, V);
  await threeNotes(page); await settle(page);
  await page.click("#routeBtn"); await sleep(400);
  await E(1)(page, "where-send-goes-own-session", "A video that has its own Claude Code session: the line names it, and the popover explains.", "opening a video listed in ~/.spotframe/threads.json and pressing the line over the message box.");
  await page.keyboard.press("Escape");
  await setCfg(page, { sendError: "consent_required" });
  await page.click("#sendBtn"); await need(until(async () => /^Not sent/.test(await text(page, "#routeFail")), 4000), "the line “Not sent. Press Send again and choose Allow.”"); await settle(page);
  await E(5)(page, "consent-declined", "The desktop app's “comment as you” prompt was declined: only the line over the message box says to press Send again and choose Allow.", "pressing Send while the runtime answers “consent_required”.");
  await setCfg(page, { sendError: "unavailable" });
  await page.click("#sendBtn"); await need(until(() => visible(page, "#routeCopy"), 4000), "Copy for Claude beside the failed Send"); await settle(page);
  await E(5)(page, "send-refused", "Send couldn't reach Claude Code: the line over the message box says so with an orange dot, beside a Copy for Claude button; no toast, nothing copied, the notes stay unsent and Send keeps its label to try again.", "pressing Send while the runtime refuses the comment.");
  await small(page, async () => { await settle(page); await E(5)(page, "small-send-refused", "The same in the smallest window.", "resizing to 960×600."); });
  await page.click("#routeCopy"); await need(until(() => visible(page, "#claudeLine"), 4000), "the Copied line"); await sleep(300); await settle(page);
  await E(5)(page, "send-refused-copied", "Copy for Claude pressed beside the failed Send: the review is copied (“Copied. Paste it into a Claude Code chat.” with Copy again), the line over the message box still says it wasn't sent, and Send stays on with its label to try again.", "pressing Copy for Claude beside “Couldn't reach Claude Code. Not sent.”.");
  await done(s, "refused");
  const s2 = await start({ access: "granted", comments: false });
  await openVideo(s2.page, filmAs(s2.home, "harbor-launch.mp4", film("harbor-v1"))); await settle(s2.page);
  await s2.page.click("#routeBtn"); await sleep(300);
  await E(9)(s2.page, "no-comments-popover", "The installed app without the comments capability: the line reads “Can't send from here. Copies for Claude instead.”, and the popover explains.", "opening the app where the runtime offers no comments capability, and pressing the line over the message box.");
  await done(s2, "no comments");
});

/* ====================================================================== F. Claude's new version */
const F = (n) => (...a) => shot("F" + n, ...a);
await run("F", "rounds", async () => {
  const F1 = F(1), F2 = F(2), F3 = F(3);
  const s = await start(); const { page, home, sf } = s;
  const V1 = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), V2 = filmAs(home, "harbor-launch-v2.mp4", film("harbor-v2")), V3 = filmAs(home, "harbor-launch-v3.mp4", film("harbor-v3"));
  const T = filmAs(home, "tide-promo.mp4", film("tide-v1"));
  const id1 = reviewIdFor(V1), id2 = reviewIdFor(V2);
  await openVideo(page, V1);
  await threeNotes(page);
  await sendAndWait(page);
  writeProgress(sf, id1, "rendering", "Rendering 180 frames"); await progressShown(page, "Rendering a new version");
  writeOpen(sf, V2, id1); await waitStatus(sf, ["loaded"]); await sleep(500);
  await page.mouse.move(680, 857);
  await F1(page, "new-version-opened", "Claude's new version opens by itself: a toast names it, the chip reads “v2”, the three earlier notes are listed under Last render, Send reads “Check the last render's notes”.", "Claude running the helper to open harbor-launch-v2.mp4 as the answer to the review on screen.");
  await hideToast(page);
  await small(page, async () => { await settle(page); await K(page, "small-new-version", "The new version with Last render notes and Claude's progress, in the smallest window.", "resizing to 960×600."); });
  await page.locator("#prevList > li").nth(0).click(); await sleep(400); await settle(page);
  await page.focus("#stage"); await page.keyboard.press("c"); await sleep(500);
  await F1(page, "compare-on", "Compare on: the earlier frame covers the picture, tagged LAST RENDER.", "pressing C.");
  await page.keyboard.press("c"); await sleep(200);
  for (let i = 0; i < 3; i++) await page.locator("#prevList > li").nth(i).locator("button.fix").click();
  await sleep(200); await deselect(page); await settle(page);
  await F1(page, "all-fixed", "Every earlier note marked Fixed: the button reads “All fixed ✓” and can't be pressed.", "pressing Fixed on all three.");
  await page.locator("#prevList > li").nth(1).locator("button.wrong").click();
  await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  await sleep(250); await settle(page);
  await F1(page, "last-render-checks-mixed", "One Fixed, one Still wrong, one not checked: the heading counts them, Send reads “Send 1 note back”, and the Still wrong card has one quiet optional line, “What's still wrong?”.", "marking the second Still wrong and clearing the third.");
  await small(page, async () => { await settle(page); await F1(page, "small-last-render-checks-mixed", "The same in the smallest window.", "resizing to 960×600."); });
  await page.locator("#prevList textarea.why").fill("The cut is still hard: fade over half a second, and start the fade a little before the music changes so the two land together. The second shot is also a touch brighter than the first, so match their levels while you are there.");
  await page.locator("#prevList textarea.why").press("Enter");
  await sleep(250); await settle(page);
  await F1(page, "last-render-still-wrong-reason", "What's still wrong, saved: it reads as a line of text under the marks, and a click edits it.", "typing what's still wrong on the Still wrong card and pressing Return.");
  await small(page, async () => { await settle(page); await F1(page, "small-last-render-still-wrong-reason", "The same in the smallest window.", "resizing to 960×600."); });
  // Claude renders again while only checks are unsent: it waits in the bar, and Open there asks.
  writeOpen(sf, V3, id2); await waitStatus(sf, ["queued"]); await until(() => visible(page, "#readyBar")); await sleep(300); await settle(page);
  await F2(page, "new-version-waits-unsent-checks", "Claude's next version arrives while checks are unsent: nothing is asked, it waits in the bar over the picture.", "Claude opening another version while Fixed / Still wrong marks haven't been sent.");
  await small(page, async () => { await settle(page); await F2(page, "small-new-version-waits-unsent-checks", "The same bar in the smallest window.", "resizing to 960×600."); });
  await page.click("#readyBtn"); await until(() => visible(page, "#confirm")); await sleep(200);
  await F2(page, "ask-new-version-unsent-checks", "Open pressed on that bar while checks are unsent: the app asks first.", "pressing Open in the bar.");
  await page.click("#cfCancel"); await sleep(200);
  await boxNote(page, 2.0, "New on this version: the title now overlaps the mast", [0.4, 0.1], [0.7, 0.4]);
  await deselect(page); await page.evaluate(() => { const n = document.getElementById("newCap"); if (n) n.scrollIntoView({ block: "center" }); }); await settle(page);
  await F1(page, "new-version-new-note", "A new note on a version with a Last render list: it goes under its own “New notes 1” heading, below the earlier notes, and the Notes heading counts it.", "drawing a box and writing a note on the new version.");
  await page.click("#readyBtn"); await until(() => visible(page, "#confirm")); await sleep(200);
  await F2(page, "ask-new-version-unsent-note", "The same question with an unsent note: three buttons.", "pressing Open in the bar while one note is unsent.");
  await page.click("#cfCancel"); await sleep(200);
  await seekTo(page, 3.0); await page.click("#cText"); await page.keyboard.insertText("and the horizon is");
  // Claude sends an unrelated video while a note is half typed: it waits too, and the latest one shows in the bar.
  writeOpen(sf, T, null); await waitStatus(sf, ["queued"]); await until(async () => (await text(page, "#readyText")).startsWith("Claude sent")); await sleep(300); await settle(page);
  await F2(page, "claude-sent-video-waiting", "Claude sends a different video while a note is half typed: the note keeps the keyboard, and the bar reads “Claude sent tide-promo.mp4 · 1 more”.", "Claude opening an unrelated video while a note is being written and a new version already waits.");
  await small(page, async () => { await settle(page); await F2(page, "small-claude-sent-video-waiting", "The same bar in the smallest window.", "resizing to 960×600."); });
  await page.click("#readyBtn"); await until(() => visible(page, "#confirm")); await sleep(200);
  await F2(page, "ask-open-claude-sent-video", "Open pressed on that bar with a note half typed: “Open tide-promo.mp4?”, Add note first offered.", "pressing Open in the bar while a note is being written.");
  await page.click("#cfCancel"); await sleep(200);
  await page.keyboard.press("Meta+p"); await until(() => visible(page, "#swPop")); await page.locator('#swPop .vrow:has-text("New version ready (v3)")').click(); await until(() => visible(page, "#confirm")); await sleep(200);
  await F2(page, "ask-new-version-half-typed", "Opening the waiting new version from the switcher while one note is unsent and another is being written: Add note first is offered as well.", "pressing its row in the switcher (⌘P).");
  await small(page, async () => { await settle(page); await F2(page, "small-ask-new-version-half-typed", "The same in the smallest window.", "resizing to 960×600."); });
  await page.click("#cfCancel"); await sleep(200);
  await page.click("#cText"); await page.keyboard.press("Escape"); await deselect(page); await settle(page);
  await sendAndWait(page);
  writeProgress(sf, id2, "rendering", "Rendering 180 frames"); await progressShown(page, "Rendering a new version");
  writeOpen(sf, V3, id2); await waitStatus(sf, ["loaded"]); await sleep(600); await hideToast(page); await settle(page);
  await F3(page, "round-three-carried", "Round three: Last render lists round two's new note and the two notes carried from round one (not marked Fixed). The chip reads “v3”; the note carried from round one says “Still wrong in v2”, with what was still wrong under it, cut to three lines (the whole of it on hover, or once the note is selected).", "Claude opening harbor-launch-v3.mp4 as the answer to round two.");
  await small(page, async () => { await settle(page); await F3(page, "small-round-three-carried", "The same in the smallest window.", "resizing to 960×600."); });
  await done(s, "rounds");
});

await run("F", "ready bar", async () => {
  const F4 = F(4);
  const s = await start(); const { page, home, sf } = s;
  const A1 = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), A2 = filmAs(home, "harbor-launch-v2.mp4", film("harbor-v2"));
  const L1 = filmAs(home, "lantern-teaser.mp4", film("lantern-v1")), L2 = filmAs(home, "lantern-teaser-v2.mp4", film("lantern-v2"));
  const T = filmAs(home, "tide-promo.mp4", film("tide-v1"));
  await openVideo(page, A1); await threeNotes(page); await sendAndWait(page);
  await openVideo(page, L1); await frameNote(page, 1.0, "Lantern glow clips to white"); await sendAndWait(page);
  await openVideo(page, T); await boxNote(page, 2.0, "Wave foam looks grey"); await deselect(page);
  writeOpen(sf, A2, reviewIdFor(A1)); await waitStatus(sf, ["queued"]); await sleep(500); await settle(page);
  await F4(page, "new-version-ready-bar", "Claude's new version of another video arrives while this one is on screen: a bar over the picture with Open, and an orange 1 on the switcher chevron.", "Claude opening harbor-launch-v2.mp4 while tide-promo.mp4 is on screen.");
  writeOpen(sf, L2, reviewIdFor(L1)); await waitStatus(sf, ["queued"]); await sleep(500); await settle(page);
  await F4(page, "two-new-versions-ready", "Two new versions waiting: the bar names the latest and adds “· 1 more”, which opens the switcher, with Open and × (Dismiss).", "Claude opening lantern-teaser-v2.mp4 as well.");
  await small(page, async () => { await settle(page); await F4(page, "small-two-new-versions-ready", "The same bar in the smallest window.", "resizing to 960×600."); });
  await page.click("#readyX"); await waitToast(page, /dismissed/); await settle(page, { toast: false });
  await F4(page, "ready-bar-after-dismiss", "After × on the bar: that version is no longer offered (its file stays), the one waiting before it shows, and a toast says “lantern-teaser-v2.mp4 dismissed. Open it any time with Open video…”.", "pressing × on the bar.");
  await done(s, "ready bar");
});

/* ====================================================================== G. The video switcher */
const G = (...a) => shot("G", ...a);
await run("G", "switcher", async () => {
  const s = await start(); const { page, home, sf } = s;
  const a = filmAs(home, "harbor-launch.mp4", film("harbor-v1")), b = filmAs(home, "lantern-teaser.mp4", film("lantern-v1")), c = filmAs(home, "tide-promo.mp4", film("tide-v1"));
  const c2 = filmAs(home, "tide-promo-v2.mp4", film("tide-v2")), d = filmAs(home, "harbor-cutdown.mp4", film("harbor-v4")), e = filmAs(home, "lantern-social.mp4", film("lantern-v3")), f = filmAs(home, "tide-intro.mp4", film("tide-v2"));
  fs.appendFileSync(f, Buffer.alloc(8)); // its own review id
  await openVideo(page, a); await settle(page);
  await page.click("#swBtn"); await until(() => visible(page, "#swPop")); await sleep(200);
  await G(page, "switcher-one-video", "The switcher with only the video on screen: one row under Yours, and two buttons.", "clicking the file name in the title bar (or ⌘P) with one video open.");
  await page.keyboard.press("Escape");
  await setFocus(page, false); // so notifications are recorded, as when Spotframe is in the background
  await threeNotes(page); await sendAndWait(page);
  writeProgress(sf, reviewIdFor(a), "working", "Recolouring the title card"); await progressShown(page, "Working on your notes");
  fs.writeFileSync(path.join(sf, "threads.json"), JSON.stringify({ [a]: { name: "harbor-launch review", session: "local_1" } }));
  await openVideo(page, b); await frameNote(page, 1.0, "Lantern glow clips to white"); await sendAndWait(page);
  writeProgress(sf, reviewIdFor(b), "error", "Which logo should I use, the white or the gold one?"); await progressShown(page, "Claude needs you");
  await openVideo(page, c); await frameNote(page, 1.0, "Wave foam looks grey"); await boxNote(page, 3.0, "Horizon tilts"); await sendAndWait(page);
  await openVideo(page, e); await frameNote(page, 2.0, "Crop for 9:16 cuts the lantern"); await sendAndWait(page); await page.fill("#msgText", "Keep the music as it is");
  await openVideo(page, d); await frameNote(page, 1.0, "Too fast"); await frameNote(page, 2.5, "End card missing");
  await openVideo(page, f); await frameNote(page, 1.0, "Starts on black");
  writeOpen(sf, c2, reviewIdFor(c)); await waitStatus(sf, ["queued"]); await sleep(1500); await deselect(page); await settle(page);
  await page.click("#swBtn"); await until(() => visible(page, "#swPop")); await sleep(1200);
  await G(page, "switcher-every-group", "The switcher with rows in every group, one row per video: Needs you (a new version with Open, and Claude's question with Answer), Claude is working, Sent (a Send not picked up yet, its message typed afterwards joining the same row: “Sent, not picked up yet · message not sent”), Yours (unsent notes).", "six videos: two sent and in progress, one with Claude's question, one with a new version waiting, one with unsent notes, one sent and then left with a message typed, one on screen.");
  await page.keyboard.press("Escape");
  // What only macOS draws, kept as text: menus, the menu bar item, notifications, the Dock badge.
  await page.locator("#noteList > li").first().dispatchEvent("contextmenu"); await sleep(200);
  const native = ["", "## What macOS draws (not in the screenshots), as text", "", "Menu bar (after Claude's own app menu):", "```", await menuText(page), "```", "Right-click on a note:", "```", await menuText(page, "popup"), "```",
    "Menu bar item while reviews are in progress:", "```", JSON.stringify(await page.evaluate(() => window.__sf.tray && { title: window.__sf.tray.title, toolTip: window.__sf.tray.toolTip, menu: window.__sf.tray.menu.map((m) => m.label || m.type) }), null, 1), "```",
    "Notifications sent while Spotframe was in the background:", "```", (await page.evaluate(() => window.__sf.notifications)).join("\n"), "```",
    "Permissions asked for on the first Send: " + JSON.stringify(await page.evaluate(() => window.__sf.requested)), ""].join("\n");
  fs.writeFileSync(path.join(OUT, "_native.txt"), native);
  // Many rows
  for (let i = 1; i <= 14; i++) {
    const v = filmAs(home, `client-cut-${String(i).padStart(2, "0")}${i === 7 ? "-with-a-much-longer-file-name-for-the-social-team-final-v3" : ""}.mp4`, film("lantern-v1"));
    await openVideo(page, v); await frameNote(page, 0.5 + (i % 4), "Check the end card");
  }
  await openVideo(page, f); await settle(page);
  await page.click("#swBtn"); await until(() => visible(page, "#swPop")); await sleep(1200);
  await G(page, "switcher-many-rows", "The switcher with twenty videos: the list scrolls inside the window.", "leaving unsent notes on fourteen more videos.");
  await small(page, async () => { if (!(await visible(page, "#swPop"))) await page.click("#swBtn"); await sleep(1200); await K(page, "small-switcher-many-rows", "The same switcher in the smallest window.", "resizing to 960×600."); });
  await done(s, "switcher");
});

/* ====================================================================== H. Dialogs */
const H = (...a) => shot("H", ...a);
await run("H", "dialogs", async () => {
  const s = await start(); const { page, home } = s;
  const X = filmAs(home, "harbor-cutdown.mp4", film("harbor-v4")), Y = filmAs(home, "harbor-launch.mp4", film("harbor-v1"));
  await openVideo(page, X); await frameNote(page, 1.0, "End card missing");
  await openVideo(page, Y);
  await threeNotes(page);
  await boxNote(page, 0.6, "Fade in is too slow", [0.1, 0.1], [0.4, 0.4]); await frameNote(page, 5.4, "Hold the last frame longer"); await deselect(page);
  await page.locator("#noteList > li").nth(1).hover();
  await page.locator("#noteList > li").nth(1).locator('button[title="Delete"]').click(); await until(() => visible(page, "#confirm"));
  await H(page, "delete-note", "Deleting one note asks first.", "pressing the bin on a note.");
  await page.click("#cfCancel");
  await page.click("#clearBtn"); await until(() => visible(page, "#confirm"));
  await H(page, "clear-all", "Clear all asks first.", "pressing Clear all beside the Notes heading.");
  await page.click("#cfCancel");
  await seekTo(page, 2.2); await page.click("#cText"); await page.keyboard.insertText("The gull crosses the");
  await page.click("#openBtn"); await until(() => visible(page, "#confirm"));
  await H(page, "open-another-half-typed", "Open video… while a note is half typed: asked before the file chooser opens.", "pressing Open video… with text in the note field.");
  await page.click("#cfCancel"); await page.click("#cText"); await page.keyboard.press("Escape");
  const mk = (id, days, copy) => {
    const dir = path.join(home, ".spotframe/reviews", id);
    fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
    fs.writeFileSync(path.join(dir, "review.json"), "{}"); fs.writeFileSync(path.join(dir, "frames/n1.jpg"), Buffer.alloc(300000));
    if (copy) { fs.mkdirSync(path.join(home, ".spotframe/copies"), { recursive: true }); fs.writeFileSync(path.join(home, ".spotframe/copies", id + ".mp4"), Buffer.alloc(2000000)); }
    const when = new Date(Date.now() - days * 864e5);
    for (const f of [path.join(dir, "review.json"), path.join(dir, "frames/n1.jpg")]) fs.utimesSync(f, when, when);
  };
  mk("spring-promo-abc", 45, true); mk("old-teaser-def", 31, false);
  await clickMenu(page, ["File", "Clear Old Reviews…"]); await until(() => visible(page, "#confirm"));
  await H(page, "clear-old-reviews", "File → Clear Old Reviews… with two reviews older than 30 days.", "choosing it with two old review folders on disk.");
  await page.click("#cfCancel");
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]); await until(() => visible(page, "#keys"));
  await shot("I", page, "keyboard-shortcuts", "The Keyboard Shortcuts sheet, with the build number and Report a bug….", "choosing Help → Keyboard Shortcuts.");
  await done(s, "dialogs");
});

/* ====================================================================== I. Toasts and errors */
const I = (...a) => shot("I", ...a);
await run("I", "errors", async () => {
  const s = await start(); const { page, home, sf } = s;
  const V = filmAs(home, "harbor-launch.mp4", film("harbor-v1"));
  // Claude answers with a review id that doesn't exist, with nothing on screen: the video opens and a bar says so.
  const W = filmAs(home, "tide-promo-v2.mp4", film("tide-v2"));
  writeOpen(sf, W, "tide-promo-zzzz"); await waitStatus(sf, ["loaded"]); await waitAlert(page, /couldn't be found/); await sleep(400);
  await I(page, "wrong-review-id", `Claude's new version names a review that doesn't exist: the video opens with no Last render list and no version chip (its number isn't known), and a bar says “${await text(page, "#bannerText")}”.`, "Claude running the helper with a wrong review id while nothing is on screen.");
  await hideToast(page);
  await openVideo(page, V); await settle(page);
  writeOpen(sf, path.join(home, "Movies/harbor-launch-v2.mp4"), null); await waitAlert(page, /isn't where it was/);
  await I(page, "file-gone", "Claude asks to open a file that isn't there.", "Claude running the helper with a path that doesn't exist.");
  await hideToast(page);
  writeOpen(sf, path.join(home, "Movies"), null); await waitAlert(page, /folder/);
  await I(page, "a-folder", "Claude asks to open a folder.", "Claude running the helper with a folder's path.");
  await hideToast(page);
  const odd = path.join(home, "Movies/talk.mov"); fs.writeFileSync(odd, Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypqt  "), Buffer.alloc(4084, 7)]));
  await page.evaluate((f) => { window.__sf.nextPick = f; }, odd); await page.click((await visible(page, "#openBtn")) ? "#openBtn" : '#empty button:visible:has-text("Open video…")'); await waitAlert(page, /ffmpeg/);
  await I(page, "unplayable-no-ffmpeg", "A video the app can't play, on a Mac without ffmpeg.", "choosing a file Chromium can't decode in Open video…, with no ffmpeg found.");
  await hideToast(page);
  const junk = path.join(home, "Movies/export-failed.mp4"); fs.writeFileSync(junk, "not a video at all".repeat(100));
  writeOpen(sf, junk, null); await waitAlert(page, /empty or damaged/);
  await I(page, "empty-or-damaged", "Claude asks to open a file with no video in it (a failed export): it's called empty or damaged, not one that needs ffmpeg.", "Claude running the helper with a file of plain text named .mp4, on a Mac without ffmpeg.");
  await hideToast(page);
  const V2 = filmAs(home, "harbor-launch-v2.mp4", film("harbor-v2"));
  // Claude answers with a review id that doesn't exist while a video is on screen: it waits in the bar as itself.
  writeOpen(sf, V2, "harbor-launch-zzzz"); await waitStatus(sf, ["queued"]); await until(() => visible(page, "#readyBar")); await sleep(300);
  await I(page, "wrong-review-id-waiting", "Claude's video names a review that doesn't exist while another video is on screen: the bar offers it as “Claude sent harbor-launch-v2.mp4”, not as a new version.", "Claude running the helper with a wrong review id.");
  await page.click("#readyBtn"); await until(async () => (await text(page, "#fileLabel")).includes("v2"), 8000); await sleep(400);
  // A video whose saved notes are damaged: it opens with no notes, and a bar says they were kept.
  const damaged = filmAs(home, "damaged-notes.mp4", film("tide-v2"));
  const damagedDir = path.join(sf, "reviews", reviewIdFor(damaged));
  fs.mkdirSync(damagedDir, { recursive: true });
  fs.writeFileSync(path.join(damagedDir, "review.json"), '{"notes": [{"id": "n1", "text": "lost?"');
  await openVideo(page, damaged); await waitAlert(page, /saved notes couldn't be read/); await sleep(300);
  await I(page, "saved-notes-unreadable", "A video whose saved notes can't be read: it opens with an empty list and a bar says the old notes are kept in its review folder.", "opening a video whose review.json is cut off in the middle.");
  await hideToast(page);
  // A video dropped on the window has no path on disk: once sent and left, its row in the switcher can't reopen it.
  await drop(page, "dropped-clip.mp4", "video/mp4", film("tide-v1"));
  await until(async () => (await text(page, "#fileLabel")).includes("dropped-clip"), 8000); await sleep(400);
  await frameNote(page, 1.0, "Too bright"); await sendAndWait(page);
  await openVideo(page, V); await settle(page);
  await page.click("#swBtn"); await until(() => visible(page, "#swPop"));
  await until(async () => (await text(page, "#swPop")).includes("dropped-clip.mp4"), 3000);
  await I(page, "dropped-video-cant-reopen", "A sent review of a video that was dropped on the window: its switcher row says to choose it with Open video…, and picking the row opens the file chooser.", "dropping a video, sending a note on it, opening another video, then opening the switcher.");
  await done(s, "errors");
  // The review copy, held for a few seconds so its toast can be seen.
  const s2 = await start({ access: "granted", ffmpeg: "/opt/homebrew/bin/ffmpeg", copySource: film("harbor-v1") }, { extraInit: `(() => { const u = window.claude.use; window.claude.use = async (n) => { const c = await u(n); if (n === "desktop" && c.childProcess && !c.childProcess.__slow) { const sp = c.childProcess.spawn; c.childProcess.spawn = (...a) => { const p = sp(...a), on = p.on; p.on = (e, f) => on(e, (...x) => setTimeout(() => f(...x), 6000)); return p; }; c.childProcess.__slow = true; } return c; }; })();` });
  const odd2 = path.join(s2.home, "interview-prores.mov"); fs.writeFileSync(odd2, Buffer.alloc(4096, 7));
  await s2.page.evaluate((f) => { window.__sf.nextPick = f; }, odd2); await s2.page.click("#emptyOpen"); await until(async () => /playable copy.*%/.test(await text(s2.page, "#emptyTitle")), 8000);
  await I(s2.page, "making-review-copy", "A ProRes file: ffmpeg makes a playable copy, with a percentage and a Cancel in the card in the middle.", "choosing a file the app can't play, with ffmpeg installed (the stand-in's ffmpeg is held 6 s).");
  await done(s2, "review copy");
  // ffmpeg is there but can't read the file. The stand-in's ffmpeg prints what the real one prints for a broken file.
  const s3 = await start({ access: "granted", ffmpeg: "/opt/homebrew/bin/ffmpeg" }, { extraInit: `(() => { const u = window.claude.use; window.claude.use = async (n) => { const c = await u(n); if (n === "desktop" && c.childProcess && !c.childProcess.__bad) { c.childProcess.spawn = () => { const L = { err: [], close: [] }; setTimeout(() => { L.err.forEach((f) => f("/Users/sam/Movies/broken-export.mov: Invalid data found when processing input\\n")); L.close.forEach((f) => f(1, null)); }, 150); return { pid: Promise.resolve(1), stdout: { on() {} }, stderr: { on: (_e, f) => L.err.push(f) }, stdin: { write: async () => {}, end: async () => {} }, on: (e, f) => { if (e === "close" || e === "exit") L.close.push(f); }, kill: async () => {} }; }; c.childProcess.__bad = true; } return c; }; })();` });
  const odd3 = path.join(s3.home, "broken-export.mov"); fs.writeFileSync(odd3, Buffer.alloc(4096, 7));
  await s3.page.evaluate((f) => { window.__sf.nextPick = f; }, odd3); await s3.page.click("#emptyOpen"); await waitAlert(s3.page, /looks damaged/);
  await I(s3.page, "unplayable-even-as-copy", "A broken video file with ffmpeg installed: it looks damaged, said in a bar that stays until OK.", "choosing a file neither the app nor ffmpeg can read (the stand-in's ffmpeg answers with the line real ffmpeg prints for such a file, with a made-up path).");
  await done(s3, "broken file");
});

await Promise.all(slow);
let native = "";
try { native = fs.readFileSync(path.join(OUT, "_native.txt"), "utf8"); fs.rmSync(path.join(OUT, "_native.txt")); } catch {}
const n = finish(native);
await shutdown();
console.log(`\n${n} screenshots in ${OUT}`);
if (pageErrors.length) console.log("\nScript errors in the page:\n" + pageErrors.join("\n"));
if (failures.length) console.log("\nScenes that stopped early:\n" + failures.join("\n"));
process.exit(failures.length ? 1 : 0);
