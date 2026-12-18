# Changelog

## 0.6.0

- **Settings → Remote page and one-click companion upgrades.** Shows every configured SSH host's connection status, compares this machine's DSH version against the host's companion version, and lets you upgrade or reinstall a host's DSH in one click with live progress output (`/api/dsh-remote.status`, `/api/dsh-remote.upgrade`).
- **Outdated sidebar badge.** Hidden when all hosts match your local DSH version; appears in the sidebar footer only when a host is outdated or currently upgrading.
- **`/remote upgrade <host>`** slash command triggers the same upgrade from any conversation.

## 0.5.4

- **Memory is sent to a host in small pieces, and only what it lacks.** dsh-dreaming's whole memory (12 MB here) went to the host in one message on every connect, every change and every 10 minutes. All traffic to a host shares one SSH connection, so on a slow link that message held up the chats and SSH's own keepalive, the connection dropped, and the next one began with the same message. Now the host first says what it has; missing files follow in pieces of about 128 KB, pieces that arrived are kept across a lost connection, and a store is replaced only once it is complete. When nothing changed, two short messages are sent. A host still on an older version gets the whole copy once, until its update is loaded.

## 0.5.3

- The README links the other plugins.

## 0.5.2

- **Works with DSH 0.3.0.** There, array session data is constructed with the `sessionData` service that binds it; the mirrors built for a host's conversations now bind to the app's mounted service, resolved per call so a provider restart never leaves a stale binding. DSH 0.2.3's constructor takes the log only and ignores the service argument, so mirrors stay detached in-memory data, never written on this machine, exactly as before. The DSH requirement now accepts `>=0.2.3-alpha.4 <0.4.0-0`.

## 0.5.1

- **An automatic history run starts even when the host is still updating.** With `history: { auto: true }`, the first try can reach the host's old companion a few seconds before the plugin sync loads the new one, and fail with "unknown method history.control". It now tries again a minute later instead of waiting for the next connect.

## 0.5.0

- `/remote history <alias>` asks dsh-dreaming on the host to read all the host's own Claude Code and Codex chats once (`/remote history <alias> status | stop`; `/remote status`). The chats stay on the host; its proposals come to `~/.dsh/remote/<alias>/history/` for dsh-dreaming here to merge. The run survives reconnects and app restarts, and `history-done.json` marks the end. `history.auto` starts it on the first connect (default off). ([#1](https://github.com/natgurlain/dsh-remote/issues/1))
- `history/folders.json` maps each host folder in those proposals, and each folder of this machine's Claude Code SSH chats that exists on the host, to its placeholder folder here; the placeholders are made, and dsh-dreaming's memory for them goes to the host.
- The companion answers `history.control`, `history.read` and `folders.existing`.

Earlier versions: see the [releases](https://github.com/natgurlain/dsh-remote/releases).
