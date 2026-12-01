import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, drag, frameBox, seekTo, state, confirmDialog, noteCount, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log } from "./lib.mjs";
const s = await start(); const { page, sf } = s;
await openVideo(page, CLIP);
const rid = reviewIdFor(CLIP), rj = () => readJSON(path.join(sf, "reviews", rid, "review.json"));
const pick = async (...k) => { const st = await state(page); return Object.fromEntries(k.map((x) => [x, st[x]])); };
const lastRect = () => { const n = rj().notes; return n.map((x) => `${x.tc} ${JSON.stringify(x.rect)} ${x.text.slice(0, 30)}`); };

// D1 thin horizontal drag (wide, 2px tall)
await seekTo(page, 0.2);
const b = await frameBox(page);
await page.mouse.move(b.x + b.width * 0.2, b.y + b.height * 0.5); await page.mouse.down();
await page.mouse.move(b.x + b.width * 0.6, b.y + b.height * 0.5 + 1, { steps: 5 }); await page.mouse.up();
log("D1 thin drag", await pick("target", "boxes", "composerActive"));
await page.keyboard.type("thin box"); await page.keyboard.press("Enter"); await sleep(400);
// D2 tiny drag 6px
await seekTo(page, 0.4);
await page.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.5); await page.mouse.down();
await page.mouse.move(b.x + b.width * 0.5 + 6, b.y + b.height * 0.5 + 6, { steps: 3 }); await page.mouse.up();
log("D2 tiny drag", await pick("target", "boxes", "composerActive", "paused"));
await page.keyboard.type("tiny drag"); await page.keyboard.press("Enter"); await sleep(400);
// D3 drag past the frame edge (to the right & below, outside the picture)
await seekTo(page, 0.6);
await page.mouse.move(b.x + b.width * 0.7, b.y + b.height * 0.7); await page.mouse.down();
await page.mouse.move(b.x + b.width + 200, b.y + b.height + 80, { steps: 6 }); await page.mouse.up();
log("D3 past edge", await pick("target", "boxes", "composerActive"));
await page.keyboard.type("past edge"); await page.keyboard.press("Enter"); await sleep(400);
// D4 release outside the window
await seekTo(page, 0.8);
await page.mouse.move(b.x + b.width * 0.3, b.y + b.height * 0.3); await page.mouse.down();
await page.mouse.move(-50, -50, { steps: 6 }); await page.mouse.up();
log("D4 released outside window", await pick("target", "boxes", "composerActive", "drawing"));
await shot(page, "02-D4-outside");
await page.keyboard.type("released outside"); await page.keyboard.press("Enter"); await sleep(400);
// D5 N then drag while playing
await page.locator("#stage").focus(); await page.keyboard.press("Escape");
await seekTo(page, 1.0);
await page.keyboard.press("Space"); await sleep(300);
log("D5 playing?", await pick("paused", "t"));
await page.keyboard.press("n"); await sleep(100);
const tAtN = (await state(page)).t;
await drag(page, [0.1, 0.1], [0.3, 0.3]);
await page.keyboard.type("while playing"); await page.keyboard.press("Enter"); await sleep(500);
log("D5 after", { tAtN, ...(await pick("paused", "t", "target")) });
// D6 typing while playing
await page.locator("#stage").focus(); await seekTo(page, 2.0);
await page.keyboard.press("Space"); await sleep(250);
await page.click("#cText"); const tType = (await state(page)).t; await page.keyboard.type("typed while playing"); await page.keyboard.press("Enter"); await sleep(500);
log("D6", { tType, ...(await pick("paused", "t")) });
log("rects on disk", lastRect());

// E special characters
await seekTo(page, 2.6);
await page.click("#cText");
await page.keyboard.insertText(`He said "move it" \\ back\\slash 'single' <b>tag</b> & 🎬👩‍👩‍👧 émoji ${"$"}{x} \`tick\``);
await page.keyboard.press("Shift+Enter"); await page.keyboard.type("second line"); await page.keyboard.press("Shift+Enter"); await page.keyboard.type("third line");
await shot(page, "02-E-multiline-composer");
await page.keyboard.press("Enter"); await sleep(500);
await seekTo(page, 2.8);
await page.click("#cText"); await page.keyboard.insertText("L".repeat(1000) + " " + "word ".repeat(200)); await sleep(100);
await shot(page, "02-E-2000-composer");
await page.keyboard.press("Enter"); await sleep(600);
log("E disk texts", rj().notes.map((n) => [n.tc, n.text.length, n.text.slice(0, 90)]));
await shot(page, "02-E-list");
await page.click('.seg [data-view="text"]'); await shot(page, "02-E-list-text"); await page.click('.seg [data-view="frames"]');
// Delete dialog on the long note
const li = page.locator("#noteList > li").last(); await li.scrollIntoViewIfNeeded(); await li.hover();
await li.locator('button[aria-label="Delete note"]').click();
log("delete dialog (long)", await confirmDialog(page)); await shot(page, "02-E-delete-long");
await page.keyboard.press("Escape");
const li2 = page.locator("#noteList > li").nth(await noteCount(page) - 2); await li2.hover(); await li2.locator('button[aria-label="Delete note"]').click();
log("delete dialog (special)", await confirmDialog(page)); await shot(page, "02-E-delete-special");
await page.keyboard.press("Enter"); await sleep(300); // focus is on Cancel
log("after Enter on dialog", { n: await noteCount(page), confirm: await visible(page, "#confirm") });

// End of video: note at the very end
await page.locator("#stage").focus();
await page.keyboard.press("Shift+ArrowRight"); await page.keyboard.press("Shift+ArrowRight"); await sleep(300);
log("at end", await pick("t", "tc", "target"));
await page.keyboard.press("."); await sleep(200);
log("at end + .", await pick("t", "tc"));
await typedNote(page, "note at the very end");
log("end note on disk", rj().notes.filter((n) => n.text.includes("very end")).map((n) => [n.t, n.tc]));
await page.keyboard.press(","); await sleep(200);
log("end then ,", await pick("t", "tc"));
// Send and look at the comment
await page.click("#sendBtn"); await sleep(500);
const c = await page.evaluate(() => window.__sf.comments.at(-1));
log("comment (" + new TextEncoder().encode(c).length + " bytes)", c);
await s.close();
