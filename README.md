<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-remote

**Work on a remote machine from the DeepSeek Harness app, the way Claude Code's SSH sessions do.**<br>
Pick a folder on the server, start a session there, and use the app as usual. The agent, its shell, files and tools run on the server.

[![CI](https://github.com/natgurlain/dsh-remote/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-remote/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.3--alpha.4-success)
![Hosts](https://img.shields.io/badge/hosts-Linux%20%7C%20macOS-informational)
![Status](https://img.shields.io/badge/status-0.3%20preview-orange)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Claude Code parity](#claude-code-parity) · [Commands](#commands) · [Limits](#limits)

</div>

---

```text
$ dsh-remote setup gpu-box
· DSH 0.2.3-alpha.4 (the version you run here)
· checking gpu-box
· installing Node.js 24.22.3 on gpu-box
· installing DSH 0.2.3-alpha.4 on gpu-box
· installing the dsh-remote companion into DSH on gpu-box
Copy NEARAI_API_KEY to gpu-box (~/.dsh-remote/home/.env, readable only by you)? [y/N] y
· added gpu-box to the dsh-remote plugin in ~/.dsh/profiles/desktop/cordis.patch.yml
· starting DSH 0.2.3-alpha.4 on gpu-box
```

Restart the app, click **Add workspace**, choose **SSH: gpu-box**, pick a folder, and start typing.

## Quick start

You need the DeepSeek Harness desktop app and an SSH alias that logs in without a prompt (`ssh gpu-box true` works).

> [!NOTE]
> dsh-remote is not on npm yet. Until it is, build it from a checkout (Node.js 24.9+ and pnpm):

```sh
git clone https://github.com/natgurlain/dsh-remote.git && cd dsh-remote
pnpm install && pnpm build
node lib/cli.js setup gpu-box
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "$PWD/$(pnpm pack | tail -1)"
```

`setup` prepares the host and adds it to the app's `desktop` profile; the last line installs the plugin into the app. Quit and reopen the app: the host's existing conversations appear in the sidebar under **gpu-box · \<folder\>**.

## How it works

```mermaid
flowchart LR
  app["<b>DSH app (this machine)</b><br/>sidebar, chat, approvals<br/>@natgurlain/dsh-remote"]
  host["<b>SSH host</b><br/>dsh web + companion<br/>agent, shell, files, tools"]
  app == "one OpenSSH connection<br/>(Unix socket forward)" ==> host
```

- **DSH runs on the host too.** `setup` installs the same DSH version there, under `~/.dsh-remote`, and a small companion plugin inside it. The companion serves a private Unix socket (mode 0600); the app reaches it through one SSH master connection per host. No web port or token is exposed.
- **Host conversations live in the app.** Each one is restored from the host's log and kept in step as events happen (pushed, not polled), so the normal sidebar and Conversation UI show them, live streaming included.
- **The app's own commands go to the host.** Creating a session in a host folder, sending a prompt, stopping a turn, choosing a model, editing the queue, renaming or forking: the plugin routes each to DSH on the host. Attachments are re-uploaded there. Slash commands (`/goal`, `/compact`, …) and the goal bar act on the host's agent, and the goal bar shows the host's goal state.
- **So do its other controls.** The mode picker, the agent teamwork switch, the background job list (output and stop), messages to a subagent, message and session feedback, the skills list and file search all act on the host. Word, Excel and PowerPoint previews are converted here from the host's file.
- **The host's log is the record.** Plugins on this machine never write into a host conversation (no local titles, goal rounds or other events); the host's own plugins do that work there.
- **Models follow this machine.** The host's DSH gets the model settings of your `desktop` profile on every connect and whenever they change.
- **So do plugins.** A host conversation's agent runs on the host, so the plugins that act in it (tools, memory, prompts) must be there too. The host gets your `desktop` profile's plugins and their settings: built-in ones are turned on, ones from npm are installed at the version you have, and ones you installed from a folder or a tarball are packed and uploaded. DSH there loads them without a restart, and loads a new version of one as soon as it arrives. Plugins the host had of its own stay.
- **The companion follows this plugin.** When you update dsh-remote here, the host gets the same version on its next sync and loads it without a restart, so running conversations there carry on. (Hosts with a companion older than 0.3.3 need `dsh-remote upgrade <alias>` once.) Set `pluginsExcept` in the host's entry to leave plugins out, or `syncPlugins: false` to turn this off.
- **Browsers, with [dsh-browser-agent](https://github.com/natgurlain/dsh-browser-agent).** Agents on the host get a private browser of their own there (no logins, no window; it needs Chrome or Chromium on the host). With `dsh-remote share-browser <alias>` they can also use your browser here, with your logins, over the same SSH connection. That is off until you turn it on, because the host then decides when your browser asks: it follows the permission setting of the host's conversation, and its questions show in the app. Turn it on only for hosts you trust.
- **One memory for [dsh-dreaming](https://github.com/natgurlain/dsh-dreaming).** This machine does the dreaming, host conversations included (it reads their copies here). The host's dsh-dreaming doesn't dream on its own: it gets your global memory and the memory of each host folder, and its conversations load it like yours do here.
- **A host's chat history, read there.** `/remote history <host>` (typed in the app) asks dsh-dreaming on the host to read all of the host's own Claude Code and Codex chats once, with the host's model. The chats stay on the host. Only what it proposes (notes and skills per folder) comes here, to `~/.dsh/remote/<host>/history/`, and dsh-dreaming here merges it, so this machine stays the only one that writes memory. Each host folder named there, and each folder of this machine's Claude Code SSH chats that exists on the host, gets a placeholder folder here (listed in `history/folders.json`), and its memory goes to the host like that of any host folder. The run goes on through reconnects and app restarts; `history-done.json` marks the end.
- **Folders on the host.** The app's folder browser lists **SSH: \<host\>** next to this machine's folders. A host folder becomes a workspace titled **\<host\> · \<folder\>**, backed by an empty placeholder folder under `~/.dsh/remote/<host>/`.
- **Reconnects on its own.** A dropped connection is retried forever (1 s, doubling to 30 s), and the app catches up from the host's log.

## Claude Code parity

| Claude Code (SSH) | dsh-remote |
|---|---|
| Add an SSH host | `dsh-remote setup <alias>` |
| Pick a folder on the host | **Add workspace** → **SSH: \<host\>** |
| Session runs on the host | Yes: the host's DSH runs the agent, shell and tools |
| Sessions listed in the app, live | Yes, grouped by host folder |
| Prompt, steer, stop, model choice | Yes |
| Images and files in prompts | Yes |
| Permission prompts and questions in the app | Yes, with DSH's own cards |
| Goals and slash commands | Yes, run by the host |
| Fork a conversation | Yes, on the host |
| File tree, terminal, port previews | Yes: the host's files and shell; its listening ports are forwarded here |
| Your setup on the host | Yes: models and plugins follow this machine, and dsh-dreaming's memory with them |
| Keys stay on your machine | Planned (key proxy); today keys are copied to the host only if you agree |

The full map, with the DSH mechanism behind each row, is in [docs/DESIGN.md](docs/DESIGN.md).

## Commands

| Command | What it does |
|---|---|
| `dsh-remote setup <alias>` | Check the host, install DSH and the companion there, add the host to the app. Safe to rerun |
| `dsh-remote status <alias>` | Whether DSH runs on the host, and its version |
| `dsh-remote open <alias>` | Open the host's own DSH web UI in a browser window (over an SSH tunnel) |
| `dsh-remote doctor <alias>` | Check SSH, versions, the companion and the keys, one line each |
| `dsh-remote share-browser <alias>` | Let agents on the host use your browser here; `--off` ends it |
| `dsh-remote quit-with-app <alias>` | Run DSH on the host only while the app runs: quitting the app stops it, with any conversation still working there. Sleep and lost connections don't. `--off` ends it |
| `dsh-remote upgrade <alias>` | Follow a new DSH version, or reinstall the companion (it follows this plugin on its own) |
| `dsh-remote stop <alias> --server` | Stop DSH on the host |
| `dsh-remote remove <alias> --yes` | Stop everything and forget the host (its sessions stay on the host) |

In the app, in any conversation:

| Command | What it does |
|---|---|
| `/remote status` | Each host's connection and history run |
| `/remote history <alias>` | Start (or resume) the host's one-time history read for dsh-dreaming, all chats at once |
| `/remote history <alias> status` | Its progress, rate and time left, as the host reports them |
| `/remote history <alias> stop` | Stop it; what it found so far stays here |

Set `history: { auto: true }` in a host's entry to start the history read on the first connect without the command (default: off).

<details>
<summary><b>setup options</b></summary>

| Option | Default | |
|---|---|---|
| `--from-profile <name>` | `desktop` | Profile whose model settings are copied to the host |
| `--dsh-version <v>` | your app's version | DSH version to install on the host |
| `--copy-keys` / `--no-copy-keys` | ask | Copy the model API keys the host needs |
| `--keys A,B` | all needed | Copy only these keys |

</details>

### Host requirements

- Linux (glibc 2.28+) or macOS, x86_64 or arm64.
- Key or agent authentication, and the host key in `known_hosts` (connections use `BatchMode=yes`).
- About 500 MiB free in the home directory.

## Limits

- **The folder dialog.** macOS's own folder dialog can't show a server's folders, so with dsh-remote installed the app uses its in-app folder browser for every folder choice.
- **Keys.** DSH on the host calls the models itself, so it needs their API keys. `setup` asks before copying them (to a file only you can read). A proxy that keeps them on your machine is planned.
- **Port previews need a Linux host** (ports are read from `/proc`). A port already in use here is not forwarded.
- **Plugins need a matching DSH.** A plugin whose `engines.dsh` the host's DSH doesn't satisfy is installed but not loaded there, as on this machine. A built-in plugin the host's DSH lacks is reported in the plugin log. A change to a plugin you work on from a folder reaches the host within 10 minutes, or at once when the profile changes.
- **`/dream` in a host conversation** acts on the host's copy of the memory, which the next sync from this machine replaces. Dream from a conversation here.
- **Sign-in models** (such as the DeepSeek account's) can't be used by a host conversation: the host has no such sign-in. Models from your model settings work.
- **DSH on the host runs as a systemd user service** (`dsh-remote.service`, with linger): it restarts if it fails and starts at boot, without a login, and goes on when the app quits. `dsh-remote quit-with-app <alias>` makes it start and stop with the app instead (if the host can't be reached when the app quits, it stays on). Hosts without a systemd user manager fall back to `nohup`, which survives logout but not a reboot; `dsh-remote upgrade <alias>` starts it again there. The service carries the PATH an SSH session on the host has.
- **`setup` and `upgrade` wait for running conversations.** Restarting DSH on the host would end them, so both refuse while one runs; `--force` restarts anyway.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test && pnpm build
```

Design notes, mechanisms and milestones: [docs/DESIGN.md](docs/DESIGN.md).

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-dreaming/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dreaming**](https://github.com/natgurlain/dsh-dreaming) | Turns past sessions into reviewed, versioned memory while you're idle |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |
| <img src="https://github.com/natgurlain/dsh-token-usage/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-token-usage**](https://github.com/natgurlain/dsh-token-usage) | Tokens by day, model, project and session, with a chart in Settings |
| <img src="https://github.com/natgurlain/dsh-self-context/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-self-context**](https://github.com/natgurlain/dsh-self-context) | The agent keeps a working graph and folds finished steps, so long tasks fit in context |
| <img src="https://github.com/natgurlain/dsh-prompt-improver/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-prompt-improver**](https://github.com/natgurlain/dsh-prompt-improver) | An Improve button for the composer that knows your project's files |
| <img src="https://github.com/natgurlain/dsh-code-checker/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-code-checker**](https://github.com/natgurlain/dsh-code-checker) | Shows the agent the type errors and missing imports an edit introduced, right after the edit |
| <img src="https://github.com/natgurlain/dsh-health-check/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-health-check**](https://github.com/natgurlain/dsh-health-check) | One page showing whether models, plugins, SSH hosts and the browser work |
| <img src="https://github.com/natgurlain/dsh-backup-model/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-backup-model**](https://github.com/natgurlain/dsh-backup-model) | When a model server can't be reached, requests go to a model you chose |

## License

[MIT](LICENSE) © 2026 Nat Gurlain
