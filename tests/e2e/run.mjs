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
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BUILD = path.join(ROOT, "build");
const OUT = path.join(BUILD, "e2e");
const CLIP = path.join(ROOT, "tests/fixtures/clip.mp4");
const FAKE = fs.readFileSync(path.join(ROOT, "tests/e2e/fake-claude.js"), "utf8");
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 4000, step = 100) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = undefined; }
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

/* ---------- static server for the built page ---------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".js": "text/javascript" };
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "spotframe.html";
  const file = path.join(BUILD, path.basename(name === "index.html" ? "spotframe.html" : name));
  if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;

/* ---------- the throwaway home folder behind the fake fs ---------- */
function makeHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "spotframe-e2e-"));
}
function bridge(home) {
  const real = (p) => (p.startsWith("~/") ? path.join(home, p.slice(2)) : p.startsWith("/") ? p : path.join(home, p));
  return async (_src, op, p, arg) => {
    try {
      const f = real(p);
      switch (op) {
        case "readFile": return { value: arg ? fs.readFileSync(f, "utf8") : fs.readFileSync(f).toString("base64") };
        case "writeFile": fs.writeFileSync(f, arg.text !== undefined ? arg.text : Buffer.from(arg.b64, "base64")); return { value: undefined };
        case "appendFile": fs.appendFileSync(f, arg.text); return { value: undefined };
        case "mkdir": fs.mkdirSync(f, { recursive: !!(arg && arg.recursive) }); return { value: undefined };
        case "stat": { const s = fs.statSync(f); return { value: { size: s.size, mtimeMs: s.mtimeMs, isFile: s.isFile(), isDirectory: s.isDirectory() } }; }
        case "exists": return { value: fs.existsSync(f) };
        case "rm": fs.rmSync(f, { recursive: !!(arg && arg.recursive), force: !!(arg && arg.force) }); return { value: undefined };
        case "readdir": return { value: fs.readdirSync(f, { withFileTypes: true }).map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() })) };
        default: return { error: "EINVAL: unknown op " + op };
      }
    } catch (e) {
      return { error: `${e.code || "EIO"}: ${e.message}` };
    }
  };
}
const slug = (s) => s.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "video";
const reviewIdFor = (file) => `${slug(path.basename(file))}-${fs.statSync(file).size.toString(36)}`;
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

/* ---------- sessions ---------- */
const browser = await chromium.launch();
async function session(name, cfg, home = makeHome()) {
  const context = await browser.newContext({
    viewport: { width: 1360, height: 860 },
    recordVideo: { dir: path.join(OUT, "video", name), size: { width: 1360, height: 860 } },
  });
  await context.exposeBinding("__fsBridge", bridge(home));
  await context.addInitScript({ content: `window.__SF_CONFIG = ${JSON.stringify(cfg)};\n${FAKE}` });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text())) errors.push(m.text()); });
  await page.goto(URL_);
  await page.waitForLoadState("domcontentloaded");
  return { context, page, errors, home };
}
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });

/* ---------- page helpers ---------- */
const visible = (page, sel) => page.isVisible(sel).catch(() => false);
const text = (page, sel) => page.textContent(sel).then((t) => (t || "").trim()).catch(() => "");
const noteCount = (page) => page.locator("#noteList > li").count();
async function openVideo(page, file) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 4000 }), page.click("#openBtn")]);
  await chooser.setFiles(file);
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
async function typedNote(page, text) {
  await page.click("#cText");
  await page.keyboard.type(text);
  await page.keyboard.press("Enter");
}
const comments = (page) => page.evaluate(() => window.__sf.comments.slice());
async function confirmDialog(page) {
  if (!(await until(() => visible(page, "#confirm"), 3000))) return null;
  return { title: await text(page, "#cfTitle"), body: await text(page, "#cfBody") };
}

try {
  /* ================= 1. Launch (installed app, file access on) ================= */
  section = "Launch";
  let s = await session("main", { access: "granted" });
  let { page } = s;
  await until(() => page.evaluate(() => document.title === "Spotframe"));
  check("The page loads with the title Spotframe", (await page.title()) === "Spotframe");
  check("The empty state shows", await visible(page, "#empty"));
  check("Hidden panels stay hidden at start (setup sheet, confirm dialog, hover preview, note field)",
    !(await visible(page, "#setup")) && !(await visible(page, "#confirm")) && !(await visible(page, "#hoverTip")) && !(await visible(page, "#composer")));
  check("No file-access banner when access is already on", await until(async () => !(await visible(page, "#banner")), 3000));
  const hint = await text(page, ".hint");
  check("Hint bar lists the shortcuts", ["Play / pause", "Add a note", "Step one frame", "Jump 1s", "Jump 5s", "Compare last render", "Hide notes"].every((k) => hint.includes(k)), hint);
  check("Send's destination reads Claude Code", (await until(async () => (await text(page, "#routeLabel")) === "Claude Code", 3000)), await text(page, "#routeLabel"));
  check("Send is disabled with no video", await page.isDisabled("#sendBtn"));
  await shot(page, "01-launch");

  /* ================= 2. Open a video ================= */
  section = "Open a video";
  check("Open video… opens the file picker and loads the clip", await openVideo(page, CLIP));
  const rid = reviewIdFor(CLIP);
  const rdir = path.join(s.home, ".spotframe/reviews", rid);
  check("The file name shows in the title bar", (await text(page, "#fileLabel")).includes("clip"), await text(page, "#fileLabel"));
  check("Duration reads 00:00:04:00", (await text(page, "#tcDur")) === "00:00:04:00", await text(page, "#tcDur"));
  check("The note field shows under the picture", await visible(page, "#composer"));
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
  await page.evaluate(() => { document.getElementById("v").currentTime = 1.5; });
  await sleep(300);
  await typedNote(page, "Whole frame note two");
  check("Typing straight into the note field saves a whole-frame note", await until(async () => (await noteCount(page)) === 2));
  review = readJSON(path.join(rdir, "review.json"));
  check("The whole-frame note has no box", review && review.notes.find((x) => x.text === "Whole frame note two")?.rect === null);
  await page.evaluate(() => { document.getElementById("v").currentTime = 2.5; });
  await sleep(300);
  await focusStage(page);
  await page.keyboard.press("n");
  const b = await frameBox(page);
  await page.mouse.click(b.x + b.width * 0.5, b.y + b.height * 0.5);
  await page.keyboard.type("Spot note three");
  await page.keyboard.press("Enter");
  check("N and a single click saves a note with a small box around the spot", await until(async () => (await noteCount(page)) === 3));
  await page.evaluate(() => { document.getElementById("v").currentTime = 3; });
  await sleep(200);
  await focusStage(page);
  await page.keyboard.press("n");
  await page.keyboard.press("Escape");
  check("Esc cancels a note in progress", (await noteCount(page)) === 3 && !(await page.evaluate(() => document.getElementById("frame").classList.contains("drawing"))));
  await shot(page, "02-notes");

  /* ================= 5. Edit a note ================= */
  section = "Edit";
  const first = page.locator("#noteList > li").first();
  await first.hover();
  await first.locator('button[aria-label="Edit note"]').click();
  check("Edit opens one text box", (await first.locator("textarea").count()) === 1, await first.locator("textarea").count());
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

  /* ================= 6. Delete a note ================= */
  section = "Delete";
  const third = page.locator("#noteList > li").nth(2);
  const thirdFrame = readJSON(path.join(rdir, "review.json")).notes[2].frame;
  await third.hover();
  await third.locator('button[aria-label="Delete note"]').click();
  const delDialog = await confirmDialog(page);
  check("Delete asks to confirm", delDialog && /Delete/i.test(delDialog.title), JSON.stringify(delDialog));
  if (delDialog) await page.click("#cfOk");
  check("Confirming deletes the note", await until(async () => (await noteCount(page)) === 2), await noteCount(page));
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
  await page.click('.seg [data-view="text"]');
  check("Text view hides the frame pictures", await until(() => page.evaluate(() => getComputedStyle(document.querySelector("#noteList .th")).display === "none")));
  await page.click('.seg [data-view="frames"]');
  await focusStage(page);
  await page.keyboard.press("Meta+b");
  check("⌘B hides the notes panel", await until(async () => !(await visible(page, "#side"))));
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
  await page.click('[data-seek="bar"]');
  await shot(page, "03-views");

  /* ================= 8. Attach a skill ================= */
  section = "Skill";
  await page.click("#skillBtn");
  await page.fill("#skillName", "sea-demo-video");
  await page.press("#skillName", "Enter");
  check("Attach skill by name updates the button", await until(async () => (await text(page, "#skillLabel")) === "Skill · sea-demo-video"), await text(page, "#skillLabel"));
  check("The skill is saved with the review", readJSON(path.join(rdir, "review.json"))?.skill?.name === "sea-demo-video");

  /* ================= 9. Send ================= */
  section = "Send";
  check("Send says how many notes go", (await text(page, "#sendBtn")) === "Send 2 notes", await text(page, "#sendBtn"));
  await page.fill("#msgText", "Make it punchier for the booth");
  check("A message adds to what Send says", await until(async () => (await text(page, "#sendBtn")) === "Send 2 notes + message"), await text(page, "#sendBtn"));
  await page.click("#sendBtn");
  await page.click("#sendBtn", { force: true }).catch(() => {});
  await until(async () => (await comments(page)).length >= 1, 3000);
  await sleep(500);
  let sent = await comments(page);
  check("A double click sends the review once", sent.length === 1, `${sent.length} sends`);
  check("The review names the video, the notes and the skill", sent[0] && sent[0].startsWith("Spotframe review of clip.mp4: 2 notes") && sent[0].includes("using the sea-demo-video skill") && sent[0].includes("Box note one, edited"), sent[0]);
  check("The message goes at the top of the review", sent[0] && /Message from the reviewer:\nMake it punchier for the booth/.test(sent[0]), sent[0]);
  check("The message box clears after sending", (await page.inputValue("#msgText")) === "");
  check("The message is saved with the review for Claude", readJSON(path.join(rdir, "review.json"))?.message?.text === "Make it punchier for the booth");
  check("Sent notes show a green sent mark", (await page.locator("#noteList .sentmark").count()) === 2, await page.locator("#noteList .sentmark").count());
  check("After sending, Send is greyed out and says so", await page.isDisabled("#sendBtn") && (await text(page, "#sendBtn")).startsWith("Sent ✓"), await text(page, "#sendBtn"));
  check("The step list starts at Sent", await until(async () => (await text(page, "#steps .step.cur")).startsWith("Sent")), await text(page, "#steps"));
  const progress = (step, detail) => fs.writeFileSync(path.join(rdir, "progress.json"), JSON.stringify({ step, detail, at: new Date().toISOString() }));
  progress("received", "Read 2 notes");
  check("Claude's received step shows as Claude has it", await until(async () => (await text(page, "#steps .step.cur")).startsWith("Claude has it"), 3000), await text(page, "#steps"));
  progress("working", "Note 1 of 2: the box");
  check("Working shows what Claude is doing", await until(async () => (await text(page, "#steps .step.cur")).includes("Note 1 of 2: the box"), 3000), await text(page, "#steps"));
  progress("error", "Need your call on note 2");
  check("An error shows in red with what Claude needs", await until(async () => (await text(page, "#steps .step.err")).includes("Need your call on note 2"), 3000), await text(page, "#steps"));
  progress("working", "Back on it");
  await shot(page, "04-sent");

  section = "Send again";
  await page.evaluate(() => { document.getElementById("v").currentTime = 3.2; });
  await sleep(300);
  await typedNote(page, "Late new note");
  check("Adding a note re-enables Send and says one new note", await until(async () => (await text(page, "#sendBtn")) === "Send 1 new note"), await text(page, "#sendBtn"));
  check("The new note has no sent mark until it is sent", (await page.locator("#noteList .sentmark").count()) === 2 && (await noteCount(page)) === 3);
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 2, 3000);
  sent = await comments(page);
  const lines = (sent[1] || "").split("\n").filter((l) => l.startsWith("- "));
  check("The second send marks only the new note [new]", lines.filter((l) => l.includes("[new]")).length === 1 && lines.find((l) => l.includes("[new]"))?.includes("Late new note"), sent[1]);
  check("Once sent, the new note gets its sent mark too", await until(async () => (await page.locator("#noteList .sentmark").count()) === 3));
  await page.fill("#msgText", "Also keep the pacing calm");
  check("A message alone can be sent", await until(async () => (await text(page, "#sendBtn")) === "Send message" && !(await page.isDisabled("#sendBtn"))), await text(page, "#sendBtn"));
  await page.locator("#msgText").press("Meta+Enter");
  await until(async () => (await comments(page)).length >= 3, 3000);
  sent = await comments(page);
  check("⌘↩ in the message box sends a message-only review", sent[2] && sent[2].includes("Message from the reviewer:\nAlso keep the pacing calm") && !sent[2].includes("[new]"), sent[2]);

  /* ================= 10. Switching videos ================= */
  section = "Switch videos";
  await page.click("#openBtn");
  const sw = await confirmDialog(page);
  check("Open video… with notes asks first, even when they were sent", !!sw, "no dialog");
  check("The dialog says the notes stay with that video", sw && /stay saved/.test(sw.body), sw && sw.body);
  await page.keyboard.press("Escape");
  check("Cancel keeps the video and its notes", !(await visible(page, "#confirm")) && (await noteCount(page)) === 3);

  /* ================= 11. Claude sends a new version ================= */
  section = "New version";
  const v2 = path.join(s.home, "clip-v2.mp4");
  fs.copyFileSync(CLIP, v2);
  progress("ready", "New version sent");
  fs.writeFileSync(path.join(s.home, ".spotframe/open.json"), JSON.stringify({ path: v2, previous: rid }));
  const nv = await confirmDialog(page);
  check("A video from Claude asks before replacing one with notes", nv && nv.title.startsWith("Claude sent clip-v2.mp4"), JSON.stringify(nv));
  await page.click("#cfOk");
  const status = await until(() => { const st = readJSON(path.join(s.home, ".spotframe/status.json")); return st && st.state === "loaded" ? st : null; }, 6000);
  check("The app opens it and tells Claude it loaded", !!status, JSON.stringify(readJSON(path.join(s.home, ".spotframe/status.json"))));
  check("The new version starts with no notes", await until(async () => (await noteCount(page)) === 0));
  check("Last render lists the earlier notes", await until(async () => (await page.locator("#prevList > li").count()) === 3), await page.locator("#prevList > li").count());
  check("The earlier round's steps end at New version ready", await until(async () => (await text(page, "#steps")).includes("New version ready")), await text(page, "#steps"));
  check("Send waits for checks", (await text(page, "#sendBtn")) === "Check the last render's notes", await text(page, "#sendBtn"));

  section = "Compare";
  const p0 = page.locator("#prevList > li").first();
  await p0.locator("p").click();
  check("Clicking an earlier note shows its box", await until(async () => (await page.locator("#ov .box.prev").count()) === 1));
  await focusStage(page);
  await page.keyboard.press("c");
  check("C lays the last render's frame over the video", await until(async () => (await visible(page, "#abImg")) && (await page.locator(".ab-tag").count()) === 1, 3000));
  await shot(page, "05-compare");
  await page.keyboard.press("c");
  check("C again flips back", await until(async () => !(await visible(page, "#abImg"))));

  section = "Checks";
  await page.locator("#prevList > li").nth(0).locator("button.wrong").click();
  await page.locator("#prevList > li").nth(1).locator("button.fix").click();
  check("Last render counts the marks", await until(async () => (await text(page, "#prevCount")) === "1 fixed · 1 still wrong · 1 to check"), await text(page, "#prevCount"));
  check("Send offers the still-wrong note", (await text(page, "#sendBtn")) === "Send 1 still wrong", await text(page, "#sendBtn"));
  await page.click("#sendBtn");
  await until(async () => (await comments(page)).length >= 4, 3000);
  sent = await comments(page);
  check("The send lists the still-wrong and unchecked notes by name", sent[3] && /last render: 1 still wrong, 1 fixed, 1 not checked/.test(sent[3]) && /Still wrong, redo these[^]*Box note one, edited/.test(sent[3]) && /Not checked yet[^]*Late new note/.test(sent[3]), sent[3]);
  await page.locator("#prevList > li").nth(0).locator("button.fix").click();
  await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  check("When everything is fixed and nothing is new, Send says All fixed", await until(async () => (await text(page, "#sendBtn")) === "All fixed ✓" && (await page.isDisabled("#sendBtn"))), await text(page, "#sendBtn"));

  /* ================= 12. Clear all ================= */
  section = "Clear all";
  await page.evaluate(() => { document.getElementById("v").currentTime = 1; });
  await sleep(200);
  await typedNote(page, "temp a");
  await typedNote(page, "temp b");
  const v2dir = path.join(s.home, ".spotframe/reviews", reviewIdFor(v2));
  await page.click("#clearBtn");
  const cl = await confirmDialog(page);
  check("Clear all asks to confirm", cl && cl.title === "Clear all 2 notes?", JSON.stringify(cl));
  await page.click("#cfOk");
  check("Clear all removes every note", await until(async () => (await noteCount(page)) === 0));
  check("Clear all removes the notes and frames from disk", await until(() => readJSON(path.join(v2dir, "review.json"))?.notes.length === 0 && fs.readdirSync(path.join(v2dir, "frames")).length === 0, 2000));
  await shot(page, "06-done");
  check("No script errors in the main session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 13. File access off at start ================= */
  section = "File access";
  s = await session("access", { access: "prompt" });
  page = s.page;
  check("With access off, the banner offers Turn on file access", await until(async () => (await text(page, "#bannerBtn")) === "Turn on file access", 4000), await text(page, "#banner"));
  await page.click("#bannerBtn");
  check("Turn on file access asks and the banner goes once allowed", await until(async () => !(await visible(page, "#banner")), 4000) && (await page.evaluate(() => window.__sf.permissionRequests)) === 1);
  check("No script errors in the access session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 14. Skill file from Finder ================= */
  section = "Skill file";
  s = await session("skillfile", { access: "granted", pickPath: "/Users/me/skills/demo/SKILL.md" });
  page = s.page;
  await openVideo(page, CLIP);
  await page.click("#skillBtn");
  await page.click("#skillPick");
  check("Choose skill file… uses the Finder dialog and shows the skill", await until(async () => (await text(page, "#skillLabel")) === "Skill · demo"), await text(page, "#skillLabel"));
  check("No script errors in the skill-file session", s.errors.length === 0, s.errors.join(" | "));
  await s.context.close();

  /* ================= 15. In a browser tab ================= */
  section = "Browser tab";
  s = await session("browser", { installed: false, comments: false });
  page = s.page;
  check("In a browser tab, the banner offers Install as app", await until(async () => (await text(page, "#bannerBtn")) === "Install as app", 4000), await text(page, "#banner"));
  await page.click("#sampleBtn");
  check("Try a sample clip loads the sample", await until(() => page.evaluate(() => document.getElementById("v").readyState >= 2), 6000));
  await typedNote(page, "browser note");
  check("Notes work without file access", await until(async () => (await noteCount(page)) === 1));
  check("Without Claude attached, Send's destination says so", (await text(page, "#routeLabel")) === "No Claude attached", await text(page, "#routeLabel"));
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
