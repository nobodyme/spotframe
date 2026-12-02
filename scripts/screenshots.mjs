// Redraws the README pictures. Run with `make screenshots`.
//
// Renders a short, made-up title-card clip in two versions (the second with two of the
// notes fixed), then drives the built app with the end-to-end test's stand-in runtime,
// playing Claude's part through the files it would write: a review of the first version,
// Send, Claude's progress, the new version, the Last render checks and the Send that takes
// what is still wrong back, which starts round two. Saves the round as
// build/workflow.gif and .mp4 (uploaded to GitHub, not kept in the repo) and the app icon,
// exactly as the app draws it, to docs/screenshots/icon.png.
import { chromium } from "playwright";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, BUILD, serve, openSession, makeHome, sleep, until } from "../tests/e2e/harness.mjs";
import { setUpHome, openVideo, seekTo, writeProgress, reviewIdFor } from "../tests/ux/lib.mjs";

const OUT = path.join(ROOT, "docs/screenshots");
const WORK = path.join(BUILD, "shots");
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

/* ---------- the clip: a launch title card, before and after the review ---------- */
const W = 1280, H = 720, FPS = 30, SECONDS = 4;
// Where the two flaws sit, as fractions of the frame, for the boxed notes.
const LOGO = { v1: { x: 8, y: 8 }, v2: { x: 72, y: 64 } };
const CTA = { x: 72, y: 474, w: 268, h: 60 };
const card = (v) => `<!doctype html><meta charset=utf-8><style>
  html,body{margin:0;width:${W}px;height:${H}px;overflow:hidden;font-family:-apple-system,"Helvetica Neue",Arial,sans-serif}
  body{background:radial-gradient(1200px 700px at 85% 20%,#3a2a7a 0%,#161433 55%,#0c0b1d 100%);color:#fff;position:relative}
  .logo{position:absolute;left:${LOGO[v].x}px;top:${LOGO[v].y}px;display:flex;align-items:center;gap:10px;font-weight:600;font-size:24px;letter-spacing:.2px}
  .logo i{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#a78bfa,#6d4bd8);display:block}
  h1{position:absolute;left:72px;top:230px;margin:0;font-size:112px;font-weight:700;letter-spacing:-3px}
  p{position:absolute;left:76px;top:372px;margin:0;font-size:34px;color:#c9c3e6}
  .cta{position:absolute;left:${CTA.x}px;top:${CTA.y}px;width:${CTA.w}px;height:${CTA.h}px;border-radius:30px;background:#6d4bd8;
       display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:600;color:${v === "v1" ? "#8b78d9" : "#fff"}}
  .orb{position:absolute;border-radius:50%;filter:blur(2px)}
</style>
<div class=orb id=o1 style="width:340px;height:340px;right:110px;top:150px;background:radial-gradient(circle at 30% 30%,#c4b5fd,#7c3aed 60%,#4c1d95)"></div>
<div class=orb id=o2 style="width:120px;height:120px;right:420px;top:470px;background:radial-gradient(circle at 30% 30%,#fbcfe8,#db2777)"></div>
<div class=logo><i></i>Lumen</div>
<h1 id=h>Meet Lumen.</h1>
<p id=s>Notes that write themselves.</p>
<div class=cta id=c>Available Tuesday</div>
<script>
  const ease = (x) => 1 - Math.pow(1 - Math.min(Math.max(x, 0), 1), 3);
  window.at = (t) => {
    const a = ease(t / 0.8), b = ease((t - 0.4) / 0.8), c = ease((t - 0.9) / 0.6);
    h.style.transform = "translateY(" + (40 * (1 - a)) + "px)"; h.style.opacity = a;
    s.style.opacity = b; c_.style.opacity = c;
    o1.style.transform = "translate(" + (-12 * t) + "px," + (6 * t) + "px)";
    o2.style.transform = "translate(" + (10 * t) + "px," + (-8 * t) + "px)";
  };
  const c_ = document.getElementById("c");
</script>`;

const browser = await chromium.launch();
async function renderClip(v, file) {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  await page.setContent(card(v));
  const dir = path.join(WORK, v);
  fs.mkdirSync(dir);
  for (let i = 0; i < FPS * SECONDS; i++) {
    await page.evaluate((t) => window.at(t), i / FPS);
    await page.screenshot({ path: path.join(dir, `${String(i).padStart(3, "0")}.png`) });
  }
  await page.close();
  execFileSync("ffmpeg", ["-v", "error", "-y", "-framerate", String(FPS), "-i", path.join(dir, "%03d.png"),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", file]);
  return file;
}
const v1 = await renderClip("v1", path.join(WORK, "launch-card.mp4"));
const v2 = await renderClip("v2", path.join(WORK, "launch-card-v2.mp4"));

/* ---------- the app ---------- */
const { server, url } = await serve();
const text = (page, sel) => page.textContent(sel).then((t) => (t || "").trim()).catch(() => "");
try {
  // A home where Claude Code is already set up, so nothing but the video asks for attention.
  const home = setUpHome(makeHome());
  const sf = path.join(home, ".spotframe");
  const movies = path.join(home, "Movies");
  fs.mkdirSync(movies, { recursive: true });
  const V1 = path.join(movies, "lumen-launch.mp4"), V2 = path.join(movies, "lumen-launch-v2.mp4");
  fs.copyFileSync(v1, V1); fs.copyFileSync(v2, V2);
  // The attached session handed this video to a session of its own; the line over Send names it.
  fs.mkdirSync(sf, { recursive: true });
  fs.writeFileSync(path.join(sf, "threads.json"), JSON.stringify({ [V1]: { name: "Lumen launch", session: "local_1" } }));

  const { page, errors } = await openSession(browser, url, { access: "granted" }, { home, scale: 2 });
  await until(() => page.evaluate(() => document.title === "Spotframe"));

  // The icon, as the app hands it to the Dock.
  const icon = await until(() => page.evaluate(() => window.__sf.dockIcon), 4000);
  if (!icon) throw new Error("the app never set its Dock icon");
  fs.writeFileSync(path.join(OUT, "icon.png"), Buffer.from(icon.split(",")[1], "base64"));

  if (!(await openVideo(page, V1))) throw new Error("the first version never opened");
  // The line over Send names the video's session once the app next checks where Send goes (it does on focus).
  await page.evaluate(() => dispatchEvent(new Event("focus")));
  if (!(await until(async () => (await text(page, "#routeLabel")) === "Sends to Lumen launch"))) throw new Error("the line over Send never named the session");

  // A pointer the recording can see (headless Chromium draws none).
  await page.evaluate(() => {
    const c = document.createElement("div");
    c.id = "__cursor";
    c.style.cssText = "position:fixed;left:0;top:0;pointer-events:none;z-index:99999;transform:translate(-60px,-60px);filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))";
    c.innerHTML = '<svg width="20" height="24" viewBox="0 0 20 24"><path d="M2 1.5v18l4.6-4.4 3 6.9 3.1-1.3-3-6.8H16z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    document.body.appendChild(c);
    addEventListener("mousemove", (e) => { c.style.transform = `translate(${e.clientX - 2}px,${e.clientY - 1}px)`; }, true);
  });

  // Record the round as 2x frames (about 15 a second), each stamped with when it was taken.
  const cdp = await page.context().newCDPSession(page);
  const CLIP = { x: 0, y: 0, width: 1360, height: 860, scale: 2 };
  const frames = [];
  let recording = false, recorder = null;
  const record = () => {
    recording = true;
    recorder = (async () => {
      while (recording) {
        const at = Date.now() / 1000;
        const { data } = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 95, clip: CLIP });
        const file = path.join(WORK, `f${String(frames.length).padStart(5, "0")}.jpg`);
        fs.writeFileSync(file, Buffer.from(data, "base64"));
        frames.push({ file, at });
      }
    })();
  };
  const marks = [];
  const mark = (what) => { marks.push({ what, at: Date.now() / 1000 }); };

  await page.mouse.move(680, 430);
  const glide = (x, y, steps = 18) => page.mouse.move(x, y, { steps });
  // Everything it clicks is on screen already. Scrolling it into view anyway makes headless Chromium repaint
  // the notes panel, and the recording catches it half drawn.
  async function clickOn(locator) {
    const b = await locator.boundingBox();
    await glide(b.x + b.width / 2, b.y + b.height / 2, 10);
    await sleep(100);
    await page.mouse.down(); await page.mouse.up();
  }
  const type = (s) => page.keyboard.type(s, { delay: 10 });
  const frac = (r) => [[r.x / W, r.y / H], [(r.x + r.w) / W, (r.y + r.h) / H]];
  // Drag a box on the paused frame and write what should change there.
  async function boxNote(t, rect, note) {
    await seekTo(page, t);
    const b = await page.locator("#ov").boundingBox();
    const [[x1, y1], [x2, y2]] = frac(rect);
    await glide(b.x + b.width * x1, b.y + b.height * y1, 12);
    await sleep(150);
    await page.mouse.down();
    await glide(b.x + b.width * x2, b.y + b.height * y2, 14);
    await page.mouse.up();
    await sleep(250);
    await type(note);
    await sleep(250);
    await page.keyboard.press("Enter");
    await sleep(600);
  }
  // Claude reports a step. The app reads reports once a second: wait until this one shows, then write the next
  // a moment later, so it shows on the following read and every step stays up for a full second.
  async function report(id, step, detail) {
    writeProgress(sf, id, step, detail);
    const expect = step === "ready" ? "Claude says it's done" : detail;
    if (!(await until(async () => (await text(page, "#steps")).includes(expect), 3000, 50))) throw new Error("the progress never showed " + expect);
    mark("progress " + step + ": " + detail);
    await sleep(300);
  }
  const id1 = reviewIdFor(V1), id2 = reviewIdFor(V2);

  await seekTo(page, 0.2);
  record();
  mark("video open");
  await sleep(400);
  // Watch it, pause on the card, box two spots, then a note on the whole frame and a message.
  await page.evaluate(() => document.getElementById("v").play());
  mark("plays");
  await sleep(1500);
  await page.evaluate(() => document.getElementById("v").pause());
  mark("paused");
  await sleep(400);
  mark("first box");
  await boxNote(2, { x: 3, y: 3, w: 190, h: 50 }, "Logo sits on the edge. Give it the title's margin.");
  mark("second box");
  await boxNote(2, { x: CTA.x - 10, y: CTA.y - 10, w: CTA.w + 20, h: CTA.h + 20 }, "The date is hard to read. Make it white.");
  await seekTo(page, 3.6);
  mark("whole-frame note");
  await clickOn(page.locator("#cText"));
  await type("Hold this card a second longer before the cut.");
  await page.keyboard.press("Enter");
  if (!(await until(async () => (await page.locator("#noteList > li").count()) === 3))) throw new Error("the three notes never saved");
  await sleep(500);
  mark("message");
  await clickOn(page.locator("#msgText"));
  await type("Launch cut for Tuesday. Keep the pacing.");
  await sleep(400);
  await page.focus("#stage"); await page.keyboard.press("Escape");
  mark("send label: " + (await text(page, "#sendBtn")) + " / " + (await text(page, "#routeLabel")));
  await sleep(800);

  // Out of the way of what Claude reports.
  const rest = () => glide(1180, 540, 14);

  // Send. Claude reports its progress, then opens the new version.
  await clickOn(page.locator("#sendBtn"));
  if (!(await until(() => page.evaluate(() => window.__sf.comments.length === 1)))) throw new Error("Send never posted");
  mark("sent");
  await rest();
  await sleep(500);
  await report(id1, "received", "Read 3 notes and your message");
  await report(id1, "working", "Note 1 of 3: the logo margin");
  await report(id1, "working", "Note 2 of 3: the date's colour");
  await report(id1, "working", "Note 3 of 3: holding the card longer");
  await report(id1, "rendering", "lumen-launch-v2.mp4");
  await report(id1, "ready", "lumen-launch-v2.mp4");
  fs.writeFileSync(path.join(sf, "open.json"), JSON.stringify({ path: V2, previous: id1 }));
  if (!(await until(async () => (await page.locator("#prevList > li").count()) === 3, 8000))) throw new Error("the new version never listed the earlier notes");
  mark("v2 open: " + (await text(page, "#fileLabel")));
  await sleep(700);

  // Check each earlier note on the new version, with its frame and spot on screen.
  const prev = (i) => page.locator("#prevList > li").nth(i);
  for (const [i, kind] of [[0, "fix"], [1, "fix"], [2, "wrong"]]) {
    await clickOn(prev(i).locator("p")); mark("select earlier note " + (i + 1)); await sleep(650);
    await clickOn(prev(i).locator("button." + kind)); mark("marked " + kind); await sleep(450);
  }
  await page.focus("#stage"); await page.keyboard.press("Escape");
  mark("send label: " + (await text(page, "#sendBtn")));
  await sleep(600);

  // Send what is still wrong back: round two begins.
  await clickOn(page.locator("#sendBtn"));
  if (!(await until(() => page.evaluate(() => window.__sf.comments.length === 2)))) throw new Error("the second Send never posted");
  mark("sent again");
  await rest();
  await sleep(500);
  await report(id2, "received", "Read 1 note");
  await sleep(300);
  recording = false; await recorder;
  const t0 = frames[0].at;
  for (const m of marks) console.log(`  ${(m.at - t0).toFixed(1).padStart(5)} s  ${m.what}`);
  console.log(`  ${(frames.at(-1).at - t0).toFixed(1).padStart(5)} s  end`);

  // Frames to an HD video, then to a GIF that autoplays in the README: as wide as fits
  // under GitHub's 10 MB upload limit (1536 or less), one palette, error-diffusion dither so gradients stay
  // smooth, and only the changed rectangle of each frame redrawn.
  const list = frames.map((f, i) => `file '${f.file}'\nduration ${((frames[i + 1]?.at ?? f.at + 1.5) - f.at).toFixed(3)}`).join("\n");
  fs.writeFileSync(path.join(WORK, "frames.txt"), list + `\nfile '${frames.at(-1).file}'\n`);
  const mp4 = path.join(BUILD, "workflow.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", path.join(WORK, "frames.txt"),
    "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "slow", "-crf", "14", "-movflags", "+faststart", mp4]);
  // The size depends on what's on screen, so step the width down until it fits.
  const gif = path.join(BUILD, "workflow.gif"), LIMIT = 10e6;
  for (const width of [1536, 1440, 1344, 1280]) {
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", mp4,
      "-vf", `fps=12,scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff:max_colors=256[p];[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle`,
      "-loop", "0", gif]);
    if (fs.statSync(gif).size < LIMIT) { console.log(`GIF is ${width} wide`); break; }
  }
  if (fs.statSync(gif).size >= LIMIT) console.warn("⚠ The GIF is still over GitHub's 10 MB upload limit");

  // Flicker scan: a frame that differs from both neighbours while they match each other is a
  // one-frame flash. The end-to-end test can't see pixels; this is the pass that can.
  const SW = 340, SH = 215;
  const raw = execFileSync("ffmpeg", ["-v", "error", "-i", path.join(WORK, "f%05d.jpg"), "-vf", `scale=${SW}:${SH},format=gray`, "-f", "rawvideo", "-"], { maxBuffer: 1 << 30 });
  const px = SW * SH, n = raw.length / px, diff = (a, b) => { let d = 0; for (let k = 0; k < px; k++) d += Math.abs(raw[a * px + k] - raw[b * px + k]); return d / px; };
  const flashes = [];
  for (let i = 1; i < n - 1; i++) {
    const d1 = diff(i, i - 1), d2 = diff(i + 1, i), d0 = diff(i + 1, i - 1);
    if (d1 > 1 && d2 > 1 && d0 < 0.5 * Math.min(d1, d2)) flashes.push(i);
  }
  if (flashes.length) {
    console.warn(`⚠ ${flashes.length} one-frame flash(es) at frame ${flashes.join(", ")} (build/shots/fNNNNN.jpg). Look at each against its neighbours: a blink in the app is a bug to fix and test; a capture hiccup can be re-recorded.`);
  } else console.log("✓ No one-frame flashes in the recording");

  if (errors.length) throw new Error("page errors: " + errors.join("; "));
  const size = (f) => (fs.statSync(f).size / 1e6).toFixed(1) + " MB";
  console.log(`wrote docs/screenshots/icon.png, build/workflow.gif (${size(path.join(BUILD, "workflow.gif"))}) and build/workflow.mp4 (${size(mp4)}) from ${frames.length} frames. Send said: ${await text(page, "#sendBtn")}`);
} finally {
  await browser.close();
  server.close();
}
