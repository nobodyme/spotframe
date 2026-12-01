import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, seekTo, state, confirmDialog, noteCount, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log, OUT } from "./lib.mjs";
const sizes = [[1360, 860], [960, 600], [1920, 1200]];
for (const [w, h] of sizes) {
  const s = await start({ access: "granted" }, { viewport: { width: w, height: h } }); const { page } = s;
  await shot(page, `04-start-${w}`);
  await openVideo(page, CLIP);
  await seekTo(page, 0.5); await typedNote(page, "whole frame note");
  await seekTo(page, 1.5); await dragBoxNote(page, "boxed note");
  const measure = async (label) => {
    const out = [];
    for (let i = 0; i < await noteCount(page); i++) {
      const li = page.locator("#noteList > li").nth(i); await li.hover(); await sleep(200);
      out.push(await li.evaluate((li) => {
        const side = document.getElementById("scroll").getBoundingClientRect();
        const r = (e) => { const b = e.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.right)]; };
        const del = li.querySelector('button[aria-label="Delete note"]'), ed = li.querySelector('button[aria-label="Edit note"]');
        const hit = (e) => { const b = e.getBoundingClientRect(); const t = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!t && (t === e || e.contains(t)); };
        return { meta: li.querySelector(".meta").textContent, li: r(li), edit: r(ed), del: r(del), panelRight: Math.round(side.right), delClipped: del.getBoundingClientRect().right > side.right + 0.5, delClickable: hit(del), editClickable: hit(ed) };
      }));
    }
    log(`${w}x${h} ${label}`, out);
  };
  await measure("unsent");
  await page.click("#sendBtn"); await sleep(500);
  await measure("sent");
  const li = page.locator("#noteList > li").nth(0); await li.hover(); await sleep(200);
  const b = await li.boundingBox();
  await page.screenshot({ path: path.join(OUT, `04-note-acts-${w}.png`), clip: { x: b.x - 4, y: b.y - 4, width: Math.min(b.width + 30, w - b.x + 4), height: b.height + 8 } });
  await page.click('.seg [data-view="text"]'); await measure("sent, text view");
  await page.click('.seg [data-view="frames"]');
  await shot(page, `04-video-${w}`);
  // hint bar: are all hints visible?
  log(`${w} hint bar`, await page.evaluate(() => { const h = document.querySelector(".hint").getBoundingClientRect(); return [...document.querySelectorAll(".hint > span")].map((s) => { const r = s.getBoundingClientRect(); return s.textContent.trim().slice(0, 28) + (r.right > h.right ? "  << CLIPPED by " + Math.round(r.right - h.right) + "px" : ""); }); }));
  log(`${w} title bar`, await page.evaluate(() => { const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.right)]; }; return { fileBox: r("fileBox"), sw: r("swBtn"), chip: r("roundChip"), open: r("openBtn"), skill: r("skillBtn") }; }));
  // notes hidden
  await page.keyboard.press("Meta+b"); await sleep(400); await shot(page, `04-notes-hidden-${w}`);
  await page.keyboard.press("Meta+b"); await sleep(300);
  // filmstrip
  await page.click('[data-seek="film"]'); await sleep(2500);
  const sb = await page.locator("#seek").boundingBox();
  await page.mouse.move(sb.x + 2, sb.y + sb.height / 2); await sleep(200); await shot(page, `04-film-hover-left-${w}`);
  await page.mouse.move(sb.x + sb.width - 2, sb.y + sb.height / 2); await sleep(200); await shot(page, `04-film-hover-right-${w}`);
  log(`${w} hover tip at right edge`, await page.evaluate(() => { const t = document.getElementById("hoverTip").getBoundingClientRect(); return { left: Math.round(t.left), right: Math.round(t.right), vw: innerWidth }; }));
  await s.close();
}
