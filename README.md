<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-remote

**Work on a remote machine from DeepSeek Harness, the way Claude Code's SSH sessions do.**<br>
DSH stays on your laptop. Files, shell, terminals, search and the sandbox run on the server.

[![CI](https://github.com/natgurlain/dsh-remote/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-remote/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-success)
![Hosts](https://img.shields.io/badge/hosts-Linux%20%7C%20macOS-informational)
![Status](https://img.shields.io/badge/status-0.1%20headless-orange)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Commands](#commands) · [Limits](#limits-and-upstream-issues) · [Roadmap](#roadmap)

</div>

---

```text
$ dsh-remote setup gpu-box --workspace /home/me/project
· DSH 0.2.2-rc.5
· checking gpu-box
· installing Node.js 24.22.3 on gpu-box
· installing the DSH 0.2.2-rc.5 helper on gpu-box (npm)
· creating profile remote-gpu-box from the headless template
gpu-box is ready: profile remote-gpu-box, workspace /home/me/project, DSH 0.2.2-rc.5.

$ ~/.dsh/remote/runtime-0.2.2-rc.5/dsh remote-gpu-box "run the tests and fix what fails"
```

## Why

- **Your keys never leave your machine.** Model calls, API keys, transcripts and your other DSH plugins stay on the laptop. The server only sees the files and commands of the workspace.
- **Built on DeepSeek's own SSH providers.** `dsh-ssh`, `dsh-fs-ssh`, `dsh-subprocess-ssh` and `dsh-sandbox-ssh` do the remote work; dsh-remote installs them at the right versions on both ends and fixes the bugs that stop them working on a real setup.
- **Sandboxed on the server.** Commands run inside the host's bubblewrap (Linux) or Seatbelt (macOS) sandbox, confined to the workspace.
- **One command to set up, one to check.** `setup` provisions everything and is safe to rerun; `doctor` tells you exactly what is wrong.
- **Nothing hidden.** Everything on the server lives in `~/.dsh-remote`; the helper's SHA-256 is pinned in your profile and checked on every connection.

## Quick start

You need DSH (the desktop app or the `dsh` CLI) on this machine, and an SSH alias that logs in without a prompt (`ssh myserver true` works).

> [!NOTE]
> dsh-remote is not on npm yet. Until it is, install it from a checkout (Node.js 24.9+ and pnpm):

```sh
git clone https://github.com/natgurlain/dsh-remote.git && cd dsh-remote
pnpm install && pnpm build
node lib/cli.js setup myserver --workspace /home/me/project --plugin "$PWD/$(pnpm pack | tail -1)"
```

Setup prints the command that runs a task on the server:

```sh
~/.dsh/remote/runtime-<version>/dsh remote-myserver "run the tests and fix what fails"
```

## How it works

```mermaid
flowchart LR
  laptop["<b>Your machine</b><br/>DSH: models, API keys,<br/>sessions, your plugins"]
  helper["<b>SSH host</b><br/>dsh-ssh helper in<br/>~/.dsh-remote"]
  ws["<b>Workspace, sandboxed</b><br/>files · bash · terminals<br/>rg · git · PTC"]
  laptop == "one OpenSSH connection" ==> helper
  helper -- "bubblewrap / Seatbelt" --> ws
```

`setup` does four things:

1. **Checks the host**: OS, CPU, glibc, free space, `rg`, `git`, `bwrap`.
2. **Installs a runtime on the host**, in `~/.dsh-remote/runtime-<version>` and nowhere else: Node.js (checked against nodejs.org's checksums), the `dsh-ssh` helper and the PTC bootstrap at your DSH's exact version, with their digests in a manifest.
3. **Installs the same DSH version on this machine**, in `~/.dsh/remote/runtime-<version>`, on its own Node.js. The desktop app's runtime can't carry the helper's streams (see [U13](#limits-and-upstream-issues)).
4. **Writes the profile `remote-<alias>`**: the local `subprocess`, `sandbox` and `fs-sandbox` providers off, four remote rows on, the sandbox rooted at the remote workspace, and your model settings copied from the `desktop` profile.

| What | Where it runs |
|---|---|
| Model calls, API keys, transcripts | This machine. Sessions go to `~/.dsh/remote/<alias>/sessions`, apart from the desktop app's |
| Files, bash, terminals, glob/grep, git, PTC programs | The host, inside the workspace sandbox |
| Project `AGENTS.md` and project skills | Read from the host |
| User skills in `~/.dsh/skills` | Not loaded in remote sessions yet |

## Commands

| Command | What it does |
|---|---|
| `dsh-remote setup <alias>` | Check the host, install or reuse its runtime, write the profile. Safe to rerun |
| `dsh-remote doctor <alias>` | Check versions, digests, connectivity, `rg` and the sandbox, one line each |
| `dsh-remote upgrade <alias>` | Follow a new DSH version, or repair a changed runtime |
| `dsh-remote remove <alias> --yes` | Delete the profile (sessions are kept) and print the command that deletes the host runtime |

<details>
<summary><b>setup options</b></summary>

| Option | Default | |
|---|---|---|
| `--workspace <dir>` | the host's home | Absolute directory on the host the agent works in |
| `--template headless\|web` | `headless` | Profile template; `web` is experimental until 0.2 |
| `--from-profile <name>` | `desktop` | Profile whose model provider settings are copied |
| `--dsh-version <v>` | your DSH's version | DSH version to install on both ends |
| `--dsh <cli>` | installed by setup | Use an existing Node-based `dsh` CLI instead |
| `--plugin <spec>` | `@natgurlain/dsh-remote@<version>` | Package spec of this plugin, e.g. a local tarball |
| `--force` | | Reinstall the host runtime even when it is intact |

</details>

### Host requirements

- Linux with glibc 2.28+, or macOS; x86_64 or arm64.
- Key or agent authentication, and the host key in `known_hosts` (connections use `BatchMode=yes` and strict host-key checking).
- `rg` for glob, grep and file search; `bwrap` on Linux for the sandbox; `git`.
- About 500 MiB free in the home directory.

## Limits and upstream issues

dsh-remote works around these DSH bugs; each workaround goes away when upstream fixes it.

| | Bug | Workaround |
|---|---|---|
| U1 | dsh-ssh's control command re-reads your ssh config, so `LocalForward` lines on busy ports break every process stream | Control commands get `-F none` |
| U2 | glob, grep and file search run this machine's bundled ripgrep on the host | Pointed at the host's `rg` |
| U8 | Remote commands get this machine's `DSH_HOME`, `DSH_PROFILE_DIR`, `DSH_INSTALL_DIR`, `DSH_NODE_EXECUTABLE` | Dropped |
| U9 | No prebuilt helper archives are published | Node.js + `npm install` on the host |
| U13 | The desktop app's Electron runtime (BoringSSL) lacks the `PSK-AES256-GCM-SHA384` cipher the helper's streams require | Remote profiles run on npm DSH on Node.js |

Still open:

- **A dropped connection fails the turn in progress**, and remote processes stop when the helper's 30 s lease runs out. Long jobs belong in `tmux` or `nohup` for now.
- **The web UI isn't remote-aware yet**: DSH's workspace registry and session creation use this machine's filesystem, and the turn change summary breaks.
- The spill file for very large output is written on this machine, and user skills are looked up on the host.

## Roadmap

- **0.2, web UI**: `dsh-remote open <alias>` with a folder picker that browses the server, reconnect with status, and `/remote status|reconnect`.
- **0.3, parity**: user skills, remote spill, turn change summary, attachments, `dsh-remote forward <alias> <port>`.
- **Later**: remote sessions inside the desktop window.

## Development

```sh
pnpm install
pnpm typecheck && pnpm test && pnpm build
# try a build against a host in a scratch DSH home
DSH_HOME=/tmp/dsh-remote-test node lib/cli.js setup myserver --plugin "$PWD/$(pnpm pack | tail -1)"
```

## More DSH plugins

| | Plugin | What it does |
|---|---|---|
| <img src="https://github.com/natgurlain/dsh-browser-agent/blob/main/packages/browser/bridge-browser/icon.svg?raw=true" width="36" alt=""> | [**dsh-browser-agent**](https://github.com/natgurlain/dsh-browser-agent) | An AI agent for your real browser that asks before it acts |
| <img src="https://github.com/natgurlain/dsh-dreaming/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-dreaming**](https://github.com/natgurlain/dsh-dreaming) | Turns past sessions into reviewed, versioned memory while you're idle |
| <img src="https://github.com/natgurlain/dsh-free-web-search/blob/main/icon.svg?raw=true" width="36" alt=""> | [**dsh-free-web-search**](https://github.com/natgurlain/dsh-free-web-search) | `web_search` without paying for a search API |

## License

[MIT](LICENSE) © 2026 Nat Gurlain
