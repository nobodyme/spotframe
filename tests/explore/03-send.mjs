import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, seekTo, state, confirmDialog, noteCount, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log, comments, writeProgress, writeOpen, waitStatus, clipAs } from "./lib.mjs";
const s = await start(); const { page, sf, home, context } = s;
await context.grantPermissions(["clipboard-read", "clipboard-write"]);
const A = clipAs(home, "alpha.mp4"), A2 = clipAs(home, "alpha-v2.mp4");
await openVideo(page, A);
const rid = reviewIdFor(A), rj = () => readJSON(path.join(sf, "reviews", rid, "review.json"));
const send = async () => (await state(page)).send;
const last = async () => (await comments(page)).at(-1);
log("send, no notes", await send());
await page.click("#msgText"); await page.keyboard.type("hello"); log("send, message only no notes", await send());
await page.fill("#msgText", ""); await page.keyboard.type(" "); log("send, whitespace message", await send()); await page.fill("#msgText", "");
await seekTo(page, 0.5); await typedNote(page, "note one");
await seekTo(page, 1.5); await dragBoxNote(page, "note two boxed");
await seekTo(page, 2.5); await typedNote(page, "note three");
await page.evaluate(() => navigator.clipboard.writeText("MY OWN CLIPBOARD"));
await page.click("#msgText"); await page.keyboard.insertText("M".repeat(1195) + " END-OF-MESSAGE and then some more words that matter a lot");
log("send label with long message", await send());
await page.click("#sendBtn"); await sleep(500);
log("clipboard after Send (code route)", await page.evaluate(() => navigator.clipboard.readText()));
const c1 = await last();
log("comment 1 tail of message", c1.slice(c1.indexOf("Message from"), c1.indexOf("Message from") + 40) + " … " + JSON.stringify(c1.slice(c1.indexOf("MMMM") + 1180, c1.indexOf("MMMM") + 1240)));
log("review.json message length", rj().message.text.length);
log("after send", { send: await send(), prog: (await state(page)).prog });
writeProgress(sf, rid, { step: "working", detail: "Note 1 of 3" }); await sleep(1300);

// edit a sent note
const li = page.locator("#noteList > li").nth(0); await li.hover(); await li.locator('button[aria-label="Edit note"]').click();
await page.keyboard.type(" (edited after send)"); await page.keyboard.press("Enter"); await sleep(300);
log("after editing a sent note", { send: await send(), marks: await page.locator("#noteList .sentmark").count() });
await shot(page, "03-edited-after-send");
await page.click("#sendBtn"); await sleep(500);
log("comment 2 (after edit)", await last());
// delete a sent note
const li2 = page.locator("#noteList > li").nth(1); await li2.hover(); await li2.locator('button[aria-label="Delete note"]').click();
await confirmDialog(page); await page.click("#cfOk"); await sleep(400);
log("after deleting a sent note", { send: await send(), n: await noteCount(page) });
// Claude's new version arrives now (reply) while the deletion is unsent
writeOpen(sf, A2, rid);
const d = await confirmDialog(page, 4000);
log("reply dialog with only a deletion unsent", d); await shot(page, "03-reply-dialog-deletion");
await page.click("#cfCancel"); await sleep(300);
log("status after cancel", readJSON(path.join(sf, "status.json")));
await page.click("#sendBtn"); await sleep(500);
log("comment 3 (after delete)", await last());
// add a new note and send again → [new]
await seekTo(page, 3.2); await typedNote(page, "fourth, added later");
await page.click("#sendBtn"); await sleep(500);
log("comment 4 (new note)", await last());
// delete everything after send
await page.click("#clearBtn"); log("clear dialog", await confirmDialog(page)); await page.click("#cfOk"); await sleep(400);
log("after Clear all post-send", { send: await send(), prog: (await state(page)).prog, disk: rj().notes.length });
await shot(page, "03-cleared-after-send");
await s.close();

// copy route
const t = await start({ access: "granted", route: "no_session" }); await t.context.grantPermissions(["clipboard-read", "clipboard-write"]);
const B = clipAs(t.home, "beta.mp4");
await openVideo(t.page, B);
await typedNote(t.page, "copy route note");
log("route label", await text(t.page, "#routeLabel"));
await t.page.click("#routeBtn"); await sleep(300); await shot(t.page, "03-route-pop-nosession"); log("route pop", await text(t.page, "#routeText")); await t.page.keyboard.press("Escape");
await t.page.click("#sendBtn"); await sleep(600);
log("copy route after send", { ...(await state(t.page)), clipboard: await t.page.evaluate(() => navigator.clipboard.readText()), done: readJSON(path.join(t.sf, "done.json")) });
await shot(t.page, "03-copy-route-sent");
await t.page.evaluate(() => { window.__realNow = Date.now; Date.now = () => window.__realNow() + 50000; }); await sleep(1500);
log("copy route after 50s", { prog: (await state(t.page)).prog, line: await text(t.page, "#claudeText") });
await shot(t.page, "03-copy-route-unclaimed");
await t.close();
