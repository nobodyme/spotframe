import fs from "node:fs"; import path from "node:path";
import { start, shot, openVideo, typedNote, dragBoxNote, drag, frameBox, seekTo, state, confirmDialog, noteCount, visible, text, sleep, until, CLIP, reviewIdFor, readJSON, log } from "./lib.mjs";
const s = await start(); const { page, sf } = s;
await openVideo(page, CLIP);
const rid = reviewIdFor(CLIP), rj = () => readJSON(path.join(sf, "reviews", rid, "review.json"));

// A. two notes, then a half-typed draft, then click a note in the list
await seekTo(page, 0.5); await typedNote(page, "first note");
await seekTo(page, 1.5); await dragBoxNote(page, "second boxed");
await seekTo(page, 2.5);
await page.click("#cText"); await page.keyboard.type("half written draft that matters");
await page.locator("#noteList > li").first().locator(".th").click();
log("A: after clicking note 1 with a draft typed", await state(page));

// B. edit lost when clicking the note's own thumbnail / seek bar
await page.locator("#noteList > li").nth(1).hover();
await page.locator("#noteList > li").nth(1).locator('button[aria-label="Edit note"]').click();
await page.keyboard.type(" EDITED-TEXT");
await shot(page, "01-B-editing");
log("B0: editing", (await state(page)).notes);
await page.locator("#noteList > li").nth(1).locator(".th").click();
log("B1: after clicking own thumbnail while editing", (await state(page)).notes);
await page.locator("#noteList > li").nth(1).hover();
await page.locator("#noteList > li").nth(1).locator('button[aria-label="Edit note"]').click();
await page.keyboard.type(" EDITED-AGAIN");
const sb = await page.locator("#seek").boundingBox();
await page.mouse.click(sb.x + sb.width * 0.8, sb.y + sb.height / 2);
log("B2: after clicking the seek bar while editing (note selected)", (await state(page)).notes);
// B3: Frames/Text mid-edit and hide panel mid-edit
await page.locator("#noteList > li").nth(0).hover();
await page.locator("#noteList > li").nth(0).locator('button[aria-label="Edit note"]').click();
await page.keyboard.type(" E3");
await page.click('.seg [data-view="text"]');
log("B3: after Text view mid-edit", (await state(page)).notes);
await shot(page, "01-B3-text-view-editing");
await page.click('.seg [data-view="frames"]');
await page.click("#focusBtn"); await sleep(200); await page.click("#focusBtn"); await sleep(200);
log("B4: after hide/show panel mid-edit", (await state(page)).notes);
// Shift+Enter in edit
await page.locator("#noteList > li").nth(0).locator("textarea").focus();
await page.keyboard.press("Shift+Enter"); await page.keyboard.type("line two"); await page.keyboard.press("Enter");
await sleep(300);
log("B5: saved multi-line edit", { notes: (await state(page)).notes, disk: rj().notes.map((n) => n.text) });

// C. boxed draft, focus leaves the field
await seekTo(page, 3.0);
await drag(page, [0.2, 0.2], [0.5, 0.5]);
log("C0: after drag", await state(page));
const st = await page.locator("#stage").boundingBox();
await page.mouse.click(st.x + 6, st.y + st.height - 6); // stage padding
await sleep(250);
log("C1: clicked the stage background", await state(page));
await page.keyboard.press("Escape"); await sleep(150);
log("C2: Escape", await state(page));
await page.keyboard.press("Space"); await sleep(250);
log("C3: Space", await state(page));
await page.click("#playBtn"); await sleep(250);
log("C4: Play button", await state(page));
await shot(page, "01-C-stuck-box");
const fb = await frameBox(page);
await page.mouse.click(fb.x + fb.width * 0.8, fb.y + fb.height * 0.8); await sleep(250);
log("C5: click on picture", await state(page));
await page.click("#cText"); await page.keyboard.press("Escape"); await sleep(150);
log("C6: after focusing field + Esc", await state(page));

// C7: typed draft with text, then Play button
await page.click("#cText"); await page.keyboard.type("typed draft");
await page.click("#playBtn"); await sleep(300);
log("C7: typed draft then Play button", await state(page));
await page.click("#cText"); await page.keyboard.press("Escape");
await s.close();
