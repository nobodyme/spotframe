// A stand-in for the Claude desktop runtime (`window.claude`) that Spotframe talks to.
// The runner injects it before the page loads, with `window.__SF_CONFIG` set first:
//   access         "granted" | "prompt" | "denied" | "unavailable"  (full-access state)
//   installed      false = a browser tab that can install the app (no fs)
//   desktop        false = no desktop runtime at all
//   comments       false = no comments capability
//   route          what comments.canSendToClaude() answers (default "available")
//   pickPath       what the skill-file Finder dialog returns
// File calls go to the runner's throwaway home folder through `window.__fsBridge`.
// Everything the app asks of Claude is recorded on `window.__sf` for the checks.
(() => {
  const cfg = window.__SF_CONFIG || {};
  const sf = (window.__sf = { comments: [], permissionRequests: 0, manageCalls: 0, execs: [] });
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
  const fs = {
    readFile: async (p, enc) => (enc ? call("readFile", p, enc) : fromB64(await call("readFile", p, null))),
    writeFile: (p, data) => call("writeFile", p, typeof data === "string" ? { text: data } : { b64: toB64(data) }),
    appendFile: (p, data) => call("appendFile", p, { text: String(data) }),
    mkdir: (p, o) => call("mkdir", p, o || {}),
    stat: (p) => call("stat", p),
    exists: (p) => call("exists", p),
    rm: (p, o) => call("rm", p, o || {}),
    readdir: (p) => call("readdir", p),
  };
  let access = cfg.access || "granted";
  const installed = {
    install: { state: async () => "installed", request: async () => "installed" },
    permissions: {
      state: async (name) => (name ? access : { "full-access": access }),
      request: async () => {
        sf.permissionRequests++;
        if (access === "prompt") access = cfg.grantOnRequest === false ? "denied" : "granted";
        return { "full-access": access };
      },
      manage: async () => { sf.manageCalls++; },
    },
    window: { setOptions: async (o) => ({ applied: "now", reloading: false, options: o }) },
    app: { dock: { setIcon: async (icon) => { sf.dockIcon = icon; return { written: true }; } } },
    fs,
    childProcess: {
      exec: async (cmd) => {
        sf.execs.push(cmd);
        return { stdout: cfg.pickPath ? cfg.pickPath + "\n" : "", stderr: "", code: cfg.pickPath ? 0 : 1, signal: null, truncated: false };
      },
    },
  };
  const tab = { install: { state: async () => "available", request: async () => "installed" } };
  const desktop = cfg.desktop === false ? null : cfg.installed === false ? tab : installed;
  const comments = cfg.comments === false ? null : {
    canSendToClaude: async () => cfg.route || "available",
    anchorFor: async (el) => ({ path: "#" + (el.id || "page"), x: 0, y: 0 }),
    sendToClaude: async ({ text }) => {
      sf.comments.push(text);
      return { threadId: "t" + sf.comments.length, commentId: "c" + sf.comments.length };
    },
  };
  const room = { canSendToClaudeSession: async () => "off", sendToClaudeSession: async () => ({ to: "pane" }) };
  const caps = { desktop, comments, room, dictation: null };
  window.claude = { use: async (name) => (name in caps ? caps[name] : null) };
})();
