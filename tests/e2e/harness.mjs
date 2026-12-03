// What the end-to-end test and the README screenshots share: a static server for the
// built page, a throwaway home folder, and a browser session with the stand-in Claude
// runtime (fake-claude.js) whose file calls go to that folder on disk.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const BUILD = path.join(ROOT, "build");
const FAKE = fs.readFileSync(path.join(ROOT, "tests/e2e/fake-claude.js"), "utf8");

/** Serves build/: `/` is the page, anything else a file next to it. Resolves the server and its URL. */
export async function serve() {
  const TYPES = { ".html": "text/html; charset=utf-8", ".mp4": "video/mp4", ".js": "text/javascript" };
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "spotframe.html";
    const file = path.join(BUILD, path.basename(name === "index.html" ? "spotframe.html" : name));
    if (!fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

// A throwaway home folder for one test session. They are removed when the run ends: a full run makes dozens, with
// frame pictures and review copies in them, and left behind they add up to gigabytes in the system's temp folder.
const homes = [];
export const makeHome = () => { const home = fs.mkdtempSync(path.join(os.tmpdir(), "spotframe-e2e-")); homes.push(home); return home; };
process.on("exit", () => { for (const home of homes) try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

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

/** Opens the page in a new context with the fake runtime configured by `cfg`. `video` is a folder to record into. */
export async function openSession(browser, url, cfg, { home = makeHome(), video = null, viewport = { width: 1360, height: 860 }, scale = 1 } = {}) {
  const context = await browser.newContext({ viewport, screen: { width: 1512, height: 982 }, deviceScaleFactor: scale, ...(video ? { recordVideo: { dir: video, size: viewport } } : {}) });
  await context.exposeBinding("__fsBridge", bridge(home));
  await context.addInitScript({ content: `window.__SF_CONFIG = ${JSON.stringify(cfg)};\n${FAKE}` });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/fonts\.(googleapis|gstatic)/.test(m.text())) errors.push(m.text()); });
  await page.goto(url);
  await page.waitForLoadState("domcontentloaded");
  return { context, page, errors, home };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, timeout = 4000, step = 100) {
  const end = Date.now() + timeout;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = undefined; }
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}
