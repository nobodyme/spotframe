import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, seekTo, state, confirmDialog, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log, comments, writeProgress, writeOpen, waitStatus, sfState, clipAs, OUT, switchRows, clickMenu } from "./lib.mjs";
const pickOf = (page) => async (...k) => { const st = await state(page); return Object.fromEntries(k.map((x) => [x, st[x]])); };

// (a) Send on A, go to B before Claude reports, come back to A
{
  const s = await start(); const { page, sf, home } = s; const pick = pickOf(page);
  const A = clipAs(home, "alpha.mp4"), B = clipAs(home, "beta.mp4"), A2 = clipAs(home, "alpha-v2.mp4");
  const idA = reviewIdFor(A);
  await page.evaluate(() => { document.hasFocus = () => false; }); // the person is in another app: notifications are allowed
  await openVideo(page, A); await typedNote(page, "a1"); await page.click("#sendBtn"); await sleep(500);
  log("(a) A sent", await pick("send", "prog"));
  await openVideo(page, B); await sleep(1300);
  log("(a) on B: switcher", await switchRows(page)); await page.keyboard.press("Escape");
  log("(a) tray on B", (await sfState(page, "tray"))?.title);
  await openVideo(page, A); await sleep(1300);
  log("(a) back on A before any progress", await pick("send", "prog"));
  await shot(page, "07-a-back-on-A");
  writeProgress(sf, idA, { step: "working", detail: "Note 1 of 1" }); await sleep(2500);
  log("(a) after Claude writes working", { ...(await pick("send", "prog")), tray: (await sfState(page, "tray"))?.title || null, rows: await switchRows(page) });
  await page.keyboard.press("Escape");
  writeProgress(sf, idA, { step: "error", detail: "Need your call" }); await sleep(2500);
  log("(a) after Claude writes error", { prog: (await pick("prog")).prog, notifications: await sfState(page, "notifications") });
  writeOpen(sf, A2, idA); log("(a) v2", (await waitStatus(sf))?.state); await sleep(500);
  log("(a) v2 opened", { ...(await pick("file", "prog")), notifications: await sfState(page, "notifications") });
  await s.close();
}
// (b) Send on A then open A again from Open Recent
{
  const s = await start(); const { page, sf, home } = s; const pick = pickOf(page);
  const A = clipAs(home, "alpha.mp4"); const idA = reviewIdFor(A);
  await openVideo(page, A); await typedNote(page, "a1"); await page.click("#sendBtn"); await sleep(500);
  await clickMenu(page, ["File", "Open Recent", "alpha.mp4"]); await sleep(1500);
  log("(b) reopened same video right after Send", await pick("send", "prog"));
  writeProgress(sf, idA, { step: "working", detail: "Note 1 of 1" }); await sleep(2500);
  log("(b) after Claude writes working", await pick("send", "prog"));
  await s.close();
}
// (c) new version of A waits in the bar while on B; then open the old A
{
  const s = await start(); const { page, sf, home } = s; const pick = pickOf(page);
  const A = clipAs(home, "alpha.mp4"), B = clipAs(home, "beta.mp4"), A2 = clipAs(home, "alpha-v2.mp4");
  const idA = reviewIdFor(A);
  await openVideo(page, A); await typedNote(page, "a1"); await page.click("#sendBtn"); await sleep(500);
  writeProgress(sf, idA, { step: "working", detail: "On it" }); await sleep(1300);
  await openVideo(page, B); await sleep(1300);
  writeOpen(sf, A2, idA); log("(c) v2 while on B", (await waitStatus(sf))?.state); await sleep(400);
  log("(c) bar", await pick("ready", "badge")); await shot(page, "07-c-ready-bar");
  log("(c) switcher", await switchRows(page)); await page.keyboard.press("Escape");
  await clickMenu(page, ["File", "Open Recent", "alpha.mp4"]); await sleep(1500);
  log("(c) after opening the OLD alpha.mp4 from Open Recent", { ...(await pick("file", "ready", "badge", "send", "prog")), rows: await switchRows(page), tray: (await sfState(page, "tray"))?.title || null });
  await shot(page, "07-c-old-open-bar-gone");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Meta+]"); await sleep(600);
  log("(c) ⌘] now", await pick("file", "toast"));
  await s.close();
}
