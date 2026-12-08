/**
 * Quitting DSH on a host together with the app (`quitWithApp`, off by default).
 *
 * DSH on the host is a service of its own, so it goes on when this machine
 * sleeps or loses the network. With `quitWithApp` it still does, but it runs
 * only as long as the app: the app starts it when it connects, and a small
 * process here stops it after the app is gone.
 *
 * That process waits for the end of a pipe the app's process holds. The
 * system closes the pipe however the app ends (quit, crash, force quit), and
 * never for sleep, a lost connection or a plugin reload. It then waits a few
 * seconds, so an app that restarts at once (an update) takes over instead.
 *
 * @module @natgurlain/dsh-remote/quit
 */

import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The systemd user unit that keeps DSH running on the host. */
export const SERVICE = 'dsh-remote.service'

/** Starts the host's DSH if it is not running (nothing to do otherwise). */
export const START_COMMAND = `systemctl --user start ${SERVICE}`

/** In the watcher's arguments, so a process id from the file is never taken for another program's. */
const NAME = 'dsh-remote-quit'

/** $1 seconds to wait, $2 ssh config, $3 host, $4 log file, $5 pid file. */
const WATCHER = `cat >/dev/null
sleep "$1"
n=0
while [ $n -lt 5 ]; do
  if ssh -F "$2" -S none -o BatchMode=yes -o ConnectTimeout=15 "$3" 'systemctl --user stop ${SERVICE}' </dev/null >/dev/null 2>&1; then
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) info the app quit: stopped DSH on $3" >> "$4"; rm -f "$5"; exit 0
  fi
  n=$((n+1)); sleep 5
done
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) warn the app quit, but $3 could not be reached: DSH still runs there" >> "$4"
rm -f "$5"`

export interface QuitOptions {
  alias: string
  stateDir: string
  sshConfig: string
  /** Seconds an app that restarts has to take over. */
  graceSeconds?: number
}

/** The watchers of this process, kept across plugin reloads. */
const KEY = Symbol.for('dsh-remote.quit-watchers')
function watchers(): Map<string, ChildProcess> {
  const holder = globalThis as unknown as Record<symbol, Map<string, ChildProcess> | undefined>
  return holder[KEY] ??= new Map()
}

const pidFile = (stateDir: string): string => join(stateDir, 'quit.pid')

/** End the watcher named in the state folder: this process's own, or one a previous app left that has not stopped the host yet. */
export function cancelQuit(stateDir: string): void {
  watchers().delete(stateDir)
  let pid: number
  try { pid = Number(readFileSync(pidFile(stateDir), 'utf8')) } catch { return }
  rmSync(pidFile(stateDir), { force: true })
  if (!Number.isInteger(pid) || pid <= 1) return
  try {
    if (!execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).includes(NAME)) return
    // Its whole group: an ssh it runs must not stop the host after this app started it.
    process.kill(-pid, 'SIGTERM')
  } catch { /* already gone */ }
}

/** Stop the host's DSH once this process is gone. Again for the same host: the same watcher stays. */
export function quitWithApp(options: QuitOptions): void {
  const running = watchers().get(options.stateDir)
  if (running !== undefined && running.exitCode === null && running.signalCode === null) return
  cancelQuit(options.stateDir)
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 })
  const child = spawn('/bin/sh', [
    '-c', WATCHER, NAME, String(options.graceSeconds ?? 8), options.sshConfig, options.alias, join(options.stateDir, 'plugin.log'), pidFile(options.stateDir),
  ], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], cwd: '/' })
  child.on('error', () => undefined)
  child.stdin.on('error', () => undefined)
  if (child.pid === undefined) return
  // It must not keep the app's process alive; only that process's end closes the pipe.
  child.unref()
  ;(child.stdin as unknown as { unref?: () => void }).unref?.()
  writeFileSync(pidFile(options.stateDir), String(child.pid), { mode: 0o600 })
  watchers().set(options.stateDir, child)
}
