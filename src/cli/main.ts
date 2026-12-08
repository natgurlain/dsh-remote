#!/usr/bin/env node
/**
 * `dsh-remote`: DeepSeek Harness on an SSH host, used from this machine, the
 * way Claude Code's SSH sessions work. DSH runs on the host (agent, tools,
 * search, terminals, sessions); this machine shows its interface in an app
 * window through an SSH tunnel. Turns keep running when this machine sleeps.
 *
 *   dsh-remote setup <alias>   install DSH on the host and copy your model settings
 *   dsh-remote open <alias>    start DSH there if needed and open its window here
 *   dsh-remote status <alias>  what is running
 *   dsh-remote stop <alias>    close the window's tunnel (--server also stops DSH there)
 *   dsh-remote doctor <alias>  check everything
 *   dsh-remote share-browser <alias>  let agents there use the browser here (--off: no longer)
 *   dsh-remote quit-with-app <alias>  run DSH there only while the app runs (--off: always)
 *   dsh-remote upgrade <alias> follow a new DSH version
 *   dsh-remote remove <alias>  stop everything and forget the host
 *
 * @module @natgurlain/dsh-remote/cli
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { VERSION } from '../version.ts'
import { dshHome, dshVersion, referenceDsh } from './dsh.ts'
import { remote, shq } from './exec.ts'
import {
  companionSocket, hostDshVersion, runningConversations, hostKeyNames, hostLayout, hostPatch, installCompanion, installDsh, installNode, installPnpm, serverState, serverUrl,
  SERVICE, setBootStart, startServer, stopServer, writeKeys, writeProfile, type HostLayout,
} from './host.ts'
import { addHostToProfile, packSelf, quitsWithApp, removeHostFromProfile, switchInProfile } from './app.ts'
import { readKeys, readModelSetup } from './models.ts'
import { assess, preflight } from './preflight.ts'
import { startTunnel, stopTunnel, tunnelPaths, tunnelUp, writeTunnelConfig } from './tunnel.ts'
import { openWindow } from './window.ts'

export const DEFAULT_PORT = 3940

export interface State {
  alias: string
  /** DSH version installed on the host (the version of the DSH you run). */
  version: string
  /** Port of `dsh web` on the host, and of the tunnel here. */
  port: number
  /** Directory DSH starts in on the host. */
  workspace: string
  /** Home directory on the host. */
  home: string
  /** Profile here whose model settings were copied. */
  fromProfile: string
}

function validAlias(alias: string | undefined): string {
  if (alias === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(alias)) throw new Error('give an OpenSSH host alias from your ssh config, e.g. `dsh-remote open myserver`')
  return alias
}

const out = (line = ''): void => { process.stdout.write(`${line}\n`) }
const step = (line: string): void => { process.stderr.write(`· ${line}\n`) }

function stateDir(alias: string): string {
  return join(dshHome(), 'remote', alias)
}

async function readState(alias: string): Promise<State> {
  const path = join(stateDir(alias), 'state.json')
  if (!existsSync(path)) throw new Error(`${alias} is not set up; run \`dsh-remote setup ${alias}\``)
  return JSON.parse(await readFile(path, 'utf8')) as State
}

async function writeState(state: State): Promise<void> {
  await mkdir(stateDir(state.alias), { recursive: true, mode: 0o700 })
  await writeFile(join(stateDir(state.alias), 'state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim())
  } finally {
    rl.close()
  }
}

interface SetupOptions {
  workspace?: string | undefined
  port?: number | undefined
  fromProfile?: string | undefined
  version?: string | undefined
  /** true: copy without asking; false: never copy; undefined: ask. */
  copyKeys?: boolean | undefined
  /** DSH profile here whose dsh-remote plugin gets the host (default desktop). */
  appProfile?: string | undefined
  /** Copy only these keys (default: every key the model settings name). */
  keys?: string[] | undefined
  /** Restart DSH on the host even while conversations run there. */
  force?: boolean | undefined
}

/**
 * Restarting DSH on the host ends the turns running there: refuse while a
 * conversation runs, unless forced.
 */
async function ensureIdle(alias: string, layout: HostLayout, force: boolean, action: string): Promise<void> {
  if (force || !(await serverState(alias, layout)).running) return
  const running = await runningConversations(alias, layout)
  if (running === undefined) {
    process.stderr.write(`! could not ask DSH on ${alias} what is running; ${action} anyway\n`)
    return
  }
  if (running.length === 0) return
  const list = running.map((item) => `  ${item.id}${item.cwd === undefined ? '' : ` (${item.cwd})`}`).join('\n')
  throw new Error(`${String(running.length)} conversation${running.length === 1 ? ' is' : 's are'} running on ${alias}, and ${action} would end ${running.length === 1 ? 'it' : 'them'}:\n${list}\nTry again when ${running.length === 1 ? 'it finishes' : 'they finish'}, or add --force.`)
}

async function setup(alias: string, options: SetupOptions): Promise<State> {
  const version = options.version ?? await dshVersion(referenceDsh())
  step(`DSH ${version} (the version you run here)`)
  step(`checking ${alias}`)
  const facts = await preflight(alias)
  const { errors, warnings } = assess(facts)
  for (const warning of warnings) process.stderr.write(`! ${warning}\n`)
  if (errors.length > 0) throw new Error(errors.join('\n'))
  const layout = hostLayout(facts.home)
  await ensureIdle(alias, layout, options.force === true, 'restarting DSH there')

  await installNode(alias, facts, layout, join(dshHome(), 'remote', 'cache'), step)
  await installDsh(alias, layout, version, step)
  await installPnpm(alias, layout, step)

  const fromProfile = options.fromProfile ?? 'desktop'
  const models = await readModelSetup(dshHome(), fromProfile)
  if (models.rows.length === 0) process.stderr.write(`! no model settings found in your ${fromProfile} profile; DSH on ${alias} starts with its defaults\n`)
  await writeProfile(alias, layout, version, hostPatch(models.patch, layout, version))
  step(`copied your model settings from the ${fromProfile} profile`)
  await installCompanion(alias, layout, version, await packSelf(), step)

  // Keys: DSH on the host calls the models itself, so it needs the keys they use.
  const onHost = new Set(await hostKeyNames(alias, layout))
  const wanted = options.keys === undefined ? models.keyNames : models.keyNames.filter((name) => options.keys?.includes(name) === true)
  const local = await readKeys(dshHome(), wanted)
  const missing = wanted.filter((name) => !(name in local))
  if (missing.length > 0) process.stderr.write(`! not stored here, so not copied: ${missing.join(', ')}\n`)
  const toCopy = Object.keys(local)
  if (toCopy.length > 0) {
    const fresh = toCopy.some((name) => !onHost.has(name))
    const question = `Copy ${toCopy.join(', ')} to ${alias} (${layout.env}, readable only by you)? DSH on ${alias} needs ${toCopy.length === 1 ? 'it' : 'them'} to call your models.`
    const agreed = options.copyKeys ?? (fresh || onHost.size === 0 ? await confirm(question) : false)
    if (agreed) {
      await writeKeys(alias, layout, local)
      step(`copied ${toCopy.join(', ')} to ${alias}`)
    } else if (fresh) {
      const absent = toCopy.filter((name) => !onHost.has(name))
      const present = toCopy.filter((name) => onHost.has(name))
      process.stderr.write(`! not copied: ${absent.join(', ')} (DSH on ${alias} cannot call the models that need ${absent.length === 1 ? 'it' : 'them'}; --copy-keys copies)${present.length > 0 ? `; already there: ${present.join(', ')}` : ''}\n`)
    } else {
      step(`keys already on ${alias} (${[...onHost].join(', ')}); --copy-keys refreshes them`)
    }
  }

  const workspace = options.workspace ?? facts.home
  if (!workspace.startsWith('/')) throw new Error('--workspace must be an absolute path on the host')
  if ((await remote(alias, `test -d ${shq(workspace)}`)).code !== 0) throw new Error(`${workspace} is not a directory on ${alias}`)

  let previous: State | undefined
  try { previous = await readState(alias) } catch { previous = undefined }
  const state: State = { alias, version, port: options.port ?? previous?.port ?? DEFAULT_PORT, workspace, home: facts.home, fromProfile }
  await writeState(state)

  // This machine: the ssh config the app's connection uses, and the host in the desktop plugin's config.
  await writeTunnelConfig(alias, stateDir(alias))
  const patchFile = await addHostToProfile(dshHome(), options.appProfile ?? 'desktop', { alias, socket: companionSocket(layout), modelsFrom: fromProfile })
  step(`added ${alias} to the dsh-remote plugin in ${patchFile}`)

  // DSH on the host, (re)started so it serves the new version, settings, keys and companion.
  const server = await serverState(alias, layout)
  if (server.running) await stopServer(alias, layout)
  step(`starting DSH ${version} on ${alias}`)
  const withApp = await quitsWithApp(dshHome(), options.appProfile ?? 'desktop', alias)
  const how = await startServer(alias, layout, version, state.port, state.workspace, !withApp)
  step(how === 'systemd' ? `DSH runs on ${alias} as the systemd user service ${SERVICE}: it restarts if it fails and ${withApp ? 'stops when the app quits' : 'starts at boot'}` : `DSH runs on ${alias} with nohup (no systemd user manager there): it survives logout, not a reboot`)
  return state
}

async function open(alias: string, browser?: string): Promise<void> {
  const state = await readState(alias)
  const here = await dshVersion(referenceDsh()).catch(() => undefined)
  if (here !== undefined && here !== state.version) process.stderr.write(`! your DSH is ${here}; ${alias} runs ${state.version}. \`dsh-remote upgrade ${alias}\` follows it.\n`)
  const layout = hostLayout(state.home)
  const server = await serverState(alias, layout)
  if (server.running && (server.port !== state.port || server.version !== state.version)) {
    step(`restarting DSH on ${alias} (it ran ${server.version ?? '?'} on port ${String(server.port ?? '?')})`)
    await stopServer(alias, layout)
  }
  if (!server.running || server.port !== state.port || server.version !== state.version) {
    step(`starting DSH ${state.version} on ${alias} in ${state.workspace}`)
    await startServer(alias, layout, state.version, state.port, state.workspace, !(await quitsWithApp(dshHome(), 'desktop', alias)))
  } else {
    step(`DSH is already running on ${alias}; reconnecting`)
  }
  const tunnel = await writeTunnelConfig(alias, stateDir(alias))
  await startTunnel(alias, tunnel, state.port)
  const url = await serverUrl(alias, layout, state.port)
  const used = await openWindow(url, browser)
  out(`DSH on ${alias} is open in ${used}. It keeps running there when you close the window or this machine sleeps;`)
  out(`\`dsh-remote open ${alias}\` reconnects, \`dsh-remote stop ${alias} --server\` stops it.`)
}

async function status(alias: string): Promise<boolean> {
  const state = await readState(alias)
  const layout = hostLayout(state.home)
  const server = await serverState(alias, layout)
  const tunnel = await tunnelUp(alias, tunnelPaths(stateDir(alias)))
  out(`${alias}: DSH ${state.version}, workspace ${state.workspace}, port ${String(state.port)}`)
  out(`  server on ${alias}: ${server.running ? `running (pid ${String(server.pid)}${server.version === undefined ? '' : `, ${server.version}`}, ${server.service === true ? `service ${SERVICE}` : 'nohup'})` : 'stopped'}`)
  out(`  tunnel here:   ${tunnel ? `up (http://127.0.0.1:${String(state.port)})` : 'down'}`)
  return server.running && tunnel
}

async function stop(alias: string, alsoServer: boolean): Promise<void> {
  const state = await readState(alias)
  const closed = await stopTunnel(alias, tunnelPaths(stateDir(alias)))
  out(closed ? `closed the tunnel to ${alias}` : `no tunnel to ${alias} was open`)
  if (alsoServer) {
    const stopped = await stopServer(alias, hostLayout(state.home))
    out(stopped ? `stopped DSH on ${alias}` : `DSH was not running on ${alias}`)
  } else {
    out(`DSH keeps running on ${alias}; add --server to stop it too`)
  }
}

async function doctor(alias: string): Promise<boolean> {
  const state = await readState(alias)
  let ok = true
  const report = (good: boolean, line: string): void => {
    if (!good) ok = false
    out(`${good ? '✓' : '✗'} ${line}`)
  }
  const here = await dshVersion(referenceDsh()).catch(() => undefined)
  report(here === undefined || here === state.version, here === undefined
    ? `no DSH found here; ${alias} runs ${state.version}`
    : here === state.version ? `DSH ${here} here and on ${alias}` : `DSH is ${here} here but ${state.version} on ${alias}: run \`dsh-remote upgrade ${alias}\``)
  const facts = await preflight(alias).catch((error: unknown) => { report(false, error instanceof Error ? error.message : String(error)); return undefined })
  if (facts === undefined) return false
  report(true, `${alias} reachable (${facts.os}-${facts.arch}${facts.glibc === undefined ? '' : `, glibc ${facts.glibc}`})`)
  const layout = hostLayout(state.home)
  const installed = await hostDshVersion(alias, layout, state.version)
  report(installed === state.version, installed === state.version ? `DSH ${installed} installed on ${alias}` : `DSH ${state.version} is missing on ${alias}: run \`dsh-remote setup ${alias}\``)
  const models = await readModelSetup(dshHome(), state.fromProfile)
  const keys = new Set(await hostKeyNames(alias, layout))
  const absent = models.keyNames.filter((name) => !keys.has(name))
  report(absent.length === 0, absent.length === 0
    ? `model keys on ${alias}: ${[...keys].join(', ') || '(none needed)'}`
    : `missing on ${alias}: ${absent.join(', ')}; run \`dsh-remote setup ${alias} --copy-keys\``)
  report((await remote(alias, `test -d ${shq(state.workspace)}`)).code === 0, `workspace ${state.workspace}`)
  report(facts.rg !== undefined, facts.rg === undefined ? `ripgrep is not installed on ${alias}: glob, grep and file search fail` : `ripgrep ${facts.rg}`)
  if (facts.os === 'linux') {
    const sandbox = await remote(alias, 'bwrap --ro-bind / / --dev /dev --proc /proc true 2>&1')
    report(sandbox.code === 0, sandbox.code === 0 ? 'bubblewrap can confine commands' : `bubblewrap cannot confine commands: ${sandbox.stdout.trim() || 'not installed'}`)
  }
  const server = await serverState(alias, layout)
  report(server.running, server.running ? `DSH runs on ${alias} (${server.version ?? '?'}, port ${String(server.port ?? '?')})` : `DSH is not running on ${alias}: run \`dsh-remote upgrade ${alias}\``)
  if (server.running) {
    const withApp = await quitsWithApp(dshHome(), 'desktop', alias)
    if (server.service === true) {
      const linger = (await remote(alias, 'loginctl show-user "$USER" -p Linger --value 2>/dev/null')).stdout.trim() === 'yes'
      report(linger, linger ? `it runs as ${SERVICE} with linger: it ${withApp ? 'starts and stops with the app' : 'starts at boot'}` : `it runs as ${SERVICE} without linger: it stops when you log out of ${alias} (loginctl enable-linger)`)
    } else {
      out(`· it runs with nohup: it survives logout, not a reboot (\`dsh-remote upgrade ${alias}\` moves it to a systemd user service where the host has one)`)
    }
    const running = await runningConversations(alias, layout)
    report(running !== undefined, running === undefined
      ? `the companion does not answer on ${companionSocket(layout)}: the app cannot reach ${alias}'s conversations`
      : `the companion answers; ${String(running.length)} conversation${running.length === 1 ? '' : 's'} running`)
  }
  out(`· tunnel here (browser window only): ${await tunnelUp(alias, tunnelPaths(stateDir(alias))) ? 'up' : 'down'}`)
  return ok
}

async function removeHost(alias: string, yes: boolean): Promise<void> {
  const state = await readState(alias)
  if (!yes) {
    out(`This stops DSH on ${alias}, closes the tunnel and forgets ${alias} here (${stateDir(alias)}).`)
    out('Run again with --yes to confirm.')
    return
  }
  await stopTunnel(alias, tunnelPaths(stateDir(alias)))
  await stopServer(alias, hostLayout(state.home))
  await removeHostFromProfile(dshHome(), 'desktop', alias)
  await rm(stateDir(alias), { recursive: true, force: true })
  out(`Forgot ${alias}. Its sessions stay on ${alias}; to delete everything there: ssh ${alias} rm -rf ${shq(hostLayout(state.home).base)}`)
}

const USAGE = [
  'usage: dsh-remote setup <alias> [--workspace <dir>] [--port <n>] [--from-profile <name>] [--copy-keys | --no-copy-keys] [--keys A,B] [--force]',
  '       dsh-remote open <alias> [--browser <name>]',
  '       dsh-remote status <alias>',
  '       dsh-remote stop <alias> [--server]',
  '       dsh-remote doctor <alias>',
  '       dsh-remote share-browser <alias> [--off]',
  '       dsh-remote quit-with-app <alias> [--off]',
  '       dsh-remote upgrade <alias> [--force]',
  '       dsh-remote remove <alias> --yes',
]

export async function main(argv: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      workspace: { type: 'string' },
      port: { type: 'string' },
      'from-profile': { type: 'string' },
      'dsh-version': { type: 'string' },
      'copy-keys': { type: 'boolean' },
      'no-copy-keys': { type: 'boolean' },
      keys: { type: 'string' },
      browser: { type: 'string' },
      server: { type: 'boolean' },
      off: { type: 'boolean' },
      yes: { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  const [command, aliasArg] = positionals
  if (values.version === true) { out(VERSION); return 0 }
  if (values.help === true || command === undefined) {
    for (const line of USAGE) out(line)
    return values.help === true ? 0 : 1
  }
  const port = values.port === undefined ? undefined : Number(values.port)
  if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('--port is a number from 1024 to 65535')
  const copyKeys = values['copy-keys'] === true ? true : values['no-copy-keys'] === true ? false : undefined
  const keys = values.keys === undefined ? undefined : values.keys.split(',').map((name) => name.trim()).filter((name) => name !== '')
  switch (command) {
    case 'setup': {
      const alias = validAlias(aliasArg)
      await setup(alias, { workspace: values.workspace, port, fromProfile: values['from-profile'], version: values['dsh-version'], copyKeys, keys, force: values.force === true })
      out(`${alias} is ready. Restart the DSH app: its conversations appear in the sidebar under "${alias} · …".`)
      out(`(\`dsh-remote open ${alias}\` also opens the host's own DSH window.)`)
      return 0
    }
    case 'open':
      await open(validAlias(aliasArg), values.browser)
      return 0
    case 'status':
      return await status(validAlias(aliasArg)) ? 0 : 1
    case 'stop':
      await stop(validAlias(aliasArg), values.server === true)
      return 0
    case 'doctor':
      return await doctor(validAlias(aliasArg)) ? 0 : 1
    case 'share-browser': {
      const alias = validAlias(aliasArg)
      await switchInProfile(dshHome(), 'desktop', alias, 'shareBrowser', values.off !== true)
      out(values.off === true
        ? `Agents on ${alias} can no longer use the browser here.`
        : `Agents on ${alias} can use the browser here, with your logins, through dsh-browser-agent. It asks before it acts as that conversation's permission setting says. To stop: dsh-remote share-browser ${alias} --off`)
      return 0
    }
    case 'quit-with-app': {
      const alias = validAlias(aliasArg)
      const on = values.off !== true
      // The host first: where the app cannot start and stop DSH, the setting stays off.
      if (on) await setBootStart(alias, false)
      await switchInProfile(dshHome(), 'desktop', alias, 'quitWithApp', on)
      if (!on) await setBootStart(alias, true)
      out(on
        ? `DSH on ${alias} now starts when the app connects and stops when the app quits, which ends conversations still working there. It goes on while this machine sleeps or is offline. To undo: dsh-remote quit-with-app ${alias} --off`
        : `DSH on ${alias} keeps running when the app quits, and starts at boot.`)
      return 0
    }
    case 'upgrade': {
      const alias = validAlias(aliasArg)
      const previous = await readState(alias)
      await setup(alias, { workspace: values.workspace ?? previous.workspace, port: port ?? previous.port, fromProfile: values['from-profile'] ?? previous.fromProfile, version: values['dsh-version'], copyKeys, keys, force: values.force === true })
      out(`${alias} follows your DSH now. Open it with:\n  dsh-remote open ${alias}`)
      return 0
    }
    case 'remove':
      await removeHost(validAlias(aliasArg), values.yes === true)
      return 0
    default:
      throw new Error(`unknown command "${command}"; try --help`)
  }
}

if (process.env.VITEST === undefined) {
  void main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error: unknown) => {
    process.stderr.write(`dsh-remote: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
