/**
 * Mirrors of a host's conversations in this machine's DSH: each remote
 * session becomes a live local session restored from the host's full log
 * (same id, same sequence numbers), kept in step by the companion's pushes.
 * The sidebar and Conversation UI render it with their own code.
 *
 * - A mirror's log is the host's, seq for seq: DSH marks every restored log
 *   with a local `session/end-seed` resume marker, which would take the seq
 *   of the host's next event, so the mirror declines that one marker
 *   ({@link Mirror.prepareExact}).
 * - A gap (a pushed event ahead of the mirror) or a reconnect re-reads the
 *   host's log and appends only what is missing.
 * - A mirror is never persisted here: no write handle is taken, so the
 *   host's log stays the only copy.
 * - Each remote working directory gets a placeholder folder and a workspace
 *   titled "<host> · <folder>", so sessions group as they do on the host.
 *
 * @module @natgurlain/dsh-remote/mirror
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ConnectionLost, type HostConnection } from './connection.ts'
import { LogCache, readWithCache } from './log-cache.ts'
import type { RemoteSessionSummary, SessionLog } from './protocol.ts'
import { RemoteAgent, type RemoteStatus } from './remote-agent.ts'
import { approvalOutcome, approvalQuestion } from './interactions.ts'
import type { InteractionAnswer, InteractionRequest } from './protocol.ts'

type Answer = { answers: Array<{ id: string; selected: string[]; custom?: string }> }

interface EventLike { type: string; seq: number; data: unknown; surfaceOp?: unknown; sourceEventSeqs?: unknown }
interface LocalSession { id: string; seq: number; append(type: string, data: unknown, opts?: unknown): unknown; eventAt?(seq: number): { type: string; time?: number } | undefined }

interface WorkspaceLike { id?: unknown; readonly title?: string; readonly sessionIds?: readonly string[]; attachSession(sessionId: string): Promise<void>; setTitle?(title: string): Promise<void> }

/** What a mirror is built from: the host's log under this machine's header. */
export interface MirrorLog { id: string; header: Record<string, unknown>; events: readonly unknown[]; inheritedEventCount: number }

export interface MirrorHost {
  sessions: {
    get(id: string): unknown
    /** Build a live, not yet entered session over `data` (DSH's SessionData). */
    prepare(data: unknown, options: { mode: 'restore' }): LocalSession
    enter(session: LocalSession): () => void
    announce(session: LocalSession): void
  }
  /** In-memory session data holding a host's log: nothing is stored on this machine. */
  sessionData(log: MirrorLog): unknown
  workspaceRegistry?: {
    create(path: string, title?: string): Promise<WorkspaceLike>
    /** Teach the registry a session's working directory (DSH does this for stored and live sessions at startup). */
    indexHeaders?(headers: readonly unknown[]): Promise<void>
  } | undefined
  /** The app's agent registry: stand-in Agents are entered (not announced). */
  agents?: { enter(agent: never): () => void } | undefined
  /** Emit an app event (`agent/status`, `agent/assistant-stream`). */
  emit?: (name: string, payload: unknown) => void
  /** The app's `userQuestions.ask`: shows DSH's question or approval card and resolves with the user's answer. */
  ask?: ((request: { agent: unknown; questions: unknown[]; signal: AbortSignal }) => Promise<Answer>) | undefined
  /** The plugin's context, exposed as the stand-in Agent's `ctx`. */
  ctx?: unknown
  /** Each event a mirror shows, history included (the router prefetches what the app reads synchronously). */
  onEvent?: (sessionId: string, event: { type: string; seq: number; data: unknown }) => void
  log: (message: string) => void
}

/** Placeholder folder for one remote working directory. */
export function placeholderFor(root: string, alias: string, remoteCwd: string): string {
  const slug = remoteCwd.replace(/^\/+/, '').replace(/[^A-Za-z0-9._-]+/g, '_') || 'root'
  return join(root, alias, 'workspaces', slug)
}

/** Session format version of DSH 0.2.x logs (the restore checks it; the host's logical header leaves it out). */
export const SESSION_FORMAT_VERSION = 4

/** The local header of a mirror: the host's header with the placeholder as working directory. */
export function mirrorHeader(header: Record<string, unknown>, placeholder: string): Record<string, unknown> {
  return { version: SESSION_FORMAT_VERSION, ...header, cwd: placeholder }
}

function surfaceOpts(event: EventLike): Record<string, unknown> | undefined {
  if (event.surfaceOp === undefined) return undefined
  return { surfaceOp: event.surfaceOp, ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }) }
}

/** How long after a new event a conversation's copy here is brought up to date: soon once a turn ended, else at most this often. */
const COPY_AFTER_TURN_MS = 5_000
const COPY_EVERY_MS = 120_000

export class Mirror {
  /** Conversations with events their copy here lacks, and when each is brought up to date. */
  private readonly stale = new Map<string, { timer: ReturnType<typeof setTimeout>; due: number }>()
  private readonly mirrors = new Map<string, { session: LocalSession; header: Record<string, unknown>; detach: () => void; remoteCwd: string; agent?: RemoteAgent; started: boolean }>()
  /** Placeholder folder → host folder, kept on disk so new sessions in a placeholder workspace find their host folder. */
  private readonly folders = new Map<string, string>()
  /** This machine's copy of each host log, so a restart reads only what is new. */
  private readonly cache: LogCache
  private readonly loading = new Map<string, Promise<void>>()
  /** Conversations that got a push while their mirror was loading (caught up once loaded). */
  private readonly missed = new Set<string>()
  /** DSH's Session prototype, learned from the first prepared mirror. */
  private sessionProto: { append: (...args: unknown[]) => unknown } | undefined
  private readonly workspaces = new Map<string, WorkspaceLike | undefined>()
  private readonly offs: Array<() => void> = []
  private readonly agentDetaches = new WeakMap<RemoteAgent, () => void>()
  /** Requests from the host on screen now, by id. */
  private readonly asking = new Map<string, AbortController>()
  /** Set while the mirror itself appends a host event. */
  private copying = false

  constructor(
    private readonly alias: string,
    private readonly root: string,
    private readonly connection: HostConnection,
    private readonly host: MirrorHost,
  ) {
    this.cache = new LogCache(join(root, alias, 'logs'))
    this.loadFolders()
    this.connection.onConnected = () => this.sync()
    this.offs.push(
      connection.on('session.changed', (data) => {
        if (!('session' in data)) return
        const mirror = this.mirrors.get(data.session.id)
        if (mirror === undefined) void this.ensure(data.session)
        else mirror.agent?.setStatus(data.session.running ? 'running' : 'idle')
      }),
      connection.on('session.event', (data) => { this.apply(data.sessionId, data.event as unknown as EventLike) }),
      connection.on('agent.status', (data) => { this.mirrors.get(data.sessionId)?.agent?.setStatus(data.status) }),
      connection.on('interaction.request', (data) => { void this.show(data) }),
      connection.on('interaction.cancel', (data) => { this.withdraw(data.id) }),
      connection.onState((state) => {
        // The host replays what still waits when the app subscribes again.
        if (state !== 'connected') for (const id of [...this.asking.keys()]) this.withdraw(id)
      }),
      connection.on('agent.stream', (data) => {
        const agent = this.mirrors.get(data.sessionId)?.agent
        if (agent !== undefined) this.emit('agent/assistant-stream', { agent, frame: data.frame })
      }),
    )
  }

  private get foldersFile(): string {
    return join(this.root, this.alias, 'folders.json')
  }

  private loadFolders(): void {
    try {
      const saved = JSON.parse(readFileSync(this.foldersFile, 'utf8')) as Record<string, string>
      for (const [placeholder, remoteCwd] of Object.entries(saved)) this.folders.set(placeholder, remoteCwd)
    } catch { /* none yet */ }
  }

  private saveFolders(): void {
    try {
      mkdirSync(join(this.root, this.alias), { recursive: true, mode: 0o700 })
      writeFileSync(this.foldersFile, `${JSON.stringify(Object.fromEntries(this.folders), null, 2)}\n`, { mode: 0o600 })
    } catch (error) {
      this.host.log(`${this.alias}: saving folders: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private emit(name: string, payload: unknown): void {
    try { this.host.emit?.(name, payload) } catch (error) {
      this.host.log(`${this.alias}: ${name} listener: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private withdraw(id: string): void {
    const controller = this.asking.get(id)
    if (controller === undefined) return
    this.asking.delete(id)
    controller.abort(new Error('withdrawn by the host'))
  }

  /** Show one host request on its conversation and send the user's answer back. */
  async show(request: InteractionRequest): Promise<void> {
    if (this.asking.has(request.id)) return
    const agent = this.mirrors.get(request.sessionId)?.agent
    const reply = (answer: InteractionAnswer): Promise<unknown> => this.connection.request('interaction.answer', answer).catch(() => undefined)
    if (agent === undefined || this.host.ask === undefined) {
      await reply({ id: request.id, error: `conversation ${request.sessionId} is not shown in the app` })
      return
    }
    const controller = new AbortController()
    this.asking.set(request.id, controller)
    const questions = request.kind === 'approval' ? [approvalQuestion(this.alias, request)] : request.questions
    try {
      const answer = await this.host.ask({ agent, questions, signal: controller.signal })
      if (controller.signal.aborted) return
      await reply(request.kind === 'approval' ? { id: request.id, outcome: approvalOutcome(answer) } : { id: request.id, answer })
    } catch (error) {
      if (controller.signal.aborted) return
      await reply({ id: request.id, error: error instanceof Error ? error.message : String(error) })
    } finally {
      if (this.asking.get(request.id) === controller) this.asking.delete(request.id)
    }
  }

  /** Whether this host owns a session mirrored here. */
  owns(sessionId: string): boolean {
    return this.mirrors.has(sessionId)
  }

  /** The host folder a mirrored conversation works in. */
  remoteCwdOf(sessionId: string): string | undefined {
    return this.mirrors.get(sessionId)?.remoteCwd
  }

  /** Whether a mirrored conversation has not started a turn yet (the composer may reuse it). */
  isBlank(sessionId: string): boolean {
    const mirror = this.mirrors.get(sessionId)
    return mirror !== undefined && !mirror.started
  }

  /** The placeholder folder of a host folder. */
  placeholder(remoteCwd: string): string {
    return placeholderFor(this.root, this.alias, remoteCwd)
  }

  /** The host folder behind a placeholder folder, when it is one of this host's. */
  folderOf(placeholder: string): string | undefined {
    return this.folders.get(placeholder)
  }

  /** Make (once) the placeholder and workspace for a host folder; returns the workspace. */
  async open(remoteCwd: string): Promise<{ placeholder: string; workspace: WorkspaceLike | undefined }> {
    return this.workspaceFor(remoteCwd)
  }

  /** Start a conversation in a host folder and mirror it before returning. */
  async createSession(remoteCwd: string, agentPreset?: string): Promise<{ sessionId: string; agentPreset?: string }> {
    const created = await this.connection.request('session.create', { cwd: remoteCwd, ...(agentPreset === undefined ? {} : { agentPreset }) })
    await this.adopt(created.sessionId)
    return created
  }

  /** Mirror a session the host just made (a new or forked conversation) before the app opens it. */
  async adopt(sessionId: string): Promise<void> {
    const list = await this.connection.request('sessions.list', {})
    const summary = list.find((item) => item.id === sessionId)
    if (summary === undefined) throw new Error(`${this.alias} created ${sessionId} but does not list it`)
    await this.ensure(summary)
    if (!this.mirrors.has(sessionId)) throw new Error(`${sessionId} was created on ${this.alias} but could not be shown here`)
  }

  get size(): number {
    return this.mirrors.size
  }

  dispose(): void {
    for (const off of this.offs) off()
    for (const { timer } of this.stale.values()) clearTimeout(timer)
    this.stale.clear()
    for (const id of [...this.asking.keys()]) this.withdraw(id)
    for (const { detach, agent } of this.mirrors.values()) {
      detach()
      if (agent !== undefined) this.agentDetaches.get(agent)?.()
    }
    this.mirrors.clear()
  }

  /** After each (re)connect: mirror every conversation and catch up on what was missed. */
  async sync(): Promise<void> {
    const list = await this.connection.request('sessions.list', {})
    await this.indexMembers(list)
    void this.cache.prune(new Set(list.map((summary) => summary.id))).catch(() => undefined)
    // Oldest first: each grouped conversation goes on top of its workspace, as a new one does.
    const created = (summary: RemoteSessionSummary): number => typeof summary.header.createdAt === 'number' ? summary.header.createdAt : 0
    for (const summary of [...list].sort((a, b) => created(a) - created(b))) {
      const existing = this.mirrors.get(summary.id)
      if (existing === undefined) await this.ensure(summary)
      else {
        // One chat the host cannot read must not fail the whole connection:
        // this runs during the handshake, so a throw here reconnected in a loop
        // and nothing after it (plugin sync included) ever ran.
        try {
          await this.catchUp(summary.id)
        } catch (error) {
          if (error instanceof ConnectionLost) throw error
          this.host.log(`${this.alias}: reading ${summary.id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    await this.announceWorkspaces()
    this.host.log(`${this.alias}: mirroring ${String(this.mirrors.size)} conversations`)
  }

  /**
   * Have the app show each host workspace's conversations again.
   *
   * The app loads a workspace's members once, counting only the sessions it
   * knows then; host conversations go live seconds later. Grouping them
   * changes nothing the registry stores when they were already members (the
   * usual case after a restart), so it sends no change and the sidebar kept
   * them under "Ungrouped" until the window was reloaded. Writing a
   * workspace's title unchanged is a stored change: the registry announces the
   * workspace and the app reads its members anew, now including them.
   */
  private async announceWorkspaces(): Promise<void> {
    for (const workspace of new Set(this.workspaces.values())) {
      if (workspace?.setTitle === undefined || typeof workspace.title !== 'string') continue
      try {
        await workspace.setTitle(workspace.title)
      } catch (error) {
        this.host.log(`${this.alias}: showing workspace ${workspace.title}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Keep the sidebar's order of host conversations across restarts.
   *
   * The workspace registry keeps each workspace's ordered members, but on
   * every change it drops the members whose working directory it does not
   * know; it learns them from the sessions stored here and the ones live
   * when it starts. Mirrors are neither, so the first change after a restart
   * dropped them all, and each came back on top as it was mirrored: newest
   * first, whatever order the user had dragged them into. Telling the
   * registry every host conversation's directory before any workspace
   * changes keeps them members, in their stored order.
   */
  private async indexMembers(list: readonly RemoteSessionSummary[]): Promise<void> {
    const registry = this.host.workspaceRegistry
    if (registry?.indexHeaders === undefined) return
    for (const summary of list) {
      if (summary.header.origin === 'subagent' || typeof summary.header.cwd !== 'string') continue
      try {
        const { placeholder } = await this.workspaceFor(summary.header.cwd)
        await registry.indexHeaders([mirrorHeader(summary.header, placeholder)])
      } catch (error) {
        this.host.log(`${this.alias}: indexing ${summary.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** The placeholder folder for a remote directory, and its workspace (created once; the registry returns an existing one). */
  private async workspaceFor(remoteCwd: string): Promise<{ placeholder: string; workspace: WorkspaceLike | undefined }> {
    const placeholder = placeholderFor(this.root, this.alias, remoteCwd)
    if (!this.workspaces.has(placeholder)) {
      mkdirSync(placeholder, { recursive: true, mode: 0o700 })
      if (this.folders.get(placeholder) !== remoteCwd) {
        this.folders.set(placeholder, remoteCwd)
        this.saveFolders()
      }
      let workspace: WorkspaceLike | undefined
      try {
        workspace = await this.host.workspaceRegistry?.create(placeholder, `${this.alias} · ${basename(remoteCwd) || remoteCwd}`)
      } catch (error) {
        this.host.log(`${this.alias}: workspace for ${remoteCwd}: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.workspaces.set(placeholder, workspace)
    }
    return { placeholder, workspace: this.workspaces.get(placeholder) }
  }

  /** Create the mirror of one remote conversation (once). */
  ensure(summary: RemoteSessionSummary): Promise<void> {
    if (this.mirrors.has(summary.id)) return Promise.resolve()
    const running = this.loading.get(summary.id)
    if (running !== undefined) return running
    const load = this.create(summary).finally(() => {
      this.loading.delete(summary.id)
      // The log read may predate a push that arrived while loading.
      if (this.missed.delete(summary.id)) void this.catchUp(summary.id).catch(() => undefined)
    })
    this.loading.set(summary.id, load)
    return load
  }

  private async create(summary: RemoteSessionSummary): Promise<void> {
    if (this.host.sessions.get(summary.id) !== undefined) {
      this.host.log(`${this.alias}: ${summary.id} already exists here; not mirrored`)
      return
    }
    const remoteCwd = typeof summary.header.cwd === 'string' ? summary.header.cwd : '/'
    const { placeholder, workspace } = await this.workspaceFor(remoteCwd)
    let log: SessionLog
    let copied = false
    try {
      // Only what is new since this machine's copy; a restart no longer reads every log in full.
      const read = await readWithCache((params) => this.connection.request('session.read', params), this.cache, summary.id)
      log = read.log
      copied = read.isCurrent(summary.header)
    } catch (error) {
      this.host.log(`${this.alias}: reading ${summary.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    try {
      const session = this.prepareExact({
        id: summary.id,
        header: mirrorHeader(summary.header, placeholder),
        events: log.events,
        inheritedEventCount: log.inheritedEventCount,
      })
      this.guard(session)
      const detach = this.host.sessions.enter(session)
      this.host.sessions.announce(session)
      const agent = this.standIn(session, summary.running)
      const started = log.events.some((e) => e.type === 'turn/start')
      this.mirrors.set(summary.id, { session, header: summary.header, detach, remoteCwd, started, ...(agent === undefined ? {} : { agent }) })
      for (const event of log.events) this.host.onEvent?.(summary.id, event as unknown as EventLike)
      if (!copied) void this.cache.write(summary.id, { ...log, header: summary.header })
    } catch (error) {
      this.host.log(`${this.alias}: cannot mirror ${summary.id}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    // A subagent shows inside its parent's conversation, not on its own in the sidebar (a fork does).
    if (summary.header.origin === 'subagent') return
    // Group it under its workspace in the sidebar (its header's cwd is the placeholder, which the registry checks).
    try {
      if (workspace !== undefined) await this.group(workspace, summary.id)
    } catch (error) {
      this.host.log(`${this.alias}: grouping ${summary.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Put a mirror in its workspace's sidebar group.
   *
   * The workspace registry keeps each workspace's members across restarts but
   * checks them against the session headers it indexed when it started: the
   * ones stored here and the ones live then. A mirror is neither (it is never
   * stored here and goes live later), so after a restart the first change to
   * that workspace drops it from the members, and `attachSession` on a listed
   * member does not index it. Attaching it again, once it is no longer
   * listed, indexes it and adds it back.
   */
  private async group(workspace: WorkspaceLike, sessionId: string): Promise<void> {
    await workspace.attachSession(sessionId)
    if (workspace.sessionIds !== undefined && !workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
  }

  /**
   * Prepare a mirror whose log is the host's, seq for seq.
   *
   * DSH's Session constructor appends a `session/end-seed` resume marker to
   * every restored log that does not already end with one: a local event at
   * the seq the host's next event will take. The mirror would then skip that
   * host event as already seen (often an inbox insert, so the next inbox
   * remove fails to fold: "invalid persisted inbox splice"), and every seq
   * the host's events carry (`sourceEventSeqs`, surface ranges, titles) would
   * point one event off. A mirror is not a resume: the host's log goes on.
   * So, for the duration of this one synchronous constructor call, the
   * mirror declines exactly that marker on exactly this session.
   *
   * @throws when the prepared log does not end where the host's does.
   */
  private prepareExact(log: MirrorLog): LocalSession {
    const { id, events: { length } } = log
    // One Session per data object, so each call makes its own.
    const prepare = (): LocalSession => this.host.sessions.prepare(this.host.sessionData(log), { mode: 'restore' })
    // A prepared Session that is never entered leaves no trace in the store.
    this.sessionProto ??= Object.getPrototypeOf(prepare()) as { append: (...args: unknown[]) => unknown }
    const proto = this.sessionProto
    const append = proto.append
    proto.append = function (this: LocalSession, ...args: unknown[]): unknown {
      const [type, data] = args
      const inherited = (data as { inherited?: unknown } | undefined)?.inherited === true
      if (this.id === id && type === 'session/end-seed' && !inherited && this.seq === length) return undefined
      return Reflect.apply(append, this, args)
    }
    let session: LocalSession
    try {
      session = prepare()
    } finally {
      proto.append = append
    }
    if (session.seq !== length) {
      throw new Error(`its log here ends at seq ${String(session.seq)}, the host's at ${String(length)} (this DSH version restores sessions differently)`)
    }
    return session
  }

  /** Enter the stand-in Agent so the app shows status, streaming and the stop button, and routes actions to the host. */
  private standIn(session: LocalSession, running: boolean): RemoteAgent | undefined {
    if (this.host.agents === undefined) return undefined
    const agent = new RemoteAgent(session as never, this.connection, running, (a, status: RemoteStatus) => { this.emit('agent/status', { agent: a, status }) }, this.host.ctx)
    try {
      this.agentDetaches.set(agent, this.host.agents.enter(agent as never))
      this.emit('agent/status', { agent, status: agent.status })
      return agent
    } catch (error) {
      this.host.log(`${this.alias}: agent for ${session.id}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** Append one pushed event, or catch up when the push skipped ahead. */
  private apply(sessionId: string, event: EventLike): void {
    const mirror = this.mirrors.get(sessionId)
    if (mirror === undefined) {
      if (this.loading.has(sessionId)) { this.missed.add(sessionId); return }
      // A conversation this mirror has not loaded yet: load it whole (it includes this event).
      void this.connection.request('sessions.list', {}).then((list) => {
        const summary = list.find((item) => item.id === sessionId)
        if (summary !== undefined) return this.ensure(summary)
      }).catch(() => undefined)
      return
    }
    if (event.seq < mirror.session.seq) {
      // Already here (a catch-up got it first). A different event at that seq means the logs diverged.
      const local = mirror.session.eventAt?.(event.seq)
      if (local !== undefined && local.type !== event.type) {
        this.host.log(`${this.alias}: ${sessionId} differs from the host at seq ${String(event.seq)} (here ${local.type}, host ${event.type})`)
      }
      return
    }
    if (event.seq > mirror.session.seq) { void this.catchUp(sessionId).catch(() => undefined); return }
    this.appendOne(sessionId, mirror.session, event)
  }

  private appendOne(sessionId: string, session: LocalSession, event: EventLike): void {
    if (event.type === 'turn/start') { const m = this.mirrors.get(sessionId); if (m !== undefined) m.started = true }
    this.host.onEvent?.(sessionId, event)
    this.copyLater(sessionId, event.type === 'turn/end' ? COPY_AFTER_TURN_MS : COPY_EVERY_MS)
    try {
      const opts = surfaceOpts(event)
      this.copying = true
      if (opts === undefined) session.append(event.type, event.data)
      else session.append(event.type, event.data, opts)
    } catch (error) {
      this.host.log(`${this.alias}: ${sessionId} event ${String(event.seq)} (${event.type}): ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      this.copying = false
    }
  }

  /** Bring a conversation's copy here up to date within `delay` (an earlier plan stands). */
  private copyLater(sessionId: string, delay: number): void {
    const due = Date.now() + delay
    const planned = this.stale.get(sessionId)
    if (planned !== undefined && planned.due <= due) return
    if (planned !== undefined) clearTimeout(planned.timer)
    const timer = setTimeout(() => { void this.copy(sessionId) }, delay)
    timer.unref?.()
    this.stale.set(sessionId, { timer, due })
  }

  /**
   * Add what is new on the host to the copy here. Read from the host, not
   * from the mirror: appending there gives an event this machine's time.
   */
  private async copy(sessionId: string): Promise<void> {
    this.stale.delete(sessionId)
    const mirror = this.mirrors.get(sessionId)
    if (mirror === undefined) return
    try {
      const { log, fromCache } = await readWithCache((params) => this.connection.request('session.read', params), this.cache, sessionId)
      if (log.events.length > fromCache) await this.cache.write(sessionId, { ...log, header: mirror.header })
    } catch {
      // Not connected, or the host cannot read it now: try again later.
      if (this.mirrors.has(sessionId)) this.copyLater(sessionId, COPY_EVERY_MS)
    }
  }

  /**
   * A mirror's log is the host's, seq for seq, so only the mirror appends to
   * it. Anything else here that writes into a host conversation (a plugin
   * reacting to its events: titles, goals, reminders) would take the seq the
   * host's next event needs, and the mirror would show a different
   * conversation from then on. Such a write is declined (logged once per
   * event type); the host's own plugins write their version into the host's
   * log, and it arrives here from there.
   */
  private guard(session: LocalSession): void {
    const append = session.append
    const declined = new Set<string>()
    const mirror = this
    Object.defineProperty(session, 'append', {
      configurable: true,
      writable: true,
      value: function (this: LocalSession, ...args: unknown[]): unknown {
        if (mirror.copying) return Reflect.apply(append, this, args)
        const type = String(args[0])
        if (!declined.has(type)) {
          declined.add(type)
          mirror.host.log(`${mirror.alias}: ${session.id}: not writing ${type} here; the host's log is the record`)
        }
        return undefined
      },
    })
  }

  /** Re-read the host's log and append what the mirror is missing. */
  private async catchUp(sessionId: string): Promise<void> {
    const mirror = this.mirrors.get(sessionId)
    if (mirror === undefined) return
    const have = mirror.session.seq
    const last = have > 0 ? mirror.session.eventAt?.(have - 1) : undefined
    const log = await this.connection.request('session.read', have > 0
      ? { sessionId, afterSeq: have - 1, ...(typeof last?.time === 'number' ? { knownTime: last.time } : {}) }
      : { sessionId })
    // A delta starts right after what the mirror has; a full log is sliced as before.
    for (const raw of log.from === have - 1 ? log.events : log.events.slice(have)) {
      const event = raw as unknown as EventLike
      if (event.seq !== mirror.session.seq) break
      this.appendOne(sessionId, mirror.session, event)
    }
  }
}
