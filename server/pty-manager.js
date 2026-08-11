import * as pty from "node-pty";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { join, basename } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";

const SHELL =
  process.env.SHELL ||
  (process.platform === "win32" ? "powershell.exe" : "/bin/zsh");

// How much recent terminal output to retain per pane so a reconnecting browser
// can repaint the screen (scrollback) without the live process noticing.
const SCROLLBACK = 256 * 1024;

// Terminal-identity *queries* that programs (claude, tmux) emit to ask "what
// terminal is this?": Device Attributes (CSI c / > c / = c), XTVERSION (CSI > q),
// DSR cursor/status reports (CSI n), DECRQM mode queries (CSI $ p), and OSC
// color queries (payload ending in ";?"). They end up in pane.buffer, and if
// replayed verbatim on (re)attach, xterm.js in the browser answers each one
// AGAIN — and those answers get forwarded to the live shell as if typed,
// echoing junk like "1;2c0;276;0c" at the prompt. History never needs to
// re-ask, so strip queries from the replay. Responses (e.g. CSI ? 1;2 c) are
// inert to xterm.js and are left alone.
const TERM_QUERY_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[(?:[0-9;]*c|=[0-9;]*c|>[0-9;]*[cq]|[0-9;]*n|\?[0-9;]*n|\??[0-9;]*\$p)|\x1b\][0-9;]*;\?(?:\x07|\x1b\\)/g;

export function stripTermQueries(s) {
  return s.replace(TERM_QUERY_RE, "");
}

// Find a usable tmux. When present, shells run *inside* tmux so they survive the
// FleetView server restarting/crashing — we just reattach. Without tmux we fall
// back to spawning shells directly (they die with the server, as before).
function findTmux() {
  for (const c of ["tmux", "/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]) {
    try {
      execFileSync(c, ["-V"], { stdio: "ignore" });
      return c;
    } catch {}
  }
  return null;
}

/**
 * Owns the terminals. With tmux, each pane is a detached tmux session named
 * `fleet_<id>`; the pane's pty is a `tmux attach` bridge to it. Pane metadata is
 * persisted so that on restart we reattach to any sessions still alive.
 *
 * A pane is either **active** (live tmux session + bridge pty) or **dormant**
 * (metadata kept, no bridge — recoverable via `respawn`). Panes become dormant
 * when their tmux session vanishes unexpectedly (e.g. the tmux server is torn
 * down across a long system sleep) or when a layout "Replace" sets them aside.
 * This is deliberate: losing a pane's metadata means losing the ability to bring
 * the terminal back, so we never silently drop a pane the user didn't close.
 *
 * Emits:
 *   "attention" (paneId, kind)
 *   "exit"      (paneId, session)            — pane closed for good (user × )
 *   "died"      (paneId, session, info)      — pane became dormant (recoverable)
 */
export class PtyManager extends EventEmitter {
  constructor(port, stateFile) {
    super();
    this.port = port;
    this.panes = new Map();
    this.dormant = new Map();
    this.seq = 0;
    this.stateFile = stateFile;
    this.tmuxBin = findTmux();
    this.tmux = !!this.tmuxBin;

    // Keep the tmux server's socket on a STABLE path under the user's home, not
    // the default one in /tmp. macOS periodically sweeps /tmp and wipes it on
    // some power transitions, which would orphan/kill the tmux server and take
    // every terminal with it — exactly the failure dormant panes recover from.
    this.sock = null;
    if (this.tmux) {
      const dir = join(os.homedir(), ".fleetview");
      try {
        mkdirSync(dir, { recursive: true });
      } catch {}
      this.sock = join(dir, `tmux-${port}.sock`);
      // Make the inner tmux transparent + snappy for TUIs like Claude Code.
      spawnSync(this.tmuxBin, this._tx(["start-server"]), { stdio: "ignore" });
      spawnSync(this.tmuxBin, this._tx(["set-option", "-g", "escape-time", "10"]), { stdio: "ignore" });
      this._restore();
    }
  }

  // Prefix tmux args with a socket so the invocation targets the right server.
  // New panes use the stable socket (`this.sock`); panes restored from a prior
  // run keep whatever socket they were created on (a legacy `null` = tmux's
  // default /tmp socket), so an upgrade reattaches old sessions instead of
  // abandoning them. Without tmux this is never called.
  _tx(args, sock = this.sock) {
    return sock ? ["-S", sock, ...args] : args;
  }

  _hasSession(id, sock = this.sock) {
    if (!this.tmux) return false;
    return (
      spawnSync(this.tmuxBin, this._tx(["has-session", "-t", "fleet_" + id], sock), { stdio: "ignore" })
        .status === 0
    );
  }

  /**
   * Force tmux to re-emit the pane's authoritative current screen to its attached
   * client (our pty bridge). When a browser reconnects to a still-running server it
   * just re-hooks the existing pty buffer — tmux never sees a new attach, so a
   * full-screen TUI (Claude) that paints only via cursor moves would leave the box
   * blank until the next output. The raw `pane.buffer` replay can't reliably rebuild
   * that screen (sliced escape sequences / alternate-screen state), so we ask tmux
   * to repaint. No-op without tmux — a plain shell's buffer replay is enough.
   */
  _forceRedraw(pane) {
    if (!this.tmux || !pane || !pane.pty) return;
    try {
      const r = spawnSync(
        this.tmuxBin,
        this._tx(["list-clients", "-t", "fleet_" + pane.id, "-F", "#{client_tty}"], pane.sock),
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      const tty = String(r.stdout || "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)[0];
      if (!tty) return;
      spawnSync(this.tmuxBin, this._tx(["refresh-client", "-t", tty], pane.sock), { stdio: "ignore" });
    } catch {}
  }

  // Block synchronously without burning CPU (constructor-time only).
  _sleepSync(ms) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
      const end = Date.now() + ms;
      while (Date.now() < end) {}
    }
  }

  /**
   * Liveness check used during restore. A single has-session can transiently
   * fail right after the tmux server (re)starts or while many clients are
   * detaching at once — concluding "dead" then would wrongly demote a live
   * terminal to dormant. So we retry, but ONLY when the failure looks like the
   * server isn't reachable yet; a clean "can't find session" (server answered,
   * session genuinely absent) returns dead immediately, keeping startup fast.
   */
  _aliveAtRestore(id, sock) {
    if (!this.tmux) return false;
    const tries = 5;
    for (let i = 0; i < tries; i++) {
      const r = spawnSync(this.tmuxBin, this._tx(["has-session", "-t", "fleet_" + id], sock), { stdio: "pipe" });
      if (r.status === 0) return true;
      const err = (r.stderr || "").toString().toLowerCase();
      const serverUnreachable =
        !!r.error || err === "" || err.includes("no server") || err.includes("error connecting") || err.includes("no such file");
      if (!serverUnreachable) return false; // server answered: session is really gone
      if (i < tries - 1) this._sleepSync(200);
    }
    return false;
  }

  // ---- persistence + restore -------------------------------------------
  _persistState() {
    if (!this.stateFile) return;
    const dump = (p, dormant) => ({
      id: p.id,
      session: p.session,
      order: p.order,
      cwd: p.cwd,
      cmd: p.cmd,
      followUp: p.followUp,
      lastInput: p.lastInput || "",
      color: p.color || "",
      name: p.name || "",
      layout: p.layout || null,
      createdAt: p.createdAt,
      sock: p.sock ?? null,
      dormant,
      sessionAlive: dormant ? !!p.sessionAlive : undefined,
    });
    const data = [
      ...[...this.panes.values()].map((p) => dump(p, false)),
      ...[...this.dormant.values()].map((p) => dump(p, true)),
    ];
    try {
      writeFileSync(this.stateFile, JSON.stringify(data, null, 2));
    } catch (e) {
      console.warn(`[fleetview] could not write ${this.stateFile}: ${e.message}`);
    }
  }

  _blankPane(m) {
    return {
      id: m.id,
      cwd: m.cwd,
      cmd: m.cmd,
      session: m.session || null,
      order: m.order ?? this.seq,
      // Pre-upgrade entries have no `sock` → null = tmux's default socket, where
      // sessions from the old code still live, so we can reattach them.
      sock: m.sock !== undefined ? m.sock : null,
      pty: null,
      buffer: "",
      clients: new Set(),
      attention: { waiting: false, kind: null },
      followUp: !!m.followUp,
      lastInput: m.lastInput || "",
      color: m.color || "",
      name: m.name || "",
      // Which saved layout this pane came from, if any. Labels the workspace in
      // the recovery picker; pre-upgrade entries simply have none.
      layout: m.layout || null,
      createdAt: m.createdAt || Date.now(),
      sessionAlive: false,
      _intentional: false,
    };
  }

  _restore() {
    if (!this.stateFile || !existsSync(this.stateFile)) return;
    let saved;
    try {
      saved = JSON.parse(readFileSync(this.stateFile, "utf8"));
    } catch (e) {
      console.warn(`[fleetview] could not read ${this.stateFile} (${e.message}); starting with no restored terminals.`);
      return;
    }
    if (!Array.isArray(saved)) {
      console.warn(`[fleetview] ${this.stateFile} is not an array; ignoring it.`);
      return;
    }
    let restored = 0;
    let dormant = 0;
    for (const m of saved) {
      const pane = this._blankPane(m);
      if (pane.order >= this.seq) this.seq = pane.order + 1;
      const alive = this._aliveAtRestore(m.id, pane.sock);

      if (m.dormant) {
        // Was already set aside / dead. Keep it dormant; just re-check liveness.
        pane.sessionAlive = alive;
        this.dormant.set(pane.id, pane);
        dormant++;
        continue;
      }
      if (alive) {
        this._bridge(pane);
        this.panes.set(pane.id, pane);
        restored++;
      } else {
        // Its tmux session is gone — DON'T drop it (that loses the only way to
        // bring the terminal back). Keep it dormant so the UI can offer respawn.
        pane.sessionAlive = false;
        this.dormant.set(pane.id, pane);
        dormant++;
      }
    }
    if (restored || dormant)
      console.log(
        `[fleetview] reattached ${restored} terminal(s); ${dormant} dormant (recoverable) from a prior run.`
      );
    this._persistState();
  }

  // ---- the pty that bridges xterm <-> the shell ------------------------
  _bridge(pane) {
    const env = {
      ...process.env,
      FLEET_PANE_ID: pane.id,
      FLEET_PORT: String(this.port),
      TERM: "xterm-256color",
    };
    const term = this.tmux
      ? pty.spawn(this.tmuxBin, this._tx(["attach-session", "-t", "fleet_" + pane.id], pane.sock), {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          env,
        })
      : pty.spawn(SHELL, ["-l"], {
          name: "xterm-256color",
          cwd: pane.cwd,
          cols: 80,
          rows: 24,
          env,
        });
    pane.pty = term;
    term.onData((d) => {
      pane.buffer = (pane.buffer + d).slice(-SCROLLBACK);
      for (const ws of pane.clients) safeSend(ws, { t: "d", d });
    });
    term.onExit(() => {
      // An intentional teardown (× close, or set-aside on Replace) has already
      // moved this pane to its final home — don't touch it again here.
      if (pane._intentional) return;
      // Unexpected: the bridge died because the tmux session vanished (server
      // torn down, `exit` typed, etc). Keep the pane as dormant so the user can
      // bring it back instead of silently losing it.
      this.panes.delete(pane.id);
      pane.pty = null;
      pane.clients = new Set();
      pane.buffer = "";
      pane.sessionAlive = this._hasSession(pane.id, pane.sock);
      this.dormant.set(pane.id, pane);
      this._persistState();
      this.emit("died", pane.id, pane.session, this._dormantInfo(pane));
    });
  }

  _newTmuxSession(id, dir, sock = this.sock) {
    const name = "fleet_" + id;
    // Detached session running the login shell, in the chosen dir, with the
    // FLEET_* breadcrumbs the Claude Code hooks read. `-e` sets the session env.
    spawnSync(
      this.tmuxBin,
      this._tx([
        "new-session", "-d", "-s", name, "-x", "220", "-y", "50", "-c", dir,
        "-e", "FLEET_PANE_ID=" + id, "-e", "FLEET_PORT=" + this.port,
      ], sock),
      { stdio: "ignore" }
    );
    // Make it transparent: no status bar, no prefix key stealing input.
    for (const opt of [["status", "off"], ["prefix", "None"], ["prefix2", "None"]]) {
      spawnSync(this.tmuxBin, this._tx(["set-option", "-t", name, ...opt], sock), { stdio: "ignore" });
    }
  }

  _runStartup(pane) {
    if (!pane.cmd) return;
    setTimeout(() => {
      if (this.tmux) {
        spawnSync(this.tmuxBin, this._tx(["send-keys", "-t", "fleet_" + pane.id, pane.cmd, "Enter"], pane.sock), { stdio: "ignore" });
      } else {
        try {
          pane.pty.write(pane.cmd + "\r");
        } catch {}
      }
    }, 350);
  }

  create({ cwd, cmd, session, layout } = {}) {
    const id = randomUUID().slice(0, 8);
    const home = os.homedir();
    const dir = cwd && String(cwd).trim() ? String(cwd).replace(/^~/, home) : home;
    const startup = cmd === undefined ? "claude" : cmd;

    const pane = {
      id,
      cwd: dir,
      cmd: startup,
      session: session || null,
      order: this.seq++,
      pty: null,
      buffer: "",
      clients: new Set(),
      attention: { waiting: false, kind: null },
      followUp: false,
      lastInput: "",
      color: "",
      name: "",
      layout: layout || null,
      createdAt: Date.now(),
      sock: this.sock, // new sessions always live on the stable socket
      sessionAlive: false,
      _intentional: false,
    };

    if (this.tmux) this._newTmuxSession(id, dir, this.sock);
    this._bridge(pane);
    this.panes.set(id, pane);
    this._runStartup(pane);
    this._persistState();
    return pane;
  }

  /**
   * Bring a dormant pane back. If its tmux session is still alive (it was set
   * aside, not killed) we just re-attach — the Claude session and its full state
   * are preserved. If the session is gone we spawn a fresh one in the same folder
   * and re-run its command.
   */
  respawn(id) {
    const pane = this.dormant.get(id);
    if (!pane) return null;
    const alive = this._hasSession(id, pane.sock);
    const fresh = this.tmux && !alive;
    if (fresh) {
      // A dead session is recreated on the stable socket — migrating it forward
      // off any legacy default-socket location it used to live on.
      pane.sock = this.sock;
      this._newTmuxSession(id, pane.cwd, this.sock);
    }

    pane._intentional = false;
    pane.pty = null;
    pane.buffer = "";
    pane.clients = new Set();
    pane.attention = { waiting: false, kind: null };
    this._bridge(pane);
    this.dormant.delete(id);
    this.panes.set(id, pane);
    // Only (re-)run the command on a fresh session; a reattach already has it.
    if (fresh || !this.tmux) this._runStartup(pane);
    this._persistState();
    return this.info(id);
  }

  /** Drop a dormant pane for good (user chose not to recover it). */
  discardDormant(id) {
    const pane = this.dormant.get(id);
    if (!pane) return;
    if (this.tmux) {
      // If its session was merely set aside (still alive), kill it now.
      spawnSync(this.tmuxBin, this._tx(["kill-session", "-t", "fleet_" + id], pane.sock), { stdio: "ignore" });
    }
    this.dormant.delete(id);
    this._persistState();
  }

  attach(id, ws) {
    const pane = this.panes.get(id);
    if (!pane) {
      try {
        ws.close();
      } catch {}
      return;
    }
    pane.clients.add(ws);
    // Strip at replay time (not as chunks arrive) so a query split across two
    // pty data events still matches once assembled.
    safeSend(ws, { t: "d", d: stripTermQueries(pane.buffer) });
    // Replaying pane.buffer alone can't rebuild a full-screen TUI's screen on a
    // fresh reconnect (the box would show blank). Give the client a beat to open
    // and send its size, then have tmux repaint the authoritative current screen.
    setTimeout(() => this._forceRedraw(pane), 60);
    ws.on("message", (raw) => {
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (m.t === "d") {
        try {
          pane.pty.write(m.d);
        } catch {}
      } else if (m.t === "r") {
        try {
          pane.pty.resize(Math.max(2, m.cols | 0), Math.max(2, m.rows | 0));
        } catch {}
      }
    });
    ws.on("close", () => pane.clients.delete(ws));
  }

  setAttention(id, kind) {
    const pane = this.panes.get(id);
    if (!pane) return;
    pane.attention = { waiting: true, kind };
    this.emit("attention", id, kind);
  }

  clearAttention(id) {
    const pane = this.panes.get(id);
    if (pane) pane.attention = { waiting: false, kind: null };
  }

  setFollowUp(id, on) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.followUp = !!on;
    this._persistState();
  }

  // The last prompt the user submitted to this pane's Claude (from the
  // UserPromptSubmit hook). Pinned in the UI so you can see what you last asked.
  setLastInput(id, text) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.lastInput = String(text || "").slice(0, 2000);
    this._persistState();
  }

  lastInputOf(id) {
    return (this.panes.get(id) || this.dormant.get(id))?.lastInput || "";
  }

  // A user-chosen tint for this pane's border (a hex string, or "" to clear).
  setColor(id, color) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.color = String(color || "").slice(0, 32);
    this._persistState();
  }

  // A user-chosen display name ("" = fall back to the cwd basename in the UI).
  setName(id, name) {
    const pane = this.panes.get(id) || this.dormant.get(id);
    if (!pane) return;
    pane.name = String(name || "").trim().slice(0, 60);
    this._persistState();
  }

  /** User closed the pane (×) — destroy it for good. */
  kill(id) {
    const pane = this.panes.get(id);
    if (!pane) {
      // Closing a pane that's already dormant just discards it.
      if (this.dormant.has(id)) this.discardDormant(id);
      return;
    }
    pane._intentional = true; // stop onExit from resurrecting it as dormant
    if (this.tmux) {
      spawnSync(this.tmuxBin, this._tx(["kill-session", "-t", "fleet_" + id], pane.sock), { stdio: "ignore" });
    }
    try {
      pane.pty.kill();
    } catch {}
    this.panes.delete(id);
    this._persistState();
  }

  /**
   * Set a pane aside without killing its work (used by layout "Replace"). The
   * tmux session keeps running detached; the pane goes dormant and can be
   * respawned later with its Claude session fully intact. Without tmux there's
   * nothing to detach, so it behaves like a recoverable (but fresh-on-respawn)
   * dormant pane.
   */
  setAside(id) {
    const pane = this.panes.get(id);
    if (!pane) return null;
    pane._intentional = true; // detaching kills the bridge pty; don't double-handle
    const alive = this._hasSession(id, pane.sock);
    try {
      pane.pty.kill(); // kills the attach client → detaches; tmux session lives on
    } catch {}
    this.panes.delete(id);
    pane.pty = null;
    pane.clients = new Set();
    pane.buffer = "";
    pane.sessionAlive = alive;
    this.dormant.set(id, pane);
    this._persistState();
    return this._dormantInfo(pane);
  }

  info(id) {
    const p = this.panes.get(id);
    if (!p) return null;
    return {
      id: p.id,
      cwd: p.cwd,
      cmd: p.cmd,
      session: p.session,
      attention: p.attention,
      followUp: p.followUp,
      lastInput: p.lastInput || "",
      color: p.color || "",
      name: p.name || "",
      createdAt: p.createdAt,
    };
  }

  _dormantInfo(p) {
    return {
      id: p.id,
      cwd: p.cwd,
      cmd: p.cmd,
      session: p.session,
      followUp: p.followUp,
      name: p.name || "",
      createdAt: p.createdAt,
      order: p.order,
      sessionAlive: !!p.sessionAlive,
    };
  }

  sessionOf(id) {
    return (this.panes.get(id) || this.dormant.get(id))?.session ?? null;
  }

  idsOf(session) {
    return [...this.panes.values()]
      .filter((p) => p.session === session)
      .map((p) => p.id);
  }

  reorder(session, ids) {
    let i = 0;
    for (const id of ids) {
      const p = this.panes.get(id);
      if (p && p.session === session) p.order = i++;
    }
    this._persistState();
  }

  list(session) {
    return [...this.panes.values()]
      .filter((p) => session === undefined || p.session === session)
      .sort((a, b) => a.order - b.order)
      .map((p) => this.info(p.id));
  }

  dormantList(session) {
    return [...this.dormant.values()]
      .filter((p) => session === undefined || p.session === session)
      .sort((a, b) => a.order - b.order)
      .map((p) => this._dormantInfo(p));
  }

  /**
   * One row per workspace, for the recovery picker.
   *
   * A "workspace" is just the set of panes sharing a `session` id. That id
   * lives in the browser's sessionStorage, which dies with the tab — so after a
   * browser restart the terminals are all still here but no window knows the id
   * anymore. This is how a fresh window finds them again.
   *
   * Panes with no session (session === null) belong to no window and can't be
   * reattached to, so they're skipped. Newest workspace first.
   */
  workspaces() {
    const bySession = new Map();
    const push = (p, dormant) => {
      if (!p.session) return;
      let entries = bySession.get(p.session);
      if (!entries) bySession.set(p.session, (entries = []));
      entries.push({ p, dormant });
    };
    for (const p of this.panes.values()) push(p, false);
    for (const p of this.dormant.values()) push(p, true);

    const rows = [];
    for (const [session, entries] of bySession) {
      // Newest pane first: the folder list and the layout label should describe
      // what the workspace looks like now, not what it started out as.
      entries.sort((a, b) => (b.p.createdAt || 0) - (a.p.createdAt || 0));

      const folders = [];
      for (const { p } of entries) {
        const f = basename(p.cwd || "") || p.cwd || "";
        if (f && !folders.includes(f)) folders.push(f);
      }

      rows.push({
        session,
        live: entries.filter((e) => !e.dormant).length,
        dormant: entries.filter((e) => e.dormant).length,
        folders,
        lastActive: entries.reduce((max, e) => Math.max(max, e.p.createdAt || 0), 0),
        layout: entries.find((e) => e.p.layout)?.p.layout || null,
      });
    }
    return rows.sort((a, b) => b.lastActive - a.lastActive);
  }
}

function safeSend(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
  } catch {}
}
