// Pairs the pictures of two UX walks by scene name (the part of the file name after the number).
//   node tests/ux/pair.mjs <before-dir> <after-dir> <out-dir>
// Writes <out-dir>/<name>.png (before on the left, after on the right) for every scene that differs, and <out-dir>/pairs.md:
// the pairs that differ (with the share of changed pixels), the identical ones, the scenes only in before and only in after.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const [beforeDir, afterDir, outDir] = process.argv.slice(2);
if (!beforeDir || !afterDir || !outDir) { console.error("usage: node tests/ux/pair.mjs <before-dir> <after-dir> <out-dir>"); process.exit(2); }

/** { name → { file, n } } for the NN-name.png files of a walk, and the scene line of its index.md. */
function scenes(dir) {
  const out = new Map(), lines = new Map();
  try {
    for (const l of fs.readFileSync(path.join(dir, "index.md"), "utf8").split("\n")) {
      const m = /^- `\d+-(.+)\.png`(?: \([^)]*\))?: (.*?)(?: Reached by: .*)?$/.exec(l);
      if (m) lines.set(m[1], m[2]);
    }
  } catch {}
  for (const f of fs.readdirSync(dir).sort()) {
    const m = /^(\d+)-(.+)\.png$/.exec(f);
    if (m) out.set(m[2], { file: path.join(dir, f), n: +m[1], what: lines.get(m[2]) || "" });
  }
  return out;
}
const before = scenes(beforeDir), after = scenes(afterDir);
fs.mkdirSync(outDir, { recursive: true });
for (const f of fs.readdirSync(outDir)) if (/\.png$/.test(f) || f === "pairs.md") fs.rmSync(path.join(outDir, f));

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<canvas id=c></canvas>");
/** Draws both pictures side by side under their labels; returns the PNG and the share of pixels that differ (by more than a rounding error). */
const compose = (a, b) => page.evaluate(async ([a, b]) => {
  const load = (s) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = "data:image/png;base64," + s; });
  const [A, B] = [await load(a), await load(b)];
  let changed = 0;
  if (A.width === B.width && A.height === B.height) {
    const px = (im) => { const c = document.createElement("canvas"); c.width = im.width; c.height = im.height; const x = c.getContext("2d"); x.drawImage(im, 0, 0); return x.getImageData(0, 0, im.width, im.height).data; };
    const da = px(A), db = px(B);
    for (let i = 0; i < da.length; i += 4) if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 24) changed++;
    changed /= A.width * A.height;
  } else changed = 1;
  const GAP = 12, HEAD = 26, W = A.width + GAP + B.width, H = HEAD + Math.max(A.height, B.height);
  const c = document.getElementById("c"); c.width = W; c.height = H;
  const x = c.getContext("2d");
  x.fillStyle = "#2b2b2b"; x.fillRect(0, 0, W, H);
  x.drawImage(A, 0, HEAD); x.drawImage(B, A.width + GAP, HEAD);
  x.font = "600 14px -apple-system, Helvetica, Arial, sans-serif"; x.textBaseline = "middle";
  x.fillStyle = "#ff9f7a"; x.fillText("Before", 8, HEAD / 2);
  x.fillStyle = "#7ee0a0"; x.fillText("After", A.width + GAP + 8, HEAD / 2);
  return { png: c.toDataURL("image/png").split(",")[1], changed };
}, [a, b]);

const differ = [], same = [];
for (const [name, b] of before) {
  const a = after.get(name);
  if (!a) continue;
  const { png, changed } = await compose(fs.readFileSync(b.file).toString("base64"), fs.readFileSync(a.file).toString("base64"));
  if (changed === 0) same.push({ name, a });
  else {
    const file = `${String(a.n).padStart(3, "0")}-${name}.png`;
    fs.writeFileSync(path.join(outDir, file), Buffer.from(png, "base64"));
    differ.push({ name, a, file, pct: changed * 100 });
  }
}
await browser.close();
const onlyBefore = [...before].filter(([n]) => !after.has(n)), onlyAfter = [...after].filter(([n]) => !before.has(n));
differ.sort((x, y) => x.a.n - y.a.n);
const pct = (p) => (p < 0.1 ? "<0.1" : p.toFixed(1)) + "%";
const md = [
  "# Before and after", "",
  `Before: \`${beforeDir}\` (${before.size} pictures). After: \`${afterDir}\` (${after.size} pictures). Matched by scene name.`,
  `${differ.length} differ, ${same.length} identical, ${onlyBefore.length} only in before (state gone), ${onlyAfter.length} only in after (new state).`, "",
  `## Differ (${differ.length})`, "",
  ...differ.map((d) => `- \`${d.file}\` (${pct(d.pct)} of the pixels changed)${d.a.what ? ": " + d.a.what : ""}`), "",
  `## Identical (${same.length})`, "",
  ...same.map((s) => `- ${s.name}`), "",
  `## Only in before: states that are gone (${onlyBefore.length})`, "",
  ...onlyBefore.map(([n, b]) => `- \`${path.basename(b.file)}\`${b.what ? ": " + b.what : ""}`), "",
  `## Only in after: new states (${onlyAfter.length})`, "",
  ...onlyAfter.map(([n, a]) => `- \`${path.basename(a.file)}\`${a.what ? ": " + a.what : ""}`), "",
];
fs.writeFileSync(path.join(outDir, "pairs.md"), md.join("\n"));
console.log(`${differ.length} differ, ${same.length} identical, ${onlyBefore.length} only before, ${onlyAfter.length} only after → ${path.join(outDir, "pairs.md")}`);
