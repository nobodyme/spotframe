// Writes a real Spotframe review without anyone clicking: drives the built page (build/spotframe.html) in a
// headless Chromium with the stand-in Claude runtime, using real mouse and keyboard input, and keeps what each
// Send produced. Used for live rounds: the review folder goes to ~/.spotframe/reviews/ and the comment text to a
// real Claude Code session, which applies it and opens its new version in the installed app.
//
//   node tests/live/review.mjs plan.json out-dir
//
// plan.json: { "video": "/abs/video.mp4", "previous": "<review id>" | null,
//              "checks": ["fixed" | "still-wrong" | null, ...],          earlier notes, in order
//              "sends": [ { "message": "...", "notes": [ { "t": 1.5, "box": [x0, y0, x1, y1] | null, "text": "..." } ] } ] }
// Box corners are fractions of the frame. Each Send leaves out-dir/send-N/comment.txt and out-dir/send-N/review/.
// The stand-in home is build/live/home, kept between runs so a later round finds the earlier review.
import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { BUILD, serve, openSession, sleep, until } from "../e2e/harness.mjs";

const [planFile, outDir] = process.argv.slice(2);
const plan = JSON.parse(fs.readFileSync(planFile, "utf8"));
const home = path.join(BUILD, "live/home");
fs.mkdirSync(path.join(home, ".spotframe"), { recursive: true });
fs.rmSync(outDir, { recursive: true, force: true });
// A request left from an earlier run would be opened first when the page starts.
for (const f of ["open.json", "status.json"]) fs.rmSync(path.join(home, ".spotframe", f), { force: true });
const { server, url } = await serve();
const browser = await chromium.launch();
const { page, errors } = await openSession(browser, url, { access: "granted" }, { home });
const fail = async (why) => { await page.screenshot({ path: path.join(outDir, "failed.png") }).catch(() => {}); console.error("FAILED: " + why, errors.join(" | ")); await browser.close(); server.close(); process.exit(1); };
fs.mkdirSync(outDir, { recursive: true });

// Open the video the way Claude does, so a new version carries the review it answers.
await sleep(1500);
fs.writeFileSync(path.join(home, ".spotframe/open.json"), JSON.stringify({ path: plan.video, previous: plan.previous || null }));
const st = await until(() => { try { const j = JSON.parse(fs.readFileSync(path.join(home, ".spotframe/status.json"), "utf8")); return ["loaded", "error", "queued"].includes(j.state) ? j : null; } catch { return null; } }, 15000);
if (!st || st.state !== "loaded" || st.path !== plan.video) await fail("the video didn't open: " + JSON.stringify(st));
const id = st.review;

for (const [i, c] of (plan.checks || []).entries()) if (c) await page.locator("#prevList > li").nth(i).locator(c === "fixed" ? "button.fix" : "button.wrong").click();

const frame = () => page.locator("#ov").boundingBox();
let n = 0;
for (const send of plan.sends) {
  for (const note of send.notes || []) {
    await page.evaluate((t) => new Promise((res) => { const v = document.getElementById("v"); v.pause(); v.onseeked = () => res(); v.currentTime = t; setTimeout(res, 2000); }), note.t);
    await sleep(250);
    if (note.box) {
      const b = await frame();
      await page.mouse.move(b.x + b.width * note.box[0], b.y + b.height * note.box[1]);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width * note.box[2], b.y + b.height * note.box[3], { steps: 8 });
      await page.mouse.up();
    } else await page.click("#cText");
    await page.keyboard.type(note.text);
    await page.keyboard.press("Enter");
    await sleep(300);
  }
  if (send.message) { await page.click("#msgText"); await page.keyboard.type(send.message); }
  const before = await page.evaluate(() => window.__sf.comments.length);
  if (await page.isDisabled("#sendBtn")) await fail("Send is disabled: " + (await page.textContent("#sendBtn")));
  await page.click("#sendBtn");
  const got = await until(() => page.evaluate((k) => window.__sf.comments.length > k, before), 8000);
  if (!got) await fail("Send didn't produce a comment");
  await sleep(500);
  const dir = path.join(outDir, `send-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "comment.txt"), await page.evaluate(() => window.__sf.comments.at(-1)));
  fs.cpSync(path.join(home, ".spotframe/reviews", id), path.join(dir, "review"), { recursive: true });
  await page.screenshot({ path: path.join(dir, "app.png") });
}
if (errors.length) console.error("script errors: " + errors.join(" | "));
console.log(JSON.stringify({ review: id, sends: n, errors: errors.length }));
await browser.close(); server.close();
