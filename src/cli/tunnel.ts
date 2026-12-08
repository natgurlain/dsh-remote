/**
 * The SSH tunnel from this machine to the host's DSH: one OpenSSH master per
 * host, forwarding `127.0.0.1:<port>` here to `127.0.0.1:<port>` there, kept
 * by its control socket so `open`, `status` and `stop` can find it.
 *
 * The tunnel uses its own ssh config, made from the alias's effective
 * settings (`ssh -G`) without its port forwards: an alias with `LocalForward`
 * lines would otherwise request them again, and fail when their ports are busy.
 *
 * @module @natgurlain/dsh-remote/cli/tunnel
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { run } from './exec.ts'

/** Settings carried over from the alias; everything about forwarding is left out. */
const KEPT = new Set([
  'hostname', 'user', 'port', 'identityfile', 'identitiesonly', 'certificatefile', 'proxyjump', 'proxycommand',
  'hostkeyalias', 'usekeychain', 'addkeystoagent', 'identityagent', 'pubkeyauthentication', 'stricthostkeychecking',
  'userknownhostsfile', 'globalknownhostsfile', 'kexalgorithms', 'hostkeyalgorithms', 'ciphers', 'macs',
])

/** A forward-free ssh config for one alias, from `ssh -G` output. */
export function tunnelConfig(alias: string, effective: string): string {
  const lines = effective.split('\n').map((line) => line.trim()).filter((line) => {
    const [key, ...rest] = line.split(/\s+/)
    return key !== undefined && KEPT.has(key.toLowerCase()) && rest.length > 0 && rest.join(' ') !== 'none'
  })
  return [`Host ${alias}`, ...lines.map((line) => `    ${line}`), ''].join('\n')
}

export interface Tunnel {
  config: string
  socket: string
}

export function tunnelPaths(stateDir: string): Tunnel {
  return { config: join(stateDir, 'ssh_config'), socket: join(stateDir, 'tunnel.sock') }
}

/**
 * Write the alias's config from the user's SSH settings as they are now (the
 * host may have another address since: at home, over a VPN). `changed` when
 * it differs from the one there was.
 */
export async function writeTunnelConfig(alias: string, stateDir: string): Promise<Tunnel & { changed: boolean }> {
  const paths = tunnelPaths(stateDir)
  const effective = await run('ssh', ['-G', alias])
  if (effective.code !== 0) throw new Error(`ssh -G ${alias} failed: ${effective.stderr.trim()}`)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const config = tunnelConfig(alias, effective.stdout)
  const changed = await readFile(paths.config, 'utf8').catch(() => undefined) !== config
  if (changed) await writeFile(paths.config, config, { mode: 0o600 })
  return { ...paths, changed }
}

export async function tunnelUp(alias: string, tunnel: Tunnel): Promise<boolean> {
  const check = await run('ssh', ['-F', tunnel.config, '-S', tunnel.socket, '-O', 'check', alias])
  return check.code === 0
}

/** Whether a local TCP port is free to listen on. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => { resolve(false) })
    server.listen(port, '127.0.0.1', () => { server.close(() => { resolve(true) }) })
  })
}

/** Start the tunnel in the background (it stays up after this process exits). */
export async function startTunnel(alias: string, tunnel: Tunnel, port: number): Promise<void> {
  if (await tunnelUp(alias, tunnel)) return
  if (!await portFree(port)) throw new Error(`port ${String(port)} is already in use on this machine; pick another with --port`)
  const result = await run('ssh', [
    '-F', tunnel.config, '-M', '-S', tunnel.socket,
    '-o', 'ControlPersist=yes', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    '-f', '-N', '-L', `127.0.0.1:${String(port)}:127.0.0.1:${String(port)}`, alias,
  ])
  if (result.code !== 0) throw new Error(`the SSH tunnel to ${alias} did not start: ${result.stderr.trim()}`)
}

export async function stopTunnel(alias: string, tunnel: Tunnel): Promise<boolean> {
  if (!await tunnelUp(alias, tunnel)) return false
  await run('ssh', ['-F', tunnel.config, '-S', tunnel.socket, '-O', 'exit', alias])
  return true
}
