# dsh-remote design

Goal: work on another machine from the DeepSeek Harness desktop app the way Claude Code's SSH
sessions work. Remote workspaces and sessions appear in the app's normal sidebar and open in the
normal Conversation UI; the agent, its tools, search and terminals run on the remote host. Plugins
only: nothing in DSH is changed.

## Claude Code → DSH map

What Claude Code's SSH sessions do, and how dsh-remote gives the same in DSH (plugins only).

| Claude Code (SSH environment) | dsh-remote | State |
|---|---|---|
| Add an SSH host (host, user, key from `~/.ssh/config`) | `dsh-remote setup <alias>` installs DSH and the companion on the host, adds the host to the app | done (CLI); in-app "add host" is M5 |
| Claude Code installed and run on the host | DSH runs on the host (`dsh web`) as a systemd user service with linger (nohup where there is none); the companion plugin serves the app over a 0600 Unix socket | done |
| Pick a folder on the host | In-app folder browser lists **SSH: <host>** above this machine's folders; browse, create folders, open | done |
| Session runs in that host folder | New session in a host workspace is created on the host; its agent, tools, shell and files are the host's | done |
| Sessions listed in the app, grouped by folder | Host conversations mirrored live into the sidebar under "<host> · <folder>" workspaces | done |
| Full transcript, live streaming, running state | Full host log restored; events, assistant stream and status pushed; stop button and spinner via a stand-in Agent | done |
| Prompt, queue, steer, stop, model choice, rename | The app's session commands are routed to the host's session controller | done |
| Permission prompts and questions answered in the app | Host approvals and ask-user questions claimed by the companion (prepended `approval/request` / `user-questions/request` listeners) and shown with DSH's own cards through `userQuestions.ask` on the stand-in Agent; replayed after a reconnect, withdrawn when the host turn ends | done |
| Diff / file view, terminal, previews of host ports | File tree and search, terminal, port forwards on demand | M4 |
| Attachments (images, files) in prompts | Images inline; staged files read from the app's attachment store and re-staged on the host; history images read from the host | done |
| Reconnect after sleep or network loss | One SSH master per host, reconnects forever (1 s → 30 s), catches up from the host log | done |
| Your setup (models, plugins, memory) on the host | Models and plugins of the source profile synced on connect and on change; dsh-dreaming's memory copied from this machine, the one dreamer | done |
| Your account / keys | Keys copied only with consent today; a key proxy that keeps them on this machine is M5 | partial |

## Shape

```
DSH desktop app (this machine)                          SSH host
┌───────────────────────────────────────────┐          ┌────────────────────────────────────┐
│ @natgurlain/dsh-remote (desktop profile)  │          │ dsh web (service, survives logout) │
│  connection: one OpenSSH master per host  │══ssh═════│  @natgurlain/dsh-remote/host       │
│    forwards: dsh web, key proxy (-R sock) │          │   push feed: session list + events │
│  remote client: RPC + /api/remote.mux     │          │   key-proxy client → models        │
│  mirror: stand-in Session + Agent per     │          │  sessions, tools, rg, PTY, sandbox │
│    remote session (native UI renders it)  │          └────────────────────────────────────┘
│  panels: file tree, terminal routed per   │
│    session; port forwards on demand       │
│  UI: hosts in sidebar, status, add host   │
└───────────────────────────────────────────┘
```

## Mechanisms (DSH 0.2.3-alpha.4, verified in source unless marked)

- **Wire.** Unary RPC is `POST /api/<ns>/<method>` with `{type:'client-request',rpcId,method,payload}`;
  streams (session follow, projections, terminal, file changes, `$events`) share one WebSocket mux at
  `/api/remote.mux`. A second program joins as an API client through `GET /connect?token=…&interactions=answer`
  (cookie), and only such clients receive approval and question waterfalls.
- **Mirror.** `ctx.sessions.prepare(id, { eventState: 'detached', seed, meta: { cwd } })` + `enter` +
  `announce` restores the remote log with its own seq numbers; live events go in with `Session.append`.
  DSH's Session constructor ends every restored log with a local `session/end-seed` resume marker;
  in a mirror that marker would take the seq of the host's next event (which the mirror then skips,
  and every seq the host's events carry points one event off), so the mirror declines exactly that
  append during its own `prepare` call and checks that its log ends where the host's does. Pushes
  that arrive while a mirror loads trigger a catch-up once it is ready.
  A stand-in Agent registered with `ctx.agents.register` makes the session controller route
  `prompt`/`steer` (followup/steer), `cancel`, `model.select` and inbox edits to it; the stand-in
  forwards each to the remote. Assistant chunks are re-emitted as `agent/assistant-stream`, the
  running state as `agent/status`. The local agent loop never runs for a mirrored session.
- **Log copies.** Each host log is kept here (`<root>/<host>/logs/<id>.json.gz`); on connect and on
  catch-up `session.read` carries `afterSeq` and that event's time, and the host sends only later
  events while that event is still its own (`from` in the answer), else the whole log. 44 jupyter
  conversations: 87 MB and ~70 s per app start before, 3 KB and ~4 s after.
  While connected a copy is brought up to date 5 s after a turn ends and every 2 minutes during one,
  read from the host (a mirrored event carries this machine's time), with the host's session header:
  dsh-token-usage counts host conversations from these files.
- **Local plugins.** A mirror's log must stay the host's, seq for seq, so the mirror declines every
  append that is not a host event (logged once per type). Plugins here that would act on a host
  conversation are routed instead: the title service skips it; goal changes and slash commands
  (`commands.list`/`execute`) go to the host's agent; this app's goal round driver never drives a
  stand-in (it refuses goal rounds; disarm and block are no-ops). Goal activation lives only in the
  memory of the DSH that runs the goal, so here it stays disarmed and the host pushes its activation
  changes, which are announced as `goal/activation-changed` for the goal bar.
- **Plugin sync.** The host's `web` profile follows the source profile's `dsh.profile.bundles`:
  built-ins are checked against the host DSH's own install, registry plugins are `pnpm add`ed at the
  version installed here, folder and tarball plugins are packed here (npm's `files` rules, content
  hash) and uploaded on demand (`plugins.sync` answers `need`, `plugins.upload`, sync again). Only
  packages and bundles the sync added are ever removed (`<DSH_HOME>/remote-sync/plugins.json`). The
  host patch is composed from parts (model rows, plugin rows, the companion row), so `models.sync`
  and `plugins.sync` never overwrite each other. DSH's HMR recomposes on a bundle-list or patch
  change, so no restart; it does not notice new code in a package it already has, so the plugin
  part starts with a `# Synced plugin packages:` line naming each synced package's version or hash,
  and an update changes the patch too. The companion is synced the same way: the plan always
  carries this machine's installed dsh-remote as a tarball package (not its bundle entry or its
  settings row, which name this machine's hosts), so updating it here updates every host on the next
  sync, hot, with no `dsh-remote upgrade`. dsh-dreaming: the host's automatic dreams are off; `dreaming.sync` copies
  the global store and each store of a placeholder folder, re-keyed to `ws-sha1(host folder)`, whole
  store at a time, before the plugin install; dsh-dreaming 0.3.4+ follows `HEAD` on disk.
- **Calls between plugins (`src/link.ts`).** A plugin that runs on both sides reads the DSH service
  `dshRemoteLink`, serves a named channel and calls it at the other end, in both directions. The
  app says hello first (method `link`; the host's messages are the push `link`), so older versions
  on either side are never called. A lost connection ends every call at once, on both sides.
  dsh-browser-agent uses the channel `browser` for agents here that need the user's browser; the
  app refuses it unless the host's entry has `shareBrowser: true`.
- **Quitting with the app (`src/quit.ts`, `quitWithApp`, off by default).** The app runs
  `systemctl --user start` once per SSH connection, and the service does not start at boot. A detached
  `sh` here reads a pipe the app's process holds; when the process is gone, however it ended, it waits
  8 s and runs `systemctl --user stop` on the host. An app that starts in that time ends the waiting
  process first. Plugin reloads keep it, and sleep or a lost connection never closes the pipe.
- **Approvals and questions.** Received as an answering client, re-emitted as waterfalls scoped to the
  stand-in Agent, answered locally, returned to the remote.
- **Panels.** Terminal: per session through the stand-in Agent's ctx (subprocess provider backed by the
  remote). File tree: its unary calls intercepted in the `connection/request` waterfall for mirrored
  sessions; live refresh from the remote's change feed.
- **Workspaces.** A Workspace needs a local directory, so each remote workspace gets a placeholder
  directory under `~/.dsh/remote/<host>/workspaces/`.

## Better than the prior art (dsh-waypoint)

| | dsh-waypoint | dsh-remote |
|---|---|---|
| SSH | a new connection per probe, tunnel and forward | one multiplexed master per host |
| Updates | polling 1.5 s for idle sessions, list every ~6 s | pushed for every session and the list |
| History | last 2,000 events | full history, paged on demand |
| Reconnect | gives up after 3 attempts | backs off forever, shows its state |
| State after restart | approvals, questions, ports lost | kept on both sides and replayed |
| API key | on the remote disk by default | stays on this machine (proxy over the SSH master) |
| Service | systemd --user without linger | systemd --user with linger, nohup fallback |
| DSH coupling | ~15 services monkey-patched, exact rc pins | one adapter layer, every seam checked at startup |
| Terminal | one HTTP POST per keystroke | streamed over the mux |

## Milestones

1. **M1, read-only mirror.** Remote sessions in the sidebar, full transcript, live streaming.
2. **M2, act.** Prompt, steer, stop, model choice, new remote sessions from the app.
3. **M3, interactions.** Approvals and ask-user questions answered in the app.
4. **M4, panels.** File tree and search, terminal, dev-server previews via port forwards.
5. **M5, operations.** Key proxy, service with linger, add-host UI, status, reconnect, doctor, upgrade.
6. **M6, ship.** Tests, docs, release.

Each milestone is used against a real host before the next starts.
