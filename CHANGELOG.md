# Changelog

## 0.5.0

- `/remote history <alias>` asks dsh-dreaming on the host to read all the host's own Claude Code and Codex chats once (`/remote history <alias> status | stop`; `/remote status`). The chats stay on the host; its proposals come to `~/.dsh/remote/<alias>/history/` for dsh-dreaming here to merge. The run survives reconnects and app restarts, and `history-done.json` marks the end. `history.auto` starts it on the first connect (default off). ([#1](https://github.com/natgurlain/dsh-remote/issues/1))
- `history/folders.json` maps each host folder in those proposals, and each folder of this machine's Claude Code SSH chats that exists on the host, to its placeholder folder here; the placeholders are made, and dsh-dreaming's memory for them goes to the host.
- The companion answers `history.control`, `history.read` and `folders.existing`.

Earlier versions: see the [releases](https://github.com/natgurlain/dsh-remote/releases).
