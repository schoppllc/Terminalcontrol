# Workspace recovery — design

Date: 2026-07-24

## Problem

A FleetView window's workspace id lives in `sessionStorage` (`client/src/main.ts:19-26`).
`sessionStorage` is per-tab and is destroyed when the tab closes or the browser
restarts. On the next load a brand-new UUID is minted, `/api/panes?session=<new>`
returns an empty list, and the grid renders empty — even though every pane is
still alive in tmux and still listed under the old session id in `sessions.json`.

The terminals are not lost; the *pointer* from window to workspace is. Today
there is no way to re-establish that pointer from the page. Recovery requires
opening DevTools and setting `sessionStorage` by hand.

Observed instance: 17 live `fleet_*` tmux sessions on
`~/.fleetview/tmux-4280.sock`, all reachable via
`/api/panes?session=af54c8ed-ce60-4f56-a7e6-22c3323b483f`, invisible to a
freshly-reloaded browser tab.

## Goal

1. A browser restart lands the window back in the same grid automatically.
2. A visible picker lets the user see orphaned workspaces and attach to one
   deliberately.

Both, per user decision.

## Model

Panes already carry a `session` field, and that field *is* the identity of a
workspace. Workspaces are therefore already durable server-side. Only the
window→workspace pointer is fragile.

The design keeps workspaces exactly as they are and makes the pointer
re-establishable. **Adopting a workspace re-points the window at it** — the
client sets `sessionStorage["fleet-session"]` to the target workspace id and
reconnects. No server-side mutation of pane records.

Rejected alternative: having the server rewrite every pane's `session` to the
new window's id on adopt. It mutates persisted state on every adopt and makes it
possible for one window to silently steal panes from a live one, with no
compensating benefit.

The workspace is the stable thing; the window is the disposable thing.

## Server surface

One new endpoint:

```
GET /api/workspaces
→ [{ session, live, dormant, folders: string[], lastActive, layout, claimed }]
```

- `live` / `dormant` — pane counts in that workspace.
- `folders` — distinct `cwd` basenames, most recent first, for the summary line.
- `lastActive` — max `createdAt` across the workspace's panes.
- `layout` — saved layout name the workspace was opened from, else `null`.
- `claimed` — a `/control` WebSocket with that session is currently connected.

Workspaces with zero panes (live and dormant both 0) are not listed.

`claimed` needs no new plumbing: `server/index.js:409` already stores
`ws.fleetSession` on each control socket, and `controlClients`
(`server/index.js:44`) already holds the set. `claimed` is a scan of that set.

### Where `layout` comes from

The layout name is currently client-only — `main.ts:41` keeps it in
`sessionStorage["fleet-current-layout"]`, and `layout-store.js:9` keys layouts by
name with no session association. The server has no way to report it today.

Fix: `ptys.create()` accepts an optional `layout` name and stores it on the pane
record, and `POST /api/layouts/:name/open` (`server/index.js:337-362`) passes
`req.params.name` through when creating each slot's pane. `workspaces()` then
reports the layout of the workspace's most recently created pane that carries
one, else `null`.

This rides along in the existing pane persistence rather than adding a
session→layout map or a new file, and it self-heals: opening a different layout
with `mode: "overwrite"` sets the old panes aside and the new panes carry the new
name. Panes created ad-hoc via the folder picker carry no layout, so a workspace
the user has since hand-modified still reports the layout it came from — which is
the useful label.

The only new persisted state is this one optional string per pane.

## Auto-restore

`localStorage["fleet-last-session"]` records the workspace this window last
held. It is written when a session is established and on every adopt.
`localStorage` is chosen deliberately: it survives browser restart, which is
the failure being fixed.

On load:

1. If `sessionStorage["fleet-session"]` exists → use it. A plain refresh behaves
   exactly as it does today.
2. Else read `localStorage["fleet-last-session"]` and fetch `/api/workspaces`.
   Adopt that workspace only if it is listed, non-empty, and `claimed === false`.
3. Otherwise mint a fresh id → empty workspace, as today.

The `claimed` guard is what preserves the existing per-window layout model: a
second window opened while the first is live sees `claimed === true` and starts
empty, exactly as it does now. Auto-restore only fires when nobody else holds
the workspace.

`SESSION` therefore becomes async-resolvable rather than a synchronous IIFE.
Everything that reads `SESSION` must run after it resolves.

### Stale-claim edge case

If a control socket has not yet closed when the page reloads, a workspace can
briefly read as claimed and auto-restore will decline it. This is acceptable:
the picker still lists the workspace and the user can adopt it manually. No
timeout or heartbeat is added to chase this.

## Picker

Adopt is offered only when the current window's grid is empty (user decision).
The empty grid is therefore the picker's home — space that is blank today, so
the picker costs no additional chrome.

```
No terminals in this window.

  Pick up where you left off
  ┌──────────────────────────────────────────────────┐
  │ morning-grid — 17 terminals          9:43 AM     │
  │ Erkmo v3 · trumbone · Visible1 +4 more            │
  ├──────────────────────────────────────────────────┤
  │ 5 terminals                          Jul 2        │
  │ iremember · Audio Looper                          │
  └──────────────────────────────────────────────────┘
```

- Label is the saved layout name when the workspace has one, else the
  auto-summary. Counts, folders and last-active always show.
- Claimed workspaces are listed greyed, labelled "open in another window", and
  are not clickable. They appear so the user is never confused about where a
  grid went.
- Clicking an unclaimed row adopts it: re-point `sessionStorage`, write
  `localStorage`, reconnect the control socket, load panes.

The picker appears and disappears with the empty state, so it returns naturally
whenever the user closes every pane in a window.

Styling reuses the existing recovery-chip visual language
(`client/src/main.ts:477-510`, `renderRecovery`) so recovery of a *pane* and
recovery of a *workspace* read as the same family of action.

## Files touched

| File | Change |
|---|---|
| `server/pty-manager.js` | `workspaces()` summary method beside `list()` / `dormantList()`; `create()` accepts and persists an optional `layout` name |
| `server/index.js` | `GET /api/workspaces`, joining `workspaces()` with `claimed` from `controlClients`; layout-open route passes the layout name into `create()` |
| `client/src/main.ts` | async `SESSION` resolution (localStorage probe → adopt-or-mint); empty-state picker render; adopt action |
| `client/src/styles.css` | picker card styles |

## Verification

No test framework and no committed tests, per CLAUDE.md. Do **not** boot a real
server — `server/index.js` hardcodes `sessions.json` / `layouts.json` /
`tasks.json` under the repo root and would reattach real tmux sessions.

- Throwaway Node script exercising `PtyManager.workspaces()` against a temp
  state file and an isolated tmux socket: covers grouping, counts, folder
  summary, `lastActive`, layout-name derivation, and exclusion of empty
  workspaces. Not committed.
- `npm run typecheck` (tsc does not run under `vite build`).
- Manual browser checks for the three load paths:
  1. Refresh → same grid, no picker.
  2. Close tab, reopen → grid auto-restores.
  3. Second window while the first is live → starts empty, first window's
     workspace shown greyed in its picker.

## Out of scope

- **Pruning workspaces.** The current `sessions.json` holds 42 dormant panes
  whose tmux is dead; they will surface as one or two junk rows in the picker.
  No delete/forget action is built in this pass.
- **Adopting into a non-empty grid.** No merge and no set-aside path; adopt is
  simply not offered unless the window is empty.
