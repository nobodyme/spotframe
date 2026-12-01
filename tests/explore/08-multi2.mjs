import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, seekTo, state, confirmDialog, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log, comments, writeProgress, writeOpen, waitStatus, readStatus, sfState, clipAs, OUT, switchRows, clickMenu, noteCount } from "./lib.mjs";
const pickOf = (page) => async (...k) => { const st = await state(page); return Object.fromEntries(k.map((x) => [x, st[x]])); };
if (process.argv[2] !== "e") {
  const s = await start(); const { page, sf, home } = s; const pick = pickOf(page);
  const names = ["alpha", "beta", "gamma", "delta"]; const F = {}, F2 = {}, ID = {};
  for (const n of names) { F[n] = clipAs(home, n + ".mp4"); F2[n] = clipAs(home, n + "-v2.mp4"); ID[n] = reviewIdFor(F[n]); }
  for (const n of ["alpha", "beta", "gamma"]) { await openVideo(page, F[n]); await typedNote(page, n + " note 1"); await typedNote(page, n + " note 2"); await page.click("#sendBtn"); await sleep(400); writeProgress(sf, ID[n], { step: "working", detail: "Working on " + n }); await sleep(1200); }
  await openVideo(page, F.delta); await typedNote(page, "delta unsent note");
  await sleep(1300);
  log("(d) three rounds going", { rows: await switchRows(page), badge: (await pick("badge")).badge, tray: await sfState(page, "tray").then((t) => t && [t.title, t.toolTip]) });
  await shot(page, "08-d-switcher-3-rounds"); await page.keyboard.press("Escape");
  for (const n of ["alpha", "beta", "gamma"]) { writeOpen(sf, F2[n], ID[n]); log("(d) queue " + n, (await waitStatus(sf))?.state); await sleep(300); }
  log("(d) three ready", { ...(await pick("ready", "badge")), rows: await switchRows(page), tray: await sfState(page, "tray").then((t) => t && [t.title, t.toolTip]) });
  await shot(page, "08-d-switcher-3-ready"); await page.keyboard.press("Escape"); await shot(page, "08-d-bar-3-ready");
  // the bar's Open opens which one?
  await page.click("#readyBtn"); await sleep(1500);
  log("(d) bar Open opened", await pick("file", "ready", "badge", "prev"));
  await page.keyboard.press("Meta+]"); await sleep(1500);
  log("(d) ⌘] opened (left alpha-v2/gamma-v2 unchecked)", await pick("file", "ready", "badge"));
  log("(d) switcher now", await switchRows(page)); await shot(page, "08-d-switcher-mixed"); await page.keyboard.press("Escape");
  // ⌘P twice, arrows, Enter
  await page.keyboard.press("Meta+p"); await sleep(300); log("(d) ⌘P open", { open: await visible(page, "#swPop"), focus: (await pick("focus")).focus });
  await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("ArrowUp");
  log("(d) focused row", await page.evaluate(() => document.activeElement.textContent));
  await page.keyboard.press("Space"); await sleep(400);
  log("(d) Space on a focused switcher row", { open: await visible(page, "#swPop"), ...(await pick("file", "paused", "confirm")) });
  await page.keyboard.press("Escape"); await page.keyboard.press("Meta+p"); await sleep(300); await page.keyboard.press("Meta+p"); await sleep(300);
  log("(d) ⌘P twice closes", await visible(page, "#swPop"));
  await s.close();
}
{
  // (e) new version arrives while a note is half typed / dialogs are open
  const s = await start(); const { page, sf, home } = s; const pick = pickOf(page);
  const A = clipAs(home, "alpha.mp4"), A2 = clipAs(home, "alpha-v2.mp4"), A3 = clipAs(home, "alpha-v3.mp4"); const idA = reviewIdFor(A), idA2 = reviewIdFor(A2);
  await openVideo(page, A); await typedNote(page, "a1"); await typedNote(page, "a2"); await page.click("#sendBtn"); await sleep(400);
  writeProgress(sf, idA, { step: "rendering", detail: "Rendering" }); await sleep(1200);
  await page.click("#cText"); await page.keyboard.type("half typed when v2 lands");
  writeOpen(sf, A2, idA); await sleep(3500);
  log("(e1) v2 arrives mid-note, 3.5 s later", { status: readStatus(sf), ...(await pick("file", "composer", "confirm", "toast", "prog")) });
  await shot(page, "08-e1-midnote");
  await page.keyboard.press("Enter"); // save the note → now there is an unsent note
  const d = await confirmDialog(page, 4000);
  log("(e1) after saving the note", { dialog: d, status: readStatus(sf) }); await shot(page, "08-e1-dialog");
  // while this dialog is open, press keys that act on the app
  await page.keyboard.press("n"); await page.keyboard.press("."); await sleep(200);
  log("(e1) keys with the dialog open", await pick("paused", "drawing", "confirm", "tc"));
  if (d) { await page.click("#cfSend"); await sleep(1500); }
  log("(e1) Send notes first →", { ...(await pick("file", "prev", "send", "prog")), comment: (await comments(page)).at(-1)?.split("\n").filter((l) => l.startsWith("-") || l.startsWith("Spotframe")), status: readStatus(sf)?.state });
  await shot(page, "08-e1-after-send-first");
  // (e2) delete-confirm open on v2 when v3 lands
  await typedNote(page, "v2 note"); await page.locator("#prevList > li").nth(0).locator("button.fix").click(); await page.locator("#prevList > li").nth(1).locator("button.fix").click(); await page.locator("#prevList > li").nth(2).locator("button.fix").click();
  await page.click("#sendBtn"); await sleep(500);
  await page.click("#clearBtn"); log("(e2) clear dialog", await confirmDialog(page));
  writeOpen(sf, A3, idA2); log("(e2) v3 while the Clear dialog is open", (await waitStatus(sf))?.state); await sleep(600);
  log("(e2) state", { ...(await pick("file", "confirm", "notes", "prev")), dialog: await confirmDialog(page, 500) }); await shot(page, "08-e2-clear-dialog-over-v3");
  if (await visible(page, "#confirm")) { await page.click("#cfOk"); await sleep(500); }
  log("(e2) after confirming the stale dialog", { ...(await pick("file", "toast", "notes", "prev")), v2notesOnDisk: readJSON(path.join(sf, "reviews", idA2, "review.json"))?.notes.length });
  await s.close();
}
