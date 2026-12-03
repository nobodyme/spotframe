// End-to-end test for Spotframe. Run with `make e2e`.
//
// Loads the built page (build/spotframe.html) in a real, headless Chromium with a
// stand-in for the Claude desktop runtime (fake-claude.js): file access goes to a
// throwaway home folder on disk, and comments, permission prompts and the skill-file
// picker are recorded. Then it drives the app with real mouse and keyboard input and
// checks the screen, the files the app writes and what it sends to Claude.
//
// Writes build/e2e/report.md, a screenshot per section and a video of each session.
// Exit code 0 only if every check passed. Headless, so it never touches your screen.
import { chromium } from "playwright";
import fs from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { ROOT, BUILD, serve, makeHome, openSession, sleep, until } from "./harness.mjs";

const OUT = path.join(BUILD, "e2e");
const CLIP = path.join(ROOT, "tests/fixtures/clip.mp4");
const FPS = 30;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

/* ---------- results ---------- */
const results = [];
let section = "";
function check(name, ok, detail = "") {
  results.push({ section, name, ok: !!ok, detail: ok ? "" : String(detail) });
  console.log(`${ok ? "✓" : "✗"} ${name}${ok ? "" : "  — " + detail}`);
}
const { server, url: URL_ } = await serve();

const slug = (s) => s.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "video";
const reviewIdFor = (file) => `${slug(path.basename(file))}-${fs.statSync(file).size.toString(36)}`;
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

/* ---------- sessions ---------- */
const browser = await chromium.launch();
const session = (name, cfg, home = makeHome()) => openSession(browser, URL_, cfg, { home, video: path.join(OUT, "video", name) });
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

/* ---------- page helpers ---------- */
const visible = (page, sel) => page.isVisible(sel).catch(() => false);
const text = (page, sel) => page.textContent(sel).then((t) => (t || "").trim()).catch(() => "");
const noteCount = (page) => page.locator("#noteList > li").count();
async function openVideo(page, file) {
  await page.evaluate((f) => { window.__sf.nextPick = f; }, file);
  // On the start screen Open video… is in the card; with a video open, in the title bar.
  await page.click((await visible(page, "#openBtn")) ? "#openBtn" : '#empty button:visible:has-text("Open video…")');
  return until(() => page.evaluate(() => { const v = document.getElementById("v"); return v && v.readyState >= 2 && !document.getElementById("frame").hidden; }), 8000);
}
async function focusStage(page) { await page.focus("#stage"); }
async function frameBox(page) { return page.locator("#ov").boundingBox(); }
async function drawBoxNote(page, text, from = [0.3, 0.3], to = [0.6, 0.6]) {
  await focusStage(page);
  await page.keyboard.press("n");
  const b = await frameBox(page);
  await page.mouse.move(b.x + b.width * from[0], b.y + b.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * to[0], b.y + b.height * to[1], { steps: 6 });
  await page.mouse.up();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
async function dragBoxNote(page, text, from = [0.3, 0.3], to = [0.6, 0.6]) {
  const b = await frameBox(page);
  await page.mouse.move(b.x + b.width * from[0], b.y + b.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * to[0], b.y + b.height * to[1], { steps: 6 });
  await page.mouse.up();
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
async function typedNote(page, text) {
  await page.click("#cText");
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
const comments = (page) => page.evaluate(() => window.__sf.comments.slice());
const sfState = (page, key) => page.evaluate((k) => window.__sf[k], key);
// Finds a menu item by its labels, in the app menu or the last right-click menu, as plain data.
const menuItem = (page, labels, from = "appMenu") => page.evaluate(([labels, from]) => {
  let items = window.__sf[from], it = null;
  for (const l of labels) { it = (items || []).find((x) => x.label === l) || null; items = it && it.submenu; }
  return it && { label: it.label, accelerator: it.accelerator || null, enabled: it.enabled !== false, sub: (it.submenu || []).map((x) => x.label || x.role || x.type) };
}, [labels, from]);
const clickMenu = (page, labels, from = "appMenu") => page.evaluate(([labels, from]) => {
  let items = window.__sf[from], it = null;
  for (const l of labels) { it = items.find((x) => x.label === l); items = it && it.submenu; }
  it.click({});
}, [labels, from]);
const setFocus = (page, on) => page.evaluate((on) => { document.hasFocus = () => on; }, on);
// Records what the page copies to the clipboard, in window.__clip, instead of copying it.
const watchClipboard = (page) => page.evaluate(() => { window.__clip = []; Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (t) => { window.__clip.push(t); } }); });
const copied = (page) => page.evaluate(() => window.__clip.slice());
// Types into a field while watching the note lists, and returns how many times anything
// in them was added, removed or replaced. Typing should never redraw them: a redraw
// re-creates the thumbnails, which blink blank for a frame.
async function listChurnWhileTyping(page, sel, text) {
  await page.evaluate(() => {
    window.__churn = 0;
    window.__mo = new MutationObserver((ms) => { window.__churn += ms.filter((m) => m.type === "childList").length; });
    for (const id of ["noteList", "prevList"]) window.__mo.observe(document.getElementById(id), { childList: true, subtree: true });
  });
  await page.click(sel);
  await page.keyboard.type(text);
  await sleep(200);
  return page.evaluate(() => { window.__mo.disconnect(); return window.__churn; });
}
// Claude's request to open a video, written as the helper writes it: once the request before it has been picked up.
async function claudeRequest(home, req) {
  const f = path.join(home, ".spotframe/open.json");
  await until(() => !fs.existsSync(f), 3000);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(req));
}
async function confirmDialog(page) {
  if (!(await until(() => visible(page, "#confirm"), 3000))) return null;
  return {
    title: await text(page, "#cfTitle"), body: await text(page, "#cfBody"),
    buttons: await page.locator("#confirm .sf button:visible").allTextContents(),
  };
}

try {
  /* ================= 1. Launch (installed app, file access on) ================= */
  section = "Launch";
  let s = await session("main", { access: "granted", badge: "1" });
  let { page } = s;
  await until(() => page.evaluate(() => document.title === "Spotframe"));
  check("The page loads with the title Spotframe", (await page.title()) === "Spotframe");
  check("The empty state shows", await visible(page, "#empty"));
  check("Hidden panels stay hidden at start (setup sheet, confirm dialog, hover preview, note field)",
    !(await visible(page, "#setup")) && !(await visible(page, "#confirm")) && !(await visible(page, "#hoverTip")) && !(await visible(page, "#composer")));
  check("No file-access banner when access is already on", await until(async () => !(await text(page, "#bannerText")).includes("file access"), 3000), await text(page, "#bannerText"));
  // The start screen lists only the steps that still need you, then a video. With none left it's the plain drop screen.
  const plainStart = async () => !(await visible(page, "#startList")) && (await visible(page, "#emptyOpen"));
  const startSteps = () => page.$$eval("#startList li", (lis) => lis.map((li) => [li.className, li.querySelector("b").textContent, [...li.querySelectorAll(".acts button")].map((b) => b.textContent).join("+")].join(" | ")));
  check("Before Claude Code is set up, the start screen offers the setup or Not now, then Open video; file access, already on, isn't listed",
    await until(async () => JSON.stringify(await startSteps()) === JSON.stringify(["now | Let Claude Code pick up your reviews | Not now+Set up…", "now | Open a video | Open video…"]), 3000),
    JSON.stringify(await startSteps()));
  // Each row's mark (a number only for a step you must take) and its filled button: one per screen.
  const startMarks = () => page.$$eval("#startList li", (lis) => lis.map((li) => li.querySelector(".m").textContent + ":" + [...li.querySelectorAll(".btn.pri")].map((b) => b.textContent).join("+")));
  check("The optional setup isn't numbered like a step you must take, and Open video… is the one filled button",
    JSON.stringify(await startMarks()) === JSON.stringify([":", "1:Open video…"]), JSON.stringify(await startMarks()));
  check("There's no setup banner over the start screen any more", !(await visible(page, "#banner")), await text(page, "#banner"));
  // The shortcut bar shows only the shortcuts that apply; the Keyboard Shortcuts sheet keeps them all.
  const hintShown = () => page.$$eval(".hint .hkeys > span", (ss) => ss.filter((x) => !x.hidden).map((x) => x.textContent.trim()).join(" | "));
  const keysList = await text(page, "#keysList");
  check("The Keyboard Shortcuts sheet lists every shortcut", ["Play / pause", "Add a note", "Step one frame", "Jump 1s", "Jump 5s", "Compare last render", "Next that needs you", "Show / hide notes"].every((k) => keysList.includes(k)), keysList);
  // With no video, the start screen is the title bar and the card: nothing that only works on a video.
  const startBits = () => page.evaluate(() => ["#empty", ".deck", ".hint", "#side", "#skillBtn", "#openBtn"].map((q) => {
    const e = document.querySelector(q), r = e.getBoundingClientRect(); return q + ":" + (r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"); }).join(" "));
  check("The start screen shows only the logo and the card: no transport, shortcut bar, notes panel, Attach skill or second Open video…",
    await until(async () => (await startBits()) === "#empty:true .deck:false .hint:false #side:false #skillBtn:false #openBtn:false", 2000), await startBits());
  check("Send is disabled with no video", await page.isDisabled("#sendBtn"));
  check("A Dock badge left from an earlier run clears when nothing is left to check", await until(async () => (await sfState(page, "badge")) === "", 2000), await sfState(page, "badge"));
  await shot(page, "01-launch");
  // The test screen is 1512 × 982 points, like a 14-inch MacBook Pro, whose notch is 32 points tall.
  const padLeft = () => page.evaluate(() => getComputedStyle(document.querySelector(".top")).paddingLeft);
  const placeWindow = async (top, width, height) => {
    // Playwright resizes its stand-in screen with the window, so pin the screen's size too.
    await page.evaluate((y) => {
      Object.defineProperty(window, "screenY", { configurable: true, get: () => y });
      Object.defineProperty(screen, "width", { configurable: true, get: () => 1512 });
      Object.defineProperty(screen, "height", { configurable: true, get: () => 982 });
    }, top);
    await page.setViewportSize({ width, height });
  };
  check("In a window, the title bar keeps room for the traffic lights", await until(async () => (await padLeft()) === "84px", 2000), await padLeft());
  await placeWindow(32, 1512, 950);
  check("In full screen below the notch (traffic lights hidden), the logo moves to the left edge", await until(async () => (await padLeft()) === "16px", 2000), await padLeft());
  await placeWindow(32, 1512, 880);
  check("A zoomed window that stops above the Dock keeps room for the traffic lights", await until(async () => (await padLeft()) === "84px", 2000), await padLeft());
  await placeWindow(0, 1360, 860);
  check("Leaving full screen moves the logo back beside the traffic lights", await until(async () => (await padLeft()) === "84px", 2000), await padLeft());

  /* ================= 1b. Claude setup ================= */
  section = "Claude setup";
  const settingsFile = path.join(s.home, ".claude/settings.json");
  const RULES = ["Read(~/.spotframe/**)", "Edit(~/.spotframe/**)", "Bash(sh ~/.claude/skills/spotframe/spotframe.sh *)"];
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  fs.writeFileSync(settingsFile, JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls)"], deny: ["Read(./.env)"] } }, null, 2));
  // The start screen has no skill menu: the setup sheet opens from Help, as it does at any time.
  const runSetup = async () => {
    await clickMenu(page, ["Help", "Set Up Claude Code…"]);
    await until(() => visible(page, "#setup"), 2000);
    await page.click("#setupWrite");
  };
  await runSetup();
  let settings = await until(() => { const j = readJSON(settingsFile); return j && j.permissions.allow.length > 1 ? j : null; }, 3000);
  check("Set up adds the three Spotframe rules to Claude Code's settings",
    !!settings && RULES.every((r) => settings.permissions.allow.includes(r)), JSON.stringify(settings));
  check("Set up keeps the person's other settings and rules",
    !!settings && settings.model === "opus" && settings.permissions.allow[0] === "Bash(ls)" && settings.permissions.deny[0] === "Read(./.env)", JSON.stringify(settings));
  check("Set up installs the guide and its helper",
    fs.existsSync(path.join(s.home, ".claude/skills/spotframe/SKILL.md")) && fs.existsSync(path.join(s.home, ".claude/skills/spotframe/spotframe.sh"))
    && fs.readFileSync(path.join(s.home, ".claude/skills/spotframe/spotframe.sh"), "utf8") === fs.readFileSync(path.join(BUILD, "spotframe.sh"), "utf8"));
  check("Once set up, the skill menu has no setup row (Help → Set Up Claude Code… still opens the sheet)", await until(() => page.$eval("#guideRow", (e) => e.hidden), 2000), await text(page, "#guideRow"));
  check("Once set up, nothing is left to decide and the start screen is the plain drop screen", await until(plainStart, 2000), JSON.stringify(await startSteps()));
  // Reopened when everything is in place, the sheet is no request: each permission is marked as on.
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  const readySheet = await until(() => visible(page, "#setup"), 2000) && await page.evaluate(() => ({
    on: ["permNotes", "permOpen"].map((id) => !!document.querySelector(`#${id} .ontag`)?.offsetParent),
    intro: document.getElementById("setupIntro").textContent, guide: document.getElementById("guideLine")?.innerText || "", buttons: [...document.querySelectorAll("#setup .sf button")].filter((b) => b.offsetParent).map((b) => b.textContent) }));
  check("With everything set up, the sheet marks both permissions On, says Claude Code has them and the guide is installed, and offers only Done",
    !!readySheet && readySheet.on.join() === "true,true" && /^Claude Code has two permissions/.test(readySheet.intro) && readySheet.buttons.join() === "Done"
      && /^The guide Claude reads is installed in ~\/\.claude\/skills\/spotframe\//.test(readySheet.guide) && !/Also installs/.test(readySheet.guide), JSON.stringify(readySheet));
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await runSetup();
  await sleep(300);
  check("Setting up again adds no duplicate rules", readJSON(settingsFile)?.permissions.allow.length === 4, JSON.stringify(readJSON(settingsFile)));
  await page.keyboard.press("Escape");
  fs.writeFileSync(settingsFile, "{ not json");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  check("A settings file that can't be read gets a start-screen row in plain words, without the path or \"JSON\", and one OK",
    await until(async () => /^Claude Code's settings file is damaged.*Claude Code will ask you each time instead/.test(await text(page, "#startList li:first-child .w")), 2000)
      && (await startSteps())[0].endsWith("| OK")
      && !/json|~\//i.test(await text(page, "#startList")), await text(page, "#startList"));
  check("The damaged settings file is a notice, not a numbered step, and says what to do about it",
    (await text(page, "#startList li:first-child .w")).includes("To fix it, ask Claude Code to repair its settings file.") && JSON.stringify(await startMarks()) === JSON.stringify(["!:", "1:Open video…"]),
    `${await text(page, "#startList li:first-child .w")} / ${JSON.stringify(await startMarks())}`);
  await page.click('#startList li:first-child button:has-text("OK")', { timeout: 2000 }).catch(() => {});
  check("OK puts that row away, and the start screen is the plain drop screen", await until(plainStart, 2000), JSON.stringify(await startSteps()));
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  const badSheet = async () => (await until(() => visible(page, "#setup"), 2000)) && page.evaluate(() => ({
    text: document.querySelector("#setup .sbody").innerText, buttons: [...document.querySelectorAll("#setup .sf button")].filter((b) => b.offsetParent).map((b) => b.textContent) }));
  const bad = await badSheet();
  check("With that file, the setup sheet offers no Allow: it says the file is damaged and Claude Code will ask each time, with one button to close and the path on a line of its own",
    !!bad && JSON.stringify(bad.buttons) === '["OK"]' && /^Claude Code's settings file is damaged\n/.test(bad.text) && /will ask you each time instead/.test(bad.text) && /To fix it, ask Claude Code to repair its settings file\./.test(bad.text)
      && /\n.*~\/\.claude\/settings\.json/.test(bad.text) && !/Allow|valid JSON|two permissions/.test(bad.text), JSON.stringify(bad));
  await page.click("#setupWrite");
  check("OK closes it and leaves the file as it is", await until(async () => !(await visible(page, "#setup")), 2000) && fs.readFileSync(settingsFile, "utf8") === "{ not json");
  // Rules in place, guide out of date (a new Spotframe version changed it): it updates itself, no step to click.
  fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: RULES } }, null, 2));
  const guideFile = path.join(s.home, ".claude/skills/spotframe/SKILL.md");
  fs.writeFileSync(guideFile, "an older guide\n");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  check("With the rules in place, a changed guide updates itself and nothing asks",
    await until(async () => fs.readFileSync(guideFile, "utf8") === fs.readFileSync(path.join(BUILD, "SKILL.md"), "utf8"), 3000)
      && (await plainStart()),
    JSON.stringify(await startSteps()));
  // A new version needs a rule the earlier setup didn't have: the step comes back naming only that.
  fs.writeFileSync(settingsFile, JSON.stringify({ permissions: { allow: RULES.slice(0, 2) } }, null, 2));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  check("A rule the earlier setup lacked brings the step back, naming only what's new",
    await until(async () => JSON.stringify(await startSteps()) === JSON.stringify(["now | Allow one more thing for Claude Code | Not now+Review…", "now | Open a video | Open video…"]), 3000)
      && (await text(page, "#startList li:first-child")).includes("New in this update: show you each new version.") && !(await text(page, "#startList li:first-child")).includes("read your notes"),
    JSON.stringify(await startSteps()));
  await page.click('#startList li:first-child button:has-text("Not now")');
  check("Not now skips it, and the start screen goes back to the plain drop screen", await until(plainStart, 2000), JSON.stringify(await startSteps()));
  check("A skipped setup can still be opened from Help → Set Up Claude Code…", !!(await menuItem(page, ["Help", "Set Up Claude Code…"]))?.enabled);
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  check("The sheet marks the new permission as New, and only that one",
    await until(async () => (await visible(page, "#setup")) && (await page.evaluate(() => document.getElementById("permOpen").classList.contains("new") && !document.getElementById("permNotes").classList.contains("new"))), 2000));
  const oneNew = await page.evaluate(() => ({ intro: document.getElementById("setupIntro").textContent, on: ["permNotes", "permOpen"].map((id) => !!document.querySelector(`#${id} .ontag`)?.offsetParent).join() }));
  check("With one permission new, the sheet says one more, not two, and marks the other On",
    /^Claude Code gets one more permission,/.test(oneNew.intro) && oneNew.on === "true,false", JSON.stringify(oneNew));
  check("With one permission new, the sheet says what happens without it, not without them",
    (await text(page, "#setupState")) === "Without it, Claude Code asks you each time.", await text(page, "#setupState"));
  await page.click("#scriptMore");
  check("What the script does opens a plain summary", await visible(page, "#scriptExplain") && (await text(page, "#scriptExplain")).includes("Wait for you"), await text(page, "#scriptExplain"));
  await page.click("#setupWrite");
  check("Allow adds just the missing rule, and the start screen stays plain",
    await until(async () => JSON.stringify(readJSON(settingsFile)?.permissions.allow) === JSON.stringify(RULES) && (await plainStart()), 3000),
    JSON.stringify(readJSON(settingsFile)) + " " + JSON.stringify(await startSteps()));

  /* ================= 2. Open a video ================= */
  section = "Open a video";
  check("Open video… opens the Mac's file chooser and loads the clip", await openVideo(page, CLIP));
  const rid = reviewIdFor(CLIP);
  const rdir = path.join(s.home, ".spotframe/reviews", rid);
  check("The file name shows in the title bar", (await text(page, "#fileLabel")).includes("clip"), await text(page, "#fileLabel"));
  const chip = () => page.evaluate(() => { const c = document.getElementById("roundChip"); return { text: c.textContent, tip: c.title, mono: /Mono/.test(getComputedStyle(c).fontFamily) }; });
  check("The chip beside the file name reads v1, in the app's own font, and says what it means on hover",
    await until(async () => { const c = await chip(); return c.text === "v1" && c.tip === "Version 1: the first version you reviewed" && !c.mono; }, 2000), JSON.stringify(await chip()));
  check("Duration reads 00:00:04:00: hours, minutes, seconds and frames, as saved and sent to Claude", (await text(page, "#tcDur")) === "00:00:04:00", await text(page, "#tcDur"));
  check("The note field shows under the picture", await visible(page, "#composer"));
  check("On a first version there's nothing to compare with: the Compare button is hidden, not greyed", !(await visible(page, "#compareBtn")) && (await visible(page, "#focusBtn")));
  const panelBtn = () => page.evaluate(() => { const b = document.getElementById("focusBtn"); return `${b.getAttribute("aria-pressed")} ${b.getAttribute("aria-label")} ${b.title}`; });
  check("The notes panel button looks on while the panel shows, and its tooltip names it and its key", (await panelBtn()) === "true Notes panel Hide notes (⌘B)", await panelBtn());
  check("On a first version with nothing else waiting, the shortcut bar leaves out Compare last render and Next that needs you",
    await until(async () => { const h = await hintShown(); return !/Compare last render|Next that needs you/.test(h) && /Hide notes/.test(h); }, 2000), await hintShown());
  check("With a video open, the transport, shortcut bar, notes panel, Attach skill and Open video… are back",
    (await startBits()) === "#empty:false .deck:true .hint:true #side:true #skillBtn:true #openBtn:true", await startBits());
  check("Send's destination reads Sends to Claude Code, with an info icon that says it opens more", (await until(async () => (await text(page, "#routeLabel")) === "Sends to Claude Code", 3000)) && (await visible(page, "#routeBtn .info")), await text(page, "#routeLabel"));
  // Where Send goes says what Send will do and what you can do about it, without words only developers know.
  const JARGON = /\/artifacts|app's link|app's comments|review comment/i;
  await page.click("#routeBtn");
  check("Where Send goes, with a session attached, says in plain words where the notes go and how to use another session",
    await until(async () => /^Your notes go to the Claude Code session/.test(await text(page, "#routeText")) && /To use another session, paste your Spotframe link into it\./.test(await text(page, "#routeText")) && !JARGON.test(await text(page, "#routeText")), 2000), await text(page, "#routeText"));
  await page.click("#routeBtn");
  const tops = await until(async () => {
    const t = await page.evaluate(() => ["#frame", "#side", ".top", "#openBtn"].map((q) => document.querySelector(q).getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), h: Math.round(r.height) })));
    return Math.abs(t[0].top - t[1].top) <= 1 ? t : null;
  }, 2000);
  check("The video starts level with the notes panel, under a 60 px title bar with 32 px buttons",
    !!tops && tops[2].h === 60 && tops[1].top === 60 && tops[3].h === 32, JSON.stringify(tops));
  check("The simple seek bar is the default", await page.evaluate(() => document.getElementById("seek").classList.contains("bar")));

  /* ================= 3. Playback and frame stepping ================= */
  section = "Playback";
  await focusStage(page);
  for (let i = 0; i < 15; i++) await page.keyboard.press(".");
  check("Fifteen presses of . step to 00:00:00:15", await until(async () => (await text(page, "#tcNow")) === "00:00:00:15", 3000), await text(page, "#tcNow"));
  await page.keyboard.press(",");
  check(", steps back one frame", await until(async () => (await text(page, "#tcNow")) === "00:00:00:14", 3000), await text(page, "#tcNow"));
  await page.keyboard.press("ArrowRight");
  check("→ jumps one second", await until(async () => (await text(page, "#tcNow")).startsWith("00:00:01:1"), 3000), await text(page, "#tcNow"));
  await page.keyboard.press("Space");
  const playing = await until(() => page.evaluate(() => !document.getElementById("v").paused), 2000);
  await page.keyboard.press("Space");
  const paused = await until(() => page.evaluate(() => document.getElementById("v").paused), 2000);
  check("Space plays and pauses", playing && paused);
  // The end of the video is its last frame: 00:00:03:29 on this 4 s clip at 30 fps, never a frame past it.
  await page.keyboard.press("Shift+ArrowRight");
  const atEnd = () => page.evaluate(() => `${document.getElementById("tcNow").textContent} / ${document.getElementById("cTarget").textContent}`);
  check("Jumping to the end shows the last frame, in the transport and in the note field",
    await until(async () => (await atEnd()) === "00:00:03:29 / 00:00:03:29", 2000), await atEnd());
  await page.keyboard.press(".");
  await sleep(200);
  const stayed = await atEnd();
  await page.keyboard.press(",");
  check("At the last frame . stays there, and one , steps back one picture",
    stayed === "00:00:03:29 / 00:00:03:29" && await until(async () => (await atEnd()) === "00:00:03:28 / 00:00:03:28", 2000), `${stayed}, then ${await atEnd()}`);

  /* ================= 4. Notes ================= */
  section = "Notes";
  await page.evaluate(() => { const v = document.getElementById("v"); v.currentTime = 0.5; });
  await sleep(300);
  await drawBoxNote(page, "Box note one");
  check("N, drag a box, type, Return saves a boxed note", await until(async () => (await noteCount(page)) === 1), await noteCount(page));
  let review = await until(() => readJSON(path.join(rdir, "review.json")), 3000);
  const n1 = review && review.notes[0];
  check("The boxed note is saved to disk with its box and timecode", n1 && n1.rect && n1.rect.w > 0.2 && n1.tc === "00:00:00:15", JSON.stringify(n1));
  check("Its frame picture is saved to disk", n1 && fs.existsSync(path.join(rdir, n1.frame)));
  // One timecode format on screen, HH:MM:SS:FF, the same as what is saved and sent to Claude: "00:06:00" would read as six minutes.
  await page.hover("#seek");
  const shownTimes = { transport: await text(page, "#tcNow"), list: await text(page, "#noteList > li:first-child .meta > span:nth-child(2)"), hover: await text(page, "#hoverTc"), field: await text(page, "#cTarget"), mark: await page.getAttribute("#marks .mark", "aria-label") };
  check("The transport, the note field, the notes list, the seek-bar hover and the marks all read HH:MM:SS:FF, as saved",
    shownTimes.transport === "00:00:00:15" && shownTimes.list === "00:00:00:15" && shownTimes.field === "00:00:00:15" && /^\d\d:\d\d:\d\d:\d\d$/.test(shownTimes.hover) && shownTimes.mark === "Note 1 at 00:00:00:15", JSON.stringify(shownTimes));
  await page.mouse.move(5, 300);
  check("The review records where the video is on disk, for Claude", review?.video?.path === CLIP, JSON.stringify(review?.video));
  await page.evaluate(() => { document.getElementById("v").currentTime = 1.5; });
  await sleep(300);
  await typedNote(page, "Whole frame note two");
  check("Typing straight into the note field saves a whole-frame note", await until(async () => (await noteCount(page)) === 2));
  review = readJSON(path.join(rdir, "review.json"));
  check("The whole-frame note has no box", review && review.notes.find((x) => x.text === "Whole frame note two")?.rect === null);
  // A whole-frame note's top line is longer ("· frame"): its edit and delete buttons must stay inside the panel.
  await page.locator("#noteList > li").nth(1).click();
  const fits = await page.evaluate(() => {
    const side = document.getElementById("side").getBoundingClientRect(), li = document.querySelectorAll("#noteList > li")[1];
    const edges = [...li.querySelectorAll(".acts button"), li.querySelector("p")].map((e) => Math.round(e.getBoundingClientRect().right));
    return { side: Math.round(side.right), edges };
  });
  check("A selected whole-frame note keeps its buttons and text inside the notes panel", fits.edges.length === 3 && fits.edges.every((r) => r <= fits.side - 6), JSON.stringify(fits));
  const overlap = await page.evaluate(() => {
    const li = document.querySelectorAll("#noteList > li")[1], acts = li.querySelector(".acts").getBoundingClientRect();
    return [...li.querySelectorAll(".meta > span:not(.acts)")].filter((sp) => getComputedStyle(sp).display !== "none" && sp.getBoundingClientRect().width > 0 && sp.getBoundingClientRect().right > acts.left + 1).map((sp) => sp.textContent);
  });
  check("Its buttons don't sit on top of the top line's text", overlap.length === 0, JSON.stringify(overlap));
  await page.evaluate(() => { document.getElementById("v").currentTime = 2.5; });
  await sleep(300);
  await focusStage(page);
  await page.keyboard.press("n");
  const noteField = () => page.evaluate(() => ({ placeholder: document.getElementById("cText").placeholder, target: document.getElementById("cTarget").textContent, toast: document.getElementById("toast").hidden ? "" : document.getElementById("toast").textContent }));
  check("After N, the note field itself says how to aim, and no message covers the top of the picture",
    await until(async () => { const f = await noteField(); return f.placeholder === "Drag a box or click a spot. Return: whole frame" && !f.toast; }, 2000), JSON.stringify(await noteField()));
  const b = await frameBox(page);
  await page.mouse.click(b.x + b.width * 0.5, b.y + b.height * 0.5);
  check("A single click is labelled a spot, and the note field asks what should change there",
    await until(async () => { const f = await noteField(); return f.target.startsWith("spot · ") && f.placeholder === "What should change here?"; }, 2000), JSON.stringify(await noteField()));
  await page.keyboard.type("Spot note three");
  await page.keyboard.press("Enter");
  check("N and a single click saves a note with a small box around the spot", await until(async () => (await noteCount(page)) === 3));
  check("Once the note is saved, the note field's usual hint is back", (await noteField()).placeholder.startsWith("Write a note at this frame"), JSON.stringify(await noteField()));
  await page.evaluate(() => { document.getElementById("v").currentTime = 3; });
  await sleep(200);
  await focusStage(page);
  await page.keyboard.press("n");
  await page.keyboard.press("Escape");
  check("Esc cancels a note in progress", (await noteCount(page)) === 3 && !(await page.evaluate(() => document.getElementById("frame").classList.contains("drawing"))));
  {
    const fb = await frameBox(page);
    await page.mouse.click(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5);
    check("A click on the paused picture, without dragging, plays", await until(() => page.evaluate(() => !document.getElementById("v").paused), 2000));
    await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 6 });
    const held = await noteField();
    await page.mouse.up();
    check("While a box is being dragged, the note field already says box and no longer invites a drag",
      held.target.startsWith("box · ") && !/drag/i.test(held.placeholder), JSON.stringify(held));
    check("Dragging on the playing picture pauses it and boxes the area, without N",
      await until(() => page.evaluate(() => document.getElementById("v").paused && document.getElementById("cTarget").textContent.startsWith("box")), 2000),
      await text(page, "#cTarget"));
    await page.keyboard.press("Escape");
    check("Esc drops that box", (await noteCount(page)) === 3 && (await page.locator("#ov .box").count()) === 0);
    // The system can take the pointer away mid-drag (a gesture, a sheet): the drag ends there, and later moves don't draw.
    await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.4, fb.y + fb.height * 0.4, { steps: 4 });
    await page.evaluate(() => document.getElementById("ov").dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1 })));
    await page.mouse.move(fb.x + fb.width * 0.7, fb.y + fb.height * 0.7, { steps: 4 });
    const midCancel = await page.evaluate(() => ({ boxes: document.querySelectorAll("#ov .box").length, drawing: document.getElementById("frame").classList.contains("drawing") }));
    await page.mouse.up();
    check("A drag the system cancels ends there: no box follows the pointer and releasing starts no note",
      midCancel.boxes === 0 && !midCancel.drawing && !(await page.evaluate(() => document.getElementById("composer").classList.contains("active"))) && (await page.locator("#ov .box").count()) === 0,
      `after cancel ${JSON.stringify(midCancel)}, after release: composer active ${await page.evaluate(() => document.getElementById("composer").classList.contains("active"))}`);
    // A draft whose note field lost focus still answers the keyboard and the Play button.
    await page.evaluate(() => { document.getElementById("v").currentTime = 1; });
    const st = await page.locator("#stage").boundingBox();
    const blur = () => page.mouse.click(st.x + 6, st.y + st.height - 6);
    const boxThenBlur = async () => {
      await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
      await page.mouse.down();
      await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 6 });
      await page.mouse.up();
      await blur();
    };
    const draft = () => page.evaluate(() => ({ boxes: document.querySelectorAll("#ov .box").length, active: document.getElementById("composer").classList.contains("active"),
      paused: document.getElementById("v").paused, focus: document.activeElement.id, text: document.getElementById("cText").value, toast: document.getElementById("toast").hidden ? "" : document.getElementById("toast").textContent }));
    const dropped = async (playing) => until(async () => { const d = await draft(); return d.boxes === 0 && !d.active && d.paused === !playing; }, 2000);
    await boxThenBlur();
    await page.keyboard.press("Escape");
    check("With a box drawn and the note field out of focus, Esc drops the box", await dropped(false), JSON.stringify(await draft()));
    await boxThenBlur();
    await page.keyboard.press("Space");
    check("Space drops a box with nothing written and plays", await dropped(true), JSON.stringify(await draft()));
    await page.keyboard.press("Space");
    await boxThenBlur();
    await page.click("#playBtn");
    check("So does the Play button", await dropped(true), JSON.stringify(await draft()));
    await page.click("#playBtn");
    await page.click("#cText");
    await page.keyboard.type("keep me");
    await blur();
    await page.keyboard.press("Space");
    check("With a note written, Space goes back to the note field and says to save or cancel it first",
      await until(async () => { const d = await draft(); return d.paused && d.focus === "cText" && d.text === "keep me" && d.toast === "Save (Return) or cancel (Esc) your note first."; }, 2000), JSON.stringify(await draft()));
    await blur();
    await page.keyboard.press("Escape");
    check("Esc goes back to the written note rather than dropping it", await until(async () => { const d = await draft(); return d.focus === "cText" && d.text === "keep me"; }, 2000), JSON.stringify(await draft()));
    await blur();
    await page.keyboard.press("n");
    await page.keyboard.press("Escape");
    check("N then Esc on a written note goes back to the note with its text",
      await until(async () => { const d = await draft(); return d.focus === "cText" && d.text === "keep me" && d.active; }, 2000) && !(await page.evaluate(() => document.getElementById("frame").classList.contains("drawing"))), JSON.stringify(await draft()));
    // The note was started on one frame; a box drawn after scrubbing belongs to the frame it was drawn on.
    const sb = await page.locator("#seek").boundingBox();
    await page.mouse.click(sb.x + sb.width * 0.8, sb.y + sb.height / 2);
    await sleep(300);
    const drawnAt = await text(page, "#tcNow");
    await page.mouse.move(fb.x + fb.width * 0.6, fb.y + fb.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.8, fb.y + fb.height * 0.8, { steps: 6 });
    await page.mouse.up();
    check("A box drawn after scrubbing away from a written note moves the note to the frame on screen",
      await until(async () => (await text(page, "#cTarget")) === "box · " + drawnAt, 2000) && (await page.inputValue("#cText")) === "keep me", `${await text(page, "#cTarget")} vs ${drawnAt}`);
    await page.keyboard.press("Escape");
    check("Esc in the note field still cancels it", await until(async () => { const d = await draft(); return d.text === "" && !d.active && d.boxes === 0; }, 2000) && (await noteCount(page)) === 3, JSON.stringify(await draft()));
    // Stepping treats a draft as scrubbing does: an empty one goes; a written one stays, its box shown only on its own frame.
    await page.evaluate(() => { document.getElementById("v").currentTime = 1; });
    await sleep(200);
    const dragBox = async () => {
      await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
      await page.mouse.down();
      await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 6 });
      await page.mouse.up();
    };
    await dragBox();
    await page.click("#fwdFrame");
    check("Forward one frame drops a box with nothing written", await until(async () => { const d = await draft(); return d.boxes === 0 && !d.active; }, 2000), JSON.stringify(await draft()));
    await dragBox();
    const boxedAt = await text(page, "#cTarget");
    await page.keyboard.type("boxed");
    await page.click("#fwdFrame");
    const away = await draft();
    await page.keyboard.press(",");
    const back = await until(async () => { const d = await draft(); return d.boxes === 1 ? d : null; }, 2000);
    check("Stepping off a written note's frame keeps the note but hides its box until you step back",
      away.boxes === 0 && away.text === "boxed" && away.active && !!back && (await text(page, "#cTarget")) === boxedAt, `away ${JSON.stringify(away)}, back ${JSON.stringify(back)}, ${await text(page, "#cTarget")} vs ${boxedAt}`);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    // Leaving the empty note field for another box: what you type lands there, not in the player's shortcuts.
    await page.click("#cText");
    await page.click("#msgText");
    await sleep(300);
    await page.keyboard.type("note");
    check("Leaving an empty note field for Message to Claude keeps the typing there",
      (await page.inputValue("#msgText")) === "note" && (await page.evaluate(() => document.activeElement.id)) === "msgText" && !(await page.evaluate(() => document.getElementById("frame").classList.contains("drawing"))),
      `"${await page.inputValue("#msgText")}", focus on ${await page.evaluate(() => document.activeElement.id)}`);
    await page.fill("#msgText", "");
    await focusStage(page);
    if (await page.evaluate(() => document.getElementById("frame").classList.contains("drawing"))) await page.keyboard.press("Escape");
  }
  await shot(page, "02-notes");

  /* ================= 5. Edit a note ================= */
  section = "Edit";
  const first = page.locator("#noteList > li").first();
  await first.hover();
  await first.locator('button[aria-label="Edit note"]').click();
  check("Edit opens one text box", (await first.locator("textarea").count()) === 1, await first.locator("textarea").count());
  check("Starting an edit selects that note, and only it: its frame and box show",
    await until(async () => (await page.locator("#noteList > li.sel").count()) === 1 && (await first.evaluate((li) => li.classList.contains("sel"))) && (await text(page, "#tcNow")) === "00:00:00:15" && (await page.locator("#ov .box").count()) === 1, 2000),
    `${await page.locator("#noteList > li.sel").count()} selected, at ${await text(page, "#tcNow")}`);
  check("Edit shows one Save / Cancel row", (await first.locator(".editrow").count()) === 1, await first.locator(".editrow").count());
  const editBtn = first.locator('button[aria-label="Edit note"]');
  if (await editBtn.isVisible().catch(() => false)) await editBtn.click().catch(() => {});
  check("Clicking Edit again doesn't add another text box or Save / Cancel row",
    (await first.locator("textarea").count()) === 1 && (await first.locator(".editrow").count()) === 1,
    `${await first.locator("textarea").count()} text boxes, ${await first.locator(".editrow").count()} rows`);
  await first.locator("textarea").fill("Box note one, edited");
  await first.locator("textarea").press("Enter");
  check("Return saves the edited text", await until(async () => (await text(page, "#noteList > li:first-child p")) === "Box note one, edited"), await text(page, "#noteList > li:first-child p"));
  check("The edit is saved to disk", readJSON(path.join(rdir, "review.json"))?.notes.some((x) => x.text === "Box note one, edited"));
  const second = page.locator("#noteList > li").nth(1);
  await second.hover();
  await second.locator('button[aria-label="Edit note"]').click();
  await second.locator("textarea").fill("should not stick");
  await second.locator("textarea").press("Escape");
  check("Esc cancels an edit without saving", (await text(page, "#noteList > li:nth-child(2) p")) === "Whole frame note two", await text(page, "#noteList > li:nth-child(2) p"));
  // An edit in progress survives whatever redraws the list: selecting the note, a click on the seek bar.
  await second.hover();
  await second.locator('button[aria-label="Edit note"]').click();
  await page.keyboard.type(" EDITED");
  await second.locator(".th").click();
  check("Selecting a note keeps its open edit box and what was typed in it",
    await until(async () => (await text(page, "#tcNow")) === "00:00:01:15", 2000) && (await second.locator("textarea").inputValue().catch(() => null)) === "Whole frame note two EDITED",
    await text(page, "#noteList > li:nth-child(2)"));
  {
    const sb = await page.locator("#seek").boundingBox();
    await page.mouse.click(sb.x + sb.width * 0.9, sb.y + sb.height / 2);
    check("A click on the seek bar keeps it too",
      await until(async () => (await page.locator("#noteList > li.sel").count()) === 0, 2000) && (await second.locator("textarea").inputValue().catch(() => null)) === "Whole frame note two EDITED",
      await text(page, "#noteList > li:nth-child(2)"));
  }
  await second.locator("textarea").press("Escape");
  check("Esc still cancels that edit", (await text(page, "#noteList > li:nth-child(2) p")) === "Whole frame note two", await text(page, "#noteList > li:nth-child(2)"));

  /* ================= 6. Delete a note ================= */
  section = "Delete";
  const third = page.locator("#noteList > li").nth(2);
  const thirdFrame = readJSON(path.join(rdir, "review.json")).notes[2].frame;
  await third.hover();
  await third.locator('button[aria-label="Delete note"]').click();
  const delDialog = await confirmDialog(page);
  check("Delete asks to confirm", delDialog && /Delete/i.test(delDialog.title), JSON.stringify(delDialog));
  check("The delete dialog names the note's time as the transport shows it", delDialog && / at \d\d:\d\d:\d\d:\d\d and /.test(delDialog.body), JSON.stringify(delDialog));
  if (delDialog) await page.click("#cfOk");
  check("Confirming deletes the note", await until(async () => (await noteCount(page)) === 2), await noteCount(page));
  // Starting and cancelling a note hides only note taking's own tips, not another message.
  await page.click("#cText");
  await page.keyboard.press("Escape");
  check("Cancelling a note leaves another message on screen", (await visible(page, "#toast")) && (await text(page, "#toast")) === "Note deleted.", `${await visible(page, "#toast")} "${await text(page, "#toast")}"`);
  check("The note is removed from disk", readJSON(path.join(rdir, "review.json"))?.notes.length === 2);
  check("Its frame picture is removed from disk", await until(() => !fs.existsSync(path.join(rdir, thirdFrame)), 2000));

  /* ================= 7. Selecting notes, views, panel ================= */
  section = "Views";
  await page.locator("#noteList > li").first().locator("p").click();
  check("Clicking a note jumps to its frame", await until(async () => (await text(page, "#tcNow")) === "00:00:00:15", 3000), await text(page, "#tcNow"));
  check("Clicking a note shows its box", (await page.locator("#ov .box").count()) === 1);
  await focusStage(page);
  await page.keyboard.press("ArrowRight");
  check("Moving away from a note clears its box", await until(async () => (await page.locator("#ov .box").count()) === 0, 2000));
  await page.click("#cText");
  await page.keyboard.type("half a note");
  await page.locator("#noteList > li").nth(1).locator("p").click();
  check("Selecting a note keeps a half-written note in the note field",
    await until(async () => (await text(page, "#tcNow")) === "00:00:01:15", 2000) && (await page.inputValue("#cText")) === "half a note", `${await text(page, "#tcNow")} "${await page.inputValue("#cText")}"`);
  await page.click("#cText");
  await page.keyboard.press("Escape");
  await page.click('.seg [data-view="text"]');
  check("Text view hides the frame pictures", await until(() => page.evaluate(() => getComputedStyle(document.querySelector("#noteList .th")).display === "none")));
  await page.click('.seg [data-view="frames"]');
  await focusStage(page);
  await page.keyboard.press("Meta+b");
  check("⌘B hides the notes panel", await until(async () => !(await visible(page, "#side"))));
  check("With the panel hidden, its button looks off and offers to show it", /^false Notes panel Show notes/.test(await panelBtn()), await panelBtn());
  check("With the notes hidden, the shortcut bar says ⌘B shows them", /Show notes/.test(await hintShown()) && !/Hide notes/.test(await hintShown()), await hintShown());
  await page.keyboard.press("Meta+b");
  check("⌘B shows it again", await until(() => visible(page, "#side")));
  await page.click('[data-seek="film"]');
  const film = await until(() => page.evaluate(() => {
    const c = document.getElementById("stripCanvas");
    if (!c.classList.contains("ready") || !c.width) return null;
    return { ratio: c.width / c.height };
  }), 8000);
  check("The filmstrip draws frames from the video", !!film, "no frames drawn");
  check("The filmstrip is wide, not squeezed (tiles keep the video's 16:9 shape)", film && film.ratio > 8, JSON.stringify(film));
  // Hover previews never cover the transport row's timecode or the note field.
  const rectsMeet = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const tipOver = () => page.evaluate(() => { const r = (id) => document.getElementById(id).getBoundingClientRect().toJSON(); return { tip: r("hoverTip"), pic: !document.getElementById("hoverPic").hidden, dur: r("tcDur"), now: r("tcNow"), comp: r("composer") }; });
  const sbox = await page.locator("#seek").boundingBox();
  const filmTip = await until(async () => { await page.mouse.move(sbox.x + sbox.width * 0.55, sbox.y + sbox.height / 2); await page.mouse.move(sbox.x + sbox.width * 0.56, sbox.y + sbox.height / 2); const g = await tipOver(); return g.pic ? g : null; }, 8000);
  check("The filmstrip's hover preview sits clear of the note field and the timecode",
    !!filmTip && !rectsMeet(filmTip.tip, filmTip.comp) && !rectsMeet(filmTip.tip, filmTip.dur) && !rectsMeet(filmTip.tip, filmTip.now), JSON.stringify(filmTip));
  await page.click('[data-seek="bar"]');
  const bbox = await page.locator("#seek").boundingBox();
  await page.mouse.move(bbox.x + bbox.width * 0.55, bbox.y + bbox.height / 2);
  await page.mouse.move(bbox.x + bbox.width * 0.56, bbox.y + bbox.height / 2);
  const barTip = await tipOver();
  check("The seek bar's hover timecode doesn't cover the transport's timecodes", !rectsMeet(barTip.tip, barTip.dur) && !rectsMeet(barTip.tip, barTip.now), JSON.stringify(barTip));
  await page.mouse.move(5, 300);
  await shot(page, "03-views");

  /* ================= 7b. Mac menus ================= */
  section = "Menus";
  check("The menu bar offers File → Open Video… with ⌘O", (await menuItem(page, ["File", "Open Video…"]))?.accelerator === "CmdOrCtrl+O", JSON.stringify(await menuItem(page, ["File"])));
  check("The menu bar keeps the Edit menu, so ⌘C and ⌘V work in text fields", await page.evaluate(() => (window.__sf.appMenu || []).some((m) => m.role === "editMenu")));
  check("File → Open Recent lists the video opened from disk", await until(async () => (await menuItem(page, ["File", "Open Recent"]))?.sub.includes("clip.mp4"), 3000), JSON.stringify(await menuItem(page, ["File", "Open Recent"])));
  await sleep(300); // a menu pick right after ⌘B counts as the same press (the app ignores it)
  await clickMenu(page, ["View", "Hide Notes"]);
  check("View → Hide Notes hides the notes panel", await until(async () => !(await visible(page, "#side"))));
  await clickMenu(page, ["View", "Hide Notes"]);
  await until(() => visible(page, "#side"));
  check("Help lists the keyboard shortcuts, the Claude Code setup and Report a Bug", JSON.stringify((await menuItem(page, ["Help"]))?.sub) === JSON.stringify(["Keyboard Shortcuts", "Set Up Claude Code…", "separator", "Report a Bug…"]), JSON.stringify(await menuItem(page, ["Help"])));
  await clickMenu(page, ["Help", "Report a Bug…"]);
  const bugOpen = await until(async () => (await sfState(page, "execs")).find((c) => c.startsWith("open 'https://")), 3000);
  check("Report a Bug opens GitHub's bug form with only the build and macOS version filled in",
    /^open 'https:\/\/github\.com\/nobodyme\/spotframe\/issues\/new\?template=bug\.yml&build=[0-9a-f]{7,}(%2B)?&macos=26\.1'$/.test(bugOpen || ""), bugOpen);
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
  check("The shortcuts sheet names the build as Build <hash> and offers Report a bug", /^Build [0-9a-f]{7,}\+?$/.test(await text(page, "#keys .ver")) && (await visible(page, "#bugBtn")), await text(page, "#keys .sf"));
  // One sheet at a time: opening the setup sheet from the menu closes the shortcuts, and the other way round.
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  const sheets = async () => `shortcuts ${await visible(page, "#keys")}, setup ${await visible(page, "#setup")}`;
  const setupOver = await until(async () => (await sheets()) === "shortcuts false, setup true", 2000);
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
  check("The Keyboard Shortcuts and Setup sheets don't stack: opening one closes the other", setupOver && await until(async () => (await sheets()) === "shortcuts true, setup false", 2000), await sheets());
  if (await visible(page, "#setup")) await page.keyboard.press("Escape");
  await page.click("#keysClose");
  // A sheet opened while typing gives the keyboard back to where you were typing when it closes.
  await page.click("#msgText");
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
  await until(() => visible(page, "#keys"), 2000);
  await page.keyboard.press("Enter");
  const focusId = () => page.evaluate(() => document.activeElement && document.activeElement.id);
  check("Closing the Keyboard Shortcuts sheet puts the keyboard back in the message box it was opened from",
    await until(async () => !(await visible(page, "#keys")) && (await focusId()) === "msgText", 2000), `sheet ${await visible(page, "#keys")}, focus on "${await focusId()}"`);
  await page.locator("#noteList > li").first().dispatchEvent("contextmenu");
  check("Right-clicking a note offers Edit, Copy Timecode, Show Frame in Finder and Delete",
    await until(async () => JSON.stringify((await sfState(page, "popup") || []).map((x) => x.label || x.type)) === JSON.stringify(["Edit Note", "Copy Timecode", "Show Frame in Finder", "separator", "Delete Note…"]), 2000),
    JSON.stringify(((await sfState(page, "popup")) || []).map((x) => x.label || x.type)));
  await clickMenu(page, ["Copy Timecode"], "popup");
  check("Copy Timecode copies the note's timecode", await until(async () => (await sfState(page, "clipboard")) === "00:00:00:15", 2000), await sfState(page, "clipboard"));
  await clickMenu(page, ["Show Frame in Finder"], "popup");
  check("Show Frame in Finder shows that note's frame picture", await until(async () => new RegExp(`/reviews/${rid}/frames/n[^/]+\\.jpg$`).test((await sfState(page, "shown")).at(-1) || ""), 2000), JSON.stringify(await sfState(page, "shown")));

  /* ================= 8. Attach a skill ================= */
  section = "Skill";
  await page.click("#skillBtn");
  check("With no skill attached and Claude Code set up, the skill menu shows neither a setup row nor a remove button",
    (await until(() => visible(page, "#skillPop"), 2000)) && !(await visible(page, "#guideRow")) && !(await visible(page, "#skillNone")), await text(page, "#skillPop"));
  await page.keyboard.type("half-typ");
  await page.keyboard.press("Escape");
  await sleep(300);
  check("Esc in the skill box cancels, without attaching what was half typed",
    !(await visible(page, "#skillPop")) && (await text(page, "#skillLabel")) === "Attach skill" && !readJSON(path.join(rdir, "review.json"))?.skill, `${await text(page, "#skillLabel")} / ${JSON.stringify(readJSON(path.join(rdir, "review.json"))?.skill)}`);
  check("Esc on the skill menu gives the keyboard back to the player", (await focusId()) === "stage", `focus on "${await focusId()}"`);
  await page.click("#skillBtn");
  await page.fill("#skillName", "video-review");
  await page.press("#skillName", "Enter");
  check("Attach skill by name updates the button", await until(async () => (await text(page, "#skillLabel")) === "Skill · video-review"), await text(page, "#skillLabel"));
  check("The skill is saved with the review", readJSON(path.join(rdir, "review.json"))?.skill?.name === "video-review");

  /* ================= 9. Send ================= */
  section = "Send";
  check("Send says how many notes go", (await text(page, "#sendBtn")) === "Send 2 notes", await text(page, "#sendBtn"));
  const msgChurn = await listChurnWhileTyping(page, "#msgText", "Make it punchier for the booth");
  check("Typing a message never redraws the note list (no thumbnail blink)", msgChurn === 0, `${msgChurn} changes`);
  check("Redrawing the list shows loaded thumbnails at once", await page.evaluate(() => {
    document.querySelector("#noteList > li p").click();
    return [...document.querySelectorAll("#noteList img")].every((i) => i.getAttribute("src"));
  }));
  check("A message adds to what Send says", await until(async () => (await text(page, "#sendBtn")) === "Send 2 notes + message"), await text(page, "#sendBtn"));
  // A note written but not added yet goes with Send, and the label says so as its own part, last.
  await page.click("#cText");
  await page.keyboard.type("one more thought");
  check("A note being written shows in Send's label as the one you're writing, after the rest",
    await until(async () => (await text(page, "#sendBtn")) === "Send 2 notes + message + the one you're writing", 2000), await text(page, "#sendBtn"));
  await page.keyboard.press("Escape");
  check("Before anything is sent, no note says Not sent", (await page.locator("#noteList .notsent").count()) === 0, await page.locator("#noteList .notsent").count());
  // Send with a note's edit box still open: what was typed there is what goes, and it's saved.
  await second.hover();
  await second.locator('button[aria-label="Edit note"]').click();
  await second.locator("textarea").fill("Whole frame note two, edited as I sent");
  await watchClipboard(page);
  await page.click("#sendBtn");
  await page.click("#sendBtn", { force: true }).catch(() => {});
  await until(async () => (await comments(page)).length >= 1, 3000);
  await sleep(500);
  let sent = await comments(page);
  check("A double click sends the review once", sent.length === 1, `${sent.length} sends`);
  check("A Send that goes to Claude Code leaves your clipboard alone", (await copied(page)).length === 0, JSON.stringify(await copied(page)));
  check("The first Send asks to allow notifications and the menu bar item", await until(async () => { const r = await sfState(page, "requested"); return r.includes("notifications") && r.includes("menu-bar"); }, 2000), JSON.stringify(await sfState(page, "requested")));
  check("The review names the video, the notes and the skill", sent[0] && sent[0].startsWith("Spotframe review of clip.mp4: 2 notes") && sent[0].includes("using the video-review skill") && sent[0].includes("Box note one, edited"), sent[0]);
  check("Send with a note's edit box open sends and saves the text typed in it",
    sent[0] && sent[0].includes("Whole frame note two, edited as I sent") && (await text(page, "#noteList > li:nth-child(2) p")) === "Whole frame note two, edited as I sent"
      && readJSON(path.join(rdir, "review.json"))?.notes[1].text === "Whole frame note two, edited as I sent",
    sent[0] + " / " + await text(page, "#noteList > li:nth-child(2)"));
  check("The message goes at the top of the review", sent[0] && /Message from the reviewer:\nMake it punchier for the booth/.test(sent[0]), sent[0]);
  check("The message box clears after sending", (await page.inputValue("#msgText")) === "");
  check("The message is saved with the review for Claude", readJSON(path.join(rdir, "review.json"))?.message?.text === "Make it punchier for the booth");
  check("Sent notes show a green sent mark", (await page.locator("#noteList .sentmark").count()) === 2, await page.locator("#noteList .sentmark").count());
  check("After sending, Send is greyed out and says a note or a message sends again", await page.isDisabled("#sendBtn") && (await text(page, "#sendBtn")) === "Sent ✓ · add a note or message to send again", await text(page, "#sendBtn"));
  check("The message you sent stays in sight, above Claude's progress",
    await until(async () => (await visible(page, "#said")) && (await text(page, "#said")) === "You said: Make it punchier for the booth", 2000)
      && await page.evaluate(() => document.getElementById("said").getBoundingClientRect().bottom <= document.getElementById("steps").getBoundingClientRect().top),
    await text(page, "#said"));
  // Claude's progress: a five-part bar (finished, current, still to come) and one line naming the current stage.
  const prog = () => page.evaluate(() => { const p = document.getElementById("steps"); return {
    state: p.dataset.state, bars: [...p.querySelectorAll(".bars i")].map((i) => i.className), titles: [...p.querySelectorAll(".bars i")].map((i) => i.title),
    name: p.querySelector(".pname").textContent, detail: p.querySelector(".pdetail").textContent, time: p.querySelector(".ptime").textContent, warn: p.querySelector(".pdetail").classList.contains("warn") }; });
  check("Progress starts at Sent, on the first of five parts, each part named on hover",
    await until(async () => { const g = await prog(); return g.name === "Sent" && g.state === "cur" && JSON.stringify(g.bars) === JSON.stringify(["cur", "", "", "", ""])
      && JSON.stringify(g.titles) === JSON.stringify(["Sent", "Claude has it", "Working on your notes", "Rendering a new version", "New version ready"]); }), JSON.stringify(await prog()));
  // A session without the Spotframe guide never writes progress.json, and a busy one or one
  // waiting on a permission prompt writes it late. The comment was delivered, so after a
  // minute of silence the app must not suggest the session is closed.
  check("The review comment tells the session to load the Spotframe guide, so one started before the guide changed reads the current one", sent[0] && sent[0].includes("Load the spotframe skill first"), sent[0]);
  check("The review comment gives the video's path and says what the review folder holds",
    sent[0] && sent[0].includes(`\nVideo: ${CLIP}\n`) && sent[0].includes(`Review folder: ~/.spotframe/reviews/${rid}/ (review.json has every note in full`), sent[0]);
  check("A first Send lists the notes under a heading", sent[0] && /\nNotes:\n- /.test(sent[0]), sent[0]);
  check("A first Send doesn't talk about new notes", sent[0] && !/new since the last Send/.test(sent[0]), sent[0]);
  check("The review comment tells Claude where to report progress", sent[0] && sent[0].includes(`~/.spotframe/reviews/${rid}/progress.json`), sent[0]);
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 90000; });
  const quiet = await until(async () => { const g = await prog(); return /\d+ min ago/.test(g.time) ? g.detail : null; }, 3000);
  await page.evaluate(() => { Date.now = window.__realNow; });
  check("A delivered review with no progress after a minute never asks whether the session is open, and ends with a full stop", quiet && !/still open|session.*open/i.test(quiet) && /Delivered/.test(quiet) && quiet.endsWith("."), quiet);
  const progress =(step, detail) => fs.writeFileSync(path.join(rdir, "progress.json"), JSON.stringify({ step, detail, at: new Date().toISOString() }));
  progress("received", "Read 2 notes");
  check("Claude's received step shows as Claude has it, with Sent filled in", await until(async () => { const g = await prog(); return g.name === "Claude has it" && g.detail === "Read 2 notes" && g.bars[0] === "done" && g.bars[1] === "cur"; }, 3000), JSON.stringify(await prog()));
  // A Claude session rarely knows the exact time: a wrong time in the file, or none, must not hide its report.
  fs.writeFileSync(path.join(rdir, "progress.json"), JSON.stringify({ step: "working", detail: "Stamped with a wrong time", at: "2020-01-01T00:00:00Z" }));
  check("A report stamped with a wrong time still shows, timed by when it was saved",
    await until(async () => { const g = await prog(); return g.detail === "Stamped with a wrong time" && /^(\d+s ago|just now)$/.test(g.time); }, 3000), JSON.stringify(await prog()));
  fs.writeFileSync(path.join(rdir, "progress.json"), JSON.stringify({ step: "working", detail: "No time at all" }));
  check("A report with no time in it shows too", await until(async () => (await prog()).detail === "No time at all", 3000), JSON.stringify(await prog()));
  progress("working", "A report far longer than the guide allows. ".repeat(8));
  check("A very long report takes at most three lines, so the notes keep their room",
    await until(async () => (await prog()).detail.startsWith("A report far longer"), 3000) && (await page.evaluate(() => document.querySelector("#steps .pdetail").getBoundingClientRect().height)) <= 56,
    String(await page.evaluate(() => document.querySelector("#steps .pdetail").getBoundingClientRect().height)));
  // Five minutes without a word from Claude: the warning leads the line, where a long report can't push it out of sight.
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 6 * 60000; });
  const stale = await until(async () => { const g = await prog(); return g.warn ? g.detail : null; }, 3000);
  await page.evaluate(() => { Date.now = window.__realNow; });
  check("After five minutes without an update, the warning and what to do come first, ahead of a long report, and the age shows only once",
    /^No update since then\. Check Claude Code: it may be busy or waiting for your OK\. Last update: A report far longer/.test(stale || "") && !/min/.test(stale), String(stale));
  // A video with its own session: the warning names it, as the line over the message box does.
  fs.writeFileSync(path.join(s.home, ".spotframe/threads.json"), JSON.stringify({ [CLIP]: { name: "clip review", session: "local_test" } }));
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 6 * 60000; window.dispatchEvent(new Event("focus")); });
  const staleNamed = await until(async () => { const g = await prog(); return /^No update since then\. Check clip review: it may be busy/.test(g.detail) ? g.detail : null; }, 3000);
  await page.evaluate(() => { Date.now = window.__realNow; });
  fs.rmSync(path.join(s.home, ".spotframe/threads.json"));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  check("With the video's own session named over the message box, the warning names that session", !!staleNamed, String(staleNamed));
  progress("working", "Note 1 of 2: the box");
  check("Working shows what Claude is doing", await until(async () => (await prog()).detail === "Note 1 of 2: the box", 3000), JSON.stringify(await prog()));
  check("While Claude works, a menu bar item says so", await until(async () => (await sfState(page, "tray"))?.title === "Claude is working", 3000), JSON.stringify(await sfState(page, "tray")));
  progress("rendering", "Rendering 0:38, about 2 min");
  check("While Claude renders, the menu bar item says Rendering", await until(async () => /^Rendering/.test((await sfState(page, "tray"))?.title || ""), 3000), JSON.stringify(await sfState(page, "tray")));
  // A step name the app doesn't know: the bar stays on the last stage it knew, with what Claude says it's doing.
  progress("encoding", "Encoding the audio");
  check("A step the app doesn't know keeps the bar on the last stage it knew, and shows what Claude says",
    await until(async () => { const g = await prog(); return g.name === "Rendering a new version" && g.detail === "Encoding the audio" && g.bars[3] === "cur"; }, 3000), JSON.stringify(await prog()));
  // The notes hidden (⌘B) when Claude starts needing you: the panel opens, so the question is in sight.
  await page.keyboard.press("Meta+b");
  await until(async () => !(await visible(page, "#side")), 2000);
  await setFocus(page, false);
  progress("error", "Need your call on note 2");
  check("When Claude is stuck and you're in another app, a notification says what it needs",
    await until(async () => (await sfState(page, "notifications")).includes("Claude needs you on clip.mp4: Need your call on note 2"), 3000), JSON.stringify(await sfState(page, "notifications")));
  await setFocus(page, true);
  check("When Claude starts needing you while the notes are hidden, the notes panel opens", await until(() => visible(page, "#side"), 3000));
  const notesShown = async (want) => { if ((await visible(page, "#side")) !== want) await page.keyboard.press("Meta+b"); await until(async () => (await visible(page, "#side")) === want, 2000); };
  await notesShown(true);
  check("When Claude needs you, the part turns red, the line says so and where to answer", await until(async () => { const g = await prog(); return g.state === "err" && g.name === "Claude needs you" && g.detail === "Need your call on note 2" && g.bars.includes("err") && /Answer here or in Claude Code\./.test(await text(page, "#steps")); }, 3000), JSON.stringify(await prog()));
  // You read Claude's question before the box you answer it in: question, then the reply box, then its button.
  const replyLayout = () => page.evaluate(() => { const r = (id) => document.querySelector(id).getBoundingClientRect(), cs = (sel) => getComputedStyle(document.querySelector(sel));
    return { ask: r("#steps .pask").bottom, question: r("#steps .pdetail").top, box: r("#msgText"), btn: r("#sendBtn").top, bar: cs("#steps .bars i.err").backgroundColor, name: cs("#steps .pname").color }; });
  check("When Claude needs you, its question and Answer here come above the reply box, with Send right under the box",
    await until(async () => { const l = await replyLayout(); return l.question < l.box.top && l.ask <= l.box.top && l.btn >= l.box.bottom && l.btn - l.box.bottom < 20; }, 2000), JSON.stringify(await replyLayout()));
  check("The part of the bar that needs you and the Claude needs you label are the same colour", (await replyLayout()).bar === (await replyLayout()).name, JSON.stringify(await replyLayout()));
  check("Before a reply is typed, Send reads Send reply, off", (await text(page, "#sendBtn")) === "Send reply" && (await page.isDisabled("#sendBtn")), await text(page, "#sendBtn"));
  const panelDot = () => page.evaluate(() => { const d = document.getElementById("panelDot"); return d && d.getClientRects().length ? d.className : "none"; });
  await notesShown(false);
  check("Hidden again while Claude needs you, the notes panel button carries an orange dot", await until(async () => (await panelDot()) === "pdot need", 2000), await panelDot());
  await notesShown(true);
  check("With the notes shown, the button has no dot", await until(async () => (await visible(page, "#side")) && (await panelDot()) === "none", 2000), await panelDot());
  progress("working", "Back on it");
  await shot(page, "04-sent");

  section = "Send again";
  await page.evaluate(() => { document.getElementById("v").currentTime = 3.2; });
  await sleep(300);
  const noteChurn = await listChurnWhileTyping(page, "#cText", "Late new note");
  check("Typing a note never redraws the note list (no thumbnail blink)", noteChurn === 0, `${noteChurn} changes`);
  await page.evaluate(() => document.querySelectorAll("#noteList .th img").forEach((i, k) => { i.__pic = k + 1; }));
  await page.keyboard.press("Enter");
  check("Adding a note re-enables Send and says one new note", await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note"), await text(page, "#sendBtn"));
  check("Adding a note keeps the pictures of the notes already listed (no blink)",
    await page.evaluate(() => { const imgs = [...document.querySelectorAll("#noteList .th img")]; return imgs.length === 3 && imgs[0].__pic === 1 && imgs[1].__pic === 2 && !imgs[2].__pic; }),
    await page.evaluate(() => [...document.querySelectorAll("#noteList .th img")].map((i) => i.__pic).join(",")));
  await notesShown(false);
  check("With the notes hidden and a note not sent, the notes panel button carries a violet dot", await until(async () => (await panelDot()) === "pdot unsent", 2000), await panelDot());
  await notesShown(true);
  check("The new note has no sent mark until it is sent", (await page.locator("#noteList .sentmark").count()) === 2 && (await noteCount(page)) === 3);
  check("Among sent notes, the new one says Not sent where the others have their ✓",
    (await page.locator("#noteList .notsent").count()) === 1 && (await page.locator("#noteList > li", { hasText: "Late new note" }).locator(".notsent").textContent()) === "Not sent",
    await page.locator("#noteList .notsent").count());
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 2, 3000);
  sent = await comments(page);
  const lines = (sent[1] || "").split("\n").filter((l) => l.startsWith("- "));
  check("The second send marks only the new note [new]", lines.filter((l) => l.startsWith("- [new]")).length === 1 && lines.find((l) => l.startsWith("- [new]"))?.includes("Late new note"), sent[1]);
  check("The second send says one note is new and to add it to the round Claude is on", sent[1].includes("1 note is new since the last Send, marked [new]. You already have the rest: add the new one to the round you're on."), sent[1]);
  check("Once sent, the new note gets its sent mark too, and nothing says Not sent", await until(async () => (await page.locator("#noteList .sentmark").count()) === 3 && (await page.locator("#noteList .notsent").count()) === 0));
  progress("received", "Read 3 notes");
  await until(async () => (await prog()).detail === "Read 3 notes", 3000);
  await page.fill("#msgText", "Also keep the pacing calm");
  check("A message alone can be sent", await until(async () => (await text(page, "#sendBtn")) === "Send message" && !(await page.isDisabled("#sendBtn"))), await text(page, "#sendBtn"));
  await page.locator("#msgText").press("Meta+Enter");
  await until(async () => (await comments(page)).length >= 3, 3000);
  sent = await comments(page);
  check("A message sent later takes the place of the one before", await until(async () => (await text(page, "#said")) === "You said: Also keep the pacing calm", 2000), await text(page, "#said"));
  check("⌘↩ in the message box sends a message-only review", sent[2] && sent[2].includes("Message from the reviewer:\nAlso keep the pacing calm") && !sent[2].includes("[new]"), sent[2]);
  check("A message-only Send to a Claude that has the notes says nothing else changed, and doesn't list the notes again",
    sent[2] && sent[2].includes("\nNothing else changed since the last Send. You already have the notes: this message is about the round you're on.\n") && !sent[2].split("\n").some((l) => l.startsWith("- ")), sent[2]);

  /* ================= 10. Switching videos ================= */
  section = "Switch videos";
  const choosers = async () => (await sfState(page, "execs")).filter((c) => c.includes("choose file of type")).length;
  const before = await choosers();
  await page.click("#openBtn");
  check("With every note sent, Open video… goes straight to the file chooser", await until(async () => (await choosers()) === before + 1, 2000) && !(await visible(page, "#confirm")));
  await page.click("#cText");
  await page.keyboard.type("half a thought");
  await page.click("#openBtn");
  const sw = await confirmDialog(page);
  check("With a note half written, Open video… asks first and says it would be lost",
    sw && sw.title === "Open another video?" && sw.body === "The note you're writing now will be lost." && JSON.stringify(sw.buttons) === JSON.stringify(["Cancel", "Add note first", "Choose video…"]), JSON.stringify(sw));
  await page.click("#cfCancel");
  check("Cancel keeps the video, its notes and the half-written note", !(await visible(page, "#confirm")) && (await noteCount(page)) === 3 && (await page.inputValue("#cText")) === "half a thought");
  await page.click("#cText");
  await page.keyboard.press("Escape");

  /* ================= 11. Claude sends a new version ================= */
  section = "New version";
  const v2 = path.join(s.home, 'renders "v2" \\ final', "clip-v2.mp4");
  fs.mkdirSync(path.dirname(v2), { recursive: true });
  fs.copyFileSync(CLIP, v2);
  progress("ready", "New version sent");
  await setFocus(page, false);
  const helper = spawn("sh", [path.join(BUILD, "spotframe.sh"), "open", v2, rid], { env: { ...process.env, HOME: s.home } });
  let helperOut = "";
  helper.stdout.on("data", (d) => { helperOut += d; });
  const helperDone = new Promise((r) => helper.on("close", r));
  check("Claude's new version of the review you sent opens without asking", !(await confirmDialog(page)), await text(page, "#cfTitle"));
  const status = await until(() => { const st = readJSON(path.join(s.home, ".spotframe/status.json")); return st && st.state === "loaded" ? st : null; }, 6000);
  check("The app opens it and tells Claude it loaded", !!status, JSON.stringify(readJSON(path.join(s.home, ".spotframe/status.json"))));
  await Promise.race([helperDone, sleep(8000)]);
  check("The helper Claude runs opens the video and prints that it loaded", /"state":"loaded"/.test(helperOut), helperOut);
  const helperSaid = (() => { try { return JSON.parse(helperOut); } catch { return null; } })();
  check("What the helper prints is valid JSON naming the video, for a path with quotes and a backslash", helperSaid?.path === v2, helperOut);
  check("The new version starts with no notes", await until(async () => (await noteCount(page)) === 0));
  check("Last render lists the earlier notes", await until(async () => (await page.locator("#prevList > li").count()) === 3), await page.locator("#prevList > li").count());
  const prevMeta = () => page.$$eval("#prevList > li .meta", (ms) => ms.map((m) => m.textContent.trim()));
  check("An earlier note's line starts with its timecode, with no stray dot before it",
    (await prevMeta()).every((t) => /^\d\d:\d\d:\d\d:\d\d/.test(t)), JSON.stringify(await prevMeta()));
  check("Claude's new version reads v2, Claude's first revision, and its review records that",
    await until(async () => { const c = await chip(); return c.text === "v2" && c.tip === "Version 2: Claude's first revision of your notes"; }, 2000)
      && readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(v2), "review.json"))?.version === 2, JSON.stringify(await chip()) + " / " + readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(v2), "review.json"))?.version);
  check("Once the new version is open, nothing shows under Send: the toast and Last render already say it", await until(async () => !(await visible(page, "#steps")) && !(await visible(page, "#foot")), 3000), JSON.stringify(await prog()));
  const lastRenderFirst = () => page.evaluate(() => {
    const top = (id) => document.getElementById(id).getBoundingClientRect().top;
    return { prevFirst: top("prevSec") < top("noteList"), hint: !!document.getElementById("noNotes").getClientRects().length };
  });
  check("On a new version, Last render comes first, with no empty-notes hint above it",
    await until(async () => { const g = await lastRenderFirst(); return g.prevFirst && !g.hint; }, 2000), JSON.stringify(await lastRenderFirst()));
  // "Notes 0" over a list of earlier notes reads wrong: the top heading counts new notes only, and they get a heading of their own.
  const heads = () => page.evaluate(() => { const on = (id) => !!document.getElementById(id) && !!document.getElementById(id).getClientRects().length; return { top: on("noteCount") ? document.getElementById("noteCount").textContent : null, newCap: on("newCap") ? document.getElementById("newCap").textContent.replace(/\s+/g, " ").trim() : null }; });
  check("With earlier notes and no new ones, the Notes heading shows no count and there's no New notes heading",
    await until(async () => JSON.stringify(await heads()) === JSON.stringify({ top: null, newCap: null }), 2000), JSON.stringify(await heads()));
  await typedNote(page, "a new one on v2");
  check("A new note on this version goes under a New notes heading with its count, below Last render, and the top heading stays just Notes",
    await until(async () => JSON.stringify(await heads()) === JSON.stringify({ top: null, newCap: "New notes 1" }) && (await page.evaluate(() => document.getElementById("prevSec").getBoundingClientRect().bottom <= document.getElementById("newCap").getBoundingClientRect().top)), 3000),
    JSON.stringify(await heads()));
  await page.locator("#noteList > li").first().hover();
  await page.locator("#noteList > li").first().locator('button[title="Delete"]').click();
  await page.click("#cfOk");
  await until(async () => (await noteCount(page)) === 0, 3000);
  await page.setViewportSize({ width: 960, height: 600 });
  const checksInView = () => page.evaluate(() => {
    const sc = document.getElementById("scroll"), b = document.querySelector("#prevList > li .checks").getBoundingClientRect();
    return { scrolled: sc.scrollTop, bottom: Math.round(b.bottom), panel: Math.round(sc.getBoundingClientRect().bottom) };
  });
  check("In the smallest window, the first earlier note's Fixed and Still wrong show without scrolling",
    await until(async () => { const g = await checksInView(); return g.scrolled === 0 && g.bottom <= g.panel; }, 2000), JSON.stringify(await checksInView()));
  await page.setViewportSize({ width: 1360, height: 860 });
  check("Send waits for checks", (await text(page, "#sendBtn")) === "Check the last render's notes", await text(page, "#sendBtn"));
  check("When the new version opens while you're in another app, a notification says how many notes to check",
    await until(async () => (await sfState(page, "notifications")).includes("New version of clip.mp4 is ready (v2): 3 notes to check"), 3000), JSON.stringify(await sfState(page, "notifications")));
  check("The Dock badge shows the notes left to check", await until(async () => (await sfState(page, "badge")) === "3", 2000), await sfState(page, "badge"));
  check("The menu bar item says the new version is ready until you come back", (await sfState(page, "tray"))?.title === "New version ready", JSON.stringify(await sfState(page, "tray")));
  await setFocus(page, true);
  check("Back in the window, the menu bar item goes", await until(async () => (await sfState(page, "tray")) === null, 3000), JSON.stringify(await sfState(page, "tray")));

  section = "Compare";
  check("On a new version with a Last render list, the shortcut bar offers Compare last render", /Compare last render/.test(await hintShown()), await hintShown());
  check("…and the Compare button shows, with a tooltip that names it and its key", (await visible(page, "#compareBtn")) && (await page.getAttribute("#compareBtn", "title")) === "Compare with the last render (C)");
  const p0 = page.locator("#prevList > li").first();
  await p0.locator("p").click();
  check("Clicking an earlier note shows its box", await until(async () => (await page.locator("#ov .box.prev").count()) === 1));
  await focusStage(page);
  await page.keyboard.press("c");
  check("C lays the last render's frame over the video", await until(async () => (await visible(page, "#abImg")) && (await page.locator(".ab-tag").count()) === 1, 3000));
  await shot(page, "05-compare");
  await page.keyboard.press("c");
  check("C again flips back", await until(async () => !(await visible(page, "#abImg"))));
  // Compare turned off before its picture has loaded: the picture must not land over the video afterwards.
  await page.evaluate(() => { const b = document.getElementById("compareBtn"); b.click(); b.click(); });
  await sleep(300);
  check("Compare turned off before its picture loads leaves the video uncovered",
    !(await visible(page, "#abImg")) && (await page.locator(".ab-tag").count()) === 0 && (await page.getAttribute("#compareBtn", "aria-pressed")) === "false",
    `picture ${await visible(page, "#abImg")}, tags ${await page.locator(".ab-tag").count()}, pressed ${await page.getAttribute("#compareBtn", "aria-pressed")}`);
  if (await visible(page, "#abImg")) await page.keyboard.press("c");
  // Playing on leaves the note's frame behind, so the note is no longer selected and C has nothing stale to compare with.
  await page.keyboard.press("Space");
  await sleep(500);
  await page.keyboard.press("Space");
  await until(() => page.evaluate(() => document.getElementById("v").paused), 2000);
  await page.keyboard.press("c");
  await sleep(300);
  check("Playing on from a selected note clears the selection, so C doesn't lay its frame over another moment",
    (await page.locator("#prevList > li.sel").count()) === 0 && (await page.isDisabled("#compareBtn")) && !(await visible(page, "#abImg")),
    `${await page.locator("#prevList > li.sel").count()} selected at ${await text(page, "#tcNow")}, overlay ${await visible(page, "#abImg")}`);
  if (await visible(page, "#abImg")) await page.keyboard.press("c");

  section = "Checks";
  // A mark changes only the mark: the cards keep their pictures (a new picture paints a frame late, and the list blinks black).
  await page.locator("#prevList > li").nth(1).locator("p").click();
  const tagPics = (list) => page.evaluate((l) => document.querySelectorAll(`${l} .th img`).forEach((i, k) => { i.__pic = k + 1; }), list);
  const samePics = (list, n) => page.evaluate(([l, n]) => { const imgs = [...document.querySelectorAll(`${l} .th img`)]; return imgs.length === n && imgs.every((i, k) => i.__pic === k + 1); }, [list, n]);
  await tagPics("#prevList");
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await page.locator("#prevList > li").nth(1).locator("button.fix").click();
  check("Last render counts the marks", await until(async () => (await text(page, "#prevCount")) === "1 fixed · 1 still wrong · 1 to check"), await text(page, "#prevCount"));
  check("Marking earlier notes keeps every Last render picture in place, and the selected card stays selected",
    await samePics("#prevList", 3) && await page.evaluate(() => document.querySelectorAll("#prevList > li")[1].classList.contains("sel")),
    await page.evaluate(() => [...document.querySelectorAll("#prevList > li")].map((l) => `${l.className} ${l.querySelector("img").__pic}`).join(" | ")));
  check("Send offers the still-wrong note back", (await text(page, "#sendBtn")) === "Send 1 note back", await text(page, "#sendBtn"));
  await page.locator("#prevList > li").nth(2).locator("button.wrong").click();
  check("Two Still wrong marks: Send 2 notes back", await until(async () => (await text(page, "#sendBtn")) === "Send 2 notes back", 2000), await text(page, "#sendBtn"));
  await page.locator("#prevList > li").nth(2).locator("button.wrong").click();
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note back", 2000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 4, 3000);
  sent = await comments(page);
  check("The send lists the still-wrong and unchecked notes by name", sent[3] && /last render: 1 still wrong, 1 fixed, 1 not checked/.test(sent[3]) && /Still wrong, redo these[^]*Box note one, edited/.test(sent[3]) && /Not checked yet[^]*Late new note/.test(sent[3]), sent[3]);
  // A check turned on and off again after that Send has nothing new to send.
  await until(async () => (await text(page, "#sendBtn")).startsWith("Sent ✓"), 3000);
  await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  await until(async () => !(await page.isDisabled("#sendBtn")), 2000);
  await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  check("A check turned on and off again after a Send leaves Send as Sent",
    await until(async () => (await text(page, "#sendBtn")).startsWith("Sent ✓") && (await page.isDisabled("#sendBtn")), 2000), await text(page, "#sendBtn"));
  await page.locator("#prevList > li").nth(0).locator("button.fix").click();
  await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  // The note sent back as Still wrong is now Fixed, while Claude may be redoing it: that is news to Claude.
  check("Marks changed since a Send can be sent: Send 2 changed marks", await until(async () => (await text(page, "#sendBtn")) === "Send 2 changed marks" && !(await page.isDisabled("#sendBtn")), 2000), await text(page, "#sendBtn"));
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 5, 3000);
  sent = await comments(page);
  check("That Send tells Claude the note it sent back is fixed now, so it doesn't redo it",
    !!sent[4] && /\nMarked Fixed since the last Send, no need to redo these[^\n]*:\n(- [^\n]*\n)*- [^\n]*Box note one, edited/.test(sent[4]), sent[4]);
  check("When everything is fixed and Claude has been told, Send says All fixed", await until(async () => (await text(page, "#sendBtn")) === "All fixed ✓" && (await page.isDisabled("#sendBtn")), 3000), await text(page, "#sendBtn"));
  check("Once every earlier note is checked, the Dock badge clears", await until(async () => (await sfState(page, "badge")) === "", 2000), await sfState(page, "badge"));

  /* ================= 12. Clear all ================= */
  section = "Clear all";
  await page.evaluate(() => { document.getElementById("v").currentTime = 1; });
  await sleep(200);
  // Return, then N straight away: the first note is still being written to disk when the second starts.
  await drawBoxNote(page, "temp a", [0.1, 0.1], [0.3, 0.3]);
  await drawBoxNote(page, "temp b", [0.6, 0.6], [0.8, 0.8]);
  const v2dir = path.join(s.home, ".spotframe/reviews", reviewIdFor(v2));
  check("Two boxed notes in quick succession both save", await until(async () => (await noteCount(page)) === 2 && readJSON(path.join(v2dir, "review.json"))?.notes.filter((n) => n.rect).length === 2, 3000),
    `${await noteCount(page)} notes`);
  const v3 = path.join(s.home, "clip-v3.mp4");
  fs.copyFileSync(CLIP, v3);
  await claudeRequest(s.home, { path: v3, previous: reviewIdFor(v2) });
  check("A new version from Claude while you have unsent notes asks nothing: it waits in the bar, and Claude is told it's waiting there",
    await until(async () => readJSON(path.join(s.home, ".spotframe/status.json"))?.state === "queued" && (await text(page, "#readyText")) === "New version of clip-v2.mp4 is ready (v3)", 3000)
      && !(await visible(page, "#confirm")) && (await noteCount(page)) === 2,
    `${JSON.stringify(readJSON(path.join(s.home, ".spotframe/status.json")))} / ${await text(page, "#readyText")} / dialog ${await text(page, "#cfTitle")}`);
  await page.click("#readyBtn");
  const nv3 = await confirmDialog(page);
  check("Open on the bar then asks first, and says what stays, naming it as Send does",
    nv3 && nv3.title === "Open Claude's new version?" && nv3.body === "You have 2 new notes you haven't sent. They stay saved with this version and come back when you open it again. Not now leaves the new version in the bar."
      && JSON.stringify(nv3.buttons) === JSON.stringify(["Not now", "Send 2 new notes first", "Open new version"]), JSON.stringify(nv3));
  await page.click("#cfCancel");
  check("Cancel keeps your notes, and the new version goes on waiting in the bar",
    (await noteCount(page)) === 2 && (await text(page, "#readyText")) === "New version of clip-v2.mp4 is ready (v3)", await text(page, "#readyText"));
  await page.evaluate(() => { document.getElementById("v").currentTime = 2; });
  await sleep(200);
  await dragBoxNote(page, "temp c", [0.4, 0.2], [0.7, 0.5]);
  check("Dragging on the paused picture, without N, saves a boxed note",
    await until(() => readJSON(path.join(v2dir, "review.json"))?.notes.find((n) => n.text === "temp c")?.rect?.w > 0.2, 3000),
    JSON.stringify(readJSON(path.join(v2dir, "review.json"))?.notes.find((n) => n.text === "temp c")));
  // The note being written isn't one of the notes Clear all deletes: Cancel leaves it as it was, and so does OK.
  await page.click("#cText");
  await page.keyboard.type("half-written");
  await page.click("#clearBtn");
  await confirmDialog(page);
  await page.click("#cfCancel");
  check("Cancel on Clear all leaves the note being written as it was",
    await until(async () => (await page.inputValue("#cText")) === "half-written" && !(await visible(page, "#confirm")), 2000) && (await noteCount(page)) === 3, await page.inputValue("#cText"));
  await page.click("#clearBtn");
  const cl = await confirmDialog(page);
  check("Clear all asks to confirm, naming the notes and their frame pictures", cl && cl.title === "Clear all 3 notes?" && cl.body === "This deletes all 3 notes on clip-v2.mp4 and their frame pictures. It can't be undone.", JSON.stringify(cl));
  await page.click("#cfOk");
  check("Clear all removes every note", await until(async () => (await noteCount(page)) === 0));
  check("Clear all leaves the note being written in the note field", (await page.inputValue("#cText")) === "half-written", await page.inputValue("#cText"));
  check("Clear all removes the notes and frames from disk", await until(() => readJSON(path.join(v2dir, "review.json"))?.notes.length === 0 && fs.readdirSync(path.join(v2dir, "frames")).length === 0, 2000));
  await shot(page, "06-done");
  check("No script errors in the main session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13. File access off at start ================= */
  section = "File access";
  // At launch, until the Claude Code setup has been read, the card says only Starting…: no steps that might not apply.
  const SKILL_FILE = "~/.claude/skills/spotframe/SKILL.md";
  s = await session("launch-read", { access: "granted", hold: [SKILL_FILE] });
  page = s.page;
  const startingQuiet = async () => (await text(page, "#emptyTitle")) === "Starting…" && !(await visible(page, "#startList")) && !(await visible(page, "#emptyOpen")) && !(await visible(page, "#emptyAccess"));
  check("While the Claude Code setup is being read at launch, the start screen says only Starting…, with no steps or buttons",
    await until(() => page.evaluate((p) => window.__sf.waiting(p) > 0, SKILL_FILE), 3000) && await startingQuiet() && (await sleep(300), await startingQuiet()),
    `${await text(page, "#emptyTitle")} / steps ${JSON.stringify(await startSteps())} / open ${await visible(page, "#emptyOpen")}`);
  await page.evaluate((p) => window.__sf.release(p), SKILL_FILE);
  check("Once it's read, the start screen goes straight to the steps that need you",
    await until(async () => JSON.stringify(await startSteps()) === JSON.stringify(["now | Let Claude Code pick up your reviews | Not now+Set up…", "now | Open a video | Open video…"]), 3000),
    JSON.stringify(await startSteps()));
  check("No script errors in that session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();
  s = await session("access", { access: "prompt" });
  page = s.page;
  const steps2 = () => page.$$eval("#startList li", (lis) => lis.map((li) => li.className + " | " + li.querySelector("b").textContent));
  check("With access off on a first run, the start screen lists file access, the Claude Code setup to come, and Open video, which waits",
    await until(async () => JSON.stringify(await steps2()) === JSON.stringify(["now | Turn on file access", "later | Let Claude Code pick up your reviews", "later | Open a video"]) && !(await visible(page, "#emptyOpen")) && !(await visible(page, "#openBtn")), 4000),
    await text(page, "#empty"));
  check("With access off, the two steps you must take are numbered, the setup to come isn't, and Turn on is the one filled button",
    JSON.stringify(await startMarks()) === JSON.stringify(["1:Turn on", ":", "2:"]), JSON.stringify(await startMarks()));
  check("With access off, there's no separate file-access banner", !(await visible(page, "#banner")), await text(page, "#banner"));
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(64)], "dropped.mp4", { type: "video/mp4" }));
    document.getElementById("stage").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await sleep(500);
  check("With access off, a dropped video isn't opened, and the app says why",
    (await page.evaluate(() => document.getElementById("frame").hidden)) && (await text(page, "#toast")).includes("file access"), await text(page, "#toast"));
  await page.click('#startList li:first-child button:has-text("Turn on")');
  check("Turn on file access asks once, then that step is gone and the Claude Code setup is next, with Open video ready",
    await until(async () => JSON.stringify(await steps2()) === JSON.stringify(["now | Let Claude Code pick up your reviews", "now | Open a video"]), 4000)
      && (await visible(page, '#startList li:last-child button:has-text("Open video…")')) && (await page.evaluate(() => window.__sf.permissionRequests)) === 1, JSON.stringify(await steps2()));
  // A new version of the app asks for file access again. Claude Code was set up before, so only file access is asked for.
  const setHome = makeHome();
  fs.mkdirSync(path.join(setHome, ".claude/skills/spotframe"), { recursive: true });
  fs.writeFileSync(path.join(setHome, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Read(~/.spotframe/**)", "Edit(~/.spotframe/**)", "Bash(sh ~/.claude/skills/spotframe/spotframe.sh *)"] } }));
  fs.writeFileSync(path.join(setHome, ".claude/skills/spotframe/SKILL.md"), fs.readFileSync(path.join(BUILD, "SKILL.md"), "utf8"));
  fs.writeFileSync(path.join(setHome, ".claude/skills/spotframe/spotframe.sh"), fs.readFileSync(path.join(BUILD, "spotframe.sh"), "utf8"));
  const againS = await session("access-again", { access: "prompt" }, setHome);
  await againS.page.evaluate(() => localStorage.setItem("fn:setupAt", "1"));
  await againS.page.reload();
  page = againS.page;
  check("With Claude Code set up before, a new version that needs file access again lists only that, and Open video",
    await until(async () => JSON.stringify(await steps2()) === JSON.stringify(["now | Turn on file access", "later | Open a video"]), 4000), JSON.stringify(await steps2()));
  await page.click('#startList li:first-child button:has-text("Turn on")');
  check("Once it's on, with nothing else to decide, the start screen is the plain drop screen",
    await until(async () => !(await visible(page, "#startList")) && (await visible(page, "#emptyOpen")), 4000), JSON.stringify(await steps2()));
  check("No script errors in that session", againS.errors.length === 0, againS.errors.join(" | "));
  await againS.context.close();
  page = s.page;
  check("No script errors in the access session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();
  // File access turned off while a video is open: a save that fails says why, and turning it back on saves the note.
  s = await session("access-lost", { access: "granted" });
  page = s.page;
  await openVideo(page, CLIP);
  await page.evaluate(() => window.__sf.setAccess("denied"));
  await typedNote(page, "saved after access is back");
  check("With file access turned off while the app runs, saving a note says so, with Turn on",
    await until(async () => (await text(page, "#bannerText")) === "Spotframe's file access is off, so your notes can't be saved." && (await text(page, "#bannerBtn")) === "Turn on", 3000),
    `${await text(page, "#bannerText")} / ${await text(page, "#bannerBtn")}`);
  // Nothing else looks fine meanwhile: the line over the message box turns orange and says it, with no button of its own,
  // and Send is off, keeping its label. The bar is the only place that says why.
  const offNow = () => page.evaluate(() => {
    const f = document.getElementById("routeFail"), cs = getComputedStyle(document.documentElement), b = document.getElementById("sendBtn");
    return { line: f.hidden ? null : f.textContent, color: getComputedStyle(f).color, warn: cs.getPropertyValue("--warn").trim(),
      buttons: [...document.querySelectorAll(".sendrow .btn.sec")].filter((x) => !x.hidden).length, send: b.textContent, off: b.disabled,
      said: document.body.innerText.split("file access is off, so your notes can't be saved").length - 1 };
  });
  const toRgb = (h) => `rgb(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)})`;
  check("While file access is off, the line over the message box reads File access is off. Not sent. in orange with no button, Send is off with its label, and the bar alone says why",
    await until(async () => { const o = await offNow(); return o.line === "File access is off. Not sent." && o.color === toRgb(o.warn) && o.buttons === 0 && o.send === "Send 1 note" && o.off && o.said === 1; }, 3000),
    JSON.stringify(await offNow()));
  await page.evaluate(() => window.__sf.setAccess("granted"));
  await page.click("#bannerBtn");
  const lostDir = () => { const r = path.join(s.home, ".spotframe/reviews"); return fs.existsSync(r) ? fs.readdirSync(r).map((d) => path.join(r, d))[0] : null; };
  check("Turned back on, the bar goes and the note and its frame picture are saved",
    await until(async () => !(await visible(page, "#banner")) && readJSON(path.join(lostDir() || "/none", "review.json"))?.notes.length === 1
      && fs.readdirSync(path.join(lostDir(), "frames")).length === 1, 3000),
    `${await text(page, "#banner")} / ${lostDir() && fs.existsSync(path.join(lostDir(), "review.json")) ? fs.readFileSync(path.join(lostDir(), "review.json"), "utf8").slice(0, 200) : "no review"}`);
  // Send goes only once the review and its frames are saved: with file access turned off and not noticed yet, Send is on,
  // and pressing it posts nothing and marks nothing sent.
  await page.evaluate(() => window.__sf.setAccess("denied"));
  const nOff = (await comments(page)).length;
  await page.click("#sendBtn");
  check("With file access off, Send posts nothing: the bar says why, the line over the message box says File access is off. Not sent., Send goes off, and no note is marked sent",
    await until(async () => { const o = await offNow(); return o.line === "File access is off. Not sent." && o.buttons === 0 && o.send === "Send 1 note" && o.off && o.said === 1; }, 3000)
      && (await text(page, "#bannerText")) === "Spotframe's file access is off, so your notes can't be saved." && (await comments(page)).length === nOff && (await page.locator("#noteList .sentmark").count()) === 0,
    `${JSON.stringify(await offNow())} / ${(await comments(page)).length - nOff} posted`);
  await typedNote(page, "written with access off");
  check("A note added meanwhile counts in Send's label, and Send stays off", await until(async () => { const o = await offNow(); return o.send === "Send 2 notes" && o.off; }, 3000), JSON.stringify(await offNow()));
  await page.evaluate(() => window.__sf.setAccess("granted"));
  await page.click("#bannerBtn");
  await until(async () => !(await visible(page, "#routeFail")) && !(await visible(page, "#banner")), 3000);
  await page.click("#sendBtn");
  check("Turned back on, Send posts the review, with both notes and their frames saved first",
    await until(async () => (await comments(page)).length === nOff + 1, 3000) && readJSON(path.join(lostDir(), "review.json"))?.notes.length === 2 && fs.readdirSync(path.join(lostDir(), "frames")).length === 2,
    `${(await comments(page)).length - nOff} posted / ${readJSON(path.join(lostDir(), "review.json"))?.notes.length} notes / ${fs.readdirSync(path.join(lostDir(), "frames")).length} frames`);
  // Any other failure to save the review stops the Send too.
  await typedNote(page, "the save breaks");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  await page.evaluate(() => { const b = window.__fsBridge; window.__fsBridge = (op, p, arg) => (op === "writeFile" && /review\.json$/.test(p) ? Promise.reject(new Error("EIO: disk on fire")) : b(op, p, arg)); window.__unbreak = () => { window.__fsBridge = b; }; });
  const nBroke = (await comments(page)).length;
  await page.click("#sendBtn");
  check("When the review can't be saved, Send posts nothing and the line says Couldn't save your notes. Not sent.",
    await until(async () => (await text(page, "#routeFail")) === "Couldn't save your notes. Not sent." && (await text(page, "#sendBtn")) === "Send 1 new note", 3000) && (await comments(page)).length === nBroke,
    `${await text(page, "#routeFail")} / ${await text(page, "#sendBtn")}`);
  await page.evaluate(() => window.__unbreak());
  check("No script errors in the access-lost session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13b. Review copies ================= */
  section = "Review copy";
  s = await session("copy", { access: "granted", ffmpeg: "/opt/homebrew/bin/ffmpeg", copySource: CLIP });
  page = s.page;
  // A copy can take minutes: the card says how far it's got, with a Cancel that stops it and leaves nothing behind.
  const stopMov = path.join(s.home, "stop.mov");
  fs.writeFileSync(stopMov, Buffer.alloc(4096, 5));
  const stopCopy = path.join(s.home, ".spotframe/copies", reviewIdFor(stopMov) + ".mp4");
  await page.evaluate((f) => window.__sf.hold(f), stopCopy);
  await page.evaluate((f) => { window.__sf.nextPick = f; }, stopMov);
  await page.click('#empty button:visible:has-text("Open video…")');
  await until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, stopCopy), 4000);
  check("While a playable copy is made, the card offers Cancel", await visible(page, "#openStop") && (await text(page, "#openStop")) === "Cancel", await text(page, "#empty"));
  await page.click("#openStop", { timeout: 3000 }).catch(() => {});
  check("Cancel stops it: the start card is back, with no error",
    await until(async () => (await visible(page, '#empty button:visible:has-text("Open video…")')) && (await text(page, "#emptyTitle")) === "Drop a video to review it" && !(await visible(page, "#banner")), 2000), `${await text(page, "#empty")} / ${await text(page, "#banner")}`);
  await page.evaluate((f) => window.__sf.release(f), stopCopy);
  await sleep(600);
  check("…and the video doesn't open after all once the copy is read", !(await visible(page, "#frame")) && (await visible(page, '#empty button:visible:has-text("Open video…")')));
  // One Claude sent, stopped while ffmpeg is still working: ffmpeg is stopped, it waits in the bar, and Claude hears the person stopped it.
  const stopMov2 = path.join(s.home, "stop2.mov");
  fs.writeFileSync(stopMov2, Buffer.alloc(4096, 6));
  await page.evaluate(() => { window.__SF_CONFIG.copyDelay = 4000; });
  await claudeRequest(s.home, { path: stopMov2, previous: null });
  await until(() => visible(page, "#openStop"), 4000);
  await page.click("#openStop", { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => { window.__SF_CONFIG.copyDelay = 0; });
  const stopStatus = await until(() => { const j = readJSON(path.join(s.home, ".spotframe/status.json")); return j && j.path === stopMov2 && j.state === "queued" ? j : null; }, 3000);
  check("Cancel on a copy Claude asked for stops ffmpeg, keeps the video waiting in the bar, and tells Claude the person stopped it",
    /^the person stopped making its playable copy/.test(stopStatus?.message || "") && (await sfState(page, "kills")) === 1 && await visible(page, '#empty button:visible:has-text("Open video…")')
      && await until(async () => (await text(page, "#readyText")) === "Claude sent stop2.mov", 2000), JSON.stringify(stopStatus) + " / kills " + await sfState(page, "kills") + " / " + await text(page, "#readyText"));
  // Dismissed, its toast says so: that toast isn't the one the check below looks for.
  if (await visible(page, "#readyX")) { await page.click("#readyX"); await page.evaluate(() => { document.getElementById("toast").hidden = true; }); }
  const odd = path.join(s.home, "talk.mov");
  fs.writeFileSync(odd, Buffer.alloc(4096, 7));
  // With nothing else on screen, the start card says what's happening while the copy is made (its reading is held here).
  const oddCopy = path.join(s.home, ".spotframe/copies", reviewIdFor(odd) + ".mp4");
  await page.evaluate((f) => window.__sf.hold(f), oddCopy);
  await page.evaluate((f) => { window.__sf.nextPick = f; }, odd);
  await page.click('#empty button:visible:has-text("Open video…")');
  await until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, oddCopy), 4000);
  check("While a video is made playable with nothing else on screen, the card in the middle says so, with how far it's got",
    (await text(page, "#emptyTitle")) === "Making a playable copy of talk.mov… 50%" && (await visible(page, "#emptyTitle")) && !(await visible(page, "#emptyOpen")) && !(await visible(page, "#toast")),
    `${await text(page, "#emptyTitle")} / open button ${await visible(page, "#emptyOpen")} / toast ${await visible(page, "#toast")} ${await text(page, "#toast")}`);
  await page.evaluate((f) => window.__sf.release(f), oddCopy);
  check("A video Spotframe can't play opens as a review copy", await until(() => page.evaluate(() => { const v = document.getElementById("v"); return v.readyState >= 2 && !document.getElementById("frame").hidden; }), 8000), await text(page, "#toast"));
  const spawns = await sfState(page, "spawns");
  check("The copy is made by ffmpeg from the original, into ~/.spotframe/copies/",
    spawns.length === 3 && spawns[2][0] === "/opt/homebrew/bin/ffmpeg" && spawns[2].includes(odd) && spawns[2].at(-1).startsWith(path.join(s.home, ".spotframe/copies/")), JSON.stringify(spawns));
  await typedNote(page, "copy note");
  const copyReview = await until(() => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(odd), "review.json")), 3000);
  check("The review keeps the original's name and path, so Claude edits the source", copyReview?.video?.name === "talk.mov" && copyReview?.video?.path === odd, JSON.stringify(copyReview?.video));
  // A note written while another video's playable copy is made: once the copy is done, the question about the note
  // shows alone, without the copy's bar under it.
  const pro = path.join(s.home, "prores.mov");
  fs.writeFileSync(pro, Buffer.alloc(4096, 11));
  const proCopy = path.join(s.home, ".spotframe/copies", reviewIdFor(pro) + ".mp4");
  await page.evaluate((f) => window.__sf.hold(f), proCopy);
  await page.evaluate((f) => { window.__sf.nextPick = f; }, pro);
  await page.click("#openBtn");
  await until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, proCopy), 4000);
  await until(async () => (await text(page, "#bannerBtn")) === "Cancel", 3000);
  await page.click("#cText");
  await page.keyboard.type("written during the copy");
  await page.evaluate((f) => window.__sf.release(f), proCopy);
  const proAsk = await confirmDialog(page);
  check("When the copy is done and the app asks about the note being written, the copy's bar is gone",
    proAsk?.title === "Open prores.mov?" && !(await visible(page, "#banner")), `${JSON.stringify(proAsk)} / ${await text(page, "#banner")}`);
  if (proAsk) await page.click("#cfCancel");
  await page.click("#cText");
  await page.keyboard.press("Escape");
  // talk.mov waits under Yours with its note unsent. Its copy is out of date and ffmpeg has been removed since it
  // was found, so opening it fails. The video itself is still there, so it stays under Yours.
  await openVideo(page, CLIP);
  await until(async () => (await text(page, "#fileLabel")).includes("clip"), 3000);
  fs.utimesSync(odd, new Date(Date.now() + 60000), new Date(Date.now() + 60000));
  await page.evaluate(() => { window.__SF_CONFIG.spawnError = "ENOENT"; });
  await page.click("#swBtn");
  await page.click('#swPop .vrow:has-text("talk.mov")', { timeout: 3000 }).catch(() => {});
  const stillListed = async () => { await page.click("#swBtn"); const ok = await until(async () => (await text(page, "#swPop")).includes("talk.mov"), 1500); await page.keyboard.press("Escape"); return ok; };
  check("A video that can't open because ffmpeg has gone stays under Yours: only a video whose own file is gone leaves the list",
    await until(async () => (await text(page, "#bannerText")).startsWith("Couldn't open talk.mov: "), 4000) && await stillListed(), await text(page, "#bannerText"));
  check("ffmpeg failing to start is said in plain words, without its error code", /^Couldn't open talk\.mov: ffmpeg, which makes a playable copy of it, couldn't start\./.test(await text(page, "#bannerText")) && !/ENOENT|spawn/.test(await text(page, "#bannerText")), await text(page, "#bannerText"));
  // ffmpeg starts but can't read the file: the person hears it looks damaged; ffmpeg's own output stays in the console.
  await page.click("#bannerBtn");
  check("OK puts an error away", await until(async () => !(await visible(page, "#banner")), 2000));
  // ffmpeg makes a copy that still won't play: the message says what to do in plain words, with the format only as a hint.
  const strange = path.join(s.home, "strange.mov");
  fs.writeFileSync(strange, Buffer.alloc(4096, 3));
  await page.evaluate((f) => { window.__SF_CONFIG.spawnError = ""; window.__SF_CONFIG.copySource = f; window.__sf.nextPick = f; }, strange);
  await page.click("#openBtn");
  check("A file that can't be played even as a copy says to export it as an MP4, with the codec only in brackets",
    await until(async () => (await text(page, "#bannerText")) === "Couldn't open strange.mov: Spotframe can't play this kind of file. Export it as an MP4 (H.264) and open that instead.", 6000), await text(page, "#bannerText"));
  await page.click("#bannerBtn");
  await page.evaluate(() => { window.__SF_CONFIG.copySource = "/no/such/source.mp4"; });
  const broken = path.join(s.home, "broken.mov");
  fs.writeFileSync(broken, Buffer.alloc(4096, 9));
  await page.evaluate((f) => { window.__sf.nextPick = f; }, broken);
  await page.click("#openBtn");
  check("A file ffmpeg can't read either says it looks damaged, without ffmpeg's output or a path",
    await until(async () => /^Couldn't open broken\.mov: it looks damaged/.test(await text(page, "#bannerText")), 4000) && !/ffmpeg:|ENOENT|\/no\/such/.test(await text(page, "#bannerText")), await text(page, "#bannerText"));
  await sleep(3500);
  check("An error you have to act on stays on screen, with OK, rather than going after a few seconds",
    (await visible(page, "#banner")) && (await text(page, "#bannerBtn")) === "OK", await text(page, "#banner"));
  check("No script errors in the review-copy session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();
  s = await session("nocopy", { access: "granted" });
  page = s.page;
  const odd2 = path.join(s.home, "talk.mov");
  // A QuickTime header the app can't play (a ProRes file, say): it needs a playable copy.
  fs.writeFileSync(odd2, Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from("ftypqt  "), Buffer.alloc(4084, 7)]));
  await openVideo(page, odd2);
  check("Without ffmpeg, the app says how to get it, naming the video once",
    await until(async () => /^Couldn't open talk\.mov: .*install ffmpeg/.test(await text(page, "#bannerText")) && (await text(page, "#bannerText")).split("talk.mov").length === 2, 4000), await text(page, "#bannerText"));
  // A file dropped on the window that can't be opened: the message names it, as it does for one opened from disk.
  await page.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(2048).fill(5)], "dropped.mp4", { type: "video/mp4" }));
    document.getElementById("stage").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  check("A dropped file that can't be opened says which file", await until(async () => (await text(page, "#bannerText")).startsWith("Couldn't open dropped.mp4: "), 4000), await text(page, "#bannerText"));
  // Claude asks for a file that has since gone: a plain answer for Claude and for the person, no error codes.
  const gone = path.join(s.home, "gone.mp4");
  fs.mkdirSync(path.join(s.home, ".spotframe"), { recursive: true });
  await claudeRequest(s.home, { path: gone, previous: null });
  const goneStatus = await until(() => { const j = readJSON(path.join(s.home, ".spotframe/status.json")); return j && j.state === "error" ? j : null; }, 4000);
  check("A file that isn't there gets a plain answer, without error codes",
    goneStatus?.message === "it isn't where it was. It may have been moved or deleted." && (await text(page, "#bannerText")) === "Couldn't open gone.mp4: it isn't where it was. It may have been moved or deleted. Ask Claude to render it again.",
    JSON.stringify(goneStatus) + " / " + await text(page, "#bannerText"));
  // Claude's new version names an earlier review that can't be found: it opens, and the person and Claude are told.
  const orphan = path.join(s.home, "orphan-v2.mp4");
  fs.copyFileSync(CLIP, orphan); fs.appendFileSync(orphan, Buffer.alloc(4));
  await claudeRequest(s.home, { path: orphan, previous: "no-such-review-1" });
  const orphanStatus = await until(() => { const j = readJSON(path.join(s.home, ".spotframe/status.json")); return j && j.path === orphan && j.state !== "loading" ? j : null; }, 4000);
  check("A new version whose earlier review can't be found opens, and a line says there's nothing to check on it",
    await until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === orphan && (await visible(page, "#banner"))
      && (await text(page, "#bannerText")) === "The notes from the version before this one couldn't be found, so there's nothing to check here. New notes work as usual.", 3000),
    `${await page.evaluate(() => document.getElementById("fileLabel").title)} / ${await text(page, "#bannerText")}`);
  // Claude sent it as a new version, so it isn't v1; its number isn't known, so no number shows.
  check("Its version number isn't known, so no version chip shows (it isn't called v1)",
    !(await visible(page, "#roundChip")) && readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(orphan), "review.json"))?.version == null,
    `${await visible(page, "#roundChip")} ${await text(page, "#roundChip")} / ${readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(orphan), "review.json"))?.version}`);
  check("Claude hears it loaded, and that the review it named wasn't found", orphanStatus?.state === "loaded" && /no-such-review-1 wasn't found/.test(orphanStatus.message || ""), JSON.stringify(orphanStatus));
  // A video left with an unsent note, then deleted: picking it in the switcher says so and drops it from the list.
  const doomed = path.join(s.home, "doomed.mp4");
  fs.copyFileSync(CLIP, doomed);
  await openVideo(page, doomed);
  await typedNote(page, "never sent");
  await openVideo(page, CLIP);
  fs.rmSync(doomed);
  await page.click("#swBtn");
  await page.click('#swPop .vrow:has-text("doomed.mp4")');
  check("A video under Yours whose file is gone says so, and leaves the switcher",
    await until(async () => (await text(page, "#bannerText")) === "Couldn't open doomed.mp4: it isn't where it was. It may have been moved or deleted.", 3000)
      && await until(async () => { await page.click("#swBtn"); const t = await text(page, "#swPop"); await page.keyboard.press("Escape"); return !t.includes("doomed.mp4"); }, 3000),
    await text(page, "#bannerText"));
  // The same from File → Open Recent: an entry whose file is gone says so, and leaves the list.
  const lost = path.join(s.home, "lost.mp4");
  fs.copyFileSync(CLIP, lost);
  const titleIs = (f) => until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === f, 4000);
  await openVideo(page, lost);
  await titleIs(lost);
  await openVideo(page, CLIP);
  await titleIs(CLIP);
  fs.rmSync(lost);
  const recents = async () => (await menuItem(page, ["File", "Open Recent"]))?.sub || [];
  await clickMenu(page, ["File", "Open Recent", "lost.mp4"]);
  check("An Open Recent entry whose file is gone says so, and leaves the list",
    await until(async () => (await text(page, "#bannerText")) === "Couldn't open lost.mp4: it isn't where it was. It may have been moved or deleted.", 3000) && await until(async () => !(await recents()).includes("lost.mp4"), 2000),
    `${await text(page, "#bannerText")} / ${JSON.stringify(await recents())}`);
  // Claude sends a file that can't be played (and can't be copied without ffmpeg). The video on screen stays the
  // current one: Claude's new version of it then opens as a reply, not as "another video".
  await until(async () => (await text(page, "#fileLabel")).includes("clip"), 3000);
  const junk = path.join(s.home, "junk.mp4");
  fs.writeFileSync(junk, Buffer.alloc(2048, 3));
  const statusOf = async (req) => {
    fs.rmSync(path.join(s.home, ".spotframe/status.json"), { force: true });
    await claudeRequest(s.home, req);
    return until(() => { const j = readJSON(path.join(s.home, ".spotframe/status.json")); return j && ["loaded", "queued", "error"].includes(j.state) ? j : null; }, 5000);
  };
  const junkStatus = await statusOf({ path: junk, previous: null });
  const DAMAGED = "it's empty or damaged, so there's no video to play. Render or export it again.";
  check("A file with no video in it is said to be empty or damaged, to Claude and to you, not to need ffmpeg",
    junkStatus?.message === DAMAGED && await until(async () => (await text(page, "#bannerText")) === "Couldn't open junk.mp4: " + DAMAGED, 2000), JSON.stringify(junkStatus) + " / " + await text(page, "#bannerText"));
  const empty = path.join(s.home, "empty.mp4");
  fs.writeFileSync(empty, "");
  const emptyStatus = await statusOf({ path: empty, previous: null });
  check("An empty file is said to be empty or damaged", emptyStatus?.state === "error" && emptyStatus.message === DAMAGED, JSON.stringify(emptyStatus));
  check("A file that fails to open leaves the video on screen as it was",
    junkStatus?.state === "error" && (await text(page, "#fileLabel")).includes("clip") && !(await page.evaluate(() => document.getElementById("frame").hidden)),
    JSON.stringify(junkStatus) + " / " + await text(page, "#fileLabel"));
  const clipV2 = path.join(s.home, "v2", "clip.mp4");
  fs.mkdirSync(path.dirname(clipV2), { recursive: true }); fs.copyFileSync(CLIP, clipV2); fs.appendFileSync(clipV2, Buffer.alloc(16));
  const replyStatus = await statusOf({ path: clipV2, previous: reviewIdFor(CLIP) });
  check("After a failed open, Claude's new version of the video on screen opens as its reply, not queued as another video",
    replyStatus?.state === "loaded" && (await page.evaluate(() => document.getElementById("fileLabel").title)) === clipV2, JSON.stringify(replyStatus));
  // Requests Claude could get wrong: a folder, and a request with no path. Both get a plain answer at once.
  const folderStatus = await statusOf({ path: path.join(s.home, "v2"), previous: null });
  check("A folder instead of a video gets a plain answer, and the app says Claude asked for it",
    folderStatus?.state === "error" && folderStatus.message === "it's a folder, not a video file." && await until(async () => (await text(page, "#bannerText")) === "Claude tried to open the folder v2, not a video. Ask Claude for the video file.", 2000),
    JSON.stringify(folderStatus) + " / " + await text(page, "#bannerText"));
  const noPath = await statusOf({ previous: null });
  check("A request with no video path is answered, so Claude isn't left waiting", noPath?.state === "error" && /needs "path"/.test(noPath.message || ""), JSON.stringify(noPath));
  // Names in other scripts: each video still gets its own review folder, with an id the helper accepts.
  const cjk1 = path.join(s.home, "視頻.mp4"), cjk2 = path.join(s.home, "影片.mp4");
  fs.copyFileSync(CLIP, cjk1); fs.copyFileSync(CLIP, cjk2);
  const idA = (await statusOf({ path: cjk1, previous: null }))?.review, idB = (await statusOf({ path: cjk2, previous: null }))?.review;
  check("Two videos of the same size named in non-Latin letters get different review ids, in plain characters",
    !!idA && !!idB && idA !== idB && /^[A-Za-z0-9._-]+$/.test(idA) && /^[A-Za-z0-9._-]+$/.test(idB), `${idA} / ${idB}`);
  // The same name can arrive with its accents stored as one character or as letter + accent: it is still one video.
  const nfc = path.join(s.home, "one", "café".normalize("NFC") + ".mp4"), nfd = path.join(s.home, "two", "café".normalize("NFD") + ".mp4");
  for (const f of [nfc, nfd]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.copyFileSync(CLIP, f); }
  const idC = (await statusOf({ path: nfc, previous: null }))?.review, idD = (await statusOf({ path: nfd, previous: null }))?.review;
  check("A name with an accent gets the same review id however the accent is stored", !!idC && idC === idD, `${idC} / ${idD}`);
  // The review id Spotframe gives Claude for a video nobody wrote notes on is one it knows the next time.
  const plain1 = path.join(s.home, "plain-v1.mp4"), plain2 = path.join(s.home, "plain-v2.mp4");
  fs.copyFileSync(CLIP, plain1); fs.appendFileSync(plain1, Buffer.alloc(96)); fs.copyFileSync(CLIP, plain2); fs.appendFileSync(plain2, Buffer.alloc(104));
  const given = (await statusOf({ path: plain1, previous: null }))?.review;
  const givenNext = await statusOf({ path: plain2, previous: given });
  check("A review id Spotframe gave Claude for a video with no notes is known: the next version opens as v2 with an empty Last render, and nothing says it wasn't found",
    !!given && givenNext?.state === "loaded" && !givenNext.message && await until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === plain2 && (await text(page, "#roundChip")) === "v2", 3000)
      && !(await visible(page, "#banner")) && (await page.locator("#prevList > li").count()) === 0,
    `${given} / ${JSON.stringify(givenNext)} / ${await text(page, "#roundChip")} / ${await text(page, "#bannerText")}`);
  check("No script errors in the no-ffmpeg session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13c. Frame rate ================= */
  section = "Frame rate";
  s = await session("fps", { access: "granted" });
  page = s.page;
  // Written by a muxer that puts the header (moov) after the video data, as some do without faststart.
  await openVideo(page, path.join(ROOT, "tests/fixtures/clip-2997fps-moov-last.mp4"));
  check("A 29.97 fps video reads its frame rate, even with the header at the end of the file", await until(async () => (await text(page, "#hintMeta")).endsWith("29.97 fps"), 3000), await text(page, "#hintMeta"));
  // The speed you chose stays when another video opens, and the button keeps saying what it plays at.
  await page.click("#rateBtn");
  const clip24 = path.join(ROOT, "tests/fixtures/clip-24fps.mp4");
  await openVideo(page, clip24);
  check("A 24 fps video reads as 24 fps", await until(async () => (await text(page, "#hintMeta")).endsWith("24 fps"), 3000), await text(page, "#hintMeta"));
  const speed = () => page.evaluate(() => `${document.getElementById("rateBtn").textContent} / plays at ${document.getElementById("v").playbackRate}`);
  check("The playback speed you chose carries over to the next video you open", (await speed()) === "0.5× / plays at 0.5", await speed());
  await focusStage(page);
  for (let i = 0; i < 24; i++) await page.keyboard.press(".");
  check("Twenty-four presses of . step one second of a 24 fps video", await until(async () => (await text(page, "#tcNow")) === "00:00:01:00", 3000), await text(page, "#tcNow"));
  await typedNote(page, "at one second");
  const r24 = await until(() => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(clip24), "review.json")), 3000);
  check("Claude gets the real frame rate and a timecode in it", r24?.video?.fps === 24 && r24?.notes?.[0]?.tc === "00:00:01:00", JSON.stringify({ fps: r24?.video?.fps, tc: r24?.notes?.[0]?.tc }));
  // The app quits (here: reloads) with that video on screen: it comes back where it was left.
  await page.reload();
  await openVideo(page, clip24);
  check("The place in the video on screen is remembered across a quit", await until(async () => (await text(page, "#tcNow")) === "00:00:01:00", 3000), await text(page, "#tcNow"));
  // What is being written survives a quit as the message does: the note being written (text, frame and box), and an open edit.
  {
    const fb = await frameBox(page);
    await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.type("half written");
    const saved = page.locator("#noteList > li").first();
    await saved.hover();
    await saved.locator('button[aria-label="Edit note"]').click();
    await saved.locator("textarea").fill("edited, not saved");
    const writingNow = () => page.evaluate(() => ({ field: document.getElementById("cText").value, target: document.getElementById("cTarget").textContent,
      box: document.querySelectorAll("#ov .box:not(.whole)").length, edit: (document.querySelector("#noteList textarea") || {}).value || null, send: document.getElementById("sendBtn").textContent }));
    const before = await writingNow();
    await page.reload();
    await openVideo(page, clip24);
    const want = JSON.stringify({ field: "half written", target: "box · 00:00:01:00", edit: "edited, not saved" });
    const restored = await until(async () => { const w = await writingNow(); return JSON.stringify({ ...w, box: undefined, send: undefined }) === want ? w : null; }, 3000);
    check("After a quit, the note being written comes back with its frame and box, and the open edit with its text",
      !!restored && restored.send === before.send, `before ${JSON.stringify(before)}, after ${JSON.stringify(await writingNow())}`);
    if (await page.locator("#noteList textarea").count()) await page.locator("#noteList textarea").press("Escape");
    await page.click("#cText");
    await page.keyboard.press("Escape");
    await page.reload();
    await openVideo(page, clip24);
    await sleep(500);
    const gone = await writingNow();
    check("A note cancelled and an edit closed before a quit don't come back", gone.field === "" && gone.edit === null && gone.box === 0, JSON.stringify(gone));
  }
  // A video whose saved notes are damaged: they aren't written over by the next save, and the app says so.
  const damaged = path.join(s.home, "damaged.mp4");
  fs.copyFileSync(CLIP, damaged); fs.appendFileSync(damaged, Buffer.alloc(8));
  const damagedDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(damaged));
  fs.mkdirSync(damagedDir, { recursive: true });
  fs.writeFileSync(path.join(damagedDir, "review.json"), '{"notes": [{"id": "n1", "text": "lost?"');
  await openVideo(page, damaged);
  await until(async () => (await text(page, "#fileLabel")).includes("damaged"), 3000);
  check("A video whose saved notes can't be read says so", await until(async () => (await visible(page, "#banner")) && (await text(page, "#bannerText")) === "This video's saved notes couldn't be read. They're kept in its review folder, and new notes start a new list.", 3000),
    await text(page, "#bannerText"));
  await typedNote(page, "after the damage");
  const asides = () => fs.readdirSync(damagedDir).filter((f) => /^review-unreadable-.*\.json$/.test(f));
  check("The next save keeps the notes that couldn't be read, beside the new ones",
    await until(() => readJSON(path.join(damagedDir, "review.json"))?.notes?.[0]?.text === "after the damage" && asides().length === 1 && fs.readFileSync(path.join(damagedDir, asides()[0]), "utf8").includes('"lost?"'), 3000),
    `${fs.readFileSync(path.join(damagedDir, "review.json"), "utf8").slice(0, 80)} / ${JSON.stringify(asides())}`);
  // A new version whose earlier review can't be read: its own record of the notes it carries isn't emptied.
  const [older, newer] = ["older.mp4", "newer.mp4"].map((n, i) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(20 + i)); return f; });
  const olderDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(older)), newerDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(newer));
  fs.mkdirSync(olderDir, { recursive: true }); fs.mkdirSync(newerDir, { recursive: true });
  fs.writeFileSync(path.join(olderDir, "review.json"), "{ damaged");
  const carriedNote = { id: "nold", t: 1, tc: "00:00:01:00", rect: null, text: "carried along", frame: "frames/nold.jpg", from: "earliest-1" };
  fs.writeFileSync(path.join(newerDir, "review.json"), JSON.stringify({ version: 3, notes: [], previous: { review: reviewIdFor(older), checks: {} }, carried: [carriedNote], changedAt: 0, sentAt: 0, lastSent: null }));
  await openVideo(page, newer);
  await until(async () => (await text(page, "#fileLabel")).includes("newer"), 3000);
  await typedNote(page, "a note on the new version");
  check("When the earlier review can't be read, saving keeps the notes the new version carries",
    await until(() => readJSON(path.join(newerDir, "review.json"))?.notes?.length === 1, 3000) && JSON.stringify(readJSON(path.join(newerDir, "review.json"))?.carried?.map((n) => n.text)) === JSON.stringify(["carried along"]),
    JSON.stringify(readJSON(path.join(newerDir, "review.json"))?.carried));
  check("When the earlier review can't be read, the version keeps its number: the chip says v3, and saving keeps version 3",
    (await text(page, "#roundChip")) === "v3" && readJSON(path.join(newerDir, "review.json"))?.version === 3, `${await text(page, "#roundChip")} / ${readJSON(path.join(newerDir, "review.json"))?.version}`);
  // A version reopened after its earlier review is gone (Clear Old Reviews, say): missing, not unreadable, and nothing to retry.
  const orphaned = path.join(s.home, "orphaned.mp4");
  fs.copyFileSync(CLIP, orphaned); fs.appendFileSync(orphaned, Buffer.alloc(23));
  const orphanedDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(orphaned));
  fs.mkdirSync(orphanedDir, { recursive: true });
  fs.writeFileSync(path.join(orphanedDir, "review.json"), JSON.stringify({ version: 3, notes: [], previous: { review: "cleared-long-ago", checks: {} }, carried: [carriedNote], sentAt: 0, lastSent: null }));
  await openVideo(page, orphaned);
  await until(async () => (await text(page, "#fileLabel")).includes("orphaned"), 3000);
  check("Reopening a version whose earlier review is gone says it couldn't be found, not that it couldn't be read, and keeps the version's number",
    await until(async () => (await text(page, "#bannerText")) === "The notes from the version before this one couldn't be found, so there's nothing to check here. New notes work as usual.", 3000)
      && (await text(page, "#roundChip")) === "v3", `${await text(page, "#bannerText")} / ${await text(page, "#roundChip")}`);
  // A review.json that reads as JSON but has the wrong shape (edited by hand, say) is treated as one that can't be read:
  // the video opens, the bar says so, the file is kept aside, and a new note can be sent.
  const badNote = { id: "n1", t: 1, tc: "00:00:01:00", rect: null, frame: "frames/n1.jpg" };
  const shapes = [["no-text", { notes: [badNote] }], ["text-number", { notes: [{ ...badNote, text: 42 }] }], ["notes-object", { notes: { a: 1 } }], ["lastsent-junk", { notes: [], lastSent: { notes: "x" } }]];
  for (const [i, [name, bad]] of shapes.entries()) {
    const f = path.join(s.home, `shape-${name}.mp4`);
    fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(40 + i));
    const dir = path.join(s.home, ".spotframe/reviews", reviewIdFor(f));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "review.json"), JSON.stringify({ version: 1, video: null, skill: null, message: null, previous: null, carried: [], sentAt: 0, lastSent: null, ...bad }));
    const sentBefore = (await comments(page)).length;
    await openVideo(page, f);
    const opened = await until(async () => (await text(page, "#fileLabel")) === `shape-${name}.mp4`, 3000);
    const said = await until(async () => (await text(page, "#bannerText")) === "This video's saved notes couldn't be read. They're kept in its review folder, and new notes start a new list.", 2000);
    if (opened) await typedNote(page, "fresh note");
    await until(async () => (await noteCount(page)) === 1, 2000);
    await page.click("#sendBtn", { timeout: 2000 }).catch(() => {});
    const went = await until(async () => (await comments(page)).length === sentBefore + 1 && (await text(page, "#sendBtn")) !== "Sending…", 3000);
    check(`A review.json with ${name.replace("-", " ")} opens as unreadable, is kept aside, and a new note sends`,
      opened && said && went && fs.readdirSync(dir).some((x) => /^review-unreadable-/.test(x)),
      `opened ${opened}, bar "${await text(page, "#bannerText")}", button "${await text(page, "#sendBtn")}", files ${fs.readdirSync(dir).join(",")}`);
  }
  // Saved lists and maps of the wrong shape read as empty: the app starts, opens a video, saves and sends.
  const junkVideo = path.join(s.home, "junk-ls.mp4");
  fs.copyFileSync(CLIP, junkVideo); fs.appendFileSync(junkVideo, Buffer.alloc(60));
  await s.context.addInitScript(([id]) => {
    localStorage.setItem("fn:rounds", '{"a":1}'); localStorage.setItem("fn:pending", "null");
    localStorage.setItem("fn:place", JSON.stringify({ [id]: { t: "abc", sel: 5 } })); localStorage.setItem("fn:recent", '"junk"');
  }, [reviewIdFor(junkVideo)]);
  await page.reload();
  const sentJunk = (await comments(page)).length;
  const junkOpened = await openVideo(page, junkVideo);
  if (junkOpened) { await typedNote(page, "after junk"); await page.click("#sendBtn", { timeout: 2000 }).catch(() => {}); }
  check("Saved rounds, videos, places and recents of the wrong shape read as empty: a video opens, a note saves and sends",
    junkOpened && await until(async () => (await comments(page)).length === sentJunk + 1, 3000), `opened ${junkOpened}, ${(await comments(page)).length - sentJunk} sent, errors ${s.errors.join(" | ")}`);
  check("No script errors in the frame-rate session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13c2. The window: a long file name, a long note, the last frame, drops ================= */
  section = "Window";
  s = await session("window", { access: "granted" });
  page = s.page;
  {
    // The end of a long name is what tells versions apart: at 960 wide its start shortens and its end shows.
    const LONG = path.join(s.home, "Quarterly-launch-film_FINAL_final_v7_colour-graded_for-the-keynote-stage-export-v2.mp4");
    fs.copyFileSync(CLIP, LONG);
    await page.setViewportSize({ width: 960, height: 600 });
    await openVideo(page, LONG);
    const title = () => page.evaluate(() => {
      const l = document.getElementById("fileLabel"), b = l.querySelector("b"), sp = l.querySelector("span"), lr = l.getBoundingClientRect(), br = b.getBoundingClientRect();
      return { end: b.textContent, shown: br.left >= lr.left - 0.5 && br.right <= lr.right + 0.5, cut: sp.scrollWidth > sp.clientWidth + 1 };
    });
    check("At 960 wide a long file name keeps its end in sight and shortens its start", await until(async () => { const t = await title(); return t.shown && t.cut && t.end === "-export-v2.mp4"; }, 2000), JSON.stringify(await title()));
    // The note field's hint belongs to the note's state, in a short form when the field is narrow, whenever the window changes.
    const hint = () => page.getAttribute("#cText", "placeholder");
    await page.setViewportSize({ width: 1360, height: 860 });
    await focusStage(page);
    await page.keyboard.press("n");
    await page.setViewportSize({ width: 960, height: 600 });
    check("After N, the narrow note field still says how to aim, in its short form", await until(async () => (await hint()) === "Drag a box or click a spot", 2000), await hint());
    await page.keyboard.press("Escape");
    check("Back at rest, the narrow note field says what it's for in its short form", await until(async () => (await hint()) === "Write a note, or drag to box an area", 2000), await hint());
    await page.setViewportSize({ width: 1360, height: 860 });
    // A note written at the end of the video is on the last frame, as the transport and the note field say.
    await focusStage(page);
    await page.keyboard.press("Shift+ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");
    await typedNote(page, "last frame note");
    const endNote = await until(() => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(LONG), "review.json"))?.notes?.[0], 3000);
    check("A note written at the end is saved on the last frame, and listed there", endNote?.tc === "00:00:03:29" && (await text(page, "#noteList > li:first-child .meta > span:nth-child(2)")) === "00:00:03:29" && (await text(page, "#tcNow")) === "00:00:03:29",
      `${endNote?.tc}, listed ${await text(page, "#noteList > li:first-child .meta > span:nth-child(2)")}, transport ${await text(page, "#tcNow")}`);
    // A very long note doesn't take over the notes column: a few lines in the list, and when selected a box that scrolls.
    await page.evaluate(() => { document.getElementById("v").currentTime = 1; });
    await sleep(200);
    await page.click("#cText");
    await page.keyboard.insertText("L".repeat(3000));
    await page.keyboard.press("Enter");
    await until(async () => (await noteCount(page)) === 2, 3000);
    const longNote = () => page.evaluate(() => {
      const li = [...document.querySelectorAll("#noteList > li")].find((x) => x.textContent.includes("LLLL")), p = li.querySelector("p");
      return { sel: li.classList.contains("sel"), li: Math.round(li.getBoundingClientRect().height), lines: Math.round(p.clientHeight / parseFloat(getComputedStyle(p).lineHeight)), scrolls: p.scrollHeight > p.clientHeight + 1, column: document.getElementById("scroll").clientHeight };
    });
    const selLong = await longNote();
    check("A very long note, selected, shows in a box that scrolls and takes at most half the notes column", selLong.sel && selLong.scrolls && selLong.li <= selLong.column / 2, JSON.stringify(selLong));
    await focusStage(page);
    await page.keyboard.press("Escape");
    const restLong = await until(async () => { const l = await longNote(); return !l.sel ? l : null; }, 2000);
    check("Not selected, it shows at most six lines", !!restLong && restLong.lines <= 6, JSON.stringify(restLong));
    // A video dropped anywhere on the window opens; one dropped on a sheet does nothing, and no drop leaves the page.
    const b64 = fs.readFileSync(CLIP).toString("base64");
    const drop = (sel, name) => page.evaluate(([sel, name, b64]) => {
      const t = document.querySelector(sel), r = t.getBoundingClientRect(), dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: "video/mp4" }));
      const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
      const over = new DragEvent("dragover", opts), d = new DragEvent("drop", opts);
      t.dispatchEvent(over); t.dispatchEvent(d);
      return over.defaultPrevented && d.defaultPrevented;
    }, [sel, name, b64]);
    const onScreen = () => page.evaluate(() => document.getElementById("fileLabel").title);
    const sidePrevented = await drop("#side", "dropped-side.mp4");
    check("A video dropped on the notes panel opens", sidePrevented && await until(async () => (await onScreen()) === "dropped-side.mp4", 5000), `${sidePrevented} ${await onScreen()}`);
    await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
    await until(() => visible(page, "#keys"), 2000);
    const sheetPrevented = await drop("#keys .sheet", "dropped-sheet.mp4");
    await sleep(1000);
    check("A video dropped on a sheet does nothing, and doesn't leave the page", sheetPrevented && (await onScreen()) === "dropped-side.mp4" && (await visible(page, "#keys")), `${sheetPrevented} ${await onScreen()}`);
    await page.keyboard.press("Escape");
    await page.click("#cText");
    await page.keyboard.type("half a note");
    const topPrevented = await drop(".top", "dropped-top.mp4");
    const asked = await confirmDialog(page);
    check("A video dropped on the title bar with a note half written asks first, as a drop on the picture does",
      topPrevented && asked?.title === "Open dropped-top.mp4?" && asked?.buttons.includes("Add note first"), `${topPrevented} ${JSON.stringify(asked)}`);
    if (asked) await page.click("#cfCancel");
  }
  check("No script errors in the window session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d. Dictation ================= */
  section = "Dictation";
  s = await session("dictation", { access: "granted", dictation: true });
  page = s.page;
  await openVideo(page, CLIP);
  const say = (kind, t) => page.evaluate(([kind, t]) => window.__sf.dict[kind](t), [kind, t]);
  const field = () => page.inputValue("#cText");
  await page.click("#micBtn");
  check("The mic button starts dictating into a new note",
    await until(async () => (await sfState(page, "dict")).starts === 1 && await page.evaluate(() => document.getElementById("micBtn").classList.contains("on") && document.activeElement.id === "cText"), 2000));
  await say("partial", "make the");
  check("What you're saying shows in the note field as you say it", (await field()) === "make the", await field());
  check("A note being dictated counts in Send's label as a typed one does", await until(async () => (await text(page, "#sendBtn")) === "Send the note you're writing" && !(await page.isDisabled("#sendBtn")), 2000), await text(page, "#sendBtn"));
  await say("final", "make the logo bigger");
  check("A finished phrase stays in the note field", (await field()) === "make the logo bigger ", await field());
  await page.click("#micBtn");
  check("The mic button stops dictating", await until(async () => (await sfState(page, "dict")).stops === 1 && !(await page.evaluate(() => document.getElementById("micBtn").classList.contains("on"))), 2000));
  await page.focus("#cText");
  await page.keyboard.press("Enter");
  const dictRid = reviewIdFor(CLIP);
  check("A dictated note saves like a typed one",
    await until(() => readJSON(path.join(s.home, ".spotframe/reviews", dictRid, "review.json"))?.notes?.[0]?.text === "make the logo bigger", 3000),
    JSON.stringify(readJSON(path.join(s.home, ".spotframe/reviews", dictRid, "review.json"))?.notes));
  // The runtime can deliver the last phrase after it was told to stop: by then the note is saved or cancelled.
  const listening = (n) => until(async () => (await sfState(page, "dict")).starts === n && await page.evaluate(() => document.getElementById("micBtn").classList.contains("on")), 2000);
  await page.evaluate(() => { document.getElementById("v").currentTime = 2; });
  await sleep(200);
  await page.click("#micBtn");
  await listening(2);
  await say("partial", "too dark");
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 2, 3000);
  await say("final", "too dark here");
  const afterSave = await field();
  await page.click("#micBtn");
  await listening(3);
  await say("partial", "never mind");
  await page.keyboard.press("Escape");
  await say("final", "never mind that");
  await page.click("#cText");
  check("Dictated words that arrive after the note was saved or cancelled don't come back in the note field",
    afterSave === "" && (await field()) === "", `after Return "${afterSave}", after Esc "${await field()}"`);
  await page.click("#micBtn");
  await listening(4);
  await say("final", "the logo");
  await page.keyboard.type("big");
  await say("partial", "please");
  check("Words typed while dictating stay when the next phrase comes in", (await field()) === "the logo big please", await field());
  await page.keyboard.press("Escape");
  // Dictation writes new notes: while a saved note's edit box is open the mic is off, and its tooltip says why.
  const editFirst = page.locator("#noteList > li").first();
  await editFirst.hover();
  await editFirst.locator('button[aria-label="Edit note"]').click();
  const mic = () => page.evaluate(() => { const b = document.getElementById("micBtn"); return { disabled: b.disabled, title: b.title }; });
  await page.click("#micBtn", { force: true, timeout: 1000 }).catch(() => {});
  const micEditing = await mic();
  check("While a saved note is being edited, the mic is off and says why, and pressing it starts no second note",
    micEditing.disabled && /edit/i.test(micEditing.title) && (await sfState(page, "dict")).starts === 4 && (await field()) === "" && (await page.locator("#noteList textarea").count()) === 1,
    `${JSON.stringify(micEditing)}, ${(await sfState(page, "dict")).starts} starts, field "${await field()}"`);
  await page.locator("#noteList textarea").press("Escape");
  check("Once the edit box closes, the mic is back", await until(async () => { const m = await mic(); return !m.disabled && m.title === "Dictate"; }, 2000), JSON.stringify(await mic()));
  check("No script errors in the dictation session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13e. Rounds on other videos ================= */
  section = "Rounds";
  s = await session("rounds", { access: "granted" });
  page = s.page;
  const vA = path.join(s.home, "a.mp4"), vB = path.join(s.home, "b.mp4");
  fs.copyFileSync(CLIP, vA); fs.copyFileSync(CLIP, vB); fs.appendFileSync(vB, Buffer.alloc(8));
  await openVideo(page, vA);
  await typedNote(page, "tighten the intro");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 1, 3000);
  const ridA = reviewIdFor(vA);
  const progressA = (step, detail) => fs.writeFileSync(path.join(s.home, ".spotframe/reviews", ridA, "progress.json"), JSON.stringify({ step, detail, at: new Date().toISOString() }));
  // Away and back before Claude's first report: the round is still followed. A message typed after the Send stays unsent.
  await page.fill("#msgText", "and keep it short");
  const stepsNow = () => page.evaluate(() => { const p = document.getElementById("steps"); return p.hidden ? null : p.querySelector(".pname").textContent + " | " + p.querySelector(".pdetail").textContent; });
  const onScreen = (f) => until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === f, 4000);
  await openVideo(page, vB);
  await onScreen(vB);
  await sleep(1200);
  const swRows = () => page.$$eval("#swPop .vgroup, #swPop .vrow", (els) => els.map((e) => (e.classList.contains("vgroup") ? "# " + e.textContent.trim() : e.querySelector(".vname").textContent + " | " + e.querySelector(".vsub").textContent)));
  await page.click("#swBtn");
  check("A review sent but not picked up yet is listed as that, not under Claude is working",
    await until(async () => { const r = await swRows(); return r.includes("# Sent") && r.some((x) => x.startsWith("a.mp4 | Sent, not picked up yet")) && !r.includes("# Claude is working"); }, 2000), JSON.stringify(await swRows()));
  check("A video sent and left with a message unsent has one row, under Sent, its line joining both",
    JSON.stringify((await swRows()).filter((x) => x.startsWith("a.mp4 |"))) === JSON.stringify(["a.mp4 | Sent, not picked up yet · message not sent"]), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  await openVideo(page, vA);
  await onScreen(vA);
  await page.fill("#msgText", "");
  check("Coming back to a video you just sent, before Claude's first report, shows it as sent", await until(async () => (await stepsNow())?.startsWith("Sent | "), 2000), String(await stepsNow()));
  progressA("working", "Note 1 of 1");
  check("Claude's first report then shows", await until(async () => (await stepsNow()) === "Working on your notes | Note 1 of 1", 4000), String(await stepsNow()));
  await openVideo(page, vB);
  check("You can open another video while Claude works on the first", await until(async () => (await text(page, "#fileLabel")).includes("b.mp4"), 4000) && !(await visible(page, "#confirm")), await text(page, "#fileLabel"));
  await page.evaluate(() => { document.getElementById("v").currentTime = 2.5; });
  await sleep(300);
  await typedNote(page, "b note not sent yet");
  await until(async () => (await noteCount(page)) === 1, 3000);
  check("The menu bar item keeps following the first video's round", await until(async () => (await sfState(page, "tray"))?.title === "a.mp4 · Claude is working", 3000), JSON.stringify(await sfState(page, "tray")));
  fs.writeFileSync(path.join(s.home, ".spotframe/threads.json"), JSON.stringify({ [vA]: { name: "a.mp4 review", session: "local_test" } }));
  await page.click("#swBtn");
  check("A row Claude is working on says what Claude is doing, without the name of its session",
    await until(async () => { const r = await swRows(); return r.includes("# Claude is working") && r.includes("a.mp4 | Note 1 of 1"); }, 2000), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  await setFocus(page, false);
  progressA("error", "Which intro cut?");
  check("A round on another video still notifies when Claude needs you",
    await until(async () => (await sfState(page, "notifications")).includes("Claude needs you on a.mp4: Which intro cut?"), 3000), JSON.stringify(await sfState(page, "notifications")));
  check("The file name's badge counts the videos that need you", await until(async () => (await visible(page, "#needBadge")) && (await text(page, "#needBadge")) === "1", 3000), await text(page, "#needBadge"));
  check("With another video needing you, the shortcut bar offers Next that needs you", /Next that needs you/.test(await hintShown()), await hintShown());
  const badgeAt = () => page.evaluate(() => { const b = document.getElementById("needBadge"), n = document.getElementById("fileLabel").getBoundingClientRect(), c = document.querySelector("#swBtn svg").getBoundingClientRect(), r = b.getBoundingClientRect();
    return { onChevron: r.left >= c.left - 1 && r.left < c.right && r.right > n.right, tip: b.title }; });
  check("The badge sits on the switcher's chevron, not beside the name of the video on screen, and says what it counts",
    await until(async () => { const g = await badgeAt(); return g.onChevron && g.tip === "1 video needs you"; }, 2000), JSON.stringify(await badgeAt()));
  await page.click("#swBtn");
  check("The switcher lists the blocked video under Needs you, and the one on screen under Yours",
    await until(async () => JSON.stringify(await swRows()) === JSON.stringify(["# Needs you", "a.mp4 | Claude needs you: “Which intro cut?”", "# Yours", "b.mp4 | On screen · 1 note not sent"]), 2000), JSON.stringify(await swRows()));
  check("With a video needing you, the switcher's footer offers Next that needs you", (await page.$$eval("#swPop .vfoot button", (bs) => bs.map((b) => b.textContent))).includes("Next that needs you ⌘]"));
  check("Claude's question has an Answer on its row, as a new version has Open", (await text(page, '#swPop .vrow:has-text("a.mp4") .vend')) === "Answer", await text(page, '#swPop .vrow:has-text("a.mp4") .vend'));
  // From the keyboard: the list isn't rebuilt between updates, so focus stays where the arrow keys put it.
  await page.keyboard.press("ArrowDown");
  await page.evaluate(() => { document.activeElement.__kept = true; });
  await sleep(2300);
  check("The switcher keeps keyboard focus on the same row while it's open",
    await page.evaluate(() => document.activeElement.__kept === true && document.activeElement.textContent.startsWith("Open video…")), await page.evaluate(() => document.activeElement.tagName + " " + document.activeElement.textContent));
  const chose = await choosers();
  await page.keyboard.press("Space");
  check("Space presses the focused row, and doesn't play the video behind the switcher",
    await until(async () => (await choosers()) === chose + 1 && !(await visible(page, "#swPop")), 2000) && (await page.evaluate(() => document.getElementById("v").paused)),
    `${(await choosers()) - chose} file choosers, paused ${await page.evaluate(() => document.getElementById("v").paused)}`);
  await sleep(300);
  await page.keyboard.press("Meta+p");
  await until(() => visible(page, "#swPop"), 2000);
  await page.keyboard.press("Escape");
  check("Esc closes the switcher", await until(async () => !(await visible(page, "#swPop")), 1000));
  progressA("ready", "New version sent");
  const vA2 = path.join(s.home, "v2", "a.mp4");
  fs.mkdirSync(path.dirname(vA2)); fs.copyFileSync(CLIP, vA2); fs.appendFileSync(vA2, Buffer.alloc(16));
  // It arrives while a box is being dragged: the bar waits for the release, so the picture doesn't move under the box.
  await focusStage(page);
  await page.keyboard.press("n");
  const boxFrom = await frameBox(page);
  await page.mouse.move(boxFrom.x + boxFrom.width * 0.3, boxFrom.y + boxFrom.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(boxFrom.x + boxFrom.width * 0.5, boxFrom.y + boxFrom.height * 0.5, { steps: 4 });
  await claudeRequest(s.home, { path: vA2, previous: ridA });
  await until(() => { const j = readJSON(path.join(s.home, ".spotframe/status.json")); return j && j.path === vA2 && j.state === "queued"; }, 3000);
  await sleep(400);
  check("A new version arriving while a box is dragged waits to show its bar, so the picture stays put under the box",
    !(await visible(page, "#readyBar")) && Math.abs((await frameBox(page)).y - boxFrom.y) < 1, `bar ${await visible(page, "#readyBar")}, frame moved ${(await frameBox(page)).y - boxFrom.y}`);
  await page.mouse.up();
  check("The bar shows once the box is let go", await until(() => visible(page, "#readyBar"), 2000));
  await page.keyboard.press("Escape");
  check("Its new version doesn't replace the video on screen; a bar offers to open it",
    await until(async () => (await text(page, "#readyText")) === "New version of a.mp4 is ready (v2)" && (await visible(page, "#readyBar")), 3000)
      && !(await visible(page, "#confirm")) && (await text(page, "#fileLabel")).includes("b.mp4"), await text(page, "#readyBar"));
  check("The bar sits above the video and pushes it down rather than covering it",
    await page.evaluate(() => { const bar = document.getElementById("readyBar").getBoundingClientRect(), f = document.getElementById("frame").getBoundingClientRect(); return bar.bottom <= f.top && f.top - bar.bottom <= 16; }),
    await page.evaluate(() => JSON.stringify([document.getElementById("readyBar").getBoundingClientRect(), document.getElementById("frame").getBoundingClientRect()])));
  check("Claude is told the new version is waiting for you", await until(() => readJSON(path.join(s.home, ".spotframe/status.json"))?.state === "queued", 2000), JSON.stringify(readJSON(path.join(s.home, ".spotframe/status.json"))));
  check("The Dock badge counts the earlier note waiting on that new version, though another video is on screen",
    await until(async () => (await sfState(page, "badge")) === "1", 3000), await sfState(page, "badge"));
  check("A notification says it's ready", (await sfState(page, "notifications")).includes("New version of a.mp4 is ready (v2)."), JSON.stringify(await sfState(page, "notifications")));
  await setFocus(page, true);
  // Going back to the old version first doesn't lose the new one waiting in the bar, and doesn't show that round as still going.
  progressA("working", "A late report");
  await openVideo(page, vA);
  await onScreen(vA);
  await sleep(1200);
  check("Opening the old version keeps its new version waiting in the bar",
    (await visible(page, "#readyBar")) && (await text(page, "#readyText")) === "New version of a.mp4 is ready (v2)" && (await text(page, "#needBadge")) === "1" && (await stepsNow()) === null,
    `bar: ${await text(page, "#readyBar")} / badge: ${await text(page, "#needBadge")} / progress: ${await stepsNow()}`);
  await openVideo(page, vB);
  await onScreen(vB);
  fs.writeFileSync(path.join(s.home, ".spotframe/threads.json"), JSON.stringify({ [vA]: { name: "a.mp4 review", session: "local_test" } }));
  await page.keyboard.press("Meta+BracketRight");
  check("⌘] opens the video that needs you: its new version, with the earlier round's note to check, without asking about b's unsent note",
    await until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === vA2 && (await page.locator("#prevList > li").count()) === 1, 4000), await page.evaluate(() => document.getElementById("fileLabel").title));
  check("The bar goes once it's open", !(await visible(page, "#readyBar")));
  await page.click("#routeBtn");
  check("Where Send goes names the video's own Claude session, in plain words", await until(async () => (await text(page, "#routeText")).startsWith("Your notes go to “a.mp4 review”, this video's own Claude Code session, by way of the session Spotframe is attached to.") && !JARGON.test(await text(page, "#routeText")), 2000), await text(page, "#routeText"));
  check("Send's destination names that session", (await text(page, "#routeLabel")) === "Sends to a.mp4 review", await text(page, "#routeLabel"));
  await page.keyboard.press("Escape");
  await page.click("#swBtn");
  check("The video left with unsent notes waits under Yours",
    await until(async () => JSON.stringify(await swRows()) === JSON.stringify(["# Yours", "a.mp4 | On screen · 1 note to check", "b.mp4 | 1 note not sent"]), 2000), JSON.stringify(await swRows()));
  await page.click('#swPop .vrow:has-text("b.mp4")');
  check("Picking it brings it back where you left it: same frame, its note, no dialog",
    await until(async () => (await text(page, "#fileLabel")).includes("b.mp4") && (await text(page, "#tcNow")) === "00:00:02:15" && (await noteCount(page)) === 1, 4000) && !(await visible(page, "#confirm")),
    `${await text(page, "#fileLabel")} ${await text(page, "#tcNow")} ${await noteCount(page)} notes`);
  check("Send's destination follows the video on screen at once: b.mp4 has no session of its own",
    await until(async () => (await text(page, "#routeLabel")) === "Sends to Claude Code", 2000), await text(page, "#routeLabel"));
  // a.mp4's new version was left before its earlier note was checked, so it still waits on you.
  await page.click("#swBtn");
  check("A new version left before its earlier notes were checked stays in the switcher, with how many are left",
    await until(async () => JSON.stringify(await swRows()) === JSON.stringify(["# Yours", "b.mp4 | On screen · 1 note not sent", "a.mp4 | 1 note to check"]), 2000), JSON.stringify(await swRows()));
  check("Switching away from a version with a note still to check keeps it on the Dock badge", (await sfState(page, "badge")) === "1", await sfState(page, "badge"));
  const swFoot = () => page.$$eval("#swPop .vfoot button", (bs) => bs.map((b) => b.textContent));
  check("With nothing needing you, the switcher offers Open video… (as in the toolbar) and not Next that needs you", JSON.stringify(await swFoot()) === JSON.stringify(["Open video… ⌘O"]), JSON.stringify(await swFoot()));
  await page.click('#swPop .vrow:has-text("a.mp4")');
  check("Picking it reopens that version with the note to check",
    await until(async () => (await page.evaluate(() => document.getElementById("fileLabel").title)) === vA2 && (await page.locator("#prevList > li").count()) === 1, 4000), await page.evaluate(() => document.getElementById("fileLabel").title));
  // A second render of the same round (Claude got a late note after opening its new version): it answers the same
  // review as the version on screen, so it replaces that version instead of waiting in the bar as "another video".
  const vA3 = path.join(s.home, "v3", "a.mp4");
  fs.mkdirSync(path.dirname(vA3)); fs.copyFileSync(CLIP, vA3); fs.appendFileSync(vA3, Buffer.alloc(32));
  fs.rmSync(path.join(s.home, ".spotframe/status.json"), { force: true });
  await claudeRequest(s.home, { path: vA3, previous: ridA });
  check("A newer answer to the same review opens in place of the version on screen, with the same notes to check",
    await until(async () => readJSON(path.join(s.home, ".spotframe/status.json"))?.state === "loaded" && (await page.evaluate(() => document.getElementById("fileLabel").title)) === vA3 && (await page.locator("#prevList > li").count()) === 1, 4000)
      && !(await visible(page, "#readyBar")), JSON.stringify(readJSON(path.join(s.home, ".spotframe/status.json"))));
  await page.click("#swBtn");
  check("The version it replaced doesn't linger in the switcher",
    await until(async () => JSON.stringify(await swRows()) === JSON.stringify(["# Yours", "a.mp4 | On screen · 1 note to check", "b.mp4 | 1 note not sent"]), 2000), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  // Many videos in play, in a small window: the switcher scrolls inside the window instead of running off it.
  await page.evaluate(() => {
    const map = JSON.parse(localStorage.getItem("fn:pending") || "{}");
    for (let i = 0; i < 14; i++) map["extra-" + i] = { name: `extra-video-${i}.mp4`, path: `/nowhere/extra-video-${i}.mp4`, unsent: "1 note not sent", check: 0, answers: null, at: Date.now() - i * 1000 };
    localStorage.setItem("fn:pending", JSON.stringify(map));
  });
  await page.setViewportSize({ width: 960, height: 600 });
  await page.click("#swBtn");
  const popFit = await until(async () => { const g = await page.evaluate(() => { const p = document.getElementById("swPop").getBoundingClientRect(), f = document.querySelector("#swPop .vfoot").getBoundingClientRect(); return { rows: document.querySelectorAll("#swPop .vrow").length, bottom: Math.round(p.bottom), foot: Math.round(f.bottom), win: innerHeight }; }); return g.rows >= 15 ? g : null; }, 3000);
  check("With many videos, the switcher stays inside the window, with its Open Video… row always in reach", !!popFit && popFit.bottom <= popFit.win - 8 && popFit.foot <= popFit.win - 8, JSON.stringify(popFit));
  await page.locator("#swPop .vrow").last().scrollIntoViewIfNeeded();
  check("Its last row can be scrolled into view", await page.evaluate(() => { const r = [...document.querySelectorAll("#swPop .vrow")].at(-1).getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; }));
  // A row changes while you're at the bottom of the list: it stays scrolled there, with focus on the same row.
  await page.locator("#swPop .vrow").last().focus();
  await page.evaluate(() => { const map = JSON.parse(localStorage.getItem("fn:pending")); map["extra-3"].unsent = "2 notes not sent"; localStorage.setItem("fn:pending", JSON.stringify(map)); });
  check("When a row changes, the switcher stays scrolled where it was, with focus on the same row",
    await until(async () => (await text(page, "#swPop")).includes("2 notes not sent"), 3000) && await page.evaluate(() => {
      const last = [...document.querySelectorAll("#swPop .vrow")].at(-1), r = last.getBoundingClientRect();
      return document.activeElement === last && r.top >= 0 && r.bottom <= innerHeight && document.querySelector("#swPop .vlist").scrollTop > 0;
    }), await page.evaluate(() => `scrolled ${document.querySelector("#swPop .vlist").scrollTop}, focus on ${document.activeElement.tagName} ${document.activeElement.textContent}`));
  await page.keyboard.press("Escape");
  // The smallest window can't fit every shortcut in the hint bar: one that doesn't fit is left out whole, the frame size stays.
  const hintBar = () => page.evaluate(() => {
    const bar = document.querySelector(".hint").getBoundingClientRect();
    const seen = (e) => { const r = e.getBoundingClientRect(); return !r.width || r.left >= bar.right || r.top >= bar.bottom - 1 ? "out" : r.right <= bar.right + 0.5 && r.bottom <= bar.bottom + 0.5 ? "in" : "cut"; };
    return { keys: [...document.querySelectorAll(".hint .hkeys > span:not([hidden])")].map(seen), size: seen(document.getElementById("hintMeta")) + " " + document.getElementById("hintMeta").textContent };
  });
  const small = await hintBar();
  // The smallest window: the duration keeps clear of the speed control, and the note field's hint is never cut mid-word.
  const tight = await page.evaluate(() => {
    const ta = document.getElementById("cText"), cs = getComputedStyle(ta), g = document.createElement("canvas").getContext("2d");
    g.font = `${cs.fontSize} ${cs.fontFamily}`;
    return { gap: Math.round(document.getElementById("rateBtn").getBoundingClientRect().left - document.getElementById("tcDur").getBoundingClientRect().right), hint: ta.placeholder, fits: g.measureText(ta.placeholder).width <= ta.clientWidth - 4 };
  });
  check("In a 960 px window the duration keeps a gap before the speed control, and the note field's hint fits whole", tight.gap >= 12 && tight.fits && tight.hint.length > 10, JSON.stringify(tight));
  check("In a 960 px wide window, the hint bar leaves out whole shortcuts that don't fit (the generic ones, last in the bar), and keeps the frame size",
    !small.keys.includes("cut") && small.keys.slice(0, 4).every((k) => k === "in") && small.keys.join().replace(/^(in,?)+/, "").split(",").every((k) => k === "out" || k === "") && /^in \d+×\d+ · /.test(small.size), JSON.stringify(small));
  await page.setViewportSize({ width: 1360, height: 860 });
  const wide = await until(async () => { const h = await hintBar(); return h.keys.length === 7 && h.keys.every((k) => k === "in") && h.size.startsWith("in ") ? h : null; }, 2000);
  check("At the usual width, every shortcut that applies shows (all but Compare, with no Last render here)", !!wide, JSON.stringify(await hintBar()));
  // A video dropped on the window has no path to open it again from: its row in the switcher says so and can't be picked.
  await page.evaluate(async (f) => {
    const r = await window.__fsBridge("readFile", f, null), dt = new DataTransfer();
    dt.items.add(new File([Uint8Array.from(atob(r.value), (c) => c.charCodeAt(0))], "dropped-clip.mp4", { type: "video/mp4" }));
    document.getElementById("stage").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, CLIP);
  await until(async () => (await text(page, "#fileLabel")).includes("dropped-clip"), 4000);
  await typedNote(page, "on the dropped one");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  const sentDrop = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length > sentDrop, 3000);
  await openVideo(page, vB);
  await onScreen(vB);
  await page.click("#swBtn");
  const dropRow = page.locator('#swPop .vrow:has-text("dropped-clip.mp4")');
  check("A video dropped on the window has no path to reopen: its row says to choose it with Open video…",
    await until(async () => (await dropRow.count()) === 1 && (await dropRow.locator(".vsub").textContent()) === "Choose it with Open video… to continue", 3000),
    (await dropRow.count()) ? await dropRow.locator(".vsub").textContent() : JSON.stringify(await swRows()));
  const choseDrop = await choosers();
  await dropRow.click({ timeout: 3000 }).catch(() => {});
  check("Picking that row opens the file chooser", await until(async () => (await choosers()) === choseDrop + 1, 2000), `${(await choosers()) - choseDrop} file choosers`);
  // A new version is named the same way everywhere: for the video you reviewed, with its new number.
  const wave = path.join(s.home, "wave.mp4"), wave2 = path.join(s.home, "wave-v2.mp4");
  fs.copyFileSync(CLIP, wave); fs.appendFileSync(wave, Buffer.alloc(40));
  fs.copyFileSync(CLIP, wave2); fs.appendFileSync(wave2, Buffer.alloc(48));
  await openVideo(page, wave);
  await onScreen(wave);
  await typedNote(page, "wave note");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  const sentWave = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length > sentWave, 3000);
  await openVideo(page, vB);
  await onScreen(vB);
  await claudeRequest(s.home, { path: wave2, previous: reviewIdFor(wave) });
  check("The ready bar names the video you reviewed and the new number", await until(async () => (await text(page, "#readyText")) === "New version of wave.mp4 is ready (v2)", 3000), await text(page, "#readyText"));
  await page.click("#swBtn");
  check("Its switcher row says the same: the video you reviewed, New version ready (v2)",
    await until(async () => (await swRows()).includes("wave.mp4 | New version ready (v2) · 1 note to check"), 3000), JSON.stringify(await swRows()));
  // The menu bar item counts the switcher's groups: a new version waiting needs you, and a Send not picked up isn't working.
  { const rows = await swRows(), groups = {}; let g = null;
    for (const r of rows) if (r.startsWith("# ")) g = r.slice(2); else groups[g] = (groups[g] || 0) + 1;
    const need = groups["Needs you"] || 0, work = groups["Claude is working"] || 0, sentN = groups["Sent"] || 0;
    const want = [need && `${need} need${need === 1 ? "s" : ""} you`, work && `${work} working`, sentN && `${sentN} sent`].filter(Boolean).join(" · ");
    check("The menu bar item's title counts what the switcher's groups show", await until(async () => (await sfState(page, "tray"))?.title === want, 3000), `${want} / ${(await sfState(page, "tray"))?.title} / ${JSON.stringify(rows)}`); }
  await page.keyboard.press("Escape");
  check("So does the menu bar item", await until(async () => ((await sfState(page, "tray"))?.menu || []).some((m) => m.label === "wave.mp4: new version ready (v2)"), 3000), JSON.stringify(await sfState(page, "tray")));
  check("No script errors in the rounds session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d5. A round followed away from its video and across reloads ================= */
  section = "Round kept";
  s = await session("kept", { access: "granted" });
  page = s.page;
  const kA = path.join(s.home, "ka.mp4"), kB = path.join(s.home, "kb.mp4");
  fs.copyFileSync(CLIP, kA); fs.copyFileSync(CLIP, kB); fs.appendFileSync(kB, Buffer.alloc(8));
  const ridK = reviewIdFor(kA);
  const reportK = (step, detail) => fs.writeFileSync(path.join(s.home, ".spotframe/reviews", ridK, "progress.json"), JSON.stringify({ step, detail }));
  await openVideo(page, kA);
  await typedNote(page, "kept note");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  reportK("rendering", "Rendering 0:04");
  await until(async () => (await stepsNow()) === "Rendering a new version | Rendering 0:04", 3000);
  await openVideo(page, kB);
  await onScreen(kB);
  reportK("error", "Which cut?");
  await until(async () => (await sfState(page, "tray"))?.title === "ka.mp4 · Claude needs you", 3000);
  await openVideo(page, kA);
  await onScreen(kA);
  check("Back on a video whose round got stuck while you were away, the red bar sits at the stage Claude had reached",
    await until(async () => { const g = await prog(); return g.state === "err" && JSON.stringify(g.bars) === JSON.stringify(["done", "done", "done", "err", ""]); }, 3000), JSON.stringify(await prog()));
  await openVideo(page, kB);
  await onScreen(kB);
  await setFocus(page, false);
  reportK("error", "Which logo?");
  await until(async () => (await sfState(page, "notifications")).includes("Claude needs you on ka.mp4: Which logo?"), 3000);
  // The app reloads (or quits and comes back) while you're in another app.
  await s.context.addInitScript(() => { document.hasFocus = () => false; });
  await page.reload();
  await until(async () => /Claude needs you/.test((await sfState(page, "tray"))?.title || ""), 4000);
  await sleep(1500);
  check("After a reload, Claude needing you on a video off screen isn't notified a second time",
    !(await sfState(page, "notifications")).some((n) => n.includes("Which logo?")), JSON.stringify(await sfState(page, "notifications")));
  // A round sent from the video on screen, then the app reloads before Claude's first report.
  const kC = path.join(s.home, "kc.mp4");
  fs.copyFileSync(CLIP, kC); fs.appendFileSync(kC, Buffer.alloc(16));
  const reportC = (step, detail) => fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(kC), "progress.json"), JSON.stringify({ step, detail }));
  const trayLines = async () => ((await sfState(page, "tray"))?.menu || []).map((i) => i.label).filter(Boolean);
  await openVideo(page, kC);
  await onScreen(kC);
  await typedNote(page, "survives a reload");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 1, 3000);
  await page.reload();
  check("After a reload, a round sent from the video that was on screen is still followed: the menu bar lists it",
    await until(async () => (await trayLines()).includes("kc.mp4: Waiting for Claude"), 4000), JSON.stringify(await trayLines()));
  check("With one round sent and one waiting on you, the menu bar item counts each as the switcher does, and the blocked one's row starts with Needs you",
    await until(async () => (await sfState(page, "tray"))?.title === "1 needs you · 1 sent" && (await trayLines()).includes("Needs you: ka.mp4 · Which logo?"), 4000),
    (await sfState(page, "tray"))?.title + " " + JSON.stringify(await trayLines()));
  await openVideo(page, kC);
  await onScreen(kC);
  check("Reopening that video shows its review as sent", await until(async () => (await stepsNow())?.startsWith("Sent | "), 3000), String(await stepsNow()));
  reportC("working", "Note 1 of 1");
  check("Claude's first report on it then shows", await until(async () => (await stepsNow()) === "Working on your notes | Note 1 of 1", 3000), String(await stepsNow()));
  // Claude skips its ready report: it says it's rendering, then opens its new version.
  reportC("rendering", "Rendering");
  await until(async () => (await stepsNow()) === "Rendering a new version | Rendering", 3000);
  const kC2 = path.join(s.home, "v2", "kc.mp4");
  fs.mkdirSync(path.dirname(kC2), { recursive: true }); fs.copyFileSync(CLIP, kC2); fs.appendFileSync(kC2, Buffer.alloc(24));
  await claudeRequest(s.home, { path: kC2, previous: reviewIdFor(kC) });
  await onScreen(kC2);
  await openVideo(page, kC);
  await onScreen(kC);
  await sleep(1200);
  check("Back on the old version after its new one opened, its round doesn't start again, though Claude never said ready", (await stepsNow()) === null, String(await stepsNow()));
  // A review sent three weeks ago that Claude never finished.
  const kD = path.join(s.home, "kd.mp4");
  fs.copyFileSync(CLIP, kD); fs.appendFileSync(kD, Buffer.alloc(40));
  const dirD = path.join(s.home, ".spotframe/reviews", reviewIdFor(kD)), weeksAgo = Date.now() - 21 * 864e5;
  fs.mkdirSync(dirD, { recursive: true });
  fs.writeFileSync(path.join(dirD, "review.json"), JSON.stringify({ version: 1, notes: [], sentAt: weeksAgo, lastSent: { notes: [], checks: {} } }));
  fs.writeFileSync(path.join(dirD, "progress.json"), JSON.stringify({ step: "working", detail: "Note 1 of 1" }));
  fs.utimesSync(path.join(dirD, "progress.json"), new Date(weeksAgo + 60000), new Date(weeksAgo + 60000));
  await openVideo(page, kD);
  await onScreen(kD);
  await sleep(1200);
  check("Opening a video whose review Claude left unfinished weeks ago doesn't start that round again", (await stepsNow()) === null, String(await stepsNow()));
  // Claude says its new version is ready, and you open another video before the file arrives: the round isn't over yet.
  await typedNote(page, "sent today");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  const sentBefore = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length > sentBefore, 3000);
  fs.writeFileSync(path.join(dirD, "progress.json"), JSON.stringify({ step: "ready", detail: "New version sent" }));
  check("When Claude says it's done but its new version hasn't opened, the last stage is still going and says it waits for that version, with no file path",
    await until(async () => { const g = await prog(); return g.name === "Claude says it's done" && g.detail === "Waiting for the new version to open." && JSON.stringify(g.bars) === JSON.stringify(["done", "done", "done", "done", "cur"]); }, 3000),
    JSON.stringify(await prog()));
  // A minute on with no new version, it says what to do.
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 61000; });
  const notHere = await until(async () => { const g = await prog(); return g.detail.includes("Still not here") ? g.detail : null; }, 3000);
  await page.evaluate(() => { Date.now = window.__realNow; });
  check("A minute after Claude says it's done with no new version, it says to ask Claude to open it",
    notHere === "Waiting for the new version to open. Still not here? Ask Claude to open it in Spotframe.", String(notHere));
  await openVideo(page, kB);
  await onScreen(kB);
  await page.click("#swBtn");
  check("A round Claude says is ready stays listed as with Claude until its new version arrives",
    await until(async () => (await swRows()).includes("kd.mp4 | New version sent"), 3000), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  // Its new version waits in the bar, and can't be opened here (it would need a review copy, and there's no ffmpeg).
  const kD2 = path.join(s.home, "v2", "kd.mp4");
  fs.writeFileSync(kD2, Buffer.alloc(5000, 7));
  await claudeRequest(s.home, { path: kD2, previous: reviewIdFor(kD) });
  await until(async () => (await text(page, "#readyText")) === "New version of kd.mp4 is ready (v2)", 3000);
  await page.click("#readyBtn");
  await until(async () => (await text(page, "#toast")).startsWith("Couldn't open kd.mp4"), 4000);
  await sleep(1200);
  check("An Open from the bar that fails keeps offering that new version in the bar",
    (await visible(page, "#readyBar")) && (await text(page, "#readyText")) === "New version of kd.mp4 is ready (v2)", `${await text(page, "#toast")} / bar: ${await visible(page, "#readyBar")}`);
  // The bar can be dismissed: the entry goes, the file stays.
  if (await visible(page, "#bannerBtn")) await page.click("#bannerBtn");
  const dismiss = page.locator('#readyBar button[aria-label="Dismiss"]');
  check("The ready bar has a Dismiss button", (await dismiss.count()) === 1 && (await dismiss.isVisible()), String(await dismiss.count()));
  await dismiss.click().catch(() => {});
  await page.click("#swBtn");
  check("Dismiss drops that waiting version from the bar and the switcher, and leaves its file alone",
    await until(async () => !(await visible(page, "#readyBar")) && !(await text(page, "#swPop")).includes("New version ready"), 2000) && fs.existsSync(kD2),
    `bar ${await visible(page, "#readyBar")} / ${await text(page, "#swPop")}`);
  await page.keyboard.press("Escape");
  // A version waiting in the bar whose file is gone by the time it's opened: it leaves the bar, and the error says what to do.
  const kDg = path.join(s.home, "v2g", "kd.mp4");
  fs.mkdirSync(path.dirname(kDg), { recursive: true }); fs.copyFileSync(CLIP, kDg); fs.appendFileSync(kDg, Buffer.alloc(88));
  await claudeRequest(s.home, { path: kDg, previous: reviewIdFor(kD) });
  await until(async () => (await visible(page, "#readyBar")) && (await text(page, "#readyText")) === "New version of kd.mp4 is ready (v2)", 3000);
  fs.rmSync(kDg);
  await page.click("#readyBtn");
  check("Open on a waiting version whose file is gone says to ask Claude to render it again, and the bar stops offering it",
    await until(async () => (await text(page, "#bannerText")) === "Couldn't open kd.mp4: it isn't where it was. It may have been moved or deleted. Ask Claude to render it again." && !(await visible(page, "#readyBar")), 4000),
    `${await text(page, "#bannerText")} / bar ${await visible(page, "#readyBar")}`);
  await page.click("#bannerBtn").catch(() => {});
  // Another session opens a first render, which answers no review, while a round you sent is on screen.
  await typedNote(page, "b goes too");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  const sentB = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length > sentB && (await stepsNow())?.startsWith("Sent | "), 3000);
  const kE = path.join(s.home, "ke.mp4");
  fs.copyFileSync(CLIP, kE); fs.appendFileSync(kE, Buffer.alloc(56));
  await claudeRequest(s.home, { path: kE, previous: null });
  await onScreen(kE);
  await sleep(1200);
  check("A first render Claude opens isn't labelled New version ready because a round was on screen before it", (await stepsNow()) === null, String(await stepsNow()));
  // Claude renders kd.mp4 again, playable this time, and it's opened from the bar with no round on screen.
  const kF = path.join(s.home, "kf.mp4");
  fs.copyFileSync(CLIP, kF); fs.appendFileSync(kF, Buffer.alloc(64));
  await openVideo(page, kF);
  await onScreen(kF);
  const kD3 = path.join(s.home, "v3", "kd.mp4");
  fs.mkdirSync(path.dirname(kD3), { recursive: true }); fs.copyFileSync(CLIP, kD3); fs.appendFileSync(kD3, Buffer.alloc(48));
  await claudeRequest(s.home, { path: kD3, previous: reviewIdFor(kD) });
  await until(() => { const st = readJSON(path.join(s.home, ".spotframe/status.json")); return st && st.state === "queued" && st.path === kD3; }, 3000);
  // Open is pressed again while that version is loading.
  await page.evaluate((f) => window.__sf.hold(f), kD3);
  await page.click("#readyBtn");
  await until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, kD3), 3000);
  await page.click("#readyBtn");
  await sleep(300);
  await page.evaluate((f) => window.__sf.release(f), kD3);
  await onScreen(kD3);
  await sleep(1200);
  check("Open on the bar, pressed again while its version loads, doesn't start a second open, and the bar goes once it's open",
    (await page.evaluate((f) => window.__sf.reads[f], kD3)) === 1 && !(await visible(page, "#readyBar")), `${await page.evaluate((f) => window.__sf.reads[f], kD3)} reads, bar ${await visible(page, "#readyBar")}`);
  const barStatus = readJSON(path.join(s.home, ".spotframe/status.json"));
  check("An Open from the bar tells Claude nothing: Claude's last answer about that version stays queued", barStatus?.state === "queued" && barStatus.path === kD3, JSON.stringify(barStatus));
  check("A new version opened from the bar shows nothing under Send, though no round was on screen", (await stepsNow()) === null, String(await stepsNow()));
  // A second Send that takes a while (the comment channel is slow to answer).
  await openVideo(page, kF);
  await onScreen(kF);
  await typedNote(page, "f first");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  const sentF = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length > sentF, 3000);
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(kF), "progress.json"), JSON.stringify({ step: "working", detail: "Note 1 of 1" }));
  await until(async () => (await stepsNow()) === "Working on your notes | Note 1 of 1", 3000);
  await typedNote(page, "f second");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  await page.evaluate(() => { window.__SF_CONFIG.sendDelay = 6000; });
  await page.click("#sendBtn");
  await sleep(1200);
  check("While a second Send is on its way, the progress under it still shows what Claude is doing on the first",
    (await stepsNow()) === "Working on your notes | Note 1 of 1", String(await stepsNow()));
  check("While it says Sending…, the note on its way has no sent mark yet",
    (await text(page, "#sendBtn")) === "Sending…" && (await page.locator("#noteList > li", { hasText: "f second" }).locator(".sentmark").count()) === 0, await text(page, "#sendBtn"));
  await openVideo(page, kE);
  await onScreen(kE);
  await typedNote(page, "e note");
  check("While one video's Send is on its way, another video's Send is its own: not Sending…",
    await until(async () => (await text(page, "#sendBtn")) === "Send 1 note" && !(await page.isDisabled("#sendBtn")), 3000), await text(page, "#sendBtn"));
  await until(async () => (await comments(page)).length > sentF + 1, 8000);
  await page.evaluate(() => { window.__SF_CONFIG.sendDelay = 0; });
  // Claude's new version opens, you leave it before Claude starts on a note sent late, and come back.
  await openVideo(page, kF);
  await onScreen(kF);
  const kF2 = path.join(s.home, "v2", "kf.mp4");
  fs.copyFileSync(CLIP, kF2); fs.appendFileSync(kF2, Buffer.alloc(72));
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(kF), "progress.json"), JSON.stringify({ step: "ready", detail: "New version sent" }));
  await claudeRequest(s.home, { path: kF2, previous: reviewIdFor(kF) });
  await onScreen(kF2);
  await until(() => { const st = readJSON(path.join(s.home, ".spotframe/status.json")); return st && st.state === "loaded" && st.path === kF2; }, 3000);
  await openVideo(page, kB);
  await onScreen(kB);
  await sleep(300);
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(kF), "progress.json"), JSON.stringify({ step: "working", detail: "Adding the note you sent late" }));
  await sleep(1200);
  await openVideo(page, kF2);
  await onScreen(kF2);
  check("Back on a new version you left before Claude started on a note sent late, Claude's work on it shows",
    await until(async () => (await stepsNow()) === "Working on your notes | Adding the note you sent late", 3000), String(await stepsNow()));
  check("No script errors in the kept-round session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d1. Notes sent late in a round ================= */
  section = "Late notes";
  s = await session("late", { access: "granted" });
  page = s.page;
  const lateFile = (name) => { const f = path.join(s.home, name); fs.copyFileSync(CLIP, f); return f; };
  const L1 = lateFile("late.mp4"), L2 = lateFile("late-v2.mp4"), L3 = lateFile("late-v3.mp4"), L4 = lateFile("late-v4.mp4"), elsewhere = lateFile("elsewhere.mp4");
  const idL1 = reviewIdFor(L1), lateDir = path.join(s.home, ".spotframe");
  const claudeOpens = (file, previous) => claudeRequest(s.home, { path: file, previous });
  const claudeReports = (step, detail) => fs.writeFileSync(path.join(lateDir, "reviews", idL1, "progress.json"), JSON.stringify({ step, detail }));
  await openVideo(page, L1);
  await typedNote(page, "first note");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  claudeReports("rendering", "Rendering");
  await page.evaluate(() => { document.getElementById("v").currentTime = 2; });
  await sleep(300);
  await typedNote(page, "spotted late");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  // Claude's new version arrives with that note unsent: it waits in the bar. Opened from there, you send the note
  // first: it wasn't in what Claude rendered.
  await claudeOpens(L2, idL1);
  await until(async () => (await text(page, "#readyText")).startsWith("New version of late.mp4"), 3000);
  await page.click("#readyBtn");
  const lateDlg = await confirmDialog(page);
  await page.click("#cfSend");
  await onScreen(L2);
  const lateSent = await until(async () => (await comments(page))[1], 3000);
  check("Send 1 new note first on Claude's new version sends the note with the earlier version's review",
    !!lateDlg && lateDlg.buttons.includes("Send 1 new note first") && !!lateSent && lateSent.startsWith("Spotframe review of late.mp4: 2 notes") && /- \[new\] .*spotted late/.test(lateSent), JSON.stringify(lateDlg) + " / " + lateSent);
  check("The new version then shows that note as sent, not the round as finished", await until(async () => (await stepsNow())?.startsWith("Sent | "), 3000), String(await stepsNow()));
  claudeReports("working", "Added 1 new note to this round");
  check("Claude's work on the late note shows under the new version", await until(async () => (await stepsNow()) === "Working on your notes | Added 1 new note to this round", 3000), String(await stepsNow()));
  // On another video meanwhile, the round is still followed, and it comes back with its video.
  await setFocus(page, false);
  await openVideo(page, elsewhere);
  await onScreen(elsewhere);
  claudeReports("error", "Which logo did you mean?");
  check("From another video, Claude needing you on the late note still notifies",
    await until(async () => (await sfState(page, "notifications")).includes("Claude needs you on late-v2.mp4: Which logo did you mean?"), 3000), JSON.stringify(await sfState(page, "notifications")));
  await setFocus(page, true);
  await page.click("#swBtn");
  await page.click('#swPop .vrow:has-text("late-v2.mp4")');
  await onScreen(L2);
  check("Back on the new version, it says Claude needs you", await until(async () => (await stepsNow()) === "Claude needs you | Which logo did you mean?", 3000), String(await stepsNow()));
  claudeReports("ready", "New version sent");
  await claudeOpens(L3, idL1);
  await onScreen(L3);
  await until(() => { const st = readJSON(path.join(lateDir, "status.json")); return st && st.state === "loaded" && st.path === L3; }, 3000);
  const endedShown = await until(async () => (await stepsNow()) === null, 3000);
  await page.click("#swBtn");
  const endedRows = await until(async () => { const r = await swRows(); return r.length ? r : null; }, 2000);
  await page.keyboard.press("Escape");
  check("Claude's next version of that review opens in its place and ends the round: neither the switcher nor the menu bar lists it as going",
    endedShown && !!endedRows && !endedRows.some((r) => r === "# Claude is working" || r === "# Needs you") && (await sfState(page, "tray")) === null,
    `${await stepsNow()} / ${JSON.stringify(endedRows)} / ${JSON.stringify(await sfState(page, "tray"))}`);
  // A note sent without the dialog, just before a new version came: Claude gets to it once that version is open,
  // and reports on the review it was sent with.
  await sleep(300);
  claudeReports("working", "Adding the note you sent late");
  check("A report on the earlier review that is newer than the version on screen shows under it",
    await until(async () => (await stepsNow()) === "Working on your notes | Adding the note you sent late", 3000), String(await stepsNow()));
  // Send note first again, and this time the send is refused once the next version is already on screen.
  await typedNote(page, "note on v3");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note", 3000);
  await page.evaluate(() => { Object.assign(window.__SF_CONFIG, { sendError: "consent_required", sendDelay: 1500 }); });
  await claudeOpens(L4, idL1);
  await until(async () => (await text(page, "#readyText")).startsWith("New version of late.mp4"), 3000);
  await page.click("#readyBtn");
  await confirmDialog(page);
  await page.click("#cfSend");
  await onScreen(L4);
  const reviewOf = (f) => readJSON(path.join(lateDir, "reviews", reviewIdFor(f), "review.json"));
  check("A send refused after the next version opened says which video's review wasn't sent, and leaves its note unsent",
    await until(async () => (await text(page, "#toast")) === "Your review of late-v3.mp4 wasn't sent. Open it again to send it.", 4000) && reviewOf(L3)?.sentAt === 0,
    `${await text(page, "#toast")} / sentAt ${reviewOf(L3)?.sentAt}`);
  check("The version on screen, just opened, shows nothing under Send: the refused Send was another video's", (await stepsNow()) === null, String(await stepsNow()));
  await page.click("#swBtn");
  check("The video whose review wasn't sent waits under Yours, and isn't listed as with Claude",
    await until(async () => { const r = await swRows(); return r.includes("late-v3.mp4 | 1 note not sent") && !r.includes("# Claude is working"); }, 2000), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  check("No script errors in the late-notes session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d0. A third round ================= */
  section = "Third round";
  s = await session("third", { access: "granted" });
  page = s.page;
  const [t1, t2, t3] = ["cut.mp4", "cut-v2.mp4", "cut-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); return f; });
  const roundFile = (f) => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(f), "review.json"));
  const nextVersion = async (file, of) => {
    await claudeRequest(s.home, { path: file, previous: reviewIdFor(of) });
    await onScreen(file);
  };
  const noteAt = async (t, words) => {
    const n = await noteCount(page);
    await page.evaluate((t) => { document.getElementById("v").currentTime = t; }, t);
    await sleep(300);
    await typedNote(page, words);
    await until(async () => (await noteCount(page)) === n + 1, 3000);
  };
  const lastRender = () => page.$$eval("#prevList > li", (lis) => lis.map((li) => li.querySelector("p").textContent));
  await openVideo(page, t1);
  await noteAt(0.5, "fixed in round two");
  await noteAt(1, "wrong twice");
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  // Claude's new version arrives while a note is half typed: nothing is asked, the keys stay in the note, and Claude
  // hears at once that it waits in the bar.
  await page.click("#cText");
  await page.keyboard.type("half typed");
  const asker = spawn("sh", [path.join(BUILD, "spotframe.sh"), "open", t2, reviewIdFor(t1)], { env: { ...process.env, HOME: s.home } });
  let askOut = "";
  asker.stdout.on("data", (d) => { askOut += d; });
  await Promise.race([new Promise((r) => asker.on("close", r)), sleep(8000)]);
  asker.kill();
  await page.keyboard.type(" and on");
  await sleep(300);
  check("Claude's new version while a note is half typed raises no dialog: it waits in the bar, and the helper tells Claude it's queued",
    !(await visible(page, "#confirm")) && /"state":"queued"/.test(askOut) && (await text(page, "#readyText")) === "New version of cut.mp4 is ready (v2)", `${await text(page, "#cfTitle")} / ${askOut} / ${await text(page, "#readyText")}`);
  check("Typing goes on in the note, which stays focused, on the same video",
    (await page.inputValue("#cText")) === "half typed and on" && (await page.evaluate(() => document.activeElement.id)) === "cText" && (await page.evaluate(() => document.getElementById("fileLabel").title)) === t1,
    `"${await page.inputValue("#cText")}" / focus ${await page.evaluate(() => document.activeElement.id)}`);
  // Claude sends it twice more in a row: each is answered at once that it waits in the bar, where it shows once.
  const statusNow = () => readJSON(path.join(s.home, ".spotframe/status.json"));
  await page.evaluate(() => {
    const bridge = window.__fsBridge; window.__statuses = [];
    window.__fsBridge = (op, p, arg) => {
      if (op === "writeFile" && /status\.json$/.test(p)) window.__statuses.push(JSON.parse(arg.text).state);
      return bridge(op, p, arg);
    };
  });
  await claudeRequest(s.home, { path: t2, previous: reviewIdFor(t1) });
  await until(() => statusNow()?.state === "queued", 4000);
  await claudeRequest(s.home, { path: t2, previous: reviewIdFor(t1) });
  check("Claude sending the same version again while you type is answered queued each time, with no dialog and one entry in the bar",
    await until(async () => JSON.stringify(await page.evaluate(() => window.__statuses)) === JSON.stringify(["queued", "queued"]), 3000)
      && !(await visible(page, "#confirm")) && (await text(page, "#readyText")) === "New version of cut.mp4 is ready (v2)",
    `${JSON.stringify(await page.evaluate(() => window.__statuses))} / ${await text(page, "#readyText")}`);
  await page.click("#cText");
  await page.keyboard.press("Escape");
  await onScreen(t1);
  // A dialog you opened stays when Claude's new version arrives: the version waits in the bar.
  await page.click("#clearBtn");
  await confirmDialog(page);
  await claudeRequest(s.home, { path: t2, previous: reviewIdFor(t1) });
  await until(() => statusNow()?.state === "queued", 4000);
  check("A dialog open when Claude's new version arrives stays as it was, and nothing it asked about is done",
    (await visible(page, "#confirm")) && (await text(page, "#cfTitle")) === "Clear all 2 notes?" && (await page.evaluate(() => document.getElementById("fileLabel").title)) === t1 && roundFile(t1)?.notes.length === 2,
    `${await text(page, "#cfTitle")} / ${roundFile(t1)?.notes.length} notes`);
  await page.click("#cfCancel");
  await page.click("#readyBtn");
  await onScreen(t2);
  if (await visible(page, "#confirm")) await page.click("#cfCancel");
  await until(async () => (await lastRender()).length === 2, 3000);
  check("A new version's review carries the earlier notes from the moment it opens", await until(() => roundFile(t2)?.carried?.length === 2, 2000), JSON.stringify(roundFile(t2)?.carried));
  await page.locator("#prevList > li").nth(0).locator("button.fix").click();
  await page.locator("#prevList > li").nth(1).locator("button.wrong").click();
  await noteAt(2, "new in round two");
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 2, 3000);
  const kept = roundFile(t2)?.carried;
  check("A review saves the earlier notes that aren't fixed yet, with the review that has their frame pictures",
    kept?.length === 1 && kept[0].text === "wrong twice" && kept[0].from === reviewIdFor(t1), JSON.stringify(kept));
  await nextVersion(t3, t2);
  check("In round three, Last render lists round two's notes and the note still wrong from round one, not the fixed one",
    await until(async () => JSON.stringify(await lastRender()) === JSON.stringify(["wrong twice", "new in round two"]), 3000), JSON.stringify(await lastRender()));
  check("Round three reads v3, and its review records it",
    await until(async () => (await text(page, "#roundChip")) === "v3", 2000) && roundFile(t3)?.version === 3, `${await text(page, "#roundChip")} / ${roundFile(t3)?.version}`);
  const tags = () => page.$$eval("#prevList > li", (lis) => lis.map((li) => li.querySelector(".ctag")?.textContent || ""));
  check("A note carried from round one says it was still wrong in v2; round two's own note has no tag",
    await until(async () => JSON.stringify(await tags()) === JSON.stringify(["Still wrong in v2", ""]), 2000), JSON.stringify(await tags()));
  check("The note carried from round one shows its frame picture", await until(() => page.$eval("#prevList > li img", (i) => i.naturalWidth > 0), 3000));
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await page.locator("#prevList > li").nth(1).locator("button.fix").click();
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note back", 3000);
  await page.click("#sendBtn");
  const round3 = await until(async () => (await comments(page))[2], 3000);
  check("Round three's send names the note that is still wrong, and the review carries it on",
    !!round3 && /last render: 1 still wrong, 1 fixed, 0 not checked/.test(round3) && /Still wrong, redo these[^]*wrong twice/.test(round3)
      && JSON.stringify(roundFile(t3)?.carried.map((n) => [n.text, n.from])) === JSON.stringify([["wrong twice", reviewIdFor(t1)]]), round3 + " / " + JSON.stringify(roundFile(t3)?.carried));
  // Claude renders round three again (a second render answering the same review): the marks already made stay.
  const t3b = path.join(s.home, "v3b", "cut-v3.mp4");
  fs.mkdirSync(path.dirname(t3b), { recursive: true }); fs.copyFileSync(CLIP, t3b); fs.appendFileSync(t3b, Buffer.alloc(24));
  await nextVersion(t3b, t2);
  check("A second render of the same round keeps the Fixed and Still wrong marks made on the first",
    await until(async () => (await text(page, "#prevCount")) === "1 fixed · 1 still wrong", 3000) && roundFile(t3b)?.previous?.checks?.[roundFile(t2)?.notes.find((n) => n.text === "new in round two")?.id] === "fixed",
    `${await text(page, "#prevCount")} / ${JSON.stringify(roundFile(t3b)?.previous)}`);
  // A mark made on the version on screen while another video, with notes of its own, is still opening (its notes are
  // being read): the mark goes to the version it was made on, and the other video's notes stay as they were.
  const t1Review = `~/.spotframe/reviews/${reviewIdFor(t1)}/review.json`, lateId = roundFile(t2)?.notes.find((n) => n.text === "new in round two")?.id;
  await page.evaluate((f) => window.__sf.hold(f), t1Review);
  await page.evaluate((f) => { window.__sf.nextPick = f; }, t1);
  await page.click("#openBtn");
  await until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, t1Review), 4000);
  await page.locator("#prevList > li").nth(1).locator("button.wrong").click();
  await sleep(300);
  await page.evaluate((f) => window.__sf.release(f), t1Review);
  await onScreen(t1);
  check("A mark made while another video's notes are being read lands on the version it was made on, and the other video keeps its notes",
    await until(async () => (await noteCount(page)) === 2 && roundFile(t1)?.notes.length === 2 && roundFile(t3b)?.previous?.checks?.[lateId] === "still-wrong", 3000),
    `${await noteCount(page)} on screen, ${roundFile(t1)?.notes.length} in its file, mark ${roundFile(t3b)?.previous?.checks?.[lateId]}`);
  // Last render on a new version lists what Claude was sent from the version before: a note added after that Send stays
  // with that version (the switcher lists it as not sent), and a note changed since shows the words Claude has.
  const [u1, u2] = ["held.mp4", "held-v2.mp4"].map((n, i) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(40 + i)); return f; });
  await openVideo(page, u1);
  await onScreen(u1);
  await noteAt(0.5, "sent as it is");
  await noteAt(1, "sent, then reworded");
  const nHeld = (await comments(page)).length;
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === nHeld + 1, 3000);
  { const li = page.locator("#noteList > li", { hasText: "sent, then reworded" }); await li.hover(); await li.locator('button[aria-label="Edit note"]').click(); await page.fill("#noteList textarea", "reworded, not sent"); await page.keyboard.press("Enter"); }
  await noteAt(2, "never sent");
  await claudeRequest(s.home, { path: u2, previous: reviewIdFor(u1) });
  await until(async () => (await text(page, "#readyText")).startsWith("New version of held.mp4"), 4000);
  await page.click("#readyBtn");
  if (await confirmDialog(page)) await page.click("#cfOk");
  await onScreen(u2);
  check("A new version's Last render lists only what Claude was sent: not a note added after the Send, and a note changed since in the words Claude has",
    await until(async () => JSON.stringify(await lastRender()) === JSON.stringify(["sent as it is", "sent, then reworded"]), 3000)
      && JSON.stringify(roundFile(u2)?.carried?.map((n) => n.text)) === JSON.stringify(["sent as it is", "sent, then reworded"]),
    `${JSON.stringify(await lastRender())} / ${JSON.stringify(roundFile(u2)?.carried?.map((n) => n.text))}`);
  await page.click("#swBtn");
  check("The note never sent stays with the version it was written on, listed under Yours as not sent",
    await until(async () => (await swRows()).includes("held.mp4 | 1 new note and 1 changed note not sent"), 2000) && roundFile(u1)?.notes.some((n) => n.text === "never sent"), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  // A film's versions are numbered in the order you get them, across the whole family: v1 (review A); v2 answers A and
  // sends a mark (review B); v3 answers A again; v4 answers B.
  const [qa, qb, qc, qd] = ["quay.mp4", "quay-v2.mp4", "quay-v3.mp4", "quay-v4.mp4"].map((n, i) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(60 + i)); return f; });
  const chipNow = () => text(page, "#roundChip");
  const sendAll = async () => { const n = (await comments(page)).length; await page.click("#sendBtn"); await until(async () => (await comments(page)).length === n + 1, 3000); };
  await openVideo(page, qa);
  await onScreen(qa);
  await noteAt(0.5, "quay one");
  await noteAt(1.5, "quay two");
  await sendAll();
  await nextVersion(qb, qa);
  await until(async () => (await lastRender()).length === 2, 3000);
  const chipB = await chipNow();
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note back", 2000);
  await sendAll();
  await nextVersion(qc, qa);
  await until(async () => (await lastRender()).length === 2, 3000);
  const chipC = await chipNow();
  check("A render answering the same review again takes over the marks already sent from the render before it, as sent: nothing to send",
    await until(async () => (await text(page, "#prevCount")) === "1 still wrong · 1 to check" && (await text(page, "#sendBtn")) === "Check the last render's notes" && (await page.isDisabled("#sendBtn")), 2000),
    `${await text(page, "#prevCount")} / ${await text(page, "#sendBtn")}`);
  await page.click("#cText");
  await page.keyboard.type("busy");
  await claudeRequest(s.home, { path: qd, previous: reviewIdFor(qb) });
  check("A render answering the second version's review, while you're busy, waits in the bar as the fourth version",
    await until(async () => (await text(page, "#readyText")) === "New version of quay-v2.mp4 is ready (v4)", 3000), await text(page, "#readyText"));
  await page.keyboard.press("Escape");
  await page.focus("#stage");
  await page.click("#readyBtn");
  if (await confirmDialog(page)) await page.click("#cfOk");
  await onScreen(qd);
  await page.click("#swBtn");
  check("Once a newer version of the film is open, the older ones aren't kept under Yours for their notes to check",
    await until(async () => !(await swRows()).some((r) => /^quay(-v[23])?\.mp4 \|/.test(r)), 2500), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  check("The four versions read v1… v4 in the order they arrived, on the chip and in their reviews",
    chipB === "v2" && chipC === "v3" && await until(async () => (await chipNow()) === "v4", 2000)
      && JSON.stringify([qb, qc, qd].map((f) => roundFile(f)?.version)) === JSON.stringify([2, 3, 4]),
    `${chipB} ${chipC} ${await chipNow()} / ${JSON.stringify([qb, qc, qd].map((f) => roundFile(f)?.version))}`);
  await page.reload();
  await until(() => page.evaluate(() => document.title === "Spotframe"), 4000);
  await openVideo(page, qc);
  const chipC2 = await until(async () => ((await chipNow()) === "v3" ? "v3" : null), 3000);
  await openVideo(page, qd);
  check("After a reload the numbers are the same: v3, then v4", chipC2 === "v3" && await until(async () => (await chipNow()) === "v4", 3000), `${chipC2} / ${await chipNow()}`);
  // A render answering a review on another branch of the film on screen opens by itself when nothing is in progress.
  const qe = path.join(s.home, "quay-v5.mp4"); fs.copyFileSync(CLIP, qe); fs.appendFileSync(qe, Buffer.alloc(70));
  await page.focus("#stage");
  await claudeRequest(s.home, { path: qe, previous: reviewIdFor(qc) });
  check("A render answering any review of the film on screen opens by itself when nothing is in progress, as the next number",
    await onScreen(qe) && !(await visible(page, "#confirm")) && await until(async () => (await chipNow()) === "v5", 2000), `${await page.evaluate(() => document.getElementById("fileLabel").title)} / ${await chipNow()}`);
  check("No script errors in the third-round session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d1. Dialogs and Claude's questions ================= */
  section = "Dialogs";
  s = await session("dialogs", { access: "granted" });
  page = s.page;
  const [q1, q2, q3] = ["ask.mp4", "ask-v2.mp4", "ask-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); return f; });
  const asked = () => readJSON(path.join(s.home, ".spotframe/status.json"));
  // Claude's request, once the app has picked it up and answered it.
  const claudeAsks = async (file, of) => { await claudeRequest(s.home, { path: file, previous: reviewIdFor(of) }); await until(() => !fs.existsSync(path.join(s.home, ".spotframe/open.json")), 4000); };
  // Esc on the setup sheet is the same as its Not now button: the sheet closes and the skipped setup is remembered.
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  await until(() => visible(page, "#setup"), 2000);
  await page.keyboard.press("Escape");
  check("Esc on the setup sheet is Not now: it closes and the skipped setup is remembered",
    await until(async () => !(await visible(page, "#setup")), 1000) && !!(await page.evaluate(() => localStorage.getItem("fn:setupSkip"))),
    `sheet ${await visible(page, "#setup")}, skip ${await page.evaluate(() => localStorage.getItem("fn:setupSkip"))}`);
  await openVideo(page, q1);
  await page.evaluate(() => { document.getElementById("v").currentTime = 0.5; });
  await sleep(300);
  await typedNote(page, "first");
  await until(async () => (await noteCount(page)) === 1, 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  // Claude's new version arrives while a note is half written: no question comes up over it, so nothing takes the keys
  // meant for the note, and the version waits in the bar.
  await page.click("#cText");
  await page.keyboard.type("half a thought");
  await claudeAsks(q2, q1);
  await until(() => asked()?.state === "queued", 3000);
  await page.keyboard.type(" more");
  check("With a note half written, Claude's new version asks nothing and the note keeps the keys",
    !(await visible(page, "#confirm")) && (await page.inputValue("#cText")) === "half a thought more" && (await text(page, "#readyText")) === "New version of ask.mp4 is ready (v2)",
    `dialog ${await visible(page, "#confirm")}, note "${await page.inputValue("#cText")}", ${JSON.stringify(asked())}`);
  // The person opens a dialog of their own (File → Open Video…, with the note still half written), and Claude's new
  // version arrives under it: the dialog stays what it was, and the version waits in the bar.
  await clickMenu(page, ["File", "Open Video…"]);
  check("File → Open Video… with a half-written note asks first", (await confirmDialog(page))?.title === "Open another video?");
  await claudeAsks(q2, q1);
  check("Claude's new version doesn't replace a dialog you opened: it waits in the bar",
    await until(() => asked()?.state === "queued", 3000) && (await text(page, "#cfTitle")) === "Open another video?" && (await text(page, "#readyText")) === "New version of ask.mp4 is ready (v2)",
    `${await text(page, "#cfTitle")} / ${JSON.stringify(asked())} / ${await text(page, "#readyBar")}`);
  await page.click("#cfCancel");
  // Open on the bar with the note still half written; finishing the note under the dialog changes what it says:
  // it is now a note you haven't sent, and the dialog offers to send it first.
  await page.click("#readyBtn");
  const staleDlg = await confirmDialog(page);
  await page.focus("#cText");
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 2, 3000);
  check("Saving the note under the question updates it: one note isn't sent, and it can be sent first",
    staleDlg?.body === "The note you're writing now will be lost. Not now leaves the new version in the bar." && await until(async () => (await text(page, "#cfBody")) === "You have 1 new note you haven't sent. It stays saved with this version and comes back when you open it again. Not now leaves the new version in the bar.", 2000)
      && (await page.locator("#confirm .sf button:visible").allTextContents()).includes("Send 1 new note first"),
    `${await text(page, "#cfBody")} / ${await page.locator("#confirm .sf button:visible").allTextContents()}`);
  await page.click("#cfCancel");
  // The version that waited in the bar answers the video on screen, so Open there asks about the unsent note, as Claude's own question would.
  await page.click("#readyBtn");
  const barDlg = await confirmDialog(page);
  check("Open on the bar asks about an unsent note when that version answers the video on screen, and offers to send it first",
    barDlg?.title === "Open Claude's new version?" && /^You have 1 new note you haven't sent/.test(barDlg.body) && barDlg.buttons.includes("Send 1 new note first"), JSON.stringify(barDlg));
  check("Its other answer is Not now, and the dialog says the new version stays in the bar",
    barDlg?.buttons[0] === "Not now" && / Not now leaves the new version in the bar\.$/.test(barDlg.body), JSON.stringify(barDlg));
  if (barDlg) await page.click("#cfSend");
  check("Send note first sends it, then opens the new version", await until(async () => (await comments(page)).length === 2 && (await page.evaluate(() => document.getElementById("fileLabel").title)) === q2, 4000)
    && !(await visible(page, "#readyBar")), `${(await comments(page)).length} comments, on screen ${await page.evaluate(() => document.getElementById("fileLabel").title)}`);
  // A dialog is modal: the Mac menu's items do nothing under it, Tab stays inside it, and Esc closes it and nothing else.
  await page.click("#cText");
  await page.keyboard.type("under a dialog");
  await clickMenu(page, ["File", "Open Video…"]);
  await confirmDialog(page);
  await clickMenu(page, ["Go", "Switch Video…"]);
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
  await clickMenu(page, ["Help", "Set Up Claude Code…"]);
  await sleep(300);
  const openOnes = async () => `dialog ${await visible(page, "#confirm")}, switcher ${await visible(page, "#swPop")}, shortcuts ${await visible(page, "#keys")}, setup ${await visible(page, "#setup")}`;
  check("Under a dialog, Switch Video, Keyboard Shortcuts and Set Up from the menu do nothing", (await openOnes()) === "dialog true, switcher false, shortcuts false, setup false", await openOnes());
  const inDialog = () => page.evaluate(() => !!document.activeElement.closest("#confirm"));
  let outside = null;
  for (const k of ["Tab", "Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
    await page.keyboard.press(k);
    if (!outside && !(await inDialog())) outside = `${k} reached ${await page.evaluate(() => document.activeElement.id || document.activeElement.tagName)}`;
  }
  check("Tab and Shift+Tab stay inside a dialog", !outside, outside);
  await page.keyboard.press("Escape");
  check("Esc closes the dialog and nothing else, and keeps the half-written note",
    (await openOnes()) === "dialog false, switcher false, shortcuts false, setup false" && (await page.inputValue("#cText")) === "under a dialog", `${await openOnes()} / "${await page.inputValue("#cText")}"`);
  // Boxing a spot with the mouse still down when Claude's new version arrives: nothing comes up, letting go finishes
  // the box and the note field takes the keys, and the version waits in the bar.
  await focusStage(page);
  await page.keyboard.press("n");
  const fb = await frameBox(page);
  await page.mouse.move(fb.x + fb.width * 0.3, fb.y + fb.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 4 });
  await claudeAsks(q3, q2);
  await until(() => asked()?.state === "queued" && asked().path === q3, 3000);
  await page.mouse.up();
  await sleep(200);
  check("Claude's new version arriving mid-drag asks nothing: letting go puts the cursor in the note field, and the version waits in the bar",
    !(await visible(page, "#confirm")) && (await page.evaluate(() => document.activeElement.id)) === "cText" && asked()?.path === q3 && (await text(page, "#readyText")) === "New version of ask-v2.mp4 is ready (v3)",
    `${await visible(page, "#confirm")} / ${await page.evaluate(() => document.activeElement.id || document.activeElement.tagName)} / ${JSON.stringify(asked())} / ${await text(page, "#readyText")}`);
  check("No script errors in the dialogs session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d3. Two opens at once ================= */
  section = "Two opens at once";
  s = await session("overlap", { access: "granted" });
  page = s.page;
  const [o1, o2, o3, o4] = ["one.mp4", "one-v2.mp4", "picked.mp4", "after.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); return f; });
  fs.mkdirSync(path.join(s.home, ".spotframe"), { recursive: true });
  const inbox = async (req) => {
    await until(() => !fs.existsSync(path.join(s.home, ".spotframe/open.json")), 3000);
    fs.rmSync(path.join(s.home, ".spotframe/status.json"), { force: true });
    await claudeRequest(s.home, req);
  };
  const answer = () => readJSON(path.join(s.home, ".spotframe/status.json"));
  // Claude opened o1, so the review id it holds for it names a review that exists.
  await inbox({ path: o1, previous: null });
  await onScreen(o1);
  // Claude's new version is still loading (its file is being read, held here) when the person opens another video.
  const holdRead = (f) => page.evaluate((f) => window.__sf.hold(f), f), releaseRead = (f) => page.evaluate((f) => window.__sf.release(f), f);
  const held = (f) => until(() => page.evaluate((f) => window.__sf.waiting(f) > 0, f), 5000);
  await holdRead(o2);
  await inbox({ path: o2, previous: reviewIdFor(o1) });
  await held(o2);
  await openVideo(page, o3);
  await releaseRead(o2);
  check("A video you open while Claude's new version is still loading is the one that opens", await onScreen(o3), await page.evaluate(() => document.getElementById("fileLabel").title));
  check("Claude's new version isn't lost: it waits in the bar, and Claude is told",
    await until(async () => (await text(page, "#readyText")) === "New version of one.mp4 is ready (v2)" && answer()?.state === "queued", 4000), `${await text(page, "#readyBar")} / ${JSON.stringify(answer())}`);
  // A second new version waits too: the bar names the latest, and the count of the others opens the switcher.
  await inbox({ path: o4, previous: "elsewhere-review" });
  check("A video naming a review Spotframe doesn't know waits as what it is, and Claude hears the review wasn't found",
    await until(() => answer()?.state === "queued" && /elsewhere-review wasn't found/.test(answer().message || ""), 3000), JSON.stringify(answer()));
  check("With two waiting, the bar names the latest without calling it a new version, and its count of the others opens the switcher",
    await until(async () => (await text(page, "#readyText")) === "Claude sent after.mp4 · 1 more", 3000)
      && await page.click("#readyText button").then(() => until(() => visible(page, "#swPop"), 2000), () => false), `${await text(page, "#readyText")} / switcher ${await visible(page, "#swPop")}`);
  await page.keyboard.press("Escape");
  await inbox({ path: o4, previous: null });
  check("Spotframe goes on answering Claude after two opens overlapped", await until(() => answer()?.state === "loaded" && answer().path === o4, 5000), JSON.stringify(answer()));
  // A video Claude opens is overtaken, still loading, by one you open. That isn't an error to show you, and the
  // overtaken video keeps the place you left it at.
  await page.evaluate(() => { document.getElementById("v").currentTime = 2; });
  await sleep(300);
  await openVideo(page, o3);
  await onScreen(o3);
  await page.evaluate(() => {
    const t = document.getElementById("toast");
    window.__toasts = [];
    new MutationObserver(() => { if (!t.hidden) window.__toasts.push(t.textContent); }).observe(t, { childList: true, characterData: true, subtree: true, attributes: true });
  });
  await holdRead(o4);
  await inbox({ path: o4, previous: null });
  await held(o4);
  await openVideo(page, o1);
  await onScreen(o1);
  await releaseRead(o4);
  await until(() => answer()?.state === "queued", 3000);
  await sleep(300);
  const overToasts = await page.evaluate(() => [...new Set(window.__toasts)]);
  const roundIds = () => page.evaluate(() => JSON.parse(localStorage.getItem("fn:rounds") || "[]").map((r) => r.id));
  check("A first video from Claude overtaken by one you open shows no error and isn't lost: it waits in the bar as what it is, and Claude hears you opened another video instead",
    !overToasts.some((t) => t.includes("another video")) && answer()?.state === "queued" && answer().path === o4 && /^the person opened another video instead/.test(answer().message || "")
      && await until(async () => (await text(page, "#readyText")) === "Claude sent after.mp4 · 1 more" && (await text(page, "#readyBtn")) === "Open", 2000)
      && (await roundIds()).every((id) => typeof id === "string" && id),
    `${JSON.stringify(overToasts)} / ${JSON.stringify(answer())} / ${await text(page, "#readyText")} / ${JSON.stringify(await roundIds())}`);
  await page.click("#swBtn");
  check("The switcher lists it under Needs you as sent by Claude, with Open",
    await until(async () => (await text(page, '#swPop .vrow:has-text("after.mp4") .vsub')) === "Sent by Claude" && (await text(page, '#swPop .vrow:has-text("after.mp4") .vend')) === "Open", 2000),
    await text(page, "#swPop"));
  await page.keyboard.press("Escape");
  await openVideo(page, o4);
  await onScreen(o4);
  check("Once it's open, however it was opened, it leaves the bar",
    await until(async () => (await text(page, "#readyText")) === "New version of one.mp4 is ready (v2)" && !(await roundIds()).includes(o4), 2000), `${await text(page, "#readyText")} / ${JSON.stringify(await roundIds())}`);
  check("A video whose open was overtaken keeps the place you left it at", await until(async () => (await text(page, "#tcNow")) === "00:00:02:00", 3000), await text(page, "#tcNow"));
  // A note written while the video you picked is still loading: you're asked when it arrives, not left without the note.
  await holdRead(o3);
  await page.evaluate((f) => { window.__sf.nextPick = f; }, o3);
  await page.click("#openBtn");
  await held(o3);
  await page.click("#cText");
  await page.keyboard.type("typed while it loads");
  await releaseRead(o3);
  const leave = await confirmDialog(page);
  check("A note written while the video you picked loads isn't thrown away when it arrives: you're asked first",
    leave?.title === "Open picked.mp4?" && leave.body === "The note you're writing now will be lost." && JSON.stringify(leave.buttons) === JSON.stringify(["Cancel", "Add note first", "Open video"]), JSON.stringify(leave));
  if (leave) await page.click("#cfCancel");
  check("Cancel keeps the video on screen and the note", (await page.evaluate(() => document.getElementById("fileLabel").title)) === o4 && (await page.inputValue("#cText")) === "typed while it loads",
    `${await page.evaluate(() => document.getElementById("fileLabel").title)} / "${await page.inputValue("#cText")}"`);
  await page.click("#cText");
  await page.keyboard.press("Escape");
  // Claude's new version of the video on screen, nothing unsent: it opens straight away, and its file is slow to read.
  const o4v2 = path.join(s.home, "v2", "after.mp4");
  fs.mkdirSync(path.dirname(o4v2), { recursive: true }); fs.copyFileSync(CLIP, o4v2); fs.appendFileSync(o4v2, Buffer.alloc(16));
  await holdRead(o4v2);
  await inbox({ path: o4v2, previous: reviewIdFor(o4) });
  await held(o4v2);
  // Meanwhile another session asks Spotframe to open something: it's read and answered while the first is still loading.
  await inbox({ path: o1, previous: "elsewhere-1" });
  check("While a video Claude sent is loading, Spotframe goes on reading Claude's requests and answers them",
    await until(() => answer()?.state === "queued" && answer().path === o1, 3000) && (await page.evaluate((f) => window.__sf.waiting(f) > 0, o4v2)), JSON.stringify(answer()));
  await page.click("#cText");
  await page.keyboard.type("my own thought");
  await releaseRead(o4v2);
  check("A note written while Claude's new version loads isn't thrown away when it arrives, and nothing is asked: the version waits in the bar, and Claude is told",
    await until(async () => (await text(page, "#readyText")).startsWith("New version of after.mp4 is ready") && answer()?.state === "queued" && answer().path === o4v2, 3000)
      && !(await visible(page, "#confirm")) && (await page.inputValue("#cText")) === "my own thought", `${await text(page, "#readyText")} / ${JSON.stringify(answer())} / "${await page.inputValue("#cText")}" / ${await text(page, "#cfTitle")}`);
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 1, 3000);
  // That version, opened by hand (Open Video…) instead of from the bar: it's the same new version. Nothing was sent from
  // the one before, so its Last render lists nothing.
  await openVideo(page, o4v2);
  await onScreen(o4v2);
  check("Opening by hand the file that waits in the bar opens it as that new version, and the bar stops offering it",
    await until(async () => (await text(page, "#roundChip")) === "v2" && (await page.locator("#prevList > li").count()) === 0 && !(await text(page, "#readyText")).includes("after.mp4"), 3000),
    `${await text(page, "#roundChip")} / ${await page.locator("#prevList > li").count()} earlier notes / bar: ${await text(page, "#readyText")}`);
  // A note written while Claude's next version loads: it waits in the bar. Open there, then Add note first: that note
  // is unsent on the version Claude is replacing, so you're asked again; it stays with that version, not under Last render.
  const o4v3 = path.join(s.home, "v3", "after.mp4");
  fs.mkdirSync(path.dirname(o4v3), { recursive: true }); fs.copyFileSync(CLIP, o4v3); fs.appendFileSync(o4v3, Buffer.alloc(24));
  await holdRead(o4v3);
  await inbox({ path: o4v3, previous: reviewIdFor(o4v2) });
  await held(o4v3);
  await page.click("#cText");
  await page.keyboard.type("added at the last moment");
  await releaseRead(o4v3);
  await until(() => answer()?.state === "queued" && answer().path === o4v3, 3000);
  await page.click("#readyBtn");
  const barLeave = await confirmDialog(page);
  check("Open on the bar with a note half written asks first, and offers to add it",
    barLeave?.title === "Open Claude's new version?" && barLeave.body === "The note you're writing now will be lost. Not now leaves the new version in the bar." && JSON.stringify(barLeave.buttons) === JSON.stringify(["Not now", "Add note first", "Open new version"]), JSON.stringify(barLeave));
  await page.click("#cfAdd");
  await until(async () => (await noteCount(page)) === 1, 3000);
  const addedDlg = await until(async () => { const d = await confirmDialog(page); return d && d.body.startsWith("You have") ? d : null; }, 3000);
  const addedFirst = (await text(page, "#sendBtn")) + " first";
  check("Add note first, at Open on the bar, saves the note, then asks again with what is now unsent",
    addedDlg?.title === "Open Claude's new version?" && addedDlg.body === "You have 1 note you haven't sent. It stays saved with this version and comes back when you open it again. Not now leaves the new version in the bar."
      && JSON.stringify(addedDlg.buttons) === JSON.stringify(["Not now", addedFirst, "Open new version"]), `${addedFirst} / ${JSON.stringify(addedDlg)}`);
  if (addedDlg) await page.click("#cfOk");
  check("Opened anyway, the new version doesn't list the note just added under Last render (Claude never had it); Claude's answer stays that it waited in the bar",
    await onScreen(o4v3) && await until(async () => (await text(page, "#roundChip")) === "v3" && !(await page.$$eval("#prevList > li p", (ps) => ps.map((p) => p.textContent))).includes("added at the last moment") && answer()?.state === "queued" && answer().path === o4v3, 3000),
    `${JSON.stringify(await page.$$eval("#prevList > li p", (ps) => ps.map((p) => p.textContent)))} / ${JSON.stringify(answer())}`);
  // Two Claude sessions run the helper at the same moment: each request is opened or queued, and each helper prints its own answer.
  const [h1, h2] = ["first.mp4", "second.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length)); return f; });
  const runHelper = (...args) => new Promise((resolve) => {
    const p = spawn("sh", [path.join(BUILD, "spotframe.sh"), "open", ...args], { env: { ...process.env, HOME: s.home } });
    let out = ""; p.stdout.on("data", (d) => { out += d; });
    const t = setTimeout(() => p.kill(), 20000);
    p.on("close", () => { clearTimeout(t); resolve(out.trim()); });
  });
  const [out1, out2] = await Promise.all([runHelper(h1), runHelper(h2, "elsewhere-2")]);
  const said1 = (() => { try { return JSON.parse(out1); } catch { return null; } })(), said2 = (() => { try { return JSON.parse(out2); } catch { return null; } })();
  check("Two sessions opening videos at the same moment both get their own answer: one opens, the other waits in the bar",
    said1?.path === h1 && said1.state === "loaded" && said2?.path === h2 && said2.state === "queued", `${out1} / ${out2}`);
  check("Spotframe removes open.json once it has answered it", !fs.existsSync(path.join(s.home, ".spotframe/open.json")));
  // A name with a tab in it: the helper still finds its answer.
  const tabbed = path.join(s.home, "tab\tname.mp4");
  fs.copyFileSync(CLIP, tabbed); fs.appendFileSync(tabbed, Buffer.alloc(120));
  const tabOut = await runHelper(tabbed);
  const tabSaid = (() => { try { return JSON.parse(tabOut); } catch { return null; } })();
  check("The helper finds its answer for a video whose name has a tab in it", tabSaid?.path === tabbed && ["loaded", "queued"].includes(tabSaid.state), tabOut);
  check("No script errors in the overlap session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d2. What the comment channel accepts ================= */
  section = "Comment limits";
  s = await session("limits", { access: "granted" });
  page = s.page;
  await openVideo(page, CLIP);
  // Pasted text can carry control characters, and a long message in a script that takes 3 bytes a letter
  // passes 4 KiB quickly. The comment channel refuses both, so the app has to send something it accepts.
  await page.click("#cText");
  await page.evaluate(() => { const t = document.getElementById("cText"); t.value = "Fix the bell\u0007 here\r\nand the form\u000c feed"; t.dispatchEvent(new Event("input", { bubbles: true })); });
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === 1, 3000);
  await page.fill("#msgText", "視".repeat(1200));
  await page.click("#sendBtn");
  const big = await until(async () => (await comments(page))[0], 4000);
  check("A long message in a 3-byte script and a note with control characters still reach Claude",
    !!big && Buffer.byteLength(big) <= 4096 && !(await sfState(page, "refused")) && big.includes("Fix the bell here") && big.includes("the full message is in review.json"),
    `${big ? Buffer.byteLength(big) + " bytes" : "no comment"}; refused ${await sfState(page, "refused")}; toast: ${await text(page, "#toast")}`);
  check("The review file keeps the whole message", readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(CLIP), "review.json"))?.message?.text.length === 1200);
  // A long note is cut to a few lines in the list; selecting it shows all of it, scrolling inside the note once it's very long.
  await typedNote(page, "A long note about the pacing of this section. ".repeat(12) + "END");
  await until(async () => (await noteCount(page)) === 2, 3000);
  const longLi = page.locator("#noteList > li", { hasText: "A long note about the pacing" });
  const clamp = () => longLi.locator("p").evaluate((p) => p.scrollHeight > p.clientHeight + 1);
  const readable = () => longLi.locator("p").evaluate((p) => { p.scrollTop = p.scrollHeight; const r = p.getBoundingClientRect(), end = document.createRange(); end.selectNodeContents(p); const e = [...end.getClientRects()].pop(); p.scrollTop = 0; return getComputedStyle(p).webkitLineClamp === "none" && !!e && e.bottom <= r.bottom + 1; });
  await page.locator("#noteList > li").first().click();
  const cutWhenNotSelected = await clamp();
  await longLi.click();
  check("A long note is cut short in the list and, once selected, can be read to its end", cutWhenNotSelected && (await readable()), `cut when not selected: ${cutWhenNotSelected}, readable when selected: ${await readable()}`);
  // A note written at the very end belongs to the last frame, not to one past it.
  const savedNote = (words) => until(() => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(CLIP), "review.json"))?.notes.find((n) => n.text === words), 3000);
  await page.evaluate(() => { const v = document.getElementById("v"); v.currentTime = v.duration; });
  await sleep(300);
  await typedNote(page, "at the very end");
  check("A note at the very end of the video is stamped with its last frame", (await savedNote("at the very end"))?.tc === "00:00:03:29", JSON.stringify(await savedNote("at the very end")));
  {
    const fb = await frameBox(page);
    await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.2);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.5, fb.y + fb.height * 0.5, { steps: 5 });
    await page.mouse.up();
    check("A box drawn at the very end stays on screen while you write its note", (await page.locator("#ov .box").count()) === 1, await page.locator("#ov .box").count());
    await page.keyboard.press("Escape");
  }
  // A drag that stays flat (a line under something) can't box an area: it marks the spot, as a click does.
  await page.evaluate(() => { document.getElementById("v").currentTime = 0.5; });
  await sleep(300);
  {
    const fb = await frameBox(page);
    await page.mouse.move(fb.x + fb.width * 0.2, fb.y + fb.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(fb.x + fb.width * 0.6, fb.y + fb.height * 0.5 + 1, { steps: 5 });
    await page.mouse.up();
    await page.keyboard.type("flat drag");
    await page.keyboard.press("Enter");
  }
  const flat = (await savedNote("flat drag"))?.rect;
  check("A drag too flat to box an area marks the spot instead", !!flat && flat.w >= 0.05 && flat.h >= 0.05, JSON.stringify(flat));
  // A note written on two lines (Shift+Return) reads as two lines in the list, and as one note in what Claude gets.
  await page.click("#cText");
  await page.keyboard.type("first line");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("second line");
  await page.keyboard.press("Enter");
  const twoLines = page.locator("#noteList > li", { hasText: "second line" });
  await until(async () => (await twoLines.count()) === 1, 3000);
  const twoHigh = await twoLines.locator("p").evaluate((p) => Math.round(p.getBoundingClientRect().height)).catch(() => 0);
  check("A note written on two lines shows as two lines in the list", twoHigh > 30, `${twoHigh} px high`);
  await page.click("#sendBtn");
  const multi = await until(async () => (await comments(page))[1], 3000);
  check("In what Claude gets, the note's second line is indented under its first", !!multi && multi.includes(": first line\n  second line\n"), String(multi));
  // Claude's new version opens with the notes list at its top, where Last render starts, wherever the list was left.
  await page.setViewportSize({ width: 1360, height: 600 });
  const listTop = () => page.evaluate(() => document.getElementById("scroll").scrollTop);
  await page.evaluate(() => { const sc = document.getElementById("scroll"); sc.scrollTop = sc.scrollHeight; });
  const leftAt = await listTop();
  const limV2 = path.join(s.home, "limits-v2.mp4");
  fs.copyFileSync(CLIP, limV2);
  await claudeRequest(s.home, { path: limV2, previous: reviewIdFor(CLIP) });
  await until(async () => (await page.locator("#prevList > li").count()) === 5, 5000);
  await sleep(200);
  check("A new version opens with the notes list scrolled to its top, so Last render shows", leftAt > 0 && (await listTop()) === 0, `left at ${leftAt}, now ${await listTop()}`);
  await page.setViewportSize({ width: 1360, height: 860 });
  check("No script errors in the limits session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  s = await session("consent", { access: "granted", sendError: "consent_required" });
  page = s.page;
  await openVideo(page, CLIP);
  await typedNote(page, "a note");
  await watchClipboard(page);
  await page.click("#sendBtn");
  check("Declining the comment prompt says so once, in the line over the message box, with no toast, and the note stays unsent",
    await until(async () => (await text(page, "#routeFail")) === "Not sent. Press Send again and choose Allow.", 3000) && !(await visible(page, "#toast")) && !(await page.isDisabled("#sendBtn")) && (await page.locator("#noteList .sentmark").count()) === 0,
    `${await text(page, "#routeFail")} / toast: ${(await visible(page, "#toast")) ? await text(page, "#toast") : ""} / ${await text(page, "#sendBtn")}`);
  check("It leaves your clipboard alone too: you're asked to press Send again, not to paste anything", (await copied(page)).length === 0, JSON.stringify(await copied(page)));
  const routeNow = () => page.evaluate(() => { const b = document.getElementById("routeBtn"); return { text: [...b.querySelectorAll(".w")].filter((e) => !e.hidden).map((e) => e.textContent).join(" | "), dot: getComputedStyle(b.querySelector(".rdot")).backgroundColor }; });
  const green = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--ok").trim());
  check("After a Send fails, the line over the message box says so in plain words, with no green dot",
    await until(async () => { const r = await routeNow(); return r.text === "Not sent. Press Send again and choose Allow." && r.dot !== "rgb(52, 199, 123)"; }, 2000), JSON.stringify(await routeNow()) + " " + green);
  // Allowed the next time, the note goes. A later Send that is refused leaves the round that's going as it was.
  await page.evaluate(() => { window.__SF_CONFIG.sendError = null; });
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  check("Once a Send goes, the line says where Send goes again", await until(async () => (await routeNow()).text === "Sends to Claude Code", 2000), JSON.stringify(await routeNow()));
  const going = path.join(s.home, ".spotframe/reviews", reviewIdFor(CLIP), "progress.json");
  fs.writeFileSync(going, JSON.stringify({ step: "working", detail: "Note 1 of 1" }));
  await until(async () => (await stepsNow()) === "Working on your notes | Note 1 of 1", 3000);
  await typedNote(page, "one more");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  await page.evaluate(() => { window.__SF_CONFIG.sendError = "consent_required"; });
  await page.click("#sendBtn");
  await until(async () => (await text(page, "#routeFail")) === "Not sent. Press Send again and choose Allow.", 3000);
  await sleep(1200);
  check("A refused second Send leaves Claude's progress on the first as it was", fs.existsSync(going) && (await stepsNow()) === "Working on your notes | Note 1 of 1", `file ${fs.existsSync(going)} / ${await stepsNow()}`);
  fs.writeFileSync(going, JSON.stringify({ step: "rendering", detail: "Rendering 0:04" }));
  check("Claude's next report on that round still shows", await until(async () => (await stepsNow()) === "Rendering a new version | Rendering 0:04", 3000), String(await stepsNow()));
  // A Send that can't reach Claude Code for another reason says so once, leaves the clipboard alone, and offers Copy for Claude.
  await page.evaluate(() => { window.__SF_CONFIG.sendError = "unavailable"; });
  await watchClipboard(page);
  await page.click("#sendBtn");
  const unreachable = async () => ({ line: await text(page, "#routeFail"), copy: (await visible(page, "#routeCopy")) ? await text(page, "#routeCopy") : null, toast: (await visible(page, "#toast")) ? await text(page, "#toast") : null, send: await text(page, "#sendBtn"), clip: await copied(page) });
  check("A Send that can't reach Claude Code says so once beside a Copy for Claude button, copies nothing, and Send keeps its label to try again",
    await until(async () => { const u = await unreachable(); return u.line === "Couldn't reach Claude Code. Not sent. Send again, or copy for Claude." && u.copy === "Copy for Claude" && u.toast === null && u.send === "Send 1 new note" && !u.clip.length; }, 3000),
    JSON.stringify(await unreachable()));
  // Claude needs you: the message box answers it. The note still unsent goes too, after the answer.
  await page.evaluate(() => { window.__SF_CONFIG.sendError = null; });
  fs.writeFileSync(going, JSON.stringify({ step: "error", detail: "Which logo should I use?" }));
  await until(async () => (await stepsNow()) === "Claude needs you | Which logo should I use?", 3000);
  check("When Claude needs you, the message box becomes the reply box", await until(async () => (await page.getAttribute("#msgText", "placeholder")) === "Reply to Claude…", 2000), await page.getAttribute("#msgText", "placeholder"));
  await page.fill("#msgText", "The blue one");
  check("With a reply typed, Send reads Send reply", await until(async () => (await text(page, "#sendBtn")) === "Send reply + 1 new note" && !(await page.isDisabled("#sendBtn")), 2000), await text(page, "#sendBtn"));
  const nReply = (await comments(page)).length;
  await page.click("#sendBtn");
  const reply = await until(async () => (await comments(page))[nReply], 3000);
  check("The reply goes to Claude as your answer to its question on this review, quoting it and naming the review folder",
    !!reply && reply.startsWith("Spotframe reply on the review of clip.mp4: the reviewer's answer to your question.") && reply.includes("\nYou asked: “Which logo should I use?”\n")
      && reply.includes("\nTheir answer:\nThe blue one\n") && reply.includes(`~/.spotframe/reviews/${reviewIdFor(CLIP)}/`), String(reply));
  check("The note that changed since the last Send goes with it, after the answer and apart from it",
    !!reply && reply.indexOf("The blue one") < reply.indexOf("[new]") && /\nThe notes changed too since the last Send/.test(reply) && /- \[new\] .*one more/.test(reply), String(reply));
  const barsNow = () => page.$$eval("#steps .bars i", (is) => is.map((i) => i.className));
  check("After the reply the round waits on Claude again, not on you, with the stages Claude had reached still filled",
    await until(async () => (await stepsNow()) === "Reply sent | Waiting for Claude to carry on" && JSON.stringify(await barsNow()) === JSON.stringify(["done", "done", "done", "cur", ""]) && (await page.getAttribute("#msgText", "placeholder")) !== "Reply to Claude…", 3000),
    `${await stepsNow()} ${JSON.stringify(await barsNow())}`);
  // A reply alone lists no notes.
  fs.writeFileSync(going, JSON.stringify({ step: "error", detail: "And the font?" }));
  await until(async () => (await stepsNow()) === "Claude needs you | And the font?", 3000);
  await page.fill("#msgText", "Keep it");
  check("A reply with nothing else changed reads Send reply", await until(async () => (await text(page, "#sendBtn")) === "Send reply", 2000), await text(page, "#sendBtn"));
  await page.click("#sendBtn");
  const reply2 = await until(async () => (await comments(page))[nReply + 1], 3000);
  check("A reply alone lists no notes", !!reply2 && reply2.includes("Their answer:\nKeep it") && !reply2.split("\n").some((l) => l.startsWith("- ")), String(reply2));
  // Copy for Claude beside a Send that couldn't reach Claude Code does what Copy for Claude does with no session attached.
  await page.evaluate(() => { window.__SF_CONFIG.sendError = "unavailable"; });
  await typedNote(page, "copied instead");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  await page.click("#sendBtn");
  await until(async () => (await visible(page, "#routeCopy")), 3000);
  await watchClipboard(page);
  await page.click("#routeCopy");
  check("Its Copy for Claude copies the review to paste, with what the comment would have said, writes done.json and says Copied. Paste it into a Claude Code chat.",
    await until(async () => (await copied(page)).length === 1 && (await copied(page))[0].startsWith(`Apply the Spotframe review in ~/.spotframe/reviews/${reviewIdFor(CLIP)}/\n\nSpotframe review of clip.mp4`) && /\n- \[new\] .*copied instead\n/.test((await copied(page))[0]) && (await text(page, "#claudeText")) === "Copied. Paste it into a Claude Code chat." && (await visible(page, "#claudeLine")), 3000)
      && readJSON(path.join(s.home, ".spotframe/done.json"))?.review === reviewIdFor(CLIP) && !(await visible(page, "#routeCopy")),
    `${JSON.stringify(await copied(page))} / ${await text(page, "#claudeText")} / ${await text(page, "#routeFail")}`);
  // Copied is not sent: Send stays on with its label to try again once the session is back, and the line still says so.
  check("After copying beside a failed Send, Send stays on with its label, and the line over the message box still says it wasn't sent",
    await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note" && !(await page.isDisabled("#sendBtn")) && /Not sent/.test(await text(page, "#routeFail")) && (await visible(page, "#routeFail")), 2000),
    `${await text(page, "#sendBtn")} / ${await text(page, "#routeFail")}`);
  await page.evaluate(() => { window.__SF_CONFIG.sendError = null; });
  { const n = (await comments(page)).length; await page.click("#sendBtn");
    check("Send then tries again, with the same notes the failed Send had, and the line says where Send goes again",
      await until(async () => (await comments(page)).length === n + 1 && /- \[new\] .*copied instead/.test((await comments(page))[n]) && !(await visible(page, "#routeFail")), 3000),
      `${(await comments(page))[n]} / ${await text(page, "#routeFail")}`); }
  check("No script errors in the consent session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  // No Claude Code session attached: nothing is sent. The button copies the prompt to paste, and leaves done.json for a session that is waiting.
  s = await session("nosession", { access: "granted", route: "no_session" });
  page = s.page;
  await openVideo(page, CLIP);
  await page.click("#routeBtn");
  check("Where Send goes, with no session attached, says Send copies a prompt to paste and how to send straight to Claude Code, in plain words",
    await until(async () => /copies a prompt/.test(await text(page, "#routePop")) && /paste your Spotframe link into the session you want/.test(await text(page, "#routePop")) && !JARGON.test(await text(page, "#routePop")), 2000), await text(page, "#routePop"));
  // The link it names is one press away.
  await watchClipboard(page);
  await page.click("#copyLink");
  check("Beside that sentence, Copy link copies the app's own link and then reads Copied",
    await until(async () => JSON.stringify(await copied(page)) === JSON.stringify(["https://claude.ai/artifact/UnQhkBPLBhUCkUjZWRb8t6"]) && (await text(page, "#copyLink")) === "Copied", 2000),
    `${JSON.stringify(await copied(page))} / ${await text(page, "#copyLink")}`);
  await page.click("#routeBtn");
  await typedNote(page, "a note");
  check("With no session attached, the button says it copies for Claude", await until(async () => (await text(page, "#sendBtn")) === "Copy for Claude (1 note)", 3000), await text(page, "#sendBtn"));
  await page.click("#cText");
  await page.keyboard.type("not added yet");
  check("With no session attached, a note being written is named the same way", await until(async () => (await text(page, "#sendBtn")) === "Copy for Claude (1 note + the one you're writing)", 2000), await text(page, "#sendBtn"));
  await page.keyboard.press("Escape");
  await watchClipboard(page);
  const prompt1 = `Apply the Spotframe review in ~/.spotframe/reviews/${reviewIdFor(CLIP)}/`;
  await page.click("#sendBtn");
  check("Pressing it copies the prompt to paste, the instruction first and then the review, and writes done.json",
    await until(() => readJSON(path.join(s.home, ".spotframe/done.json"))?.review === reviewIdFor(CLIP), 3000)
      && (await copied(page)).length === 1 && (await copied(page))[0].startsWith(prompt1 + "\n\nSpotframe review of clip.mp4: 1 note") && /\nNotes:\n- .*: a note\n/.test((await copied(page))[0]), JSON.stringify(await copied(page)));
  const copiedFoot = () => page.evaluate(() => ({ line: document.getElementById("claudeLine").hidden ? null : document.getElementById("claudeText").textContent, steps: !document.getElementById("steps").hidden, foot: document.getElementById("foot").innerText }));
  check("Then one line says it's copied and where to paste it, and nothing says Sent",
    await until(async () => { const f = await copiedFoot(); return f.line === "Copied. Paste it into a Claude Code chat." && !f.steps && !/Sent/.test(f.foot + await text(page, "#sendBtn")); }, 2000)
      && (await page.locator("#noteList .sentmark").count()) === 0, JSON.stringify(await copiedFoot()) + " / " + await text(page, "#sendBtn"));
  check("After copying, the one copy control is the main button, on, reading Copy again",
    (await text(page, "#sendBtn")) === "Copy again" && !(await page.isDisabled("#sendBtn")) && !(await visible(page, "#copyAgain")), `${await text(page, "#sendBtn")} / small Copy again shown: ${await visible(page, "#copyAgain")}`);
  await page.click("#sendBtn");
  check("Copy again copies the same prompt again", await until(async () => { const c = await copied(page); return c.length === 2 && c[1] === c[0]; }, 2000), JSON.stringify(await copied(page)));
  // Away and back, and minutes later: still the one line, with no timers and no guesses about a session.
  const other = path.join(s.home, "other.mp4");
  fs.copyFileSync(CLIP, other); fs.appendFileSync(other, Buffer.alloc(8));
  await openVideo(page, other);
  await onScreen(other);
  // Off screen, a copied prompt still hasn't gone anywhere: the switcher and the menu bar item say nothing was sent, a day later too.
  const copiedRow = async () => { await page.click("#swBtn"); await until(() => visible(page, "#swPop"), 2000); const r = await swRows(); await page.keyboard.press("Escape"); return r; };
  const notSentAway = async () => { const r = await copiedRow(); return r.includes("clip.mp4 | Copied for Claude, not pasted yet") && !r.some((x) => /^# (Sent|Claude is working)$/.test(x)) && (await sfState(page, "tray")) === null; };
  check("Off screen, a copied prompt reads Copied for Claude, not pasted yet, not under Sent or Claude is working, and the menu bar item doesn't count it",
    await until(notSentAway, 3000), JSON.stringify(await copiedRow()) + " / " + JSON.stringify(await sfState(page, "tray")));
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 25 * 3600000; });
  await sleep(1500);
  const dayLater = await notSentAway();
  check("A day later with no report, it still reads copied, not sent", dayLater, JSON.stringify(await copiedRow()));
  await openVideo(page, CLIP);
  await onScreen(CLIP);
  check("Back on it a day later, its note has no sent mark and Send doesn't say Sent",
    await until(async () => (await copiedFoot()).line === "Copied. Paste it into a Claude Code chat.", 2000) && (await page.locator("#noteList .sentmark").count()) === 0 && !/Sent/.test(await text(page, "#sendBtn")),
    JSON.stringify(await copiedFoot()) + " / " + await text(page, "#sendBtn"));
  await page.evaluate(() => { Date.now = window.__realNow; });
  await page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 5 * 60000; });
  await sleep(1500);
  const later = await copiedFoot();
  await page.evaluate(() => { Date.now = window.__realNow; });
  check("Back on it minutes later, the same one line shows, and nothing asks whether a session is open",
    later.line === "Copied. Paste it into a Claude Code chat." && !later.steps && !/session|picked up|Sent/i.test(later.foot.replace(later.line, "")), JSON.stringify(later));
  // A session waiting on Spotframe picks it up: its first report turns the line into progress, and the note is sent.
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(CLIP), "progress.json"), JSON.stringify({ step: "received", detail: "Read 1 note" }));
  check("Claude's first report turns the line into its progress, and marks the note sent",
    await until(async () => { const f = await copiedFoot(); return f.line === null && (await stepsNow()) === "Claude has it | Read 1 note" && (await page.locator("#noteList .sentmark").count()) === 1; }, 3000),
    JSON.stringify(await copiedFoot()) + " / " + await stepsNow());
  // A copied review Claude has reported on was picked up: the line over the message box says so, with a calm dot, and the
  // next Send, which copies again, says it copies.
  const pickedLine = () => page.evaluate(() => { const b = document.getElementById("routeBtn"), cs = getComputedStyle(document.documentElement);
    return { text: document.getElementById("routeLabel").textContent, dot: getComputedStyle(b.querySelector(".rdot")).backgroundColor, grey: cs.getPropertyValue("--t3").trim(), orange: cs.getPropertyValue("--warn").trim() }; });
  const hexRgb = (h) => `rgb(${parseInt(h.slice(1, 3), 16)}, ${parseInt(h.slice(3, 5), 16)}, ${parseInt(h.slice(5, 7), 16)})`;
  check("Once Claude reports on a copied review, the line over the message box reads Picked up by Claude Code, with a dot neither grey nor orange",
    await until(async () => { const l = await pickedLine(); return l.text === "Picked up by Claude Code" && l.dot !== hexRgb(l.grey) && l.dot !== hexRgb(l.orange); }, 2000), JSON.stringify(await pickedLine()));
  check("Then Send, with nothing new, reads Sent ✓ · add a note or message to copy again",
    (await text(page, "#sendBtn")) === "Sent ✓ · add a note or message to copy again" && (await page.isDisabled("#sendBtn")), await text(page, "#sendBtn"));
  await typedNote(page, "after pick up");
  check("A note added then reads Copy for Claude (1 new note): the next Send copies again",
    await until(async () => (await text(page, "#sendBtn")) === "Copy for Claude (1 new note)", 2000) && (await pickedLine()).text === "Picked up by Claude Code", await text(page, "#sendBtn"));
  // With no session attached, a reply is copied to paste, as a review is.
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(CLIP), "progress.json"), JSON.stringify({ step: "error", detail: "Need your call" }));
  await until(async () => (await stepsNow()) === "Claude needs you | Need your call", 3000);
  await page.fill("#msgText", "Go with the first");
  check("With no session attached, a reply reads Copy for Claude (reply + …)", await until(async () => (await text(page, "#sendBtn")) === "Copy for Claude (reply + 1 new note)", 2000), await text(page, "#sendBtn"));
  await page.click("#sendBtn");
  check("It copies the reply itself, and says to paste it",
    await until(async () => ((await copied(page)).at(-1) || "").startsWith("Spotframe reply on the review of clip.mp4") && (await copiedFoot()).line === "Copied. Paste it into a Claude Code chat.", 3000),
    JSON.stringify((await copied(page)).at(-1)) + " / " + JSON.stringify(await copiedFoot()));
  // A second copy, after a note is deleted and another added: the text says what changed, as a second Send would.
  await typedNote(page, "a later note");
  await until(async () => (await noteCount(page)) === 2, 3000);
  { const li = page.locator("#noteList > li", { hasText: "a note" }).first(); await li.hover(); await li.locator('button[aria-label="Delete note"]').click(); await confirmDialog(page); await page.click("#cfOk"); }
  await until(async () => (await noteCount(page)) === 1, 3000);
  const nCopied = (await copied(page)).length;
  await page.click("#sendBtn");
  const copy2 = await until(async () => (await copied(page))[nCopied], 3000);
  check("A second Copy for Claude says what changed since the first: the note withdrawn and the one that's new",
    !!copy2 && copy2.startsWith(prompt1 + "\n\n") && /\nWithdrawn since the last Send: 1 note [^\n]*:\n- .*: a note\n/.test(copy2) && /\n- \[new\] .*a later note\n/.test(copy2), String(copy2));
  // A copied prompt counts as sent: the next version lists what it carried, and not a note written after it.
  await typedNote(page, "copied never");
  await until(async () => (await noteCount(page)) === 2, 3000);
  const copiedV2 = path.join(s.home, "clip-v2.mp4");
  fs.copyFileSync(CLIP, copiedV2); fs.appendFileSync(copiedV2, Buffer.alloc(12));
  await claudeRequest(s.home, { path: copiedV2, previous: reviewIdFor(CLIP) });
  await until(async () => (await text(page, "#readyText")).startsWith("New version of clip.mp4"), 4000);
  await page.click("#readyBtn");
  if (await confirmDialog(page)) await page.click("#cfOk");
  await onScreen(copiedV2);
  check("After Copy for Claude, the new version's Last render lists what was copied, and not a note written after it",
    await until(async () => JSON.stringify(await page.$$eval("#prevList > li p", (ps) => ps.map((p) => p.textContent))) === JSON.stringify(["after pick up", "a later note"]), 3000),
    JSON.stringify(await page.$$eval("#prevList > li p", (ps) => ps.map((p) => p.textContent))));
  check("No script errors in the no-session session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d3b. Send, at the edges ================= */
  section = "Send edges";
  s = await session("sendedges", { access: "granted" });
  page = s.page;
  const edge = path.join(s.home, "edge.mp4");
  fs.copyFileSync(CLIP, edge); fs.appendFileSync(edge, Buffer.alloc(40));
  const edgeDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(edge));
  await openVideo(page, edge);
  const nSent = async () => (await comments(page)).length;
  const lastSent = async () => (await comments(page)).at(-1) || "";
  const draftSaved = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("fn:msg:")).map((k) => localStorage.getItem(k)).filter(Boolean));
  await typedNote(page, "edge one");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note", 3000);
  // A message typed while a Send is on its way is a new draft: the Send finishing doesn't erase it.
  await page.evaluate(() => { window.__SF_CONFIG.sendDelay = 1500; });
  await page.fill("#msgText", "first message");
  await page.click("#sendBtn");
  await page.fill("#msgText", "typed while sending");
  await until(async () => (await nSent()) === 1, 4000);
  await sleep(400);
  await page.evaluate(() => { window.__SF_CONFIG.sendDelay = 0; });
  check("A message typed while a Send is on its way stays in the box, and stays saved, when that Send finishes",
    (await page.inputValue("#msgText")) === "typed while sending" && JSON.stringify(await draftSaved()) === JSON.stringify(["typed while sending"]),
    `${await page.inputValue("#msgText")} / ${JSON.stringify(await draftSaved())}`);
  await page.fill("#msgText", "");
  // A later Send with an empty message box leaves the round's message as it was.
  await page.fill("#msgText", "");
  await typedNote(page, "edge two");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note", 3000);
  { const n = await nSent(); await page.click("#sendBtn"); await until(async () => (await nSent()) === n + 1, 3000); }
  await sleep(300);
  check("A second Send with no message keeps the round's message, in review.json and in You said",
    readJSON(path.join(edgeDir, "review.json"))?.message?.text === "first message" && (await text(page, "#said")) === "You said: first message",
    `${JSON.stringify(readJSON(path.join(edgeDir, "review.json"))?.message)} / ${await text(page, "#said")}`);
  // A message being written when Claude asks a question isn't the answer. While you type it, nothing changes under you:
  // the question shows above, and the box stays the message box. Once you leave it, the reply box starts empty, and the
  // message comes back after.
  await page.click("#msgText");
  await page.keyboard.type("a general");
  fs.writeFileSync(path.join(edgeDir, "progress.json"), JSON.stringify({ step: "error", detail: "Which logo?" }));
  await until(async () => (await stepsNow()) === "Claude needs you | Which logo?", 3000);
  await sleep(300);
  await page.keyboard.type(" draft");
  check("A question arriving while you type a message leaves the message box under your fingers, with the question above it",
    (await page.inputValue("#msgText")) === "a general draft" && (await page.getAttribute("#msgText", "placeholder")) !== "Reply to Claude…" && (await page.evaluate(() => document.activeElement.id)) === "msgText",
    `${await page.inputValue("#msgText")} / ${await page.getAttribute("#msgText", "placeholder")}`);
  await page.focus("#stage");
  await until(async () => (await page.getAttribute("#msgText", "placeholder")) === "Reply to Claude…", 3000);
  check("Once you leave the box, it is the reply box, and it starts empty", (await page.inputValue("#msgText")) === "", await page.inputValue("#msgText"));
  await page.fill("#msgText", "the gold one");
  { const n = await nSent(); await page.click("#sendBtn"); await until(async () => (await nSent()) === n + 1, 3000); }
  check("The reply goes without the message being written", (await lastSent()).includes("Their answer:\nthe gold one") && !(await lastSent()).includes("a general draft"), await lastSent());
  check("Once the question is answered, the message being written comes back",
    await until(async () => (await page.inputValue("#msgText")) === "a general draft" && (await page.getAttribute("#msgText", "placeholder")) !== "Reply to Claude…", 3000), await page.inputValue("#msgText"));
  await page.fill("#msgText", "");
  // A reply draft belongs to one question. Typed, then left, it goes once Claude carries on without it: the next question starts empty.
  const replyBox = async () => ({ val: await page.inputValue("#msgText"), ph: await page.getAttribute("#msgText", "placeholder"), send: await text(page, "#sendBtn"), off: await page.isDisabled("#sendBtn") });
  fs.writeFileSync(path.join(edgeDir, "progress.json"), JSON.stringify({ step: "error", detail: "Round logo or wordmark?" }));
  await until(async () => (await page.getAttribute("#msgText", "placeholder")) === "Reply to Claude…", 3000);
  await page.click("#msgText");
  await page.keyboard.type("the word");
  await page.focus("#stage");
  fs.writeFileSync(path.join(edgeDir, "progress.json"), JSON.stringify({ step: "working", detail: "Using the wordmark" }));
  await until(async () => (await page.getAttribute("#msgText", "placeholder")) !== "Reply to Claude…", 3000);
  fs.writeFileSync(path.join(edgeDir, "progress.json"), JSON.stringify({ step: "error", detail: "Should the end card match?" }));
  await until(async () => (await page.getAttribute("#msgText", "placeholder")) === "Reply to Claude…", 3000);
  check("A half-typed answer left in the box goes once Claude carries on without it: a new question starts with an empty reply box",
    await until(async () => { const b = await replyBox(); return b.val === "" && b.send === "Send reply" && b.off; }, 2000), JSON.stringify(await replyBox()));
  // While you type an answer, nothing changes under you: Claude's new version arriving leaves the question and the reply box as they are.
  await page.click("#msgText");
  await page.keyboard.type("yes, match");
  const edgeV2 = path.join(s.home, "edge-v2.mp4");
  fs.copyFileSync(CLIP, edgeV2); fs.appendFileSync(edgeV2, Buffer.alloc(41));
  await claudeRequest(s.home, { path: edgeV2, previous: reviewIdFor(edge) });
  await until(async () => (await text(page, "#readyText")).startsWith("New version of edge.mp4"), 4000);
  await sleep(300);
  await page.keyboard.type(" and soon");
  check("Claude's new version arriving while you type an answer leaves the question on screen and the reply box under your fingers",
    await until(async () => { const b = await replyBox(); return b.val === "yes, match and soon" && b.ph === "Reply to Claude…" && b.send === "Send reply"; }, 2000)
      && (await stepsNow()) === "Claude needs you | Should the end card match?" && (await page.evaluate(() => document.activeElement.id)) === "msgText"
      && !(await page.evaluate((k) => localStorage.getItem(k) || "", "fn:msg:" + path.basename(edgeDir))).includes("soon"),
    `${JSON.stringify(await replyBox())} / ${await stepsNow()} / focus ${await page.evaluate(() => document.activeElement.id)}`);
  { const n = await nSent(); await page.click("#sendBtn"); await until(async () => (await nSent()) === n + 1, 3000); }
  check("Sent, it goes as the answer to the question you were answering",
    (await lastSent()).includes("You asked: “Should the end card match?”") && (await lastSent()).includes("Their answer:\nyes, match and soon"), await lastSent());
  // With the notes hidden and a new version of this video waiting, the notes button says so, not that Claude needs you.
  await page.keyboard.press("Meta+b");
  check("With the notes hidden and a new version waiting for this video, the notes button reads Show notes · new version ready (⌘B)",
    await until(async () => (await page.getAttribute("#focusBtn", "title")) === "Show notes · new version ready (⌘B)", 2000), await page.getAttribute("#focusBtn", "title"));
  await page.keyboard.press("Meta+b");
  await page.click("#readyX");
  check("× on the ready bar says what it did and how to get the version back",
    await until(async () => /^\S+\.mp4 dismissed\. Open it any time with Open video…$/.test(await text(page, "#toast")), 2000), await text(page, "#toast"));
  // ⌘B while typing in the message box: hiding the notes gives the keyboard to the player; showing them gives it back.
  await page.click("#msgText");
  await page.keyboard.type("abc");
  await page.keyboard.press("Meta+b");
  const focusNow = () => page.evaluate(() => document.activeElement && (document.activeElement.id || document.activeElement.tagName));
  check("⌘B while typing in the message box hides the notes and gives the keyboard to the player",
    await until(async () => !(await visible(page, "#side")) && (await focusNow()) === "stage", 2000), await focusNow());
  await page.keyboard.press("Meta+b");
  await page.keyboard.type("d");
  check("⌘B again shows the notes and puts the keyboard back in the message box",
    await until(async () => (await visible(page, "#side")) && (await focusNow()) === "msgText", 2000) && (await page.inputValue("#msgText")) === "abcd", `${await focusNow()} / ${await page.inputValue("#msgText")}`);
  await page.fill("#msgText", "");
  // A note written in the note field but not added yet counts: Send names it, and adds it first.
  await page.click("#cText");
  await page.keyboard.type("   ");
  check("A note field with only spaces doesn't turn Send on", await page.isDisabled("#sendBtn"), await text(page, "#sendBtn"));
  await page.keyboard.type("written, not added");
  check("A note written but not added turns Send on, and the label says it's the note you're writing", await until(async () => (await text(page, "#sendBtn")) === "Send the note you're writing" && !(await page.isDisabled("#sendBtn")), 2000), await text(page, "#sendBtn"));
  { const n = await nSent(); const notes = await noteCount(page); await page.click("#sendBtn");
    check("Send adds the written note first, then sends it",
      await until(async () => (await nSent()) === n + 1 && (await noteCount(page)) === notes + 1, 4000) && /\[new\] .*written, not added/.test(await lastSent()), await lastSent()); }
  // Return on a note pinned to another frame, then Send at once: the note being saved goes with the Send.
  await page.evaluate(() => { document.getElementById("v").currentTime = 0.5; });
  await sleep(200);
  await page.click("#cText");
  await page.keyboard.type("saved just before Send");
  await page.evaluate(() => { document.getElementById("v").currentTime = 3.5; });
  await sleep(200);
  await page.focus("#cText");
  { const n = await nSent(); await page.keyboard.press("Enter"); await page.click("#sendBtn");
    check("Return then Send at once: the note still being saved goes with that Send",
      await until(async () => (await nSent()) === n + 1, 4000) && (await lastSent()).includes("saved just before Send"), await lastSent()); }
  // Whatever goes wrong inside a Send, it ends. A damaged review.json no longer reaches it (it opens as unreadable), so the
  // test breaks the text measuring the comment uses, as any failure inside building the comment would.
  const textless = path.join(s.home, "textless.mp4");
  fs.copyFileSync(CLIP, textless); fs.appendFileSync(textless, Buffer.alloc(48));
  const textlessDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(textless));
  await openVideo(page, textless);
  await typedNote(page, "a real note");
  await until(async () => (await text(page, "#sendBtn")) === "Send 1 note", 3000);
  const label = await text(page, "#sendBtn"), nb = await nSent();
  await page.evaluate(() => { window.__TE = window.TextEncoder; window.TextEncoder = class { encode() { throw new Error("broken on purpose"); } }; });
  await page.click("#sendBtn");
  const ended = await until(async () => (await text(page, "#routeFail")) === "Something went wrong. Not sent." && (await text(page, "#sendBtn")) === label && !(await page.isDisabled("#sendBtn")), 3000);
  await page.evaluate(() => { window.TextEncoder = window.__TE; });
  check("A Send that breaks inside ends: the line says it wasn't sent, Send comes back as it was, and no note is marked sent",
    ended && (await nSent()) === nb && (await page.locator("#noteList .sentmark").count()) === 0,
    `${await text(page, "#routeFail")} / ${await text(page, "#sendBtn")} / ${await nSent()} sent`);
  await sleep(500);
  await page.reload();
  await openVideo(page, textless);
  await sleep(500);
  check("After a reload it still isn't shown as sent", (await text(page, "#sendBtn")) === "Send 1 note" && (await page.locator("#noteList .sentmark").count()) === 0 && !readJSON(path.join(textlessDir, "review.json"))?.lastSent,
    `${await text(page, "#sendBtn")} / lastSent ${JSON.stringify(readJSON(path.join(textlessDir, "review.json"))?.lastSent)}`);
  check("No script errors in the send-edges session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13d4. Sending again after a change ================= */
  section = "Send changes";
  s = await session("changes", { access: "granted" });
  page = s.page;
  const chg = path.join(s.home, "chg.mp4");
  fs.copyFileSync(CLIP, chg);
  const chgDir = path.join(s.home, ".spotframe/reviews", reviewIdFor(chg));
  const sendLabel = async () => (await text(page, "#sendBtn")) + ((await page.isDisabled("#sendBtn")) ? " (off)" : "");
  const sendNow = async () => { const n = (await comments(page)).length; await page.click("#sendBtn", { timeout: 2000 }).catch(() => {}); return until(async () => (await comments(page))[n], 3000); };
  const noteLi = async (i) => { const li = page.locator("#noteList > li").nth(i); await li.hover(); return li; };
  const editNote = async (i, words) => { const li = await noteLi(i); await li.locator('button[aria-label="Edit note"]').click(); await li.locator("textarea").fill(words); await li.locator("textarea").press("Enter"); };
  const deleteNote = async (i) => { const li = await noteLi(i); await li.locator('button[aria-label="Delete note"]').click(); await confirmDialog(page); await page.click("#cfOk"); };
  const noteLine = (c, words) => (c || "").split("\n").find((l) => l.startsWith("- ") && l.includes(words)) || "";
  const claudeSends = (file, previous) => claudeRequest(s.home, { path: file, previous });
  const [chg2, fx, fx2, fx3] = ["chg-v2.mp4", "fix.mp4", "fix-v2.mp4", "fix-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); return f; });
  await openVideo(page, chg);
  await noteAt(0.5, "one"); await noteAt(1.5, "two"); await noteAt(2.5, "three");
  await sendNow();
  // Before Claude has reported on the first Send: a note is reworded and another added.
  await editNote(0, "one, reworded");
  check("After a Send, editing a note turns Send back on as Send 1 changed note", await until(async () => (await sendLabel()) === "Send 1 changed note", 2000), await sendLabel());
  { const tag = () => page.evaluate(() => [...document.querySelectorAll("#noteList .notsent")].map((t) => t.textContent + " | " + t.title));
    check("A note sent before and edited since is tagged Changed, not Not sent: Claude has its earlier words",
      await until(async () => JSON.stringify(await tag()) === JSON.stringify(["Changed | Your change to this note isn't sent yet"]), 2000), JSON.stringify(await tag())); }
  await noteAt(3.2, "four");
  let again = await sendNow();
  check("A second Send marks the note edited since the first [edited], the new one [new], and no other",
    noteLine(again, "one, reworded").startsWith("- [edited] ") && noteLine(again, "four").startsWith("- [new] ") && noteLine(again, "two").startsWith("- 00:"), again);
  check("Its top lines count both, and don't say Claude has the rest when Claude never reported on the first Send",
    !!again && again.includes("\n1 note is new and 1 is edited since the last Send, marked [new] and [edited].\n") && !again.includes("You already have the rest"), again);
  // Claude reports on that Send; then one note is deleted and another reworded.
  fs.writeFileSync(path.join(chgDir, "progress.json"), JSON.stringify({ step: "received", detail: "Read 4 notes" }));
  await until(async () => (await stepsNow()) === "Claude has it | Read 4 notes", 3000);
  await deleteNote(1);
  check("After a Send, deleting a note leaves Send on as Send 1 deleted note", await until(async () => (await sendLabel()) === "Send 1 deleted note", 2000), await sendLabel());
  // Claude's new version arrives while the deletion is unsent: it waits in the bar, and Open there asks about that
  // change, not about checks.
  await claudeSends(chg2, reviewIdFor(chg));
  check("Claude's new version while a deletion is unsent waits in the bar", await until(async () => (await text(page, "#readyText")).startsWith("New version of chg.mp4"), 3000) && !(await visible(page, "#confirm")), await text(page, "#readyText"));
  await page.click("#readyBtn");
  const delDlg = await confirmDialog(page);
  check("Open on it while a deletion is unsent names it, as Send does, and offers to send it first",
    delDlg && delDlg.body === "You have 1 deleted note you haven't sent. It stays saved with this version and comes back when you open it again. Not now leaves the new version in the bar." && JSON.stringify(delDlg.buttons) === JSON.stringify(["Not now", "Send 1 deleted note first", "Open new version"]), JSON.stringify(delDlg));
  if (delDlg) await page.click("#cfCancel");
  await editNote(1, "three, reworded");
  again = await sendNow();
  check("The next Send lists the deleted note as withdrawn, with its timecode",
    !!again && /\nWithdrawn since the last Send[^\n]*:\n- 00:00:01:15: two\n/.test(again) && noteLine(again, "four").startsWith("- 00:"), again);
  check("After the withdrawn notes, it says how many there are, and the notes still wanted follow under their own heading",
    !!again && /\nWithdrawn since the last Send: 1 note \([^\n]*\):\n- 00:00:01:15: two\nNotes[^\n]*:\n- /.test(again), again);
  check("With Claude on the round, it says Claude has the rest and to make the changes in that round",
    !!again && again.includes("\n1 note is edited since the last Send, marked [edited]. You already have the rest: make these changes in the round you're on.\n"), again);
  // Clear all after a Send: no notes are left, and the withdrawal can still go out.
  await page.click("#clearBtn");
  await confirmDialog(page);
  await page.click("#cfOk");
  check("After a Send, Clear all leaves Send on as Send 3 deleted notes, with no notes left",
    await until(async () => (await noteCount(page)) === 0 && (await sendLabel()) === "Send 3 deleted notes", 2000), `${await noteCount(page)} notes / ${await sendLabel()}`);
  again = await sendNow();
  check("That Send tells Claude every note was withdrawn",
    !!again && again.startsWith("Spotframe review of chg.mp4: 0 notes") && /\nWithdrawn since the last Send[^\n]*:\n- 00:00:00:15: one, reworded\n- 00:00:02:15: three, reworded\n- 00:00:03:06: four\n/.test(again), again);
  check("Once the withdrawal is sent, Send is off again", await until(async () => (await sendLabel()).startsWith("Sent ✓") && (await sendLabel()).endsWith("(off)"), 2000), await sendLabel());
  // Checks on a new version, when a second render of the same round arrives.
  await openVideo(page, fx);
  await onScreen(fx);
  await noteAt(0.5, "b one"); await noteAt(1.5, "b two");
  await sendNow();
  // A note edited and put back as it was has nothing new to send.
  await editNote(1, "b two, for a moment");
  await until(async () => (await sendLabel()) === "Send 1 changed note", 2000);
  await editNote(1, "b two");
  check("A note edited after a Send and put back as it was leaves Send as Sent",
    await until(async () => (await sendLabel()).startsWith("Sent ✓") && (await sendLabel()).endsWith("(off)"), 2000), await sendLabel());
  // Everything is sent, so Send is off. Typing in a note's edit box is a change: Send comes back on, and sends what was typed.
  await (await noteLi(0)).locator('button[aria-label="Edit note"]').click();
  await page.keyboard.type(", louder");
  check("With everything sent, typing in a note's edit box turns Send back on as Send 1 changed note", await until(async () => (await sendLabel()) === "Send 1 changed note", 2000), await sendLabel());
  again = await sendNow();
  check("That Send sends the text typed in the edit box, marked [edited]", noteLine(again, "b one, louder").startsWith("- [edited] "), String(again));
  if (await page.locator("#noteList textarea").count()) await page.locator("#noteList textarea").press("Escape");
  // A note added and deleted again leaves nothing to send, and Claude's new version opens without asking about it.
  await noteAt(2.5, "there and gone");
  await until(async () => (await sendLabel()) === "Send 1 new note", 2000);
  await deleteNote(2);
  check("A note added after a Send and deleted again leaves Send as Sent",
    await until(async () => (await noteCount(page)) === 2 && (await sendLabel()).startsWith("Sent ✓") && (await sendLabel()).endsWith("(off)"), 2000), await sendLabel());
  await claudeSends(fx2, reviewIdFor(fx));
  check("Then Claude's new version opens without asking about unsent changes",
    await onScreen(fx2) && !(await visible(page, "#confirm")), `dialog: ${await text(page, "#cfBody")}`);
  if (await visible(page, "#confirm")) { await page.click("#cfOk"); await onScreen(fx2); }
  await until(async () => (await page.locator("#prevList > li").count()) === 2, 3000);
  await page.locator("#prevList > li").nth(0).locator("button.fix").click();
  await until(async () => (await sendLabel()) === "Check the last render's notes (off)", 2000);
  await claudeSends(fx3, reviewIdFor(fx));
  await until(async () => (await text(page, "#readyText")).startsWith("New version of fix.mp4"), 3000);
  await page.click("#readyBtn");
  const midChecks = await confirmDialog(page);
  check("Claude's new version part-way through the checks waits in the bar; Open there asks, with no Send button while Send itself is off",
    midChecks && midChecks.body === "Your marks on the last render haven't been sent. They stay saved with this version. Not now leaves the new version in the bar." && JSON.stringify(midChecks.buttons) === JSON.stringify(["Not now", "Open new version"]), JSON.stringify(midChecks));
  if (midChecks) await page.click("#cfCancel");
  await page.locator("#prevList > li").nth(1).locator("button.fix").click();
  await until(async () => (await sendLabel()) === "All fixed ✓ (off)", 2000);
  await claudeSends(fx3, reviewIdFor(fx));
  check("With every earlier note marked Fixed and nothing new, Claude's new version opens without asking",
    await onScreen(fx3) && !(await visible(page, "#confirm")), `on screen ${await page.evaluate(() => document.getElementById("fileLabel").title)}, dialog: ${await text(page, "#cfBody")}`);
  if (await visible(page, "#confirm")) await page.click("#cfCancel");
  // A re-render saved over the same file, opened with a note still unsent on the version it replaces.
  const same = path.join(s.home, "same.mp4");
  fs.copyFileSync(CLIP, same);
  const sameId = reviewIdFor(same);
  await openVideo(page, same);
  await onScreen(same);
  await noteAt(0.5, "sent before the re-render");
  await sendNow();
  await noteAt(1.5, "written while Claude renders");
  await page.fill("#msgText", "and keep the colours");
  await page.focus("#stage");
  fs.appendFileSync(same, Buffer.alloc(24));
  await claudeSends(same, sameId);
  await until(async () => (await text(page, "#readyText")).startsWith("New version of same.mp4"), 3000);
  await page.click("#readyBtn");
  const sameDlg = await confirmDialog(page);
  check("Opening a re-render saved over the same file says the unsent note and message come along to it, not that they stay",
    sameDlg?.body === "You have 1 new note and a message you haven't sent. They come along to the new version, the note as a new note. Not now leaves the new version in the bar.", JSON.stringify(sameDlg));
  if (sameDlg) await page.click("#cfOk");
  await until(async () => (await page.locator("#prevList > li").count()) === 1, 4000);
  check("A re-render saved over the same file brings the note never sent along as a new note, with its picture, not under Last render, and the message too",
    await until(async () => JSON.stringify(await page.$$eval("#noteList > li p", (ps) => ps.map((p) => p.textContent))) === JSON.stringify(["written while Claude renders"])
      && (await page.$eval("#noteList > li img", (i) => i.naturalWidth > 0)) && (await page.inputValue("#msgText")) === "and keep the colours", 3000),
    JSON.stringify(await page.$$eval("#noteList > li p", (ps) => ps.map((p) => p.textContent))));
  await page.click("#swBtn");
  const sameRows = async () => (await swRows()).filter((r) => r.startsWith("same.mp4"));
  check("A re-render saved over the same file doesn't leave the version it replaced in the switcher",
    await until(async () => JSON.stringify(await sameRows()) === JSON.stringify(["same.mp4 | On screen · 1 note and a message not sent · 1 note to check"]), 2500), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  // A message typed and not sent counts as unsent, as Send counts it: Open on Claude's new version asks, and offers to send it first.
  const [mv, mv2] = ["msgv.mp4", "msgv-v2.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 7)); return f; });
  await openVideo(page, mv);
  await onScreen(mv);
  await noteAt(0.5, "sent with no message");
  await sendNow();
  await page.fill("#msgText", "calmer overall");
  await page.focus("#stage");
  await claudeSends(mv2, reviewIdFor(mv));
  await until(async () => (await text(page, "#readyText")).startsWith("New version of msgv.mp4"), 3000);
  await page.click("#readyBtn");
  const msgDlg = await confirmDialog(page);
  check("Open on Claude's new version with a message typed and not sent asks, names the message as Send does, and offers to send it first",
    msgDlg && msgDlg.body === "You have a message you haven't sent. It stays saved with this version and comes back when you open it again. Not now leaves the new version in the bar." && JSON.stringify(msgDlg.buttons) === JSON.stringify(["Not now", "Send message first", "Open new version"]), JSON.stringify(msgDlg));
  if (msgDlg) {
    const n = (await comments(page)).length;
    await page.click("#cfSend");
    check("Send message first sends the message, then opens the new version",
      await until(async () => ((await comments(page))[n] || "").includes("Message from the reviewer:\ncalmer overall"), 3000) && await onScreen(mv2), String((await comments(page))[n]));
  }
  // A video left with only a mark or a message unsent stays under Yours, in the words Send's label uses.
  await until(async () => (await page.locator("#prevList > li").count()) === 1, 3000);
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await until(async () => (await sendLabel()) === "Send 1 note back", 2000);
  const [aw1, aw2] = ["away-one.mp4", "away-two.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 9)); return f; });
  await openVideo(page, aw1);
  await onScreen(aw1);
  await page.fill("#msgText", "slower overall");
  await openVideo(page, aw2);
  await onScreen(aw2);
  await page.click("#swBtn");
  check("Videos left with only a Still wrong mark or a message unsent stay under Yours, saying what isn't sent",
    await until(async () => { const r = await swRows(); return r.includes("msgv-v2.mp4 | 1 Still wrong mark not sent") && r.includes("away-one.mp4 | message not sent"); }, 2500), JSON.stringify(await swRows()));
  await page.keyboard.press("Escape");
  // A reply typed and not sent is named as a reply when an open asks, in Send's words. v2 sends notes of its own and
  // Claude asks about them; meanwhile Claude renders again for v1's review, and that version waits in the bar.
  const [rv, rv2, rv3] = ["reply.mp4", "reply-v2.mp4", "reply-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 11)); return f; });
  await openVideo(page, rv);
  await onScreen(rv);
  await noteAt(0.5, "reply round note");
  await sendNow();
  await claudeSends(rv2, reviewIdFor(rv));
  await onScreen(rv2);
  await noteAt(1.5, "a note on v2");
  await sendNow();
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(rv2), "progress.json"), JSON.stringify({ step: "error", detail: "Round or square?" }));
  await until(async () => (await page.getAttribute("#msgText", "placeholder")) === "Reply to Claude…", 3000);
  await page.fill("#msgText", "square");
  await page.focus("#stage");
  await claudeSends(rv3, reviewIdFor(rv));
  await until(async () => (await text(page, "#readyText")).startsWith("New version of reply.mp4"), 3000);
  await page.click("#readyBtn");
  const replyDlg = await confirmDialog(page);
  check("Open with a reply typed and not sent names it as a reply to Claude and offers Send reply first",
    replyDlg && replyDlg.body === "You have a reply to Claude you haven't sent. It stays saved with this version and comes back when you open it again. Not now leaves the new version in the bar."
      && JSON.stringify(replyDlg.buttons) === JSON.stringify(["Not now", "Send reply first", "Open new version"]), JSON.stringify(replyDlg));
  if (replyDlg) await page.click("#cfCancel");
  // Claude's new version while a note is half written waits in the bar: Open there offers to keep the note, and its
  // Send says what Send says.
  const [lv, lv2, lv3] = ["lv.mp4", "lv-v2.mp4", "lv-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 8)); return f; });
  await openVideo(page, lv);
  await onScreen(lv);
  await noteAt(0.5, "lv one");
  await sendNow();
  await claudeSends(lv2, reviewIdFor(lv));
  await onScreen(lv2);
  await until(async () => (await page.locator("#prevList > li").count()) === 1, 3000);
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await noteAt(1.5, "lv new");
  await until(async () => !(await page.isDisabled("#sendBtn")), 2000);
  const lvLabel = await text(page, "#sendBtn");
  check("A new note and a Still wrong mark: Send 1 note + 1 still wrong", lvLabel === "Send 1 note + 1 still wrong", lvLabel);
  await page.click("#cText");
  await page.keyboard.type("half kept");
  await claudeSends(lv3, reviewIdFor(lv2));
  await until(async () => (await text(page, "#readyText")).startsWith("New version of lv"), 3000);
  await page.click("#readyBtn");
  const keepDlg = await confirmDialog(page);
  // Send would add the half-written note too, so the dialog first offers only to add it: then it asks again, offering Send.
  check("With a note half written, Open on Claude's new version offers to add it first, and offers Send once it is added",
    !!keepDlg && JSON.stringify(keepDlg.buttons) === JSON.stringify(["Not now", "Add note first", "Open new version"]), `${lvLabel} / ${JSON.stringify(keepDlg)}`);
  await page.click("#cfAdd").catch(() => {});
  await until(async () => (await noteCount(page)) === 2, 3000);
  await sleep(300);
  const keptDlg = await confirmDialog(page);
  check("Add note first saves the note, then asks again with what is now unsent, naming what its Send button names",
    (await noteCount(page)) === 2 && !!keptDlg && keptDlg.body.startsWith("You have 2 notes and 1 Still wrong mark you haven't sent. They stay saved") && JSON.stringify(keptDlg.buttons) === JSON.stringify(["Not now", (await text(page, "#sendBtn")) + " first", "Open new version"]),
    `${await noteCount(page)} notes / ${JSON.stringify(keptDlg)}`);
  if (await visible(page, "#confirm")) await page.click("#cfCancel");
  // A long review, sent once: a later Send puts the notes changed since first, inside what the comment channel takes,
  // and review.json says which they are.
  const tcAt = (t) => { const f = Math.round(t * 30); return `00:00:${String(Math.floor(f / 30)).padStart(2, "0")}:${String(f % 30).padStart(2, "0")}`; };
  const seedReview = (file, edited) => {
    const notes = Array.from({ length: 45 }, (_, i) => { const t = +(0.05 + i * 0.08).toFixed(3); return { id: `seed${i + 1}`, t, tc: tcAt(t), rect: null, text: `Note ${i + 1}: the title card typography should be heavier and the kerning tighter here`, frame: `frames/seed${i + 1}.jpg` }; });
    const lastSent = { notes: notes.map((n) => ({ id: n.id, tc: n.tc, text: n.text.slice(0, 40), sig: edited ? "older words" : JSON.stringify([n.t, n.rect, n.text]) })), checks: {} };
    const dir = path.join(s.home, ".spotframe/reviews", reviewIdFor(file));
    fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
    fs.writeFileSync(path.join(dir, "review.json"), JSON.stringify({ version: 1, notes, previous: null, carried: [], sentAt: Date.now() - 60000, lastSent, message: null }));
    return dir;
  };
  const [many, manyAll] = ["many.mp4", "many-all.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 9)); return f; });
  const manyDir = seedReview(many, false);
  await openVideo(page, many);
  await onScreen(many);
  await until(async () => (await noteCount(page)) === 45, 4000);
  await noteAt(3.95, "NEW at the end: fade out slower");
  await editNote(43, "Note 44 EDITED: make it red");
  await sleep(300);
  const long = await sendNow();
  const listed = (long || "").split("\n").filter((l) => l.startsWith("- "));
  check("On a long review, a later Send lists the new and the edited note before the rest, inside the 4 KiB the comment channel takes",
    !!long && Buffer.byteLength(long) <= 4096 && listed.slice(0, 2).some((l) => /^- \[new\] .*NEW at the end/.test(l)) && listed.slice(0, 2).some((l) => /^- \[edited\] .*Note 44 EDITED/.test(l)), String(long));
  const manySent = readJSON(path.join(manyDir, "review.json"))?.lastSent?.changes;
  check("review.json says which notes that Send changed",
    !!manySent && manySent.new.length === 1 && JSON.stringify(manySent.edited) === JSON.stringify(["seed44"]) && manySent.withdrawn.length === 0, JSON.stringify(manySent));
  // More changed notes than the comment can hold: it says how many more, and where review.json has them.
  const manyAllDir = seedReview(manyAll, true);
  await openVideo(page, manyAll);
  await onScreen(manyAll);
  await until(async () => (await noteCount(page)) === 45, 4000);
  const allChanged = await sendNow();
  check("When even the changed notes don't fit, the comment says how many more changed and where review.json lists them",
    !!allChanged && Buffer.byteLength(allChanged) <= 4096 && /\n…and \d+ more edited notes? not listed here: review\.json lists every changed note under lastSent\.changes\.\n/.test(allChanged)
      && readJSON(path.join(manyAllDir, "review.json"))?.lastSent?.changes?.edited.length === 45, String(allChanged));
  // Still wrong, and why: an optional line on the card once Still wrong is chosen, sent with the note and carried on.
  const [rs, rs2, rs3] = ["rs.mp4", "rs-v2.mp4", "rs-v3.mp4"].map((n) => { const f = path.join(s.home, n); fs.copyFileSync(CLIP, f); fs.appendFileSync(f, Buffer.alloc(n.length * 11)); return f; });
  await openVideo(page, rs);
  await onScreen(rs);
  await noteAt(0.5, "sky too orange"); await noteAt(1.5, "logo too small");
  await sendNow();
  // A Send that only withdraws a note, once Claude has the review: the note left is listed as one it already has.
  fs.writeFileSync(path.join(s.home, ".spotframe/reviews", reviewIdFor(rs), "progress.json"), JSON.stringify({ step: "received", detail: "Read 2 notes" }));
  await until(async () => (await stepsNow()) === "Claude has it | Read 2 notes", 3000);
  await deleteNote(1);
  const rsGone = await sendNow();
  check("A Send that only withdraws a note says the notes left are unchanged and Claude has them already",
    !!rsGone && /\nWithdrawn since the last Send: 1 note [^\n]*:\n- 00:00:01:15: logo too small\nNotes \(unchanged since the last Send: you have them already\):\n- 00:00:00:15 whole frame: sky too orange\n/.test(rsGone), String(rsGone));
  await claudeSends(rs2, reviewIdFor(rs));
  await onScreen(rs2);
  await until(async () => (await page.locator("#prevList > li").count()) === 1, 3000);
  const card = (i) => page.locator("#prevList > li").nth(i);
  const why = (i) => card(i).locator("textarea.why");
  check("Before Still wrong is chosen, a Last render card has no reason field", (await page.locator("#prevList textarea.why").count()) === 0, await page.locator("#prevList textarea.why").count());
  await card(0).locator("button.wrong").click();
  check("Choosing Still wrong shows one optional line for what's still wrong",
    await until(async () => (await why(0).count()) === 1 && (await why(0).getAttribute("placeholder")) === "What's still wrong?", 2000) && (await page.locator("#prevList textarea.why").count()) === 1,
    await page.locator("#prevList textarea.why").count());
  await why(0).click();
  await page.keyboard.type("still orange near the horizon");
  await page.keyboard.press("Enter");
  const rsReview = () => readJSON(path.join(s.home, ".spotframe/reviews", reviewIdFor(rs2), "review.json"));
  check("Return saves the reason with the mark, and the card shows it",
    await until(() => Object.values(rsReview()?.previous?.reasons || {})[0] === "still orange near the horizon", 2000)
      && (await why(0).inputValue()) === "still orange near the horizon" && !(await why(0).evaluate((e) => e === document.activeElement)), JSON.stringify(rsReview()?.previous));
  let rsSent = await sendNow();
  check("The note goes back to Claude with what is still wrong now",
    !!rsSent && /\nStill wrong, redo these[^\n]*:\n- 00:00:00:15 whole frame: sky too orange\n  Now: still orange near the horizon\n/.test(rsSent), String(rsSent));
  // A reason changed after that Send is unsent; leaving the field saves it.
  await why(0).fill("orange only in the last second");
  await page.click("#prevCount");
  check("Leaving the field saves a changed reason, and Send turns back on for it",
    await until(async () => !(await page.isDisabled("#sendBtn")), 2000) && Object.values(rsReview()?.previous?.reasons || {})[0] === "orange only in the last second", `${await sendLabel()} / ${JSON.stringify(rsReview()?.previous)}`);
  check("A reason changed after a Send reads as a changed mark: Send 1 changed mark", (await sendLabel()) === "Send 1 changed mark", await sendLabel());
  rsSent = await sendNow();
  check("That Send gives the new reason, marked as changed since the last Send",
    !!rsSent && /\n- \[changed\] 00:00:00:15 whole frame: sky too orange\n  Now: orange only in the last second\n/.test(rsSent), String(rsSent));
  // A reason counts and is kept as it is typed, before the field is left; Esc puts back what was there when it was entered.
  await why(0).click();
  await why(0).evaluate((e) => e.setSelectionRange(e.value.length, e.value.length));
  await page.keyboard.type(" and the sea");
  check("A reason being typed counts at once: Send turns on while the field still has the keyboard, and the reason is already saved",
    await until(async () => (await sendLabel()) === "Send 1 changed mark" && Object.values(rsReview()?.previous?.reasons || {})[0] === "orange only in the last second and the sea", 2000)
      && (await why(0).evaluate((e) => e === document.activeElement)), `${await sendLabel()} / ${JSON.stringify(rsReview()?.previous?.reasons)}`);
  await page.keyboard.press("Escape");
  check("Esc puts back the reason as it was when the field was entered, and Send has nothing to send again",
    await until(async () => (await why(0).inputValue()) === "orange only in the last second" && (await sendLabel()).startsWith("Sent ✓") && Object.values(rsReview()?.previous?.reasons || {})[0] === "orange only in the last second", 2000),
    `${await why(0).inputValue()} / ${await sendLabel()} / ${JSON.stringify(rsReview()?.previous?.reasons)}`);
  // Fixed takes the reason away.
  await card(0).locator("button.fix").click();
  check("Choosing Fixed removes the reason field and the saved reason",
    await until(async () => (await page.locator("#prevList textarea.why").count()) === 0 && !Object.keys(rsReview()?.previous?.reasons || {}).length, 2000), JSON.stringify(rsReview()?.previous));
  await card(0).locator("button.wrong").click();
  await until(async () => (await why(0).count()) === 1, 2000);
  // A reason longer than the comment can carry stops where it would be cut.
  const longWhy = "still orange " + "near the horizon and over the boats ".repeat(12);
  await why(0).fill(longWhy);
  const whyTyped = await why(0).inputValue();
  check("The reason field stops at what the comment can carry (300 bytes) instead of cutting it silently",
    Buffer.byteLength(whyTyped) <= 300 && Buffer.byteLength(whyTyped) > 280 && longWhy.startsWith(whyTyped), `${Buffer.byteLength(whyTyped)} bytes`);
  await why(0).press("Enter");
  await until(() => (Object.values(rsReview()?.previous?.reasons || {})[0] || "").startsWith("still orange near"), 2000);
  await sendNow();
  // The next version lists the note as still wrong in v2, with the reason under it.
  await claudeSends(rs3, reviewIdFor(rs2));
  await onScreen(rs3);
  const carriedCard = () => page.evaluate(() => [...document.querySelectorAll("#prevList > li")].map((l) => l.innerText.replace(/\s+/g, " ")).find((t) => t.includes("sky too orange")) || "");
  check("On the next version the note says it was still wrong in v2, and what was wrong",
    await until(async () => /Still wrong in v2 still orange/.test(await carriedCard()), 3000)
      && (rsReview()?.carried?.find((n) => n.text === "sky too orange")?.seen?.reason || "").startsWith("still orange near"), await carriedCard());
  const seenWhy = () => page.evaluate(() => { const e = document.querySelector("#prevList .seenwhy"); return e && { h: e.clientHeight, full: e.scrollHeight, title: e.title, line: parseFloat(getComputedStyle(e).lineHeight) }; });
  check("A long reason carried to the next version is clamped to three lines like a long note, with the full text on hover",
    await until(async () => { const w = await seenWhy(); return !!w && w.h <= w.line * 3 + 1 && w.full > w.h && w.title.startsWith("still orange near"); }, 2000), JSON.stringify(await seenWhy()));
  check("No script errors in the send-changes session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13e. Clearing old reviews ================= */
  section = "Old reviews";
  s = await session("old", { access: "granted" });
  page = s.page;
  const mkReview = (id, daysOld, copy, data = {}) => {
    const dir = path.join(s.home, ".spotframe/reviews", id);
    fs.mkdirSync(path.join(dir, "frames"), { recursive: true });
    fs.writeFileSync(path.join(dir, "review.json"), JSON.stringify(data));
    fs.writeFileSync(path.join(dir, "frames/n1.jpg"), Buffer.alloc(300000));
    if (copy) { fs.mkdirSync(path.join(s.home, ".spotframe/copies"), { recursive: true }); fs.writeFileSync(path.join(s.home, ".spotframe/copies", id + ".mp4"), Buffer.alloc(2000000)); }
    const when = new Date(Date.now() - daysOld * 864e5);
    for (const f of [path.join(dir, "review.json"), path.join(dir, "frames/n1.jpg")]) fs.utimesSync(f, when, when);
  };
  mkReview("dropped-abc", 45, true); mkReview("older-def", 31, false); mkReview("recent-ghi", 3, false);
  await until(() => sfState(page, "appMenu"), 3000);
  await clickMenu(page, ["File", "Clear Old Reviews…"]);
  const od = await confirmDialog(page);
  check("Clear Old Reviews… says how many reviews older than 30 days and how much space",
    od && od.title === "Clear 2 old reviews?" && od.body === "2 reviews you haven't changed in 30 days, with their frame pictures and playable copies: 3 MB. They move to the Trash, so you can still get them back."
      && JSON.stringify(od.buttons) === JSON.stringify(["Cancel", "Move to Trash"]), JSON.stringify(od));
  check("Clear Old Reviews… doesn't put the focus on Cancel, so it doesn't look like a second main button", await page.evaluate(() => document.activeElement && document.activeElement.id !== "cfCancel"));
  await page.click("#cfOk");
  const trashed = await until(async () => { const t = await sfState(page, "trashed"); return t && t.length === 3 ? t : null; }, 3000);
  check("Move to Trash trashes those reviews and their playable copies, and keeps recent ones",
    !!trashed && ["~/.spotframe/reviews/dropped-abc", "~/.spotframe/copies/dropped-abc.mp4", "~/.spotframe/reviews/older-def"].every((p) => trashed.includes(p)) && !trashed.some((p) => p.includes("recent-ghi")),
    JSON.stringify(await sfState(page, "trashed")));
  // Old reviews still in use: the one a new version on screen answers, one that holds the picture of a note carried
  // from an earlier round, and one whose video waits under Yours with a note not sent.
  const oldNote = (id) => ({ id, t: 1, tc: "00:00:01:00", rect: null, text: "note " + id, frame: `frames/${id}.jpg`, createdAt: "2026-01-01T00:00:00.000Z" });
  mkReview("answered-old", 45, false, { notes: [oldNote("n1")], carried: [{ ...oldNote("n0"), from: "carried-old" }], lastSent: { notes: [{ id: "n1", tc: "00:00:01:00", text: "note n1", sig: JSON.stringify([1, null, "note n1"]) }], checks: {} } });
  mkReview("carried-old", 45, false); mkReview("waiting-old", 45, false);
  await page.evaluate(() => localStorage.setItem("fn:pending", JSON.stringify({ "waiting-old": { name: "waiting.mp4", path: "/nowhere/waiting.mp4", unsent: "1 note not sent", check: 0, answers: null, at: Date.now() } })));
  const inUse = path.join(s.home, "in-use-v2.mp4");
  fs.copyFileSync(CLIP, inUse);
  await claudeRequest(s.home, { path: inUse, previous: "answered-old" });
  await until(async () => (await page.locator("#prevList > li").count()) === 2, 5000);
  await clickMenu(page, ["File", "Clear Old Reviews…"]);
  const od2 = await confirmDialog(page);
  check("Clear Old Reviews keeps old reviews still in use: the one under Last render, one with a carried note's picture, and a video waiting under Yours",
    od2 && od2.title === "Clear 2 old reviews?", JSON.stringify(od2));
  if (od2) await page.click("#cfCancel");
  check("No script errors in the old-reviews session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13f. Every key on the shortcuts sheet ================= */
  section = "Keyboard shortcuts";
  s = await session("keys", { access: "granted" });
  page = s.page;
  await openVideo(page, CLIP);
  await typedNote(page, "keys note");
  await until(async () => !(await page.isDisabled("#sendBtn")), 3000);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length === 1, 3000);
  const keysV2 = path.join(s.home, "keys-v2.mp4");
  fs.copyFileSync(CLIP, keysV2); fs.appendFileSync(keysV2, Buffer.alloc(8));
  await claudeRequest(s.home, { path: keysV2, previous: reviewIdFor(CLIP) });
  await until(async () => (await page.locator("#prevList > li").count()) === 1, 5000);
  await clickMenu(page, ["Help", "Keyboard Shortcuts"]);
  await until(() => visible(page, "#keys"), 2000);
  const sheetRows = await page.$$eval("#keysList dt", (dts) => dts.map((dt) => ([...dt.querySelectorAll("kbd")].map((k) => k.textContent).join(" ") || dt.textContent.trim()) + " | " + dt.nextElementSibling.textContent.trim()));
  await page.click("#keysClose");
  // What the sheet says each key does, and a check that it does it.
  const tcNowIs = (want) => until(async () => (await text(page, "#tcNow")) === want, 2000);
  const isPaused = () => page.evaluate(() => document.getElementById("v").paused);
  const atStage = () => page.focus("#stage");
  const KEY_TABLE = [
    ["Space K | Play / pause", async () => { await atStage(); await page.keyboard.press("Space"); const a = await until(async () => !(await isPaused()), 2000); await page.keyboard.press("k"); return a && await until(isPaused, 2000); }],
    ["N | Add a note", async () => { await atStage(); await page.keyboard.press("n"); const ok = await until(() => page.evaluate(() => document.getElementById("frame").classList.contains("drawing")), 2000); await page.keyboard.press("Escape"); return ok; }],
    ["Drag | Box an area on the paused picture", async () => {
      const b = await frameBox(page);
      await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.3); await page.mouse.down(); await page.mouse.move(b.x + b.width * 0.6, b.y + b.height * 0.6, { steps: 6 }); await page.mouse.up();
      const ok = await until(async () => (await text(page, "#cTarget")).startsWith("box"), 2000); await page.keyboard.press("Escape"); return ok; }],
    ["Return | Save the note", async () => { const n = await noteCount(page); await page.click("#cText"); await page.keyboard.type("saved by Return"); await page.keyboard.press("Enter"); return until(async () => (await noteCount(page)) === n + 1, 3000); }],
    ["⇧ Return | New line in a note", async () => { await page.click("#cText"); await page.keyboard.type("a"); await page.keyboard.press("Shift+Enter"); await page.keyboard.type("b"); const ok = (await page.inputValue("#cText")) === "a\nb"; await page.keyboard.press("Escape"); return ok; }],
    ["Esc | Cancel the note, or close a dialog", async () => {
      await page.click("#cText"); await page.keyboard.type("dropped"); await page.keyboard.press("Escape");
      const a = await until(async () => (await page.inputValue("#cText")) === "", 2000);
      await clickMenu(page, ["Help", "Keyboard Shortcuts"]); await until(() => visible(page, "#keys"), 2000); await page.keyboard.press("Escape");
      return a && await until(async () => !(await visible(page, "#keys")), 2000); }],
    [", . | Step one frame", async () => { await page.evaluate(() => { document.getElementById("v").currentTime = 0.5; }); await tcNowIs("00:00:00:15"); await atStage(); await page.keyboard.press("."); const a = await tcNowIs("00:00:00:16"); await page.keyboard.press(","); return a && await tcNowIs("00:00:00:15"); }],
    ["← → | Jump 1s", async () => { await atStage(); await page.keyboard.press("ArrowRight"); const a = await tcNowIs("00:00:01:15"); await page.keyboard.press("ArrowLeft"); return a && await tcNowIs("00:00:00:15"); }],
    ["⇧ ← → | Jump 5s", async () => { await atStage(); await page.keyboard.press("Shift+ArrowRight"); const a = await until(async () => (await text(page, "#tcNow")) >= "00:00:03", 2000); await page.keyboard.press("Shift+ArrowLeft"); return a && await tcNowIs("00:00:00:00"); }],
    ["C | Compare last render", async () => { await page.locator("#prevList > li p").first().click(); await atStage(); await page.keyboard.press("c"); const a = await until(() => visible(page, "#abImg"), 3000); await page.keyboard.press("c"); return a && await until(async () => !(await visible(page, "#abImg")), 2000); }],
    ["⌘ Return | Send, from the message box", async () => { const n = (await comments(page)).length; await page.click("#msgText"); await page.keyboard.type("sent with keys"); await page.keyboard.press("Meta+Enter"); return until(async () => (await comments(page)).length === n + 1, 3000); }],
    ["⌘ O | Open video…", async () => (await menuItem(page, ["File", "Open Video…"]))?.accelerator === "CmdOrCtrl+O"],
    ["⌘ P | Switch video", async () => { await atStage(); await page.keyboard.press("Meta+p"); const a = await until(() => visible(page, "#swPop"), 2000); await page.keyboard.press("Escape"); return a; }],
    ["⌘ ] | Next that needs you", async () => { await atStage(); await page.keyboard.press("Meta+]"); return until(async () => (await text(page, "#toast")) === "Nothing needs you right now.", 2000); }],
    ["⌘ B | Show / hide notes", async () => { await atStage(); await page.keyboard.press("Meta+b"); const a = await until(async () => !(await visible(page, "#side")), 2000); await page.keyboard.press("Meta+b"); return a && await until(() => visible(page, "#side"), 2000); }],
  ];
  check("The Keyboard Shortcuts sheet lists every key the app answers to", JSON.stringify(sheetRows) === JSON.stringify(KEY_TABLE.map((k) => k[0])), JSON.stringify(sheetRows));
  for (const [row, probe] of KEY_TABLE) { const ok = await probe().catch((e) => { console.log(e); return false; }); check(`Shortcuts sheet: ${row.replace(" | ", ": ")}, and it does`, ok); await sleep(300); }
  // In the smallest window the hint bar keeps the shortcuts that matter here (Compare, on a version with a Last render) and drops the generic ones.
  await page.setViewportSize({ width: 960, height: 600 });
  const hintFit = await until(() => page.evaluate(() => {
    const bar = document.querySelector(".hint .hkeys").getBoundingClientRect();
    const spans = [...document.querySelectorAll(".hint .hkeys > span:not([hidden])")].map((e) => { const r = e.getBoundingClientRect(); return [e.textContent.trim(), r.top < bar.bottom - 1 && r.right <= bar.right + 0.5]; });
    return spans.some(([, shown]) => !shown) ? spans : null;
  }), 2000);
  const shownHint = (hintFit || []).filter(([, on]) => on).map(([t]) => t).join(" | "), droppedHint = (hintFit || []).filter(([, on]) => !on).map(([t]) => t);
  check("In a 960 px window the hint bar keeps Compare last render and Hide notes, and drops the generic ones (jumps, frame steps) first",
    /Compare last render/.test(shownHint) && /Hide notes/.test(shownHint) && droppedHint.length > 0 && droppedHint.every((t) => /Jump|Step one frame/.test(t)), JSON.stringify(hintFit));
  await page.setViewportSize({ width: 1360, height: 860 });
  check("No script errors in the shortcuts session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 14. Skill file from Finder ================= */
  section = "Skill file";
  s = await session("skillfile", { access: "granted", pickPath: "/Users/me/skills/demo/SKILL.md" });
  page = s.page;
  await openVideo(page, CLIP);
  await page.click("#skillBtn");
  await page.click("#skillPick");
  check("Choose skill file… uses the Finder dialog and shows the skill", await until(async () => (await text(page, "#skillLabel")) === "Skill · demo"), await text(page, "#skillLabel"));
  await page.click("#skillBtn");
  const fileSkill = await page.evaluate(() => ({ file: document.getElementById("skillFile").textContent, tip: document.getElementById("skillFile").title }));
  check("A skill from a file shows its folder name, with the full path in the tooltip", fileSkill.file === "demo" && fileSkill.tip === "/Users/me/skills/demo/SKILL.md", JSON.stringify(fileSkill));
  check("Before Claude Code is set up, the skill menu keeps its setup row", await visible(page, "#guideRow"), await text(page, "#guideRow"));
  check("With a skill attached, the menu offers Remove skill", (await visible(page, "#skillNone")) && (await text(page, "#skillNone")) === "Remove skill", await text(page, "#skillNone"));
  await page.click("#skillNone");
  await page.click("#skillBtn");
  check("Remove skill takes it off, and the menu no longer offers it", (await text(page, "#skillLabel")) === "Attach skill" && !(await visible(page, "#skillNone")), await text(page, "#skillLabel"));
  check("No script errors in the skill-file session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 14b. Setup that can't save its files ================= */
  section = "Setup can't save";
  const blocked = makeHome();
  fs.mkdirSync(path.join(blocked, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(blocked, ".claude/skills"), "a file where the skills folder should be");
  s = await session("setupfail", { access: "granted" }, blocked);
  page = s.page;
  await until(async () => (await page.locator("#startList li").count()) === 2, 4000);
  await page.click('#startList button:has-text("Set up…")');
  await page.click("#setupWrite");
  check("Setup that can't save its files says so in plain words, without an error code or a temporary path",
    await until(async () => /^Couldn't save the files Claude Code needs\./.test(await text(page, "#setupState")), 3000) && !/ENOTDIR|mkdir|\//.test(await text(page, "#setupState")), await text(page, "#setupState"));
  check("After that, the sheet's button reads Try again, not Allow", (await text(page, "#setupWrite")) === "Try again", await text(page, "#setupWrite"));
  check("No script errors in the setup-can't-save session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 15. In a browser tab ================= */
  section = "Browser tab";
  s = await session("browser", { installed: false, comments: false });
  page = s.page;
  check("In a browser tab, the start screen offers Install as app instead of Open video",
    await until(async () => (await text(page, "#emptyAccess")) === "Install as app" && !(await visible(page, "#emptyOpen")) && !(await visible(page, "#openBtn")), 4000),
    await text(page, "#empty"));
  check("In a browser tab, there's no separate install banner", !(await visible(page, "#banner")), await text(page, "#banner"));
  check("In a browser tab, Choose skill file… isn't offered", await page.evaluate(() => document.getElementById("skillPickRow")?.hidden === true && document.getElementById("skillPickLbl")?.hidden === true));
  check("Where Claude Code can't be reached at all, Where Send goes says Send copies a prompt, in plain words",
    /copies a prompt/.test(await text(page, "#routeText")) && !JARGON.test(await text(page, "#routeText")), await text(page, "#routeText"));
  check("Where Spotframe can't send from here at all, the line over the message box says so, not that no session is attached",
    (await text(page, "#routeLabel")) === "Can't send from here. Copies for Claude instead.", await text(page, "#routeLabel"));
  check("No script errors in the browser session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();
} catch (e) {
  check(`The run finished (stopped in "${section}")`, false, e.stack || e.message);
} finally {
  await browser.close();
  server.close();
}

/* ---------- report ---------- */
const failed = results.filter((r) => !r.ok);
let md = `# Spotframe end-to-end\n\n${results.length - failed.length} of ${results.length} checks passed.\n\n| | Section | Check | Detail |\n|---|---|---|---|\n`;
for (const r of results) md += `| ${r.ok ? "✓" : "✗"} | ${r.section} | ${r.name} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 300)} |\n`;
md += `\nScreenshots and videos: ${OUT}\n`;
fs.writeFileSync(path.join(OUT, "report.md"), md);
console.log(`\n${results.length - failed.length}/${results.length} passed. Report: ${path.join(OUT, "report.md")}`);
process.exit(failed.length ? 1 : 0);
