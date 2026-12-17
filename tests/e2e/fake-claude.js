// A stand-in for the Claude desktop runtime (`window.claude`) that Spotframe talks to.
// The runner injects it before the page loads, with `window.__SF_CONFIG` set first:
//   access         "granted" | "prompt" | "denied" | "unavailable"  (full-access state)
//   installed      false = a browser tab that can install the app (no fs)
//   desktop        false = no desktop runtime at all
//   comments       false = no comments capability
//   route          what comments.canSendToClaude() answers (default "available")
//   pickPath       what the skill-file Finder dialog returns
//   ffmpeg         the path `command -v ffmpeg` finds, or unset for none
//   copySource     the playable file the stand-in ffmpeg "converts" to
//   copyDelay      milliseconds the stand-in ffmpeg works before it "converts" (the test can set this mid-run); kill() stops it,
//                  counted in `window.__sf.kills`, and it closes with code 255 as a killed ffmpeg does
//   spawnError     an error code ffmpeg fails to start with, e.g. "ENOENT" once it has been removed (the test can set this mid-run)
//   sendError      an error code every Send to Claude is refused with, e.g. "consent_required"
//   sendDelay      milliseconds a Send to Claude takes to answer (the test can set this and sendError mid-run)
//   badge          the Dock badge left over from an earlier run (the Dock keeps it across reloads)
//   dictation      true = a dictation capability. The test speaks through `window.__sf.dict`: partial(text),
//                  final(text) and state(name) deliver what the runtime would; `starts` and `stops` count the calls.
//                  start() reports "listening" and stop() "idle", as the runtime does
// The Open Video dialog returns `window.__sf.nextPick`, which the test sets before clicking.
// File calls go to the runner's throwaway home folder through `window.__fsBridge`.
// To catch an open half way, the test holds a file: `__sf.hold(path, ops)` makes those calls (default ["readFile"]) on
// that path, named exactly as the app names it ("~/.spotframe/…" or absolute), wait until `__sf.release(path)`.
// `__sf.waiting(path)` counts the calls waiting on it, and `__sf.reads[path]` every readFile of it. The config's
// `hold` (a list of paths) holds them from the start, to catch the app before it has read them at launch.
// Everything the app asks of Claude is recorded on `window.__sf` for the checks.
(() => {
  const cfg = window.__SF_CONFIG || {};
  const sf = (window.__sf = {
    comments: [], permissionRequests: 0, manageCalls: 0, execs: [], requested: [],
    notifications: [], badge: cfg.badge || "", tray: null, appMenu: null, popup: null, shown: [], spawns: [], nextPick: null, clipboard: null,
  });
  const fromB64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const toB64 = (u) => {
    let s = "";
    for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const call = async (op, ...args) => {
    const r = await window.__fsBridge(op, ...args);
    if (r && r.error) throw new Error(r.error);
    return r ? r.value : undefined;
  };
  const holds = {};
  sf.reads = {};
  sf.hold = (p, ops = ["readFile"]) => { let open; const until = new Promise((r) => { open = r; }); holds[p] = { ops, until, open, waiting: 0 }; };
  sf.release = (p) => { const h = holds[p]; delete holds[p]; if (h) h.open(); };
  sf.waiting = (p) => (holds[p] ? holds[p].waiting : 0);
  for (const p of cfg.hold || []) sf.hold(p);
  const gate = async (op, p) => {
    if (access !== "granted") throw new Error("EPERM: file access is off");
    if (op === "readFile") sf.reads[p] = (sf.reads[p] || 0) + 1;
    const h = holds[p];
    if (h && h.ops.includes(op)) { h.waiting++; await h.until; }
  };
  const fs = {
    readFile: async (p, enc) => { await gate("readFile", p); return enc ? call("readFile", p, enc) : fromB64(await call("readFile", p, null)); },
    writeFile: async (p, data) => { await gate("writeFile", p); return call("writeFile", p, typeof data === "string" ? { text: data } : { b64: toB64(data) }); },
    appendFile: (p, data) => call("appendFile", p, { text: String(data) }),
    mkdir: async (p, o) => { await gate("mkdir", p); return call("mkdir", p, o || {}); },
    stat: async (p) => { await gate("stat", p); return call("stat", p); },
    exists: (p) => call("exists", p),
    rm: (p, o) => call("rm", p, o || {}),
    readdir: (p) => call("readdir", p),
    copyFile: (a, b) => call("copyFile", a, b),
  };
  const done = (stdout) => ({ stdout, stderr: "", code: 0, signal: null, truncated: false });
  const failed = { stdout: "", stderr: "", code: 1, signal: null, truncated: false };
  // ffmpeg: reports a duration and some progress on stderr, then "converts" by copying copySource to the output path.
  function spawn(cmd, args = []) {
    sf.spawns.push([cmd, ...args]);
    const L = { out: [], err: [], close: [], error: [] };
    let killed = false;
    const proc = {
      pid: Promise.resolve(4242),
      stdout: { on: (_e, f) => L.out.push(f) },
      stderr: { on: (_e, f) => L.err.push(f) },
      stdin: { write: async () => {}, end: async () => {} },
      on: (e, f) => (L[e === "exit" ? "close" : e] || []).push(f),
      kill: async () => { sf.kills = (sf.kills || 0) + 1; killed = true; L.close.forEach((f) => f(255, null)); },
    };
    setTimeout(async () => {
      if (cfg.spawnError) { L.error.forEach((f) => f(Object.assign(new Error(`spawn ${cmd} ${cfg.spawnError}`), { code: cfg.spawnError }))); return; }
      L.err.forEach((f) => f("  Duration: 00:00:04.00, start: 0.000000, bitrate: 900 kb/s\n"));
      L.err.forEach((f) => f("frame=   60 fps=0.0 q=-1.0 size=  256kB time=00:00:02.00 bitrate=1048.6kbits/s\n"));
      if (cfg.copyDelay) await new Promise((res) => setTimeout(res, cfg.copyDelay));
      if (killed) return;
      try { await call("copyFile", cfg.copySource, args[args.length - 1]); L.close.forEach((f) => f(0, null)); }
      catch (e) { L.err.forEach((f) => f(String(e))); L.close.forEach((f) => f(1, null)); }
    }, 100);
    return proc;
  }
  let access = cfg.access || "granted";
  // The person turns file access off or on while the app runs: what the permission check and every file call answer.
  sf.setAccess = (st) => { access = st; };
  const installed = {
    install: { state: async () => "installed", request: async () => "installed" },
    permissions: {
      state: async (name) => (name ? access : { "full-access": access }),
      request: async (names) => {
        const out = {};
        for (const n of names || ["full-access"]) {
          sf.requested.push(n);
          if (n !== "full-access") { out[n] = "granted"; continue; }
          sf.permissionRequests++;
          if (access === "prompt") access = cfg.grantOnRequest === false ? "denied" : "granted";
          out[n] = access;
        }
        return out;
      },
      manage: async () => { sf.manageCalls++; },
    },
    window: { setOptions: async (o) => ({ applied: "now", reloading: false, options: o }), show: async () => { sf.shows = (sf.shows || 0) + 1; } },
    app: { dock: {
      setIcon: async (icon) => { sf.dockIcon = icon; return { written: true }; },
      setBadge: async (t) => { sf.badge = t; return true; },
      setProgress: async () => false,
    } },
    Menu: { setApplicationMenu: async (t) => { sf.appMenu = t; }, popup: async (t) => { sf.popup = t; } },
    notification: { show: async ({ body }) => { sf.notifications.push(body); } },
    tray: { set: async (o) => { sf.tray = o; return true; }, remove: async () => { sf.tray = null; } },
    shell: {
      showItemInFolder: async (p) => { sf.shown.push(p); },
      openPath: async (p) => { sf.shown.push(p); },
      trashItem: async (p) => { (sf.trashed = sf.trashed || []).push(p); },
    },
    os: { platform: async () => "darwin", homedir: () => call("homedir", "") },
    fs,
    childProcess: {
      exec: async (cmd, opts) => {
        sf.execs.push(cmd);
        if (cmd.includes("choose file of type")) { const p = sf.nextPick; sf.nextPick = null; return p ? done(p + "\n") : failed; }
        if (cmd.includes("command -v ffmpeg")) return cfg.ffmpeg ? done(cfg.ffmpeg + "\n") : failed;
        if (cmd === "pbcopy") { sf.clipboard = opts && opts.input; return done(""); }
        if (cmd === "sw_vers -productVersion") return done("26.1\n");
        if (cmd.startsWith("open 'https://")) return done("");
        return cfg.pickPath ? done(cfg.pickPath + "\n") : failed;
      },
      spawn,
    },
  };
  const tab = { install: { state: async () => "available", request: async () => "installed" } };
  const desktop = cfg.desktop === false ? null : cfg.installed === false ? tab : installed;
  const comments = cfg.comments === false ? null : {
    canSendToClaude: async () => cfg.route || "available",
    anchorFor: async (el) => ({ path: "#" + (el.id || "page"), x: 0, y: 0 }),
    sendToClaude: async ({ text }) => {
      if (cfg.sendDelay) await new Promise((r) => setTimeout(r, cfg.sendDelay));
      if (cfg.sendError) throw Object.assign(new Error(cfg.sendError + ": refused"), { code: cfg.sendError });
      // The real call refuses text over 4 KiB as UTF-8, or with control characters other than newlines and tabs.
      if (new TextEncoder().encode(text).length > 4096 || /[\u0000-\u0008\u000B-\u001F\u007F]/.test(text)) { sf.refused = (sf.refused || 0) + 1; throw new Error("invalid: text over 4 KiB or with control characters"); }
      sf.comments.push(text);
      return { threadId: "t" + sf.comments.length, commentId: "c" + sf.comments.length };
    },
  };
  const dictation = cfg.dictation ? (() => {
    const L = { partial: [], final: [], state: [] };
    const emit = (k, v) => L[k].forEach((f) => f(v));
    sf.dict = {
      starts: 0, stops: 0,
      partial: (text) => emit("partial", { text }), final: (text) => emit("final", { text }), state: (state) => emit("state", { state }),
    };
    return {
      start: async () => { sf.dict.starts++; setTimeout(() => sf.dict.state("listening"), 0); },
      stop: async () => { sf.dict.stops++; setTimeout(() => sf.dict.state("idle"), 0); },
      onPartial: (f) => L.partial.push(f), onFinal: (f) => L.final.push(f), onState: (f) => L.state.push(f),
    };
  })() : null;
  const caps = { desktop, comments, dictation };
  window.claude = { use: async (name) => (name in caps ? caps[name] : null) };
})();
