/**
 * The app's side panels for host conversations, as seen from this machine:
 *
 * - **Paths.** A host conversation's working directory shows here as its
 *   placeholder folder. {@link PathMap} turns placeholder paths into host
 *   paths on the way out and host paths back on the way in.
 * - **Terminals.** {@link RemoteSubprocess} is a subprocess provider whose
 *   terminals run on the host: the app's terminal controller keeps its own
 *   screen, replay and input flow and only the PTY is remote.
 * - **Previews.** {@link PortForwarder} forwards every port the user's
 *   processes listen on at the host to the same port here (when it is free),
 *   so `http://localhost:<port>` in the app's browser reaches the host, as in
 *   Claude Code's SSH sessions.
 *
 * @module @natgurlain/dsh-remote/panels
 */

import { createServer } from 'node:net'
import { PassThrough } from 'node:stream'
import type { HostConnection, ConnectionState } from './connection.ts'
import type { ListeningPort } from './protocol.ts'

/** Placeholder folder ↔ host folder of one conversation. */
export class PathMap {
  constructor(readonly local: string, readonly remote: string) {}

  private static under(path: string, base: string): string | undefined {
    if (path === base) return ''
    const prefix = base.endsWith('/') ? base : `${base}/`
    return path.startsWith(prefix) ? path.slice(prefix.length) : undefined
  }

  private static join(base: string, rest: string): string {
    if (rest === '') return base
    return base.endsWith('/') ? `${base}${rest}` : `${base}/${rest}`
  }

  /** A path the app sent (absolute under the placeholder, or relative) as the host knows it. */
  toRemote<T>(path: T): T {
    if (typeof path !== 'string') return path
    const rest = PathMap.under(path, this.local)
    return (rest === undefined ? path : PathMap.join(this.remote, rest)) as T
  }

  /** A host path as the app shows it. */
  toLocal<T>(path: T): T {
    if (typeof path !== 'string') return path
    const rest = PathMap.under(path, this.remote)
    return (rest === undefined ? path : PathMap.join(this.local, rest)) as T
  }

  /** Map every `absolutePath` (and a summary's `cwd`) in a result back to local paths. */
  results<T>(value: T): T {
    if (Array.isArray(value)) return value.map((item) => this.results(item)) as T
    if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return value
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = (key === 'absolutePath' || key === 'cwd') && typeof item === 'string' ? this.toLocal(item) : this.results(item)
    }
    return out as T
  }
}

interface TerminalSink {
  output: PassThrough
  exit: (outcome: { exitCode: number | null; signal: string | null; error?: string }) => void
}

/** Routes one host's terminal pushes to their handles (output may arrive before the spawn reply). */
export class TerminalHub {
  private readonly sinks = new Map<string, TerminalSink>()
  private readonly early = new Map<string, Array<{ kind: 'output'; data: string } | { kind: 'exit'; outcome: { exitCode: number | null; signal: string | null; error?: string } }>>()

  constructor(connection: HostConnection) {
    connection.on('term.output', (push) => {
      const sink = this.sinks.get(push.terminalId)
      if (sink !== undefined) sink.output.write(Buffer.from(push.data, 'base64'))
      else this.hold(push.terminalId, { kind: 'output', data: push.data })
    })
    connection.on('term.exit', (push) => {
      const outcome = { exitCode: push.exitCode, signal: push.signal, ...(push.error === undefined ? {} : { error: push.error }) }
      const sink = this.sinks.get(push.terminalId)
      if (sink !== undefined) this.finish(push.terminalId, sink, outcome)
      else this.hold(push.terminalId, { kind: 'exit', outcome })
    })
    connection.onState((state: ConnectionState) => {
      // The host ends an app's terminals when its connection drops.
      if (state === 'connected') return
      for (const [id, sink] of [...this.sinks]) this.finish(id, sink, { exitCode: null, signal: null, error: 'the SSH connection was lost' })
    })
  }

  private hold(id: string, item: NonNullable<ReturnType<typeof this.early.get>>[number]): void {
    const list = this.early.get(id) ?? []
    if (list.length === 0) setTimeout(() => { this.early.delete(id) }, 30_000).unref()
    list.push(item)
    this.early.set(id, list)
  }

  private finish(id: string, sink: TerminalSink, outcome: { exitCode: number | null; signal: string | null; error?: string }): void {
    this.sinks.delete(id)
    sink.output.end()
    sink.exit(outcome)
  }

  attach(id: string, sink: TerminalSink): void {
    this.sinks.set(id, sink)
    for (const item of this.early.get(id) ?? []) {
      if (item.kind === 'output') sink.output.write(Buffer.from(item.data, 'base64'))
      else { this.finish(id, sink, item.outcome); break }
    }
    this.early.delete(id)
  }
}

/** DSH's executable-not-found error, as its terminal controller recognises it (by name) and other callers (by code). */
function notFound(message: string): Error {
  return Object.assign(new Error(message), { name: 'SubprocessExecutableNotFoundError', code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
}

/** The host's not-found: its `code` (newer companions forward the name instead). */
const NOT_FOUND_CODES = new Set(['SUBPROCESS_EXECUTABLE_NOT_FOUND', 'SubprocessExecutableNotFoundError'])

/** A subprocess provider for the terminal panel whose terminals run on the host. */
export class RemoteSubprocess {
  constructor(private readonly connection: HostConnection, private readonly hub: TerminalHub, private readonly sessionId: string) {}

  async terminalEnvironment(): Promise<{ platform: string; defaultShell?: string }> {
    return this.connection.request('term.environment', {})
  }

  async resolveExecutable(command: string): Promise<string> {
    try {
      return (await this.connection.request('term.which', { command })).path
    } catch (error) {
      if (NOT_FOUND_CODES.has(String((error as { code?: unknown }).code))) throw notFound(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  async spawnTerminal(spec: { argv: readonly string[]; cwd: string; cols: number; rows: number; terminalType: string; env?: Record<string, string> }): Promise<unknown> {
    const { terminalId, pid } = await this.connection.request('term.spawn', {
      argv: [...spec.argv],
      cwd: spec.cwd,
      cols: spec.cols,
      rows: spec.rows,
      terminalType: spec.terminalType,
      env: { ...spec.env, DSH_SESSION_ID: this.sessionId },
    })
    const output = new PassThrough()
    let exited!: (outcome: { exitCode: number | null; signal: string | null }) => void
    let failed!: (error: Error) => void
    const done = new Promise<{ exitCode: number | null; signal: string | null }>((resolve, reject) => { exited = resolve; failed = reject })
    // The controller awaits it; an unobserved rejection must not crash the app.
    done.catch(() => undefined)
    this.hub.attach(terminalId, {
      output,
      exit: (outcome) => {
        if (outcome.error !== undefined) failed(new Error(outcome.error))
        else exited({ exitCode: outcome.exitCode, signal: outcome.signal })
      },
    })
    const connection = this.connection
    let terminating: Promise<void> | undefined
    return {
      pid,
      output,
      done,
      write: async (data: string): Promise<void> => { await connection.request('term.write', { terminalId, data }) },
      resize: async (cols: number, rows: number): Promise<void> => { await connection.request('term.resize', { terminalId, cols, rows }) },
      inspectActivity: async (): Promise<{ state: string; revision: number }> => {
        try {
          return await connection.request('term.activity', { terminalId })
        } catch {
          return { state: 'unknown', revision: 0 }
        }
      },
      inspectForeground: async (): Promise<undefined> => undefined,
      signalForeground: async (): Promise<boolean> => false,
      terminate: (): Promise<void> => {
        terminating ??= (async () => {
          await connection.request('term.terminate', { terminalId }).catch(() => undefined)
          await Promise.race([done.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5_000))])
        })()
        return terminating
      },
    }
  }
}

/** Whether a TCP port is free on this machine's loopback. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => { resolve(false) })
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => { server.close(() => { resolve(true) }) })
  })
}

/** The `-L` spec of a same-port forward. */
export function forwardSpec(entry: ListeningPort): string {
  const target = entry.address.includes(':') ? `[${entry.address}]` : entry.address
  return `localhost:${String(entry.port)}:${target}:${String(entry.port)}`
}

/** Keeps a same-port forward here for every port the user's processes listen on at the host. */
export class PortForwarder {
  /** Forwards on the current SSH master, by port. */
  private readonly active = new Map<number, string>()
  private readonly skipped = new Set<number>()
  private generation = -1
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly alias: string,
    private readonly connection: HostConnection,
    private readonly log: (message: string) => void,
    private readonly isFree: (port: number) => Promise<boolean> = portFree,
  ) {
    connection.on('ports.changed', (push) => {
      this.queue = this.queue.then(() => this.reconcile(push.ports)).catch((error: unknown) => {
        this.log(`${this.alias}: forwarding ports: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
  }

  /** Ports forwarded now. */
  get ports(): number[] {
    return [...this.active.keys()].sort((a, b) => a - b)
  }

  async reconcile(ports: ListeningPort[]): Promise<void> {
    // A new SSH master has none of the old forwards.
    if (this.connection.generation !== this.generation) {
      this.generation = this.connection.generation
      this.active.clear()
      this.skipped.clear()
    }
    const wanted = new Map(ports.map((entry) => [entry.port, entry]))
    for (const [port, spec] of [...this.active]) {
      if (wanted.has(port)) continue
      this.active.delete(port)
      await this.connection.portForward('cancel', spec).catch(() => undefined)
      this.log(`${this.alias}: stopped forwarding port ${String(port)}`)
    }
    for (const port of [...this.skipped]) if (!wanted.has(port)) this.skipped.delete(port)
    for (const entry of wanted.values()) {
      if (this.active.has(entry.port) || this.skipped.has(entry.port)) continue
      if (!await this.isFree(entry.port)) {
        this.skipped.add(entry.port)
        this.log(`${this.alias}: port ${String(entry.port)} is in use here; not forwarded`)
        continue
      }
      const spec = forwardSpec(entry)
      try {
        await this.connection.portForward('forward', spec)
        this.active.set(entry.port, spec)
        this.log(`${this.alias}: forwarding ${this.alias}:${String(entry.port)} to localhost:${String(entry.port)}`)
      } catch (error) {
        this.skipped.add(entry.port)
        this.log(`${this.alias}: could not forward port ${String(entry.port)}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
}
