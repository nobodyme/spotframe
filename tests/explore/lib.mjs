// Shared helpers for the exploratory QA scripts. Serves a snapshot of build/spotframe.html taken at start.
import { chromium } from "playwright";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { ROOT, BUILD, makeHome, openSession, sleep, until } from "../e2e/harness.mjs";
export { sleep, until, makeHome, ROOT, BUILD };

export const OUT = path.join(BUILD, "explore");
fs.mkdirSync(OUT, { recursive: true });
export const CLIP = path.join(ROOT, "tests/fixtures/clip.mp4");
export const CLIP24 = path.join(ROOT, "tests/fixtures/clip-24fps.mp4");

const HTML = fs.readFileSync(path.join(BUILD, "spotframe.html"));
export const BUILD_ID = (/Spotframe ([0-9a-f]{7}\+?)/.exec(HTML.toString()) || [])[1] + " (" + HTML.length + " bytes)";
export async function serve() {
  const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(HTML); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

const slug = (s) => s.replace(/\.[^.]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "video";
export const reviewIdFor = (file) => `${slug(path.basename(file))}-${fs.statSync(file).size.toString(36)}`;
export const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

export async function start(cfg = { access: "granted" }, opts = {}) {
  const { server, url } = await serve();
  const browser = await chromium.launch();
  const home = opts.home || makeHome();
  fs.mkdirSync(path.join(home, ".spotframe"), { recursive: true });
  if (opts.setup !== false) {
    // Pretend Claude Code setup was skipped/complete so the start screen doesn't matter: not needed, tests open videos directly.
  }
  const s = await openSession(browser, url, cfg, { home, viewport: opts.viewport || { width: 1360, height: 860 } });
  const page = s.page;
  await until(() => page.evaluate(() => document.title === "Spotframe"));
  const close = async () => { await browser.close(); server.close(); };
  console.log("build", BUILD_ID, "home", home);
  return { ...s, browser, server, url, close, sf: path.join(home, ".spotframe") };
}

export const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${name}.png`) });
export const visible = (page, sel) => page.isVisible(sel).catch(() => false);
export const text = (page, sel) => page.textContent(sel).then((t) => (t || "").trim()).catch(() => "");
export const noteCount = (page) => page.locator("#noteList > li").count();
export async function openVideo(page, file) {
  await page.evaluate((f) => { window.__sf.nextPick = f; }, file);
  await page.click("#openBtn");
  return until(() => page.evaluate((f) => { const v = document.getElementById("v"); return v && v.readyState >= 2 && !document.getElementById("frame").hidden && document.getElementById("fileLabel").title === f; }, file), 8000);
}
export const frameBox = (page) => page.locator("#ov").boundingBox();
export async function drag(page, from, to, steps = 6) {
  const b = await frameBox(page);
  await page.mouse.move(b.x + b.width * from[0], b.y + b.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * to[0], b.y + b.height * to[1], { steps });
  await page.mouse.up();
}
export async function dragBoxNote(page, txt, from = [0.3, 0.3], to = [0.6, 0.6]) {
  const n = await noteCount(page);
  await drag(page, from, to);
  await page.keyboard.type(txt);
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === n + 1, 3000);
}
export async function typedNote(page, txt) {
  const n = await noteCount(page);
  await page.click("#cText");
  await page.keyboard.type(txt);
  await page.keyboard.press("Enter");
  await until(async () => (await noteCount(page)) === n + 1, 3000);
}
export async function seekTo(page, t) {
  await page.evaluate((t) => new Promise((res) => { const v = document.getElementById("v"); v.pause(); v.onseeked = () => res(); v.currentTime = t; setTimeout(res, 1500); }), t);
  await sleep(150);
}
export const comments = (page) => page.evaluate(() => window.__sf.comments.slice());
export const sfState = (page, key) => page.evaluate((k) => window.__sf[k], key);
export const clickMenu = (page, labels, from = "appMenu") => page.evaluate(([labels, from]) => {
  let items = window.__sf[from], it = null;
  for (const l of labels) { it = items.find((x) => x.label === l); items = it && it.submenu; }
  it.click({});
}, [labels, from]);
export async function confirmDialog(page, wait = 3000) {
  if (!(await until(() => visible(page, "#confirm"), wait))) return null;
  return {
    title: await text(page, "#cfTitle"), body: await text(page, "#cfBody"),
    buttons: await page.locator("#confirm .sf button:visible").allTextContents(),
  };
}
export const state = (page) => page.evaluate(() => {
  const v = document.getElementById("v"), $ = (id) => document.getElementById(id);
  return {
    file: $("fileLabel").title, t: +v.currentTime.toFixed(3), paused: v.paused, tc: $("tcNow").textContent, rate: v.playbackRate, rateLabel: $("rateBtn").textContent,
    notes: [...document.querySelectorAll("#noteList > li")].map((li) => li.querySelector("p,textarea") ? (li.querySelector("p") ? li.querySelector("p").textContent : "[editing] " + li.querySelector("textarea").value) : ""),
    prev: [...document.querySelectorAll("#prevList > li")].map((li) => li.querySelector("p").textContent + " [" + [...li.querySelectorAll('.checks button[aria-pressed="true"]')].map((b) => b.textContent).join() + "]"),
    send: $("sendBtn").textContent + ($("sendBtn").disabled ? " (disabled)" : ""),
    composer: $("cText").value, target: $("cTarget").textContent, composerActive: $("composer").classList.contains("active"),
    boxes: document.querySelectorAll("#ov .box").length, drawing: $("frame").classList.contains("drawing"),
    confirm: !$("confirm").hidden, toast: $("toast").hidden ? "" : $("toast").textContent,
    ready: $("readyBar").hidden ? "" : $("readyText").textContent, badge: $("needBadge").hidden ? "" : $("needBadge").textContent,
    prog: $("steps").hidden ? null : { name: document.querySelector("#steps .pname").textContent, detail: document.querySelector("#steps .pdetail").textContent, time: document.querySelector("#steps .ptime").textContent, bars: [...document.querySelectorAll("#steps .bars i")].map((b) => b.className).join(","), ask: !document.querySelector("#steps .pask").hidden },
    chip: $("roundChip").textContent, focus: document.activeElement ? document.activeElement.tagName + "#" + document.activeElement.id : "",
  };
});
let bump = 0;
// Writes open.json the way the helper does, making sure its mtime moves forward.
export function writeOpen(sf, file, previous = null) {
  const f = path.join(sf, "open.json");
  fs.rmSync(path.join(sf, "status.json"), { force: true });
  fs.writeFileSync(f, JSON.stringify({ path: file, previous }) + "\n");
  const t = Date.now() / 1000 + (++bump) * 0.01; fs.utimesSync(f, t, t);
}
export const readStatus = (sf) => readJSON(path.join(sf, "status.json"));
export const waitStatus = (sf, states = ["loaded", "error", "queued"], ms = 8000) => until(() => { const j = readStatus(sf); return j && states.includes(j.state) ? j : null; }, ms);
export const writeProgress = (sf, id, obj) => { fs.mkdirSync(path.join(sf, "reviews", id), { recursive: true }); fs.writeFileSync(path.join(sf, "reviews", id, "progress.json"), typeof obj === "string" ? obj : JSON.stringify({ at: new Date().toISOString(), ...obj })); };
export const switchRows = async (page) => {
  if (!(await visible(page, "#swPop"))) await page.click("#swBtn");
  await until(() => visible(page, "#swPop"));
  const rows = await page.evaluate(() => { const out = []; let g = ""; for (const e of document.getElementById("swPop").children) { if (e.className === "vgroup") g = e.textContent; else if (e.classList.contains("vrow")) out.push(`${g} | ${e.querySelector(".vname").textContent} | ${e.querySelector(".vsub").textContent} | ${e.querySelector(".vend").textContent}`); } return out; });
  return rows;
};
// Copies the fixture into the home folder under another name, so each has its own review.
export function clipAs(home, name, src = CLIP) { const f = path.join(home, name); fs.copyFileSync(src, f); return f; }
export const log = (label, v) => console.log(`\n## ${label}\n` + (typeof v === "string" ? v : JSON.stringify(v, null, 1)));
