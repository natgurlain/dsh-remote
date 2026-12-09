/**
 * A host's chat history for dsh-dreaming, read on the host. The host keeps
 * its Claude Code and Codex chats; nothing of them is copied here. Instead:
 *
 * - `/remote history <alias>` asks the host's dsh-dreaming to run its
 *   one-time history read (all chats at once, `--all`) by writing
 *   `<host dreaming root>/history/control.json` (`{ run: true, all: true }`;
 *   stop writes `run: false`). dsh-dreaming there watches that file; its
 *   automatic dreams stay off.
 * - The host writes what it proposes (notes and skills, keyed by the host
 *   folder) to `history/out/*.jsonl` and its progress to
 *   `history/state.json`. This machine pulls those small files to
 *   `<root>/<alias>/history/` over the connection, only what is new.
 * - `history/folders.json` here maps each host folder named in them, and each
 *   folder of this machine's Claude Code SSH chats (`~/.claude/projects/ssh-*`)
 *   that exists on the host, to its placeholder folder
 *   ({@link placeholderFor}), and the placeholder folders are made. dsh-dreaming
 *   here merges the proposals; dreaming-sync sends the memory of those
 *   folders to the host.
 * - Once the host says it is done and everything is here,
 *   `<root>/<alias>/history-done.json` is written and pulling stops.
 *
 * @module @natgurlain/dsh-remote/history
 */

import { existsSync } from 'node:fs'
import { appendFile, mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { placeholderFor } from './mirror.ts'
import type { Methods } from './protocol.ts'

// ---------------------------------------------------------------------------
// On the host
// ---------------------------------------------------------------------------

export interface HistoryControl { run: boolean; all: boolean; requestedAt: string; by: 'dsh-remote' }

/** On the host: ask dsh-dreaming (root `root`) to run or stop the history read. */
export async function writeHistoryControl(root: string, action: 'start' | 'stop', now = new Date()): Promise<HistoryControl> {
  const dir = join(root, 'history')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const control: HistoryControl = { run: action === 'start', all: true, requestedAt: now.toISOString(), by: 'dsh-remote' }
  await writeFile(join(dir, 'control.json.tmp'), `${JSON.stringify(control, null, 2)}\n`, { mode: 0o600 })
  await rename(join(dir, 'control.json.tmp'), join(dir, 'control.json'))
  return control
}

export interface HistoryChunk { name: string; offset: number; data: string; size: number }
export interface HistoryRead {
  /** The host's `history/state.json`, as it is now (undefined before the first run). */
  state?: Record<string, unknown>
  control?: HistoryControl
  /** New bytes of `history/out/*.jsonl` (base64), from the sizes this machine has. */
  chunks: HistoryChunk[]
  /** Whether more is waiting past `maxBytes`. */
  more: boolean
}

const safeName = (name: string): boolean => /^[A-Za-z0-9._-]+\.jsonl$/.test(name) && !name.startsWith('.')

async function readJson(path: string): Promise<Record<string, unknown> | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> } catch { return undefined }
}

/**
 * On the host: what is new in `history/out/` past the sizes in `have`, up to
 * `maxBytes`, and the current state. Only whole lines are sent, so a line the
 * host is writing waits for the next read.
 */
export async function readHistory(root: string, have: Readonly<Record<string, number>>, maxBytes = 4 * 1024 * 1024): Promise<HistoryRead> {
  const dir = join(root, 'history')
  const state = await readJson(join(dir, 'state.json'))
  const control = await readJson(join(dir, 'control.json')) as HistoryControl | undefined
  const result: HistoryRead = { ...(state === undefined ? {} : { state }), ...(control === undefined ? {} : { control }), chunks: [], more: false }
  const out = join(dir, 'out')
  if (!existsSync(out)) return result
  let budget = maxBytes
  for (const name of (await readdir(out)).filter(safeName).sort()) {
    const size = (await stat(join(out, name))).size
    const from = have[name] ?? 0
    if (size <= from) continue
    if (budget <= 0) { result.more = true; break }
    // At least one whole line, even one longer than the budget (up to 16 MB).
    const length = Math.min(size - from, Math.max(budget, Math.min(size - from, 16 * 1024 * 1024)))
    const buffer = Buffer.alloc(length)
    const handle = await open(join(out, name), 'r')
    let read: number
    try { ({ bytesRead: read } = await handle.read(buffer, 0, length, from)) } finally { await handle.close() }
    const inBudget = buffer.subarray(0, Math.min(read, budget)).lastIndexOf(0x0a) + 1
    if (inBudget === 0 && result.chunks.length > 0) { result.more = true; break }
    const whole = inBudget > 0 ? inBudget : buffer.subarray(0, read).indexOf(0x0a) + 1
    if (whole === 0) continue
    result.chunks.push({ name, offset: from, data: buffer.subarray(0, whole).toString('base64'), size })
    budget -= whole
    if (budget <= 0 && from + whole < size) result.more = true
  }
  return result
}

/** On the host: which of these folders exist there. */
export async function existingFolders(paths: readonly string[]): Promise<string[]> {
  const found: string[] = []
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith('/')) continue
    try { if ((await stat(path)).isDirectory()) found.push(path) } catch { /* not there */ }
  }
  return found
}

// ---------------------------------------------------------------------------
// Here
// ---------------------------------------------------------------------------

/** Every host folder (`"cwd"`) named in some JSONL text. */
export function cwdsIn(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(/"cwd"\s*:\s*("(?:[^"\\\n]|\\.)*")/g)) {
    try {
      const cwd = JSON.parse(match[1]!) as unknown
      if (typeof cwd === 'string' && cwd.startsWith('/')) found.add(cwd)
    } catch { /* not a whole string */ }
  }
  return [...found]
}

/** Bytes read from the start of a Claude Code chat to find its folder. */
const HEAD_BYTES = 256 * 1024

/**
 * The folder of each of this machine's Claude Code SSH chats
 * (`<projects>/ssh-*\/<id>.jsonl`): the first `cwd` in a bounded head of each.
 */
export async function sshChatFolders(projects: string, cache = new Map<string, { version: string; cwd: string | undefined }>()): Promise<string[]> {
  const found = new Set<string>()
  let dirs: string[]
  try { dirs = (await readdir(projects)).filter((name) => name.startsWith('ssh-')) } catch { return [] }
  for (const dir of dirs) {
    let names: string[]
    try { names = (await readdir(join(projects, dir))).filter((name) => name.endsWith('.jsonl')) } catch { continue }
    for (const name of names) {
      const path = join(projects, dir, name)
      try {
        // Each chat's head is read once while it stays the same (there can be thousands).
        const info = await stat(path)
        const version = `${String(info.size)}:${String(info.mtimeMs)}`
        const known = cache.get(path)
        if (known?.version === version) { if (known.cwd !== undefined) found.add(known.cwd); continue }
        const handle = await open(path, 'r')
        const buffer = Buffer.alloc(HEAD_BYTES)
        let read: number
        try { ({ bytesRead: read } = await handle.read(buffer, 0, HEAD_BYTES, 0)) } finally { await handle.close() }
        const first = cwdsIn(buffer.subarray(0, read).toString('utf8'))[0]
        cache.set(path, { version, cwd: first })
        if (first !== undefined) found.add(first)
      } catch { /* unreadable: skip */ }
    }
  }
  return [...found].sort()
}

/** What this machine needs of the host for the history (the companion's methods). */
export interface HistoryHost {
  readonly state: string
  onState(listener: (state: string) => void): () => void
  request<K extends 'history.control' | 'history.read' | 'folders.existing'>(method: K, params: Methods[K]['params']): Promise<Methods[K]['result']>
}

interface Job { running: boolean; startedAt?: string; stoppedAt?: string; sizes: Record<string, number>; lines: number; bytes: number; pulledAt?: string; hostState?: Record<string, unknown> }

export interface HistoryOptions {
  alias: string
  /** dsh-remote's folder here (`~/.dsh/remote`). */
  root: string
  host: HistoryHost
  /** Start on the first connect when no history run was ever asked for. */
  auto?: boolean
  /** Wait before trying a failed automatic start again (ms, default 60 s). */
  retryMs?: number
  /** This machine's Claude Code projects (for its SSH chats' folders). */
  claudeProjects?: string
  /** How often progress is pulled while the host works; default 2 minutes. */
  pullEveryMs?: number
  log: (message: string) => void
  warn: (message: string) => void
  /** After `history/folders.json` changed. */
  onFolders?: () => void
}

const fmtNumber = (value: unknown): string | undefined => typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value * 10) / 10) : typeof value === 'string' && value !== '' ? value : undefined

/** One line of the host's progress, from whatever its state carries. */
export function describeHostState(state: Record<string, unknown> | undefined): string {
  if (state === undefined) return 'the host has not started yet'
  if (state.done === true) return 'done on the host'
  const progress = (state.progress ?? state) as Record<string, unknown>
  const doneCount = fmtNumber(progress.processed ?? progress.read ?? progress.done)
  const total = fmtNumber(progress.total)
  const parts: string[] = []
  if (doneCount !== undefined) parts.push(total === undefined ? `${doneCount} chats read` : `${doneCount} of ${total} chats read`)
  const rate = fmtNumber(progress.ratePerHour ?? progress.rate)
  if (rate !== undefined) parts.push(`${rate} per hour`)
  if (typeof progress.etaAt === 'string') parts.push(`done by ${progress.etaAt}`)
  else if (typeof progress.etaMinutes === 'number') parts.push(`about ${String(Math.round(progress.etaMinutes))} min left`)
  else if (typeof progress.eta === 'string' || typeof progress.eta === 'number') parts.push(`ETA ${String(progress.eta)}`)
  if (state.paused === true || typeof state.pausedReason === 'string') parts.push(`paused${typeof state.pausedReason === 'string' ? ` (${state.pausedReason})` : ''}`)
  if (typeof state.error === 'string') parts.push(`error: ${state.error}`)
  return parts.length > 0 ? parts.join(', ') : 'running on the host'
}

/** Here: one host's history run, from the command to `history-done.json`. */
export class HostHistory {
  private timer: NodeJS.Timeout | undefined
  private retry: NodeJS.Timeout | undefined
  private pulling: Promise<boolean> | undefined
  private offState: (() => void) | undefined
  private stopped = false
  /** This machine's SSH chats already read: path → its folder. */
  private readonly chatHeads = new Map<string, { version: string; cwd: string | undefined }>()

  constructor(private readonly options: HistoryOptions) {}

  get dir(): string { return join(this.options.root, this.options.alias, 'history') }
  get doneFile(): string { return join(this.options.root, this.options.alias, 'history-done.json') }
  private get jobFile(): string { return join(this.dir, 'job.json') }

  private async job(): Promise<Job | undefined> {
    return await readJson(this.jobFile) as Job | undefined
  }

  private async saveJob(job: Job): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await writeFile(`${this.jobFile}.tmp`, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 })
    await rename(`${this.jobFile}.tmp`, this.jobFile)
  }

  /** Follow the connection: pull while a run goes on (also after an app restart), start one if `auto`. */
  start(): () => void {
    const onConnected = (): void => {
      void (async () => {
        if (existsSync(this.doneFile)) return
        const job = await this.job()
        if (job === undefined && this.options.auto === true) { await this.run(); return }
        if (job?.running === true) this.schedule(Math.min(1_000, this.options.pullEveryMs ?? 1_000))
      })().catch((error: unknown) => {
        this.options.warn(`${this.options.alias}: could not follow its history run: ${error instanceof Error ? error.message : String(error)}`)
        // The host may still be on an older companion that the plugin sync is about to replace: try again.
        if (this.options.auto === true && !this.stopped) {
          if (this.retry !== undefined) clearTimeout(this.retry)
          this.retry = setTimeout(() => { this.retry = undefined; if (this.options.host.state === 'connected') onConnected() }, this.options.retryMs ?? 60_000)
          this.retry.unref?.()
        }
      })
    }
    this.offState = this.options.host.onState((state) => { if (state === 'connected') onConnected() })
    if (this.options.host.state === 'connected') onConnected()
    return () => { this.dispose() }
  }

  dispose(): void {
    this.stopped = true
    if (this.retry !== undefined) clearTimeout(this.retry)
    this.offState?.()
    if (this.timer !== undefined) clearTimeout(this.timer)
  }

  private schedule(delay: number): void {
    if (this.stopped) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.pull().then((again) => { if (again) this.schedule(this.options.pullEveryMs ?? 120_000) })
    }, delay)
    this.timer.unref?.()
  }

  /** `/remote history <alias>`: start (or resume) the run on the host. */
  async run(): Promise<string> {
    if (existsSync(this.doneFile)) return `${this.options.alias}: the history run is done (${this.doneFile}).`
    const job: Job = (await this.job()) ?? { running: false, sizes: {}, lines: 0, bytes: 0 }
    await this.options.host.request('history.control', { action: 'start' })
    job.running = true
    job.startedAt ??= new Date().toISOString()
    delete job.stoppedAt
    await this.saveJob(job)
    this.options.log(`${this.options.alias}: history run started there (all chats, dsh-dreaming on the host)`)
    this.schedule(1_000)
    return `${this.options.alias}: the host's dsh-dreaming is reading all its Claude Code and Codex chats. Progress: /remote history ${this.options.alias} status`
  }

  /** `/remote history <alias> stop`. */
  async stop(): Promise<string> {
    const job = await this.job()
    await this.options.host.request('history.control', { action: 'stop' })
    if (job !== undefined) { job.running = false; job.stoppedAt = new Date().toISOString(); await this.saveJob(job) }
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.options.log(`${this.options.alias}: history run stopped`)
    await this.pull().catch(() => false)
    return `${this.options.alias}: history run stopped; what it found so far is here. /remote history ${this.options.alias} resumes it.`
  }

  /** `/remote history <alias> status`. */
  async status(): Promise<string> {
    if (existsSync(this.doneFile)) {
      const done = await readJson(this.doneFile)
      return `${this.options.alias}: history done ${String(done?.finishedAt ?? '')}: ${String(done?.lines ?? 0)} proposals from ${String(done?.files ?? 0)} file(s), ${String(done?.folders ?? 0)} folder(s).`
    }
    const job = await this.job()
    if (job === undefined) return `${this.options.alias}: no history run yet. Start one: /remote history ${this.options.alias}`
    if (this.options.host.state === 'connected') await this.pull().catch(() => false)
    const now = await this.job() ?? job
    const what = now.running ? describeHostState(now.hostState) : 'stopped'
    return `${this.options.alias}: history ${what}; ${String(now.lines)} proposals here (${(now.bytes / 1024).toFixed(0)} KB)${now.pulledAt === undefined ? '' : `, last pulled ${now.pulledAt}`}.`
  }

  /** Pull what is new; returns whether to keep pulling. */
  pull(): Promise<boolean> {
    if (this.pulling !== undefined) return this.pulling
    const task = this.pullOnce().finally(() => { if (this.pulling === task) this.pulling = undefined })
    this.pulling = task
    return task
  }

  private async pullOnce(): Promise<boolean> {
    const { alias, host } = this.options
    const job = await this.job()
    if (job === undefined || existsSync(this.doneFile)) return false
    if (host.state !== 'connected') return job.running
    const out = join(this.dir, 'out')
    let lines = 0
    let bytes = 0
    try {
      for (let round = 0; round < 1_000; round += 1) {
        const read = await host.request('history.read', { have: job.sizes })
        if (read.state !== undefined) job.hostState = read.state
        for (const chunk of read.chunks) {
          if (!safeName(chunk.name) || chunk.offset !== (job.sizes[chunk.name] ?? 0)) continue
          const data = Buffer.from(chunk.data, 'base64')
          await mkdir(out, { recursive: true, mode: 0o700 })
          if (chunk.offset === 0) await writeFile(join(out, chunk.name), data, { mode: 0o600 })
          else await appendFile(join(out, chunk.name), data)
          job.sizes[chunk.name] = chunk.offset + data.length
          lines += data.toString('utf8').split('\n').length - 1
          bytes += data.length
        }
        if (!read.more || read.chunks.length === 0) break
      }
      job.lines += lines
      job.bytes += bytes
      job.pulledAt = new Date().toISOString()
      if (job.hostState !== undefined) {
        await writeFile(join(this.dir, 'state.json'), `${JSON.stringify(job.hostState, null, 2)}\n`, { mode: 0o600 })
      }
      const foldersChanged = await this.writeFolders()
      await this.saveJob(job)
      const finished = job.hostState?.done === true
      this.options.log(`${alias}: history pulled: ${String(lines)} new proposals (${String(bytes)} bytes), ${String(job.lines)} in all; ${describeHostState(job.hostState)}`)
      if (foldersChanged) this.options.onFolders?.()
      if (finished) {
        job.running = false
        await this.saveJob(job)
        const folders = Object.keys(await readJson(join(this.dir, 'folders.json')) ?? {}).length
        const done = { finishedAt: new Date().toISOString(), startedAt: job.startedAt, files: Object.keys(job.sizes).length, lines: job.lines, bytes: job.bytes, folders, host: job.hostState }
        await writeFile(this.doneFile, `${JSON.stringify(done, null, 2)}\n`, { mode: 0o600 })
        this.options.log(`${alias}: history done: ${String(job.lines)} proposals from ${String(done.files)} file(s), ${String(folders)} folder(s)`)
        return false
      }
      return job.running
    } catch (error) {
      this.options.warn(`${alias}: could not pull its history: ${error instanceof Error ? error.message : String(error)}`)
      return job.running
    }
  }

  /** `history/folders.json`: host folder → placeholder here, for the proposals' folders and this machine's SSH chats there. */
  private async writeFolders(): Promise<boolean> {
    const { alias, root, host } = this.options
    const cwds = new Set<string>()
    const out = join(this.dir, 'out')
    if (existsSync(out)) {
      for (const name of (await readdir(out)).filter(safeName)) for (const cwd of cwdsIn(await readFile(join(out, name), 'utf8'))) cwds.add(cwd)
    }
    const local = await sshChatFolders(this.options.claudeProjects ?? join(homedir(), '.claude', 'projects'), this.chatHeads)
    if (local.length > 0) {
      for (const cwd of (await host.request('folders.existing', { paths: local })).existing) cwds.add(cwd)
    }
    const folders: Record<string, string> = {}
    for (const cwd of [...cwds].sort()) {
      const placeholder = placeholderFor(root, alias, cwd)
      await mkdir(placeholder, { recursive: true, mode: 0o700 })
      folders[cwd] = placeholder
    }
    const file = join(this.dir, 'folders.json')
    const text = `${JSON.stringify(folders, null, 2)}\n`
    let old: string | undefined
    try { old = await readFile(file, 'utf8') } catch { /* none yet */ }
    if (old === text) return false
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await writeFile(`${file}.tmp`, text, { mode: 0o600 })
    await rename(`${file}.tmp`, file)
    return true
  }
}

/** `/remote …`: `status`, `history <alias> [status|stop]`. */
export async function runRemoteCommand(rawInput: string, hosts: ReadonlyMap<string, HostHistory>, connectionState: (alias: string) => string | undefined): Promise<{ kind: 'success' | 'error'; text: string }> {
  const [sub = 'status', alias, action = 'start', ...extra] = rawInput.trim().split(/\s+/).filter((word) => word !== '')
  const usage = 'Usage: /remote status | /remote history <host> [status | stop]'
  try {
    if (sub === 'status') {
      if (hosts.size === 0) return { kind: 'success', text: 'No SSH hosts set up.' }
      const lines: string[] = []
      for (const [name, history] of hosts) lines.push(`${name}: ${connectionState(name) ?? 'unknown'}. ${await history.status()}`)
      return { kind: 'success', text: lines.join('\n') }
    }
    if (sub !== 'history' || alias === undefined || extra.length > 0) return { kind: 'error', text: usage }
    const history = hosts.get(alias)
    if (history === undefined) return { kind: 'error', text: `No SSH host ${alias}. Hosts: ${[...hosts.keys()].join(', ') || 'none'}` }
    if (action === 'start' || action === 'run') return { kind: 'success', text: await history.run() }
    if (action === 'status') return { kind: 'success', text: await history.status() }
    if (action === 'stop') return { kind: 'success', text: await history.stop() }
    return { kind: 'error', text: usage }
  } catch (error) {
    return { kind: 'error', text: `${alias ?? 'remote'}: ${error instanceof Error ? error.message : String(error)}` }
  }
}
