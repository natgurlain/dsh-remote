/**
 * The desktop plugin's connection to one host: one OpenSSH master that
 * forwards a local Unix socket to the companion's socket on the host, and a
 * JSON-lines client on it. It reconnects on its own, forever, with backoff
 * (1 s doubling to 30 s), and reports its state.
 *
 * @module @natgurlain/dsh-remote/connection
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { encode, LineDecoder, PROTOCOL_VERSION, type Frame, type HelloResult, type MethodName, type Methods, type PushName, type Pushes } from './protocol.ts'

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'stopped'

export interface ConnectionOptions {
  alias: string
  /** Absolute path of the companion's socket on the host. */
  remoteSocket: string
  /** Folder for this host's local files (ssh config, sockets). */
  stateDir: string
  /** ssh config for this host without its port forwards (written by setup). */
  sshConfig: string
  /** Bring `sshConfig` up to date with the user's own SSH settings, before each new SSH connection. */
  refreshConfig?: () => Promise<void>
  /** A command the host runs once per SSH connection, before its socket is used (starts DSH there). */
  startCommand?: string
  log: (message: string) => void
  /** Problems (failed connects); default: log. */
  warn?: (message: string) => void
}

/** Requests the connection itself makes while connecting (they must not wait for it). */
const SETUP_METHODS: ReadonlySet<string> = new Set(['hello', 'subscribe', 'sessions.list', 'session.read'])

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]

/** Unix socket paths are capped at 104 bytes on macOS (108 on Linux); leave room for the file name. */
const MAX_SOCKET_DIR = 90

export function socketDirFor(stateDir: string): string {
  if (Buffer.byteLength(stateDir) <= MAX_SOCKET_DIR) return stateDir
  const hash = createHash('sha256').update(stateDir).digest('hex').slice(0, 12)
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  const dir = join('/tmp', `dsh-remote-${uid}-${hash}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

/** The connection to the host went away (the host itself refused nothing). */
export class ConnectionLost extends Error {}

export class HostConnection {
  state: ConnectionState = 'connecting'
  hello: HelloResult | undefined
  private master: ChildProcess | undefined
  private socket: Socket | undefined
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly listeners = new Map<string, Set<(data: never) => void>>()
  private readonly stateListeners = new Set<(state: ConnectionState) => void>()
  private attempt = 0
  private timer: NodeJS.Timeout | undefined
  private stopped = false
  /** The current connection attempt; a drop ends it, so an older one still running stops instead of retrying too. */
  private epoch = 0
  /** The SSH master `startCommand` last ran on. A host whose DSH stops under a live connection (an upgrade) is not started again. */
  private startedOn = 0
  /** Counts SSH masters started; port forwards live and die with one. */
  generation = 0

  constructor(private readonly options: ConnectionOptions) {}

  /** Folder for the sockets: the state folder, or a short private one when its path is too long for a Unix socket. */
  private get socketDir(): string {
    return socketDirFor(this.options.stateDir)
  }

  private get localSocket(): string {
    return join(this.socketDir, 'c.sock')
  }

  private get controlSocket(): string {
    return join(this.socketDir, 'm.sock')
  }

  on<K extends PushName>(event: K, listener: (data: Pushes[K]) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(listener as (data: never) => void)
    this.listeners.set(event, set)
    return () => { set.delete(listener as (data: never) => void) }
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener)
    return () => { this.stateListeners.delete(listener) }
  }

  /** Called after each successful (re)connect, before pushes flow. */
  onConnected: (() => Promise<void>) | undefined

  private setState(state: ConnectionState): void {
    if (this.state === state) return
    this.state = state
    for (const listener of this.stateListeners) listener(state)
  }

  start(): void {
    this.stopped = false
    void this.connect()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.socket?.destroy()
    this.master?.kill()
    this.setState('stopped')
  }

  /**
   * One request. While the connection is being made or re-made (app start,
   * sleep, network change) it waits for it, up to `waitMs`, instead of
   * failing at once.
   */
  async request<K extends MethodName>(method: K, params: Methods[K]['params'], waitMs = 30_000): Promise<Methods[K]['result']> {
    // The handshake and the catch-up run while connecting; everything else waits for it.
    if (!SETUP_METHODS.has(method)) await this.connected(waitMs)
    const socket = this.socket
    if (socket === undefined || socket.destroyed) throw new ConnectionLost(`not connected to ${this.options.alias}`)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
      socket.write(encode({ id, method, params }))
    })
  }

  /** Resolves once connected; rejects after `waitMs` or when stopped. */
  private connected(waitMs: number): Promise<void> {
    if (this.state === 'connected') return Promise.resolve()
    if (this.stopped) return Promise.reject(new Error(`not connected to ${this.options.alias}`))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`not connected to ${this.options.alias} (still trying; ${this.state})`)) }, waitMs)
      const off = this.onState((state) => {
        if (state === 'connected') { clearTimeout(timer); off(); resolve() }
        else if (state === 'stopped') { clearTimeout(timer); off(); reject(new Error(`not connected to ${this.options.alias}`)) }
      })
    })
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const epoch = ++this.epoch
    const current = (): void => { if (epoch !== this.epoch) throw new ConnectionLost(`connection to ${this.options.alias} was lost`) }
    try {
      await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 })
      await this.startMaster()
      current()
      await this.startHost()
      current()
      await this.openSocket()
      this.hello = await this.request('hello', { protocol: PROTOCOL_VERSION })
      await this.onConnected?.()
      current()
      await this.request('subscribe', {})
      current()
      this.attempt = 0
      this.setState('connected')
      this.options.log(`connected to ${this.options.alias} (${this.hello.hostname}, DSH ${this.hello.dsh})`)
    } catch (error) {
      // A drop has already scheduled the next attempt.
      if (epoch !== this.epoch) return
      ;(this.options.warn ?? this.options.log)(`${this.options.alias}: ${error instanceof Error ? error.message : String(error)}`)
      this.retry()
    }
  }

  private retry(): void {
    if (this.stopped) return
    this.epoch += 1
    this.socket?.destroy()
    this.socket = undefined
    for (const [, waiter] of this.pending) waiter.reject(new ConnectionLost(`connection to ${this.options.alias} was lost`))
    this.pending.clear()
    this.setState('reconnecting')
    const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)] ?? 30_000
    this.attempt += 1
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => { void this.connect() }, delay)
  }

  /** The SSH master, with the socket forward; reused while it is alive. */
  private async startMaster(): Promise<void> {
    if (this.master !== undefined && this.master.exitCode === null && existsSync(this.localSocket)) return
    this.master?.kill()
    try {
      await this.options.refreshConfig?.()
    } catch (error) {
      ;(this.options.warn ?? this.options.log)(`${this.options.alias}: keeping the SSH settings from before: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (this.stopped) throw new Error('stopped')
    rmSync(this.localSocket, { force: true })
    rmSync(this.controlSocket, { force: true })
    const child = spawn('ssh', [
      '-F', this.options.sshConfig, '-M', '-S', this.controlSocket, '-N',
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindUnlink=yes',
      '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
      '-L', `${this.localSocket}:${this.options.remoteSocket}`, this.options.alias,
    ], { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_000) })
    this.master = child
    this.generation += 1
    child.once('exit', () => {
      if (this.master === child) this.master = undefined
      if (!this.stopped && this.state === 'connected') this.retry()
    })
    // Wait until the forward exists (the master is up) or ssh exits.
    for (let waited = 0; waited < 20_000; waited += 100) {
      if (existsSync(this.localSocket)) return
      if (child.exitCode !== null) throw new Error(`ssh exited: ${stderr.trim() || `code ${String(child.exitCode)}`}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    child.kill()
    throw new Error('ssh did not set up the connection within 20 s')
  }

  /** Run `startCommand` on a new SSH master. A failure is reported, not fatal: DSH may run there anyway. */
  private async startHost(): Promise<void> {
    const command = this.options.startCommand
    if (command === undefined || this.startedOn === this.generation) return
    const generation = this.generation
    const failure = await new Promise<string | undefined>((resolve) => {
      const child = spawn('ssh', ['-F', this.options.sshConfig, '-S', this.controlSocket, '-o', 'BatchMode=yes', this.options.alias, command], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 })
      let stderr = ''
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-2_000) })
      child.once('error', (error) => { resolve(error.message) })
      child.once('close', (code) => { resolve(code === 0 ? undefined : stderr.trim() || `exit ${String(code)}`) })
    })
    if (failure === undefined) this.startedOn = generation
    else (this.options.warn ?? this.options.log)(`${this.options.alias}: could not start DSH there: ${failure}`)
  }

  /**
   * Add (`forward`) or remove (`cancel`) a local port forward on the running
   * SSH master, e.g. `localhost:5173:127.0.0.1:5173`. Forwards end with the
   * master; the caller adds them again after a reconnect.
   */
  async portForward(op: 'forward' | 'cancel', spec: string): Promise<void> {
    if (this.master === undefined || this.master.exitCode !== null) throw new Error(`not connected to ${this.options.alias}`)
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ssh', ['-F', this.options.sshConfig, '-S', this.controlSocket, '-O', op, '-L', spec, this.options.alias], { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
      child.once('error', reject)
      child.once('exit', (code) => { if (code === 0) resolve(); else reject(new Error(stderr.trim() || `ssh -O ${op} exited with ${String(code)}`)) })
    })
  }

  private openSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = connect(this.localSocket)
      socket.setEncoding('utf8')
      const decoder = new LineDecoder()
      socket.once('connect', () => { this.socket = socket; resolve() })
      socket.once('error', (error) => {
        if (this.socket !== socket) { reject(error); return }
        this.retry()
      })
      socket.on('close', () => { if (this.socket === socket) this.retry() })
      socket.on('data', (chunk: string) => {
        decoder.push(chunk, (frame: Frame) => {
          if ('event' in frame) {
            for (const listener of this.listeners.get(frame.event) ?? []) listener(frame.data as never)
            return
          }
          const waiter = this.pending.get(frame.id)
          if (waiter === undefined) return
          this.pending.delete(frame.id)
          if ('error' in frame) waiter.reject(Object.assign(new Error(frame.error.message), frame.error.code === undefined ? {} : { code: frame.error.code }))
          else if ('result' in frame) waiter.resolve(frame.result)
        })
      })
    })
  }
}
