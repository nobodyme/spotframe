// Helpers for the UX capture walk (tests/ux/capture.mjs). Review only: nothing here changes src/ or tests/e2e/.
// It serves build/spotframe.html, opens it with the e2e stand-in runtime (tests/e2e/fake-claude.js) over a throwaway
// home folder, and plays Claude's side through the files Claude would write (open.json, progress.json, threads.json).
import { chromium } from "playwright";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { ROOT, BUILD, serve, makeHome, sleep, until } from "../e2e/harness.mjs";
export { sleep, until, makeHome, ROOT, BUILD };

// A partial run (ONLY=A,C) writes to build/ux-partial so it never disturbs the full walk in build/ux.
export const OUT = process.env.OUT ? path.resolve(process.env.OUT) : path.join(BUILD, process.env.ONLY ? "ux-partial" : "ux");
// The films a walk opens: 6 s of ffmpeg's test pattern at 1280×720, 30 fps, each name in its own hue, made once into build/ux-films/.
export const FILMS = path.join(BUILD, "ux-films");
export function film(name) {
  const file = path.join(FILMS, name + ".mp4");
  if (fs.existsSync(file)) return file;
  fs.mkdirSync(FILMS, { recursive: true });
  const hue = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=1280x720:rate=30:duration=6,hue=h=${hue}`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", file]);
  return file;
}
const FAKE = fs.readFileSync(path.join(ROOT, "tests/e2e/fake-claude.js"), "utf8");
export const RULES = ["Read(~/.spotframe/**)", "Edit(~/.spotframe/**)", "Bash(sh ~/.claude/skills/spotframe/spotframe.sh *)"];

// The same disk bridge as tests/e2e/harness.mjs (it isn't exported there).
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
        case "copyFile": fs.copyFileSync(f, real(arg)); return { value: undefined };
        case "homedir": return { value: home };
        case "readdir": return { value: fs.readdirSync(f, { withFileTypes: true }).map((d) => ({ name: d.name, isFile: d.isFile(), isDirectory: d.isDirectory() })) };
        default: return { error: "EINVAL: unknown op " + op };
      }
    } catch (e) {
      return { error: `${e.code || "EIO"}: ${e.message}` };
    }
  };
}

let shared = null;
export async function boot() {
  if (!shared) { const { server, url } = await serve(); shared = { server, url, browser: await chromium.launch() }; }
  return shared;
}
export async function shutdown() { if (shared) { await shared.browser.close(); shared.server.close(); shared = null; } }

/** A home where Claude Code is already set up for Spotframe, so the start screen is the plain drop screen. */
export function setUpHome(home, rules = RULES) {
  fs.mkdirSync(path.join(home, ".claude/skills/spotframe"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify({ permissions: { allow: rules } }, null, 2));
  fs.writeFileSync(path.join(home, ".claude/skills/spotframe/SKILL.md"), fs.readFileSync(path.join(BUILD, "SKILL.md"), "utf8"));
  fs.writeFileSync(path.join(home, ".claude/skills/spotframe/spotframe.sh"), fs.readFileSync(path.join(BUILD, "spotframe.sh"), "utf8"));
  return home;
}

/**
 * Opens the page. cfg is the stand-in runtime's config (see fake-claude.js).
 * opts: home, setUp (default true: Claude Code set up already), viewport, extraInit (script run after the stand-in
 * is defined, before the page's own script).
 */
export async function start(cfg = { access: "granted" }, opts = {}) {
  const { browser, url } = await boot();
  const home = opts.home || makeHome();
  fs.mkdirSync(path.join(home, ".spotframe"), { recursive: true });
  if (opts.setUp !== false) setUpHome(home);
  const viewport = opts.viewport || { width: 1360, height: 860 };
  const context = await browser.newContext({ viewport, screen: { width: 1512, height: 982 }, deviceScaleFactor: 1 });
  await context.exposeBinding("__fsBridge", bridge(home));
  // Playwright's stand-in screen follows the viewport, which the page would read as full screen after a resize:
  // pin the screen to a 14-inch MacBook Pro's and the window to its top, as tests/e2e/run.mjs does.
  const PIN = `Object.defineProperty(window, "screenY", { configurable: true, get: () => 0 }); Object.defineProperty(screen, "width", { configurable: true, get: () => 1512 }); Object.defineProperty(screen, "height", { configurable: true, get: () => 982 });`;
  await context.addInitScript({ content: `${PIN}\nwindow.__SF_CONFIG = ${JSON.stringify(cfg)};\n${FAKE}\n${opts.extraInit || ""}` });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text())) errors.push(m.text()); });
  await page.goto(url);
  await page.waitForLoadState("domcontentloaded");
  await until(() => page.evaluate(() => document.title === "Spotframe"));
  await page.evaluate(() => document.fonts && document.fonts.ready).catch(() => {});
  return { context, page, errors, home, sf: path.join(home, ".spotframe"), close: () => context.close() };
}

/* ---------- screenshots and the index ---------- */
const index = [];
let seq = 0;
/** Saves build/ux/_tmp/<scene>-<seq>-<name>.png; finish() renames them into walk order (by scene key, then by time taken). */
export async function shot(scene, page, name, what, how) {
  fs.mkdirSync(path.join(OUT, "_tmp"), { recursive: true });
  const key = `${scene}-${String(++seq).padStart(4, "0")}`;
  await page.screenshot({ path: path.join(OUT, "_tmp", `${key}-${name}.png`) });
  const vp = page.viewportSize();
  index.push({ key, name, what, how, size: `${vp.width}×${vp.height}` });
  console.log("shot", key, name);
}
export function finish(extra = "") {
  index.sort((a, b) => (a.key < b.key ? -1 : 1));
  for (const f of fs.readdirSync(OUT)) if (/^\d\d-.*\.png$/.test(f)) fs.rmSync(path.join(OUT, f));
  const lines = ["# Spotframe UX walk", "", `Build ${BUILD_ID}. One line per screenshot, in walk order. Made by \`node tests/ux/capture.mjs\` with the e2e stand-in for the Claude desktop runtime and a throwaway home folder; Claude's side is played through the files it would write. 1360×860 unless the line says 960×600.`, ""];
  index.forEach((e, i) => {
    const file = `${String(i + 1).padStart(3, "0")}-${e.name}.png`;
    fs.renameSync(path.join(OUT, "_tmp", `${e.key}-${e.name}.png`), path.join(OUT, file));
    lines.push(`- \`${file}\`${e.size === "1360×860" ? "" : ` (${e.size})`}: ${e.what} Reached by: ${e.how}`);
  });
  fs.rmSync(path.join(OUT, "_tmp"), { recursive: true, force: true });
  fs.writeFileSync(path.join(OUT, "index.md"), lines.join("\n") + "\n" + extra);
  return index.length;
}
const HTML = fs.readFileSync(path.join(BUILD, "spotframe.html"), "utf8");
export const BUILD_ID = (/Build ([0-9a-f]{7}\+?)/.exec(HTML) || [])[1];

/* ---------- the person's side ---------- */
const slug = (s) => s.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "video";
export const reviewIdFor = (file) => `${slug(path.basename(file))}-${fs.statSync(file).size.toString(36)}`;
export const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
export const visible = (page, sel) => page.isVisible(sel).catch(() => false);
export const text = (page, sel) => page.textContent(sel).then((t) => (t || "").trim()).catch(() => "");
export const noteCount = (page) => page.locator("#noteList > li").count();
/** Copies a film into the home folder under a name a person might use, so each has its own review. */
export function filmAs(home, name, src) { const dir = path.join(home, "Movies"); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, name); fs.copyFileSync(src, f); return f; }
export async function openVideo(page, file) {
  await page.evaluate((f) => { window.__sf.nextPick = f; }, file);
  await page.click((await visible(page, "#openBtn")) ? "#openBtn" : '#empty button:visible:has-text("Open video…")');
  const ok = await until(() => page.evaluate((f) => { const v = document.getElementById("v"); return v && v.readyState >= 2 && !document.getElementById("frame").hidden && document.getElementById("fileLabel").title === f; }, file), 8000);
  await sleep(250);
  return ok;
}
export const frameBox = (page) => page.locator("#ov").boundingBox();
export async function drag(page, from, to, { steps = 6, release = true } = {}) {
  const b = await frameBox(page);
  await page.mouse.move(b.x + b.width * from[0], b.y + b.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * to[0], b.y + b.height * to[1], { steps });
  if (release) await page.mouse.up();
}
export async function seekTo(page, t) {
  await page.evaluate((t) => new Promise((res) => { const v = document.getElementById("v"); v.pause(); v.onseeked = () => res(); v.currentTime = t; setTimeout(res, 1500); }), t);
  await sleep(150);
}
export async function boxNote(page, t, txt, from = [0.3, 0.3], to = [0.6, 0.6]) {
  const n = await noteCount(page);
  await seekTo(page, t);
  await drag(page, from, to);
  await page.keyboard.insertText(txt);
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === n + 1, 4000);
}
export async function frameNote(page, t, txt) {
  const n = await noteCount(page);
  await seekTo(page, t);
  await page.click("#cText");
  await page.keyboard.insertText(txt);
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === n + 1, 4000);
}
/** Parks the mouse where it hovers nothing, and lets toasts go. */
export async function settle(page, { toast = true } = {}) {
  const vp = page.viewportSize();
  await page.mouse.move(Math.round(vp.width / 2), vp.height - 3);
  if (toast) await page.evaluate(() => { document.getElementById("toast").hidden = true; });
  await sleep(150);
}
export const toastText = (page) => page.evaluate(() => (document.getElementById("toast").hidden ? "" : document.getElementById("toast").textContent));
/** A wait that stops the scene when what it waits for never comes, so no screenshot is taken of the wrong state. */
export const need = async (promise, what) => { const v = await promise; if (!v) throw new Error("never saw " + what); return v; };
export const waitToast = (page, re, ms = 5000) => need(until(async () => re.test(await toastText(page)), ms, 50), "the toast " + re);
export const clickMenu = (page, labels, from = "appMenu") => page.evaluate(([labels, from]) => {
  let items = window.__sf[from], it = null;
  for (const l of labels) { it = items.find((x) => x.label === l); items = it && it.submenu; }
  it.click({});
}, [labels, from]);
export const menuText = (page, from = "appMenu") => page.evaluate((from) => {
  const walk = (items, d) => (items || []).map((x) => "  ".repeat(d) + (x.label || x.role || x.type) + (x.accelerator ? `  [${x.accelerator}]` : "") + (x.enabled === false ? "  (disabled)" : "") + "\n" + walk(x.submenu, d + 1)).join("");
  return walk(window.__sf[from], 0);
}, from);

/* ---------- Claude's side ---------- */
let bump = 0;
/** Writes open.json the way the helper (spotframe.sh open) does. */
export function writeOpen(sf, file, previous = null) {
  const f = path.join(sf, "open.json");
  fs.rmSync(path.join(sf, "status.json"), { force: true });
  fs.writeFileSync(f, JSON.stringify({ path: file, previous }) + "\n");
  const t = Date.now() / 1000 + (++bump) * 0.01; fs.utimesSync(f, t, t);
}
export const waitStatus = (sf, states = ["loaded", "error", "queued", "asking"], ms = 8000) => need(until(() => { const j = readJSON(path.join(sf, "status.json")); return j && states.includes(j.state) ? j : null; }, ms), "status.json saying " + states.join("/"));
/** Writes progress.json as a Claude session would. minutesAgo backdates the file's save time (the app times a report by it). */
export function writeProgress(sf, id, step, detail = "", minutesAgo = 0) {
  const dir = path.join(sf, "reviews", id), f = path.join(dir, "progress.json");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ step, detail }));
  if (minutesAgo) { const t = Date.now() / 1000 - minutesAgo * 60; fs.utimesSync(f, t, t); }
}
export async function progressShown(page, name) { return need(until(async () => (await text(page, "#steps .pname")) === name, 4000), "the progress line " + name); }
