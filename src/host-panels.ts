/**
 * The companion's side of the app's panels for host conversations: the file
 * tree and preview (the host's `workspaceFiles`), @-mentions
 * (`fileReferences`), the changes view (`workspaceChanges`), terminals (the
 * host's subprocess provider) and the ports the user's processes listen on.
 *
 * Watches and terminals belong to the app connection that opened them: their
 * pushes go only there, and they end when it disconnects.
 *
 * @module @natgurlain/dsh-remote/host-panels
 */

import { randomUUID } from 'node:crypto'
import { readFile, readdir, readlink } from 'node:fs/promises'
import type { Socket } from 'node:net'
import { FILES_METHODS, toWire, type ListeningPort } from './protocol.ts'

type Send = (socket: Socket, event: string, data: unknown) => void

interface Lookup { resolve(id: string): unknown }
interface Typert { lookups: { get(key: string): Lookup | undefined } }
type WorkspaceFiles = Record<string, (...args: unknown[]) => unknown>
interface TerminalHandle {
  pid: number
  output: NodeJS.ReadableStream
  done: Promise<{ exitCode: number | null; signal: string | null }>
  write(data: string): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  inspectActivity(): Promise<{ state: string; revision: number }>
  terminate(): Promise<void>
}
interface Subprocess {
  terminalEnvironment(signal?: AbortSignal): Promise<{ platform: string; defaultShell?: string }>
  resolveExecutable(command: string, env?: Record<string, string>, signal?: AbortSignal): Promise<string>
  spawnTerminal(spec: Record<string, unknown>): Promise<TerminalHandle>
}

export interface PanelsCtx {
  get(name: string): unknown
}

/** An error the app can rebuild: its `code` (a DSH remote error code, or the executable-not-found name) travels with it. */
export class CodedError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message)
  }
}

export function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  if (typeof code === 'string') return code
  const name = (error as { name?: unknown }).name
  return name === 'SubprocessExecutableNotFoundError' ? name : undefined
}

function rethrow(error: unknown): never {
  if (error instanceof Error) throw new CodedError(error.message, codeOf(error))
  throw new Error(String(error))
}

interface Owned { socket: Socket; abort: AbortController }

export class HostPanels {
  private readonly watches = new Map<string, Owned>()
  private readonly terminals = new Map<string, Owned & { handle: TerminalHandle }>()

  constructor(private readonly ctx: PanelsCtx, private readonly send: Send) {}

  private service<T>(name: string): T {
    const service = this.ctx.get(name) as T | undefined
    if (service === undefined) throw new Error(`this host has no ${name} service (is DSH web running there?)`)
    return service
  }

  private async lookup(key: string, sessionId: string): Promise<unknown> {
    const lookup = this.service<Typert>('typert').lookups.get(key)
    if (lookup === undefined) throw new Error(`this host cannot resolve ${key}`)
    return lookup.resolve(sessionId)
  }

  /** Handle one panel method; `undefined` when it is not one. */
  async handle(method: string, params: Record<string, unknown>, socket: Socket): Promise<{ result: unknown } | undefined> {
    const str = (key: string): string => {
      const value = params[key]
      if (typeof value !== 'string') throw new Error(`${key} is required`)
      return value
    }
    const num = (key: string): number => {
      const value = params[key]
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} must be a number`)
      return value
    }
    try {
      switch (method) {
        case 'files.call': {
          const name = str('method')
          if (!(FILES_METHODS as readonly string[]).includes(name)) throw new Error(`unknown files method ${name}`)
          const scope = await this.lookup('workspaceFileScope', str('sessionId'))
          const args = Array.isArray(params.args) ? params.args : []
          const files = this.service<WorkspaceFiles>('workspaceFiles')
          return { result: toWire(await files[name]!.call(files, scope, ...args, AbortSignal.timeout(60_000))) }
        }
        case 'files.watch': {
          const scope = await this.lookup('workspaceFileScope', str('sessionId'))
          const files = this.service<WorkspaceFiles>('workspaceFiles')
          const watchId = randomUUID()
          const abort = new AbortController()
          this.watches.set(watchId, { socket, abort })
          const frames = files.changes!.call(files, scope, str('path'), abort.signal) as AsyncIterable<unknown>
          void (async () => {
            try {
              for await (const frame of frames) this.send(socket, 'files.change', { watchId, frame: toWire(frame) })
              this.send(socket, 'files.end', { watchId })
            } catch (error) {
              if (!abort.signal.aborted) this.send(socket, 'files.end', { watchId, error: { message: error instanceof Error ? error.message : String(error), ...(codeOf(error) === undefined ? {} : { code: codeOf(error) }) } })
            } finally {
              this.watches.delete(watchId)
            }
          })()
          return { result: { watchId } }
        }
        case 'files.unwatch': {
          this.watches.get(str('watchId'))?.abort.abort()
          return { result: null }
        }
        case 'files.references': {
          const agent = await this.lookup('agent', str('sessionId'))
          const references = this.service<{ list(agent: unknown, query: string, signal?: AbortSignal): Promise<unknown[]> }>('fileReferences')
          return { result: toWire(await references.list(agent, str('query'), AbortSignal.timeout(30_000))) }
        }
        case 'changes.summary': {
          const changes = this.service<{ summary(id: string, seq: number): unknown }>('workspaceChanges')
          return { result: toWire(changes.summary(str('sessionId'), num('seq')) ?? null) }
        }
        case 'changes.diff': {
          const changes = this.service<{ diff(id: string, seq: number, index: number, signal?: AbortSignal): Promise<unknown> }>('workspaceChanges')
          return { result: toWire(await changes.diff(str('sessionId'), num('seq'), num('index'), AbortSignal.timeout(60_000)) ?? null) }
        }
        case 'term.environment':
          return { result: toWire(await this.service<Subprocess>('subprocess').terminalEnvironment()) }
        case 'term.which':
          return { result: { path: await this.service<Subprocess>('subprocess').resolveExecutable(str('command')) } }
        case 'term.spawn':
          return { result: await this.spawn(params, socket) }
        case 'term.write':
          await this.terminal(str('terminalId')).handle.write(str('data'))
          return { result: null }
        case 'term.resize':
          await this.terminal(str('terminalId')).handle.resize(num('cols'), num('rows'))
          return { result: null }
        case 'term.activity':
          return { result: toWire(await this.terminal(str('terminalId')).handle.inspectActivity()) }
        case 'term.terminate': {
          const terminal = this.terminals.get(str('terminalId'))
          if (terminal !== undefined) await terminal.handle.terminate()
          return { result: null }
        }
        default:
          return undefined
      }
    } catch (error) {
      rethrow(error)
    }
  }

  private terminal(id: string): Owned & { handle: TerminalHandle } {
    const terminal = this.terminals.get(id)
    if (terminal === undefined) throw new Error(`no terminal ${id} on this host`)
    return terminal
  }

  private async spawn(params: Record<string, unknown>, socket: Socket): Promise<{ terminalId: string; pid: number }> {
    const argv = params.argv
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) throw new Error('argv is required')
    if (typeof params.cwd !== 'string') throw new Error('cwd is required')
    const abort = new AbortController()
    const handle = await this.service<Subprocess>('subprocess').spawnTerminal({
      argv,
      cwd: params.cwd,
      cols: Number(params.cols) || 80,
      rows: Number(params.rows) || 24,
      terminalType: typeof params.terminalType === 'string' ? params.terminalType : 'xterm-256color',
      ...(params.env !== null && typeof params.env === 'object' ? { env: params.env as Record<string, string> } : {}),
      shellActivity: true,
      graceMs: 2_000,
      signal: abort.signal,
    })
    const terminalId = randomUUID()
    this.terminals.set(terminalId, { socket, abort, handle })
    handle.output.on('data', (chunk: Buffer | string) => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      this.send(socket, 'term.output', { terminalId, data: Buffer.from(data).toString('base64') })
    })
    // Exit only after the queued output went out, as the app expects.
    const ended = new Promise<void>((resolve) => { handle.output.once('end', resolve); handle.output.once('close', resolve) })
    handle.done.then(
      async (outcome) => {
        await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 2_000))])
        this.send(socket, 'term.exit', { terminalId, exitCode: outcome.exitCode, signal: outcome.signal })
      },
      (error: unknown) => { this.send(socket, 'term.exit', { terminalId, exitCode: null, signal: null, error: error instanceof Error ? error.message : String(error) }) },
    ).finally(() => { this.terminals.delete(terminalId) })
    return { terminalId, pid: handle.pid }
  }

  /** An app disconnected: end its watches and terminals. */
  drop(socket: Socket): void {
    for (const [id, watch] of this.watches) if (watch.socket === socket) { watch.abort.abort(); this.watches.delete(id) }
    for (const terminal of this.terminals.values()) if (terminal.socket === socket) void terminal.handle.terminate().catch(() => undefined)
  }

  dispose(): void {
    for (const watch of this.watches.values()) watch.abort.abort()
    for (const terminal of this.terminals.values()) void terminal.handle.terminate().catch(() => undefined)
  }
}

/** One listening socket, with its inode (to find the process that owns it). */
export interface ListeningSocket extends ListeningPort {
  inode: string
}

/**
 * Listening TCP sockets from `/proc/net/tcp` or `/proc/net/tcp6` text, for one
 * user, skipping privileged ports and addresses other than loopback or any.
 */
export function parseListening(text: string, uid: number, ipv6: boolean): ListeningSocket[] {
  const out: ListeningSocket[] = []
  for (const line of text.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 10 || cols[3] !== '0A') continue
    if (Number(cols[7]) !== uid) continue
    const [hexAddr, hexPort] = (cols[1] ?? '').split(':')
    const port = Number.parseInt(hexPort ?? '', 16)
    if (!Number.isInteger(port) || port < 1024) continue
    const addr = (hexAddr ?? '').toUpperCase()
    let address: string | undefined
    if (!ipv6) {
      if (addr === '00000000' || addr === '0100007F') address = '127.0.0.1'
    } else if (/^0+$/.test(addr)) {
      address = '127.0.0.1'
    } else if (addr === '00000000000000000000000001000000') {
      address = '::1'
    } else if (addr === '0000000000000000FFFF00000100007F') {
      address = '127.0.0.1'
    }
    if (address !== undefined) out.push({ port, address, inode: cols[9]! })
  }
  return out
}

/** The parent pid from `/proc/<pid>/stat` text (the command may contain spaces and parentheses). */
export function parentOf(stat: string): number | undefined {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  const ppid = Number(fields[1])
  return Number.isInteger(ppid) ? ppid : undefined
}

/** Whether `pid` runs under `root` (a descendant, not `root` itself). */
async function descends(pid: number, root: number): Promise<boolean> {
  let current = pid
  for (let depth = 0; depth < 64 && current > 1; depth++) {
    const stat = await readFile(`/proc/${String(current)}/stat`, 'utf8').catch(() => undefined)
    if (stat === undefined) return false
    const parent = parentOf(stat)
    if (parent === undefined) return false
    if (parent === root) return true
    current = parent
  }
  return false
}

/** Socket inode → owning pid, for the given inodes (only this user's processes are readable). */
async function owners(inodes: ReadonlySet<string>): Promise<Map<string, number>> {
  const found = new Map<string, number>()
  const pids = (await readdir('/proc').catch(() => [] as string[])).filter((name) => /^\d+$/.test(name))
  for (const pid of pids) {
    const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[])
    for (const fd of fds) {
      const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')
      const match = /^socket:\[(\d+)\]$/.exec(target)
      if (match !== null && inodes.has(match[1]!)) found.set(match[1]!, Number(pid))
    }
    if (found.size === inodes.size) break
  }
  return found
}

/** Decisions per socket inode (an inode is never reused while its socket lives). */
const decided = new Map<string, boolean>()

/**
 * The ports that processes started by this DSH listen on (the agent's shell,
 * terminals, dev servers they launch), as Claude Code forwards only what its
 * sessions open. DSH's own ports are not included. Linux only; empty elsewhere.
 */
export async function listeningPorts(root = process.pid): Promise<ListeningPort[]> {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function') return []
  const uid = process.getuid()
  const [v4, v6] = await Promise.all([readFile('/proc/net/tcp', 'utf8').catch(() => ''), readFile('/proc/net/tcp6', 'utf8').catch(() => '')])
  const sockets = [...parseListening(v4, uid, false), ...parseListening(v6, uid, true)]
  const live = new Set(sockets.map((s) => s.inode))
  for (const inode of decided.keys()) if (!live.has(inode)) decided.delete(inode)
  const unknown = new Set(sockets.map((s) => s.inode).filter((inode) => !decided.has(inode)))
  if (unknown.size > 0) {
    const pids = await owners(unknown)
    for (const inode of unknown) {
      const pid = pids.get(inode)
      decided.set(inode, pid !== undefined && await descends(pid, root))
    }
  }
  const byPort = new Map<number, ListeningPort>()
  for (const socket of sockets) {
    if (decided.get(socket.inode) !== true) continue
    if (!byPort.has(socket.port) || socket.address === '127.0.0.1') byPort.set(socket.port, { port: socket.port, address: socket.address })
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port)
}
