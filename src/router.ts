/**
 * Routes the app's own commands to a host when they are about a host's
 * conversation or folder, so the stock UI works on SSH hosts unchanged:
 *
 * - **Folder browser.** The in-app folder browser lists one more place at
 *   the top of the home folder, "SSH: <host>". Below it, every path is a
 *   host path under a virtual prefix, `<root>/<alias>/host/<host path>`,
 *   listed and created on the host.
 * - **Workspaces.** Choosing a host folder makes its placeholder workspace
 *   ("<host> · <folder>").
 * - **Sessions.** A new session in a host workspace is created on the host
 *   (and mirrored here); prompt, stop, model choice, queue edits and rename
 *   of a host conversation go to the host's session controller.
 *
 * The app's services are patched on their prototypes (one instance each),
 * and every patch is undone when the plugin unloads.
 *
 * @module @natgurlain/dsh-remote/router
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { Mirror } from './mirror.ts'
import type { HostConnection } from './connection.ts'
import { FILES_METHODS, FORWARDED, fromWire, SERVICE_CALLS, SERVICE_STREAMS, toWire, type ServiceCall, type FilesMethod, type RemoteListing } from './protocol.ts'
import { PathMap, RemoteSubprocess, type TerminalHub } from './panels.ts'

export interface RoutedHost {
  alias: string
  mirror: Mirror
  connection: HostConnection
  terminals?: TerminalHub
}

type RemoteErrorClass = new (code: string, message: string, details: Record<string, unknown>) => Error

interface Entry { name: string; path: string; hidden: boolean }
interface Listing { path: string; home: string; crumbs: Entry[]; entries: Entry[]; truncated: boolean }

type Method = (this: unknown, ...args: never[]) => unknown

/** The virtual folder that stands for a host's `/`. */
export function virtualRoot(root: string, alias: string): string {
  return join(root, alias, 'host')
}

/** Host path → virtual path. */
export function toVirtual(root: string, alias: string, hostPath: string): string {
  return hostPath === '/' ? virtualRoot(root, alias) : join(virtualRoot(root, alias), hostPath)
}

/** Virtual path → host and host path, when it is one. */
export function fromVirtual(root: string, aliases: readonly string[], path: string): { alias: string; hostPath: string } | undefined {
  for (const alias of aliases) {
    const base = virtualRoot(root, alias)
    if (path === base) return { alias, hostPath: '/' }
    if (path.startsWith(base + sep)) return { alias, hostPath: path.slice(base.length) }
  }
  return undefined
}

/** A host listing as the folder browser expects it, in virtual paths, with crumbs back to this machine. */
export function virtualListing(root: string, alias: string, listing: RemoteListing, localHome: string): Listing {
  const v = (p: string): string => toVirtual(root, alias, p)
  const crumbs: Entry[] = [
    { name: 'This Mac', path: localHome, hidden: false },
    { name: `SSH: ${alias}`, path: v('/'), hidden: false },
  ]
  if (listing.path !== '/') {
    let acc = ''
    for (const part of listing.path.split('/').filter((s) => s !== '')) {
      acc += `/${part}`
      crumbs.push({ name: part, path: v(acc), hidden: false })
    }
  }
  return {
    path: v(listing.path),
    home: v(listing.home),
    crumbs,
    entries: listing.entries.map((e) => ({ name: e.name, path: v(e.path), hidden: e.name.startsWith('.') })),
    truncated: listing.truncated === true,
  }
}

export class Router {
  private readonly undo: Array<() => void> = []
  private readonly homes = new Map<string, string>()

  constructor(
    private readonly root: string,
    private readonly hosts: RoutedHost[],
    private readonly log: (message: string) => void,
    private readonly readReceipt: ReceiptReader = async () => undefined,
  ) {}

  /**
   * Prompt content as the host can admit it: text and inline images pass;
   * uploads staged here become inline images, or files re-staged on the host.
   */
  async portable(host: RoutedHost, sessionId: string, content: unknown): Promise<unknown[]> {
    const parts = Array.isArray(content) ? content as Array<{ type?: unknown; receiptId?: unknown }> : []
    const out: unknown[] = []
    for (const part of parts) {
      if (part.type !== 'file' || typeof part.receiptId !== 'string') { out.push(part); continue }
      const staged = await this.readReceipt(sessionId, part.receiptId)
      if (staged === undefined) throw new Error('the attached file is no longer staged; attach it again')
      if (staged.kind === 'image') {
        out.push({ type: 'image', mediaType: staged.mediaType, data: staged.data, ...(staged.name === undefined ? {} : { name: staged.name }) })
      } else {
        const { receiptId } = await host.connection.request('session.upload', { sessionId, name: staged.name, data: staged.data })
        out.push({ type: 'file', receiptId })
      }
    }
    return out
  }

  private host(alias: string): RoutedHost {
    const found = this.hosts.find((h) => h.alias === alias)
    if (found === undefined) throw new Error(`no SSH host ${alias}`)
    return found
  }

  private ownerOf(sessionId: unknown): RoutedHost | undefined {
    return typeof sessionId === 'string' ? this.hosts.find((h) => h.mirror.owns(sessionId)) : undefined
  }

  private folderOf(placeholder: string): { host: RoutedHost; hostPath: string } | undefined {
    for (const host of this.hosts) {
      const hostPath = host.mirror.folderOf(placeholder)
      if (hostPath !== undefined) return { host, hostPath }
    }
    return undefined
  }

  private virtual(path: unknown): { host: RoutedHost; hostPath: string } | undefined {
    if (typeof path !== 'string') return undefined
    const found = fromVirtual(this.root, this.hosts.map((h) => h.alias), path)
    return found === undefined ? undefined : { host: this.host(found.alias), hostPath: found.hostPath }
  }

  /** Replace one method on an object (a prototype or a capability), undone on dispose. */
  private patch(target: object, name: string, wrap: (original: Method) => Method): void {
    const original = Reflect.get(target, name) as Method | undefined
    if (typeof original !== 'function') {
      this.log(`cannot route ${name}: not found`)
      return
    }
    const had = Object.hasOwn(target, name)
    Reflect.set(target, name, wrap(original))
    this.undo.push(() => {
      if (had) Reflect.set(target, name, original)
      else Reflect.deleteProperty(target, name)
    })
  }

  dispose(): void {
    for (const undo of this.undo.splice(0).reverse()) undo()
  }

  /** The app's session commands. */
  routeSessions(controller: object): void {
    const proto = Object.getPrototypeOf(controller) as object
    const self = this
    this.patch(proto, 'create', (original) => async function (this: unknown, request: { workspaceId?: string; cwd?: string; sessionId?: string; agentPreset?: string }) {
      const placeholder = request.cwd ?? self.workspacePath(request.workspaceId)
      const folder = placeholder === undefined ? undefined : self.folderOf(placeholder)
      if (folder === undefined) return Reflect.apply(original, this, [request] as never)
      // A blank host session the composer already holds is reused, as it is for local ones.
      if (request.sessionId !== undefined && folder.host.mirror.isBlank(request.sessionId)) return { sessionId: request.sessionId }
      return folder.host.mirror.createSession(folder.hostPath, request.agentPreset)
    })
    for (const command of FORWARDED) {
      this.patch(proto, command, (original) => async function (this: unknown, ...args: never[]) {
        const request = args[0] as { sessionId?: unknown } | undefined
        const host = self.ownerOf(request?.sessionId)
        if (host === undefined) return Reflect.apply(original, this, args)
        const params = JSON.parse(JSON.stringify(request)) as { sessionId: string; content?: unknown }
        if (command === 'prompt') params.content = await self.portable(host, params.sessionId, params.content)
        let result: unknown
        try {
          result = await host.connection.request(`session.${command}`, params as never)
        } catch (error) {
          throw command === 'selectModel' ? modelError(host.alias, params, error) : error
        }
        // A fork is a new conversation on the host: mirror it before the app opens it.
        const forked = (result as { sessionId?: unknown } | null)?.sessionId
        if (command === 'fork' && typeof forked === 'string') await host.mirror.adopt(forked)
        return result
      })
    }
  }

  private registry: { get(id: string): { path: string } | undefined } | undefined

  private workspacePath(workspaceId: string | undefined): string | undefined {
    return workspaceId === undefined ? undefined : this.registry?.get(workspaceId)?.path
  }

  /** Workspaces: a host folder chosen in the browser becomes its placeholder workspace. */
  routeWorkspaces(registry: object): void {
    this.registry = registry as typeof this.registry
    const proto = Object.getPrototypeOf(registry) as object
    const self = this
    this.patch(proto, 'create', (original) => async function (this: unknown, path: string, title?: string) {
      const target = self.virtual(path)
      if (target === undefined) return Reflect.apply(original, this, [path, title] as never)
      const { workspace } = await target.host.mirror.open(target.hostPath)
      if (workspace === undefined) throw new Error(`could not open ${target.hostPath} on ${target.host.alias}`)
      return workspace
    })
    this.patch(proto, 'resolveByPath', (original) => async function (this: unknown, path: string) {
      const target = self.virtual(path)
      if (target === undefined) return Reflect.apply(original, this, [path] as never)
      const placeholder = target.host.mirror.placeholder(target.hostPath)
      // Not opened before: no workspace yet (create makes it).
      if (!existsSync(placeholder)) return undefined
      return Reflect.apply(original, this, [placeholder] as never)
    })
  }

  /** The in-app folder browser (browse backend only; the native dialog cannot show host folders). */
  routeFolderBrowser(picker: { capability(): { kind: string } }, localHome: string): boolean {
    const capability = picker.capability() as { kind: string; list?: Method; createDirectory?: Method }
    if (capability.kind !== 'browse') return false
    const self = this
    this.patch(capability, 'list', (original) => async function (this: unknown, path?: string, signal?: AbortSignal) {
      const target = self.virtual(path)
      if (target === undefined) {
        const listing = await Reflect.apply(original, this, [path, signal] as never) as Listing
        if (listing.path !== listing.home) return listing
        const extra = self.hosts.map((h): Entry => ({ name: `SSH: ${h.alias}`, path: toVirtual(self.root, h.alias, self.homes.get(h.alias) ?? '/'), hidden: false }))
        return { ...listing, entries: [...extra, ...listing.entries] }
      }
      const listing = await target.host.connection.request('fs.list', { path: target.hostPath, hidden: true })
      self.homes.set(target.host.alias, listing.home)
      return virtualListing(self.root, target.host.alias, listing, localHome)
    })
    this.patch(capability, 'createDirectory', (original) => async function (this: unknown, path: string, name: string) {
      const target = self.virtual(path)
      if (target === undefined) return Reflect.apply(original, this, [path, name] as never)
      const created = await target.host.connection.request('fs.mkdir', { path: target.hostPath, name })
      return toVirtual(self.root, target.host.alias, created.path)
    })
    return true
  }

  /** Placeholder ↔ host folder of a host conversation. */
  private paths(host: RoutedHost, sessionId: string): PathMap {
    const remote = host.mirror.remoteCwdOf(sessionId)
    if (remote === undefined) throw new Error(`${sessionId} is not a conversation of ${host.alias}`)
    return new PathMap(host.mirror.placeholder(remote), remote)
  }

  /** DSH's own remote error class, learned from a harmless call (it is bundled in the app, not importable). */
  private remoteError: RemoteErrorClass | undefined
  private learnRemoteError: (() => Promise<void>) | undefined

  /** An error from the host as the app's UI expects it (a DSH remote error with its code). */
  private async asAppError(error: unknown): Promise<unknown> {
    const code = (error as { code?: unknown } | undefined)?.code
    if (typeof code !== 'string' || !code.includes('/')) return error
    if (this.remoteError === undefined) await this.learnRemoteError?.().catch(() => undefined)
    if (this.remoteError === undefined) return error
    return new this.remoteError(code, error instanceof Error ? error.message : String(error), {})
  }

  /** File tree, preview and file resources (`workspaceFiles`) of host conversations. */
  routeFiles(service: object): void {
    const proto = Object.getPrototypeOf(service) as object
    const self = this
    const list = Reflect.get(proto, 'list') as Method
    this.learnRemoteError = async () => {
      try {
        await Reflect.apply(list, service, [{ sessionId: 'dsh-remote-probe', workspaceRoot: this.root }, '/', AbortSignal.timeout(5_000)] as never)
      } catch (error) {
        if (error instanceof Error && typeof (error as { code?: unknown }).code === 'string') this.remoteError = error.constructor as RemoteErrorClass
      }
    }
    const unary = (method: FilesMethod): void => {
      this.patch(proto, method, (original) => async function (this: unknown, ...args: never[]) {
        const scope = args[0] as { sessionId?: unknown } | undefined
        const host = self.ownerOf(scope?.sessionId)
        if (host === undefined) return Reflect.apply(original, this, args)
        const sessionId = scope!.sessionId as string
        const map = self.paths(host, sessionId)
        const rest = (args as unknown[]).slice(1)
        if (rest.at(-1) instanceof AbortSignal) rest.pop()
        rest[0] = map.toRemote(rest[0])
        if (method === 'readBytes' && rest[1] !== null && typeof rest[1] === 'object') {
          const options = rest[1] as { baseFile?: unknown }
          if (options.baseFile !== undefined) rest[1] = { ...options, baseFile: map.toRemote(options.baseFile) }
        }
        try {
          const result = await host.connection.request('files.call', { sessionId, method, args: toWire(rest) as unknown[] })
          return map.results(fromWire(result))
        } catch (error) {
          throw await self.asAppError(error)
        }
      })
    }
    for (const method of FILES_METHODS) unary(method)
    this.patch(proto, 'changes', (original) => function (this: unknown, ...args: never[]) {
      const scope = args[0] as { sessionId?: unknown } | undefined
      const host = self.ownerOf(scope?.sessionId)
      if (host === undefined) return Reflect.apply(original, this, args)
      const path = args[1] as unknown as string
      const signal = (args as unknown[]).at(-1) instanceof AbortSignal ? (args as unknown[]).at(-1) as AbortSignal : undefined
      return self.watch(host, scope!.sessionId as string, path, signal)
    })
  }

  /** One host watch as the async iterable `workspaceFiles.changes` returns. */
  private async *watch(host: RoutedHost, sessionId: string, path: string, signal?: AbortSignal): AsyncGenerator<unknown> {
    const map = this.paths(host, sessionId)
    const queue: Array<{ frame?: unknown; end?: { error?: { message: string; code?: string } } }> = []
    let wake: (() => void) | undefined
    let watchId: string | undefined
    const offs = [
      host.connection.on('files.change', (push) => { if (push.watchId === watchId) { queue.push({ frame: push.frame }); wake?.() } }),
      host.connection.on('files.end', (push) => { if (push.watchId === watchId) { queue.push({ end: push.error === undefined ? {} : { error: push.error } }); wake?.() } }),
      host.connection.onState((state) => { if (state !== 'connected') { queue.push({ end: { error: { message: `the connection to ${host.alias} was lost` } } }); wake?.() } }),
    ]
    const onAbort = (): void => { wake?.() }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      try {
        watchId = (await host.connection.request('files.watch', { sessionId, path: map.toRemote(path) })).watchId
      } catch (error) {
        throw await this.asAppError(error)
      }
      for (;;) {
        if (signal?.aborted === true) return
        const item = queue.shift()
        if (item === undefined) {
          await new Promise<void>((resolve) => { wake = resolve })
          wake = undefined
          continue
        }
        if (item.end !== undefined) {
          if (item.end.error === undefined) return
          throw await this.asAppError(Object.assign(new Error(item.end.error.message), item.end.error.code === undefined ? {} : { code: item.end.error.code }))
        }
        yield map.results(fromWire(item.frame))
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      for (const off of offs) off()
      if (watchId !== undefined && host.connection.state === 'connected') void host.connection.request('files.unwatch', { watchId }).catch(() => undefined)
    }
  }

  /** Files and folders offered for an @-mention in a host conversation. */
  routeFileReferences(service: object): void {
    const proto = Object.getPrototypeOf(service) as object
    const self = this
    this.patch(proto, 'list', (original) => async function (this: unknown, ...args: never[]) {
      const agent = args[0] as { id?: unknown; session?: { id?: unknown } } | undefined
      const sessionId = agent?.session?.id ?? agent?.id
      const host = self.ownerOf(sessionId)
      if (host === undefined) return Reflect.apply(original, this, args)
      return host.connection.request('files.references', { sessionId: sessionId as string, query: String(args[1] ?? '') })
    })
  }

  /** Summaries of host turns' changes, prefetched (the app reads them synchronously). */
  private readonly summaries = new Map<string, unknown>()

  /** A mirrored event: fetch the changes summary a `workspace/changes` event announces. */
  noteEvent(alias: string, sessionId: string, event: { type: string; seq: number }): void {
    if (event.type !== 'workspace/changes') return
    const host = this.hosts.find((h) => h.alias === alias)
    if (host === undefined || host.connection.state !== 'connected') return
    void this.fetchSummary(host, sessionId, event.seq)
  }

  private async fetchSummary(host: RoutedHost, sessionId: string, seq: number): Promise<void> {
    const key = `${sessionId}:${String(seq)}`
    try {
      const summary = await host.connection.request('changes.summary', { sessionId, seq })
      if (summary === null) return
      this.summaries.set(key, host.mirror.remoteCwdOf(sessionId) === undefined ? summary : this.paths(host, sessionId).results(summary))
      if (this.summaries.size > 2_000) this.summaries.delete(this.summaries.keys().next().value!)
    } catch { /* not available on the host (yet) */ }
  }

  /** The changes view (`workspaceChanges`, a plain object) of host conversations. */
  routeChanges(service: object): void {
    const self = this
    this.patch(service, 'summary', (original) => function (this: unknown, ...args: never[]) {
      const [sessionId, seq] = args as unknown as [string, number]
      const host = self.ownerOf(sessionId)
      if (host === undefined) return Reflect.apply(original, this, args)
      const key = `${sessionId}:${String(seq)}`
      const cached = self.summaries.get(key)
      if (cached === undefined) void self.fetchSummary(host, sessionId, seq)
      return cached
    })
    this.patch(service, 'diff', (original) => async function (this: unknown, ...args: never[]) {
      const [sessionId, seq, index] = args as unknown as [string, number, number]
      const host = self.ownerOf(sessionId)
      if (host === undefined) return Reflect.apply(original, this, args)
      const diff = await host.connection.request('changes.diff', { sessionId, seq, index })
      return diff === null ? undefined : diff
    })
  }

  /** The terminal panel of a host conversation runs its shell on the host, in the conversation's folder. */
  /**
   * Keep this app's session titles off host conversations. The title service
   * titles a session when it sees its first user message and request header;
   * a mirror's events are the host's, so it would title it here too and
   * write a fallback title and an LLM title request into the mirror, events
   * the host's log does not have (every later seq would then be one off).
   * The host titles its conversations; their titles arrive with its log.
   */
  routeTitles(service: object): void {
    const proto = Object.getPrototypeOf(service) as object
    const self = this
    for (const hook of ['onUserMessage', 'onRequestHeader'] as const) {
      this.patch(proto, hook, (original) => function (this: unknown, ...args: never[]) {
        const session = args[0] as { id?: unknown } | undefined
        if (self.ownerOf(session?.id) !== undefined) return undefined
        return Reflect.apply(original, this, args)
      })
    }
  }

  /**
   * Goals of host conversations live on the host: its round driver runs
   * them and its log records them (the mirror shows them from there). The
   * app's goal changes for a host conversation (the goal bar's edit, pause,
   * resume, clear) go to the host; `get` reads the mirror, which carries the
   * host's `goal/change` events. This app's round driver must not run them:
   * the stand-in refuses its rounds, and its disarm or block of a stand-in is
   * a no-op. Otherwise it queued extra rounds on the host and wrote
   * `goal/change` events into the mirror that the host's log does not have.
   *
   * Activation (whether the goal may run rounds) is not in the log: it lives
   * in the memory of the DSH that runs the goal. Here it stays "disarmed",
   * so this app's driver never sees a goal it could drive, and the local
   * service's own activation announcements for host conversations are
   * dropped (they would say "disarmed" after every mirrored change). What
   * the goal bar shows comes from the host instead: its activation changes
   * are pushed, and every read here fetches the current one, each announced
   * as the app's `goal/activation-changed`.
   */
  routeGoals(service: object): void {
    const proto = Object.getPrototypeOf(service) as object
    const self = this
    const emit = (payload: unknown): void => { (service as { ctx?: { emit?(name: string, payload: unknown): void } }).ctx?.emit?.('goal/activation-changed', payload) }
    const announce = (sessionId: string, goal: unknown): void => {
      const g = goal as { id?: unknown; revision?: unknown; activation?: unknown } | null | undefined
      emit(g === null || g === undefined || typeof g.id !== 'string'
        ? { sessionId }
        : { sessionId, goal: { id: g.id, revision: g.revision, activation: typeof g.activation === 'string' ? g.activation : 'disarmed' } })
    }
    const fetching = new Map<string, Promise<void>>()
    const seen = new Set<string>()
    const following = new WeakSet<RoutedHost>()
    const follow = (host: RoutedHost): void => {
      if (following.has(host)) return
      following.add(host)
      const off = host.connection.on('goal.activation', (data) => { if (host.mirror.owns(data.sessionId)) emit(data) })
      const offState = host.connection.onState((state) => {
        if (state === 'connected') for (const id of seen) if (host.mirror.owns(id)) refresh(host, id)
      })
      this.undo.push(off, offState)
    }
    const refresh = (host: RoutedHost, sessionId: string): void => {
      follow(host)
      if (fetching.has(sessionId) || host.connection.state !== 'connected') return
      seen.add(sessionId)
      fetching.set(sessionId, host.connection.request('goal.call', { sessionId, method: 'get', args: [] })
        .then((goal) => { announce(sessionId, goal) })
        .catch(() => undefined)
        .finally(() => { fetching.delete(sessionId) }))
    }
    this.patch(proto, 'get', (original) => function (this: unknown, ...args: never[]) {
      const agent = args[0] as { id?: unknown } | undefined
      const host = self.ownerOf(agent?.id)
      if (host !== undefined) refresh(host, agent!.id as string)
      return Reflect.apply(original, this, args)
    })
    this.patch(proto, 'setActivation', (original) => function (this: unknown, ...args: never[]) {
      const session = args[0] as { id?: unknown } | undefined
      if (self.ownerOf(session?.id) !== undefined) return undefined
      return Reflect.apply(original, this, args)
    })
    const forwarded = { create: 'create', remoteExportCreate: 'create', edit: 'edit', pause: 'pause', resume: 'resume', complete: 'complete', clear: 'clear' } as const
    for (const [name, method] of Object.entries(forwarded)) {
      if (typeof Reflect.get(proto, name) !== 'function') continue
      this.patch(proto, name, (original) => function (this: unknown, ...args: never[]) {
        const agent = args[0] as { id?: unknown } | undefined
        const host = self.ownerOf(agent?.id)
        if (host === undefined) return Reflect.apply(original, this, args)
        return host.connection.request('goal.call', { sessionId: agent!.id as string, method, args: JSON.parse(JSON.stringify(args.slice(1))) as unknown[] })
          .then((result) => result ?? undefined)
      })
    }
    for (const name of ['disarm', 'block']) {
      this.patch(proto, name, (original) => function (this: unknown, ...args: never[]) {
        const agent = args[0] as { id?: unknown } | undefined
        if (self.ownerOf(agent?.id) !== undefined) return undefined
        return Reflect.apply(original, this, args)
      })
    }
  }

  /**
   * The "Enable agent teamwork" switch of a host conversation is the host's:
   * its agents get the team tools and its log records the choice. Run here
   * it only tried to write `team/mode` into the mirror, which declines it, so
   * the switch stayed off without an error. The mirror shows the choice once
   * the host's event arrives.
   */
  routeTeams(service: object): void {
    const self = this
    this.patch(Object.getPrototypeOf(service) as object, 'setEnabled', (original) => function (this: unknown, ...args: never[]) {
      const [agent, enabled] = args as unknown as [{ id?: unknown } | undefined, boolean]
      const host = self.ownerOf(agent?.id)
      if (host === undefined) return Reflect.apply(original, this, args)
      return host.connection.request('team.setEnabled', { sessionId: agent!.id as string, enabled }).then(() => undefined)
    })
  }

  /**
   * The controls of {@link SERVICE_CALLS} and {@link SERVICE_STREAMS} on one
   * service, for host conversations, go to the host's own service.
   */
  routeService(name: string, service: object): void {
    const self = this
    const proto = Object.getPrototypeOf(service) as object
    /** The host, conversation and arguments as they travel (no Agent, no signal), or undefined for a local one. */
    const locate = (call: ServiceCall, args: readonly unknown[]): { host: RoutedHost; sessionId: string; rest: unknown[]; signal: AbortSignal | undefined } | undefined => {
      const first = args[0] as Record<string, unknown> | string | undefined
      const sessionId = typeof first === 'string' ? first : call.session === 'id' ? undefined : first?.[call.session === 'agent' ? 'id' : call.session]
      const host = this.ownerOf(sessionId)
      if (host === undefined) return undefined
      const rest = args.slice(call.session === 'agent' ? 1 : 0)
      const signal = rest.at(-1) instanceof AbortSignal ? rest.pop() as AbortSignal : undefined
      while (rest.length > 0 && rest.at(-1) === undefined) rest.pop()
      return { host, sessionId: sessionId as string, rest, signal }
    }
    for (const [key, call] of Object.entries(SERVICE_CALLS)) {
      const [owner, method] = key.split('.') as [string, string]
      if (owner !== name) continue
      this.patch(proto, method, (original) => function (this: unknown, ...args: never[]) {
        const found = locate(call, args)
        if (found === undefined) return Reflect.apply(original, this, args)
        const { host, sessionId, rest } = found
        return (async () => {
          const request = rest[0] as { content?: unknown } | undefined
          if (key === 'subagents.prompt') rest[0] = { ...request, content: await self.portable(host, sessionId, request?.content) }
          try {
            return fromWire(await host.connection.request('service.call', { sessionId, call: key, args: toWire(rest) as unknown[] })) ?? undefined
          } catch (error) {
            throw await self.asAppError(error)
          }
        })()
      })
    }
    for (const [key, call] of Object.entries(SERVICE_STREAMS)) {
      const [owner, method] = key.split('.') as [string, string]
      if (owner !== name) continue
      this.patch(proto, method, (original) => function (this: unknown, ...args: never[]) {
        const found = locate(call, args)
        if (found === undefined) return Reflect.apply(original, this, args)
        return self.stream(found.host, key, call, found.sessionId, toWire(found.rest) as unknown[], found.signal)
      })
    }
  }

  /**
   * One host stream as the async iterable the service returns. A stream of
   * whole states is opened again after a reconnect (or once the host has a
   * dsh-remote that knows it); another ends with an error, for its reader to
   * resume where it was.
   */
  private async *stream(host: RoutedHost, call: string, spec: ServiceCall, sessionId: string, args: unknown[], signal?: AbortSignal): AsyncGenerator<unknown> {
    type Item = { frame: unknown } | { end: { message: string; code?: string } | undefined } | 'lost' | 'connected'
    let queue: Item[] = []
    let streamId = ''
    let wake: (() => void) | undefined
    const put = (item: Item): void => { queue.push(item); wake?.() }
    const offs = [
      host.connection.on('service.frame', (push) => { if (push.streamId === streamId) put({ frame: push.frame }) }),
      host.connection.on('service.end', (push) => { if (push.streamId === streamId) put({ end: push.error }) }),
      host.connection.onState((state) => { put(state === 'connected' ? 'connected' : 'lost') }),
    ]
    const onAbort = (): void => { wake?.() }
    signal?.addEventListener('abort', onAbort, { once: true })
    const next = async (): Promise<Item | undefined> => {
      for (;;) {
        if (signal?.aborted === true) return undefined
        const item = queue.shift()
        if (item !== undefined) return item
        await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
      }
    }
    try {
      for (;;) {
        queue = []
        streamId = randomUUID()
        let open = false
        try {
          await host.connection.request('service.open', { sessionId, call, args, streamId })
          open = true
        } catch (error) {
          const later = host.connection.state !== 'connected' || /unknown (method|service stream)/.test(String(error))
          if (spec.state !== true || !later) throw await this.asAppError(error)
        }
        for (;;) {
          const item = await next()
          if (item === undefined) return
          if (item === 'connected') {
            if (open) continue
            break
          }
          if (item === 'lost') {
            if (spec.state !== true) throw new Error(`the connection to ${host.alias} was lost`)
            open = false
            continue
          }
          if ('end' in item) {
            if (item.end === undefined) return
            throw await this.asAppError(Object.assign(new Error(item.end.message), item.end.code === undefined ? {} : { code: item.end.code }))
          }
          yield fromWire(item.frame)
        }
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      for (const off of offs) off()
      if (host.connection.state === 'connected') void host.connection.request('service.close', { streamId }).catch(() => undefined)
    }
  }

  /**
   * Word, Excel and PowerPoint previews of a host conversation's files: the
   * conversion stays here (it needs this app's document kit), but it reads
   * the file through this machine's filesystem, where a host file is not.
   * Its file access goes to the (routed) workspace files instead.
   */
  routeOffice(service: object): void {
    const self = this
    this.patch(Object.getPrototypeOf(service) as object, 'renderFile', (original) => function (this: unknown, ...args: never[]) {
      const [scope, path] = args as unknown as [{ sessionId?: unknown } | undefined, string]
      if (self.ownerOf(scope?.sessionId) === undefined) return Reflect.apply(original, this, args)
      const target = this as { ctx: { get(name: string): unknown } }
      type Files = Record<'stat' | 'readBytes', (...args: unknown[]) => Promise<{ version: string; bytes?: number; data?: Uint8Array }>>
      const files = target.ctx.get('workspaceFiles') as Files | undefined
      const fs = {
        resolve: async (file: string) => file,
        processPath: (file: string) => file,
        stat: async (_file: string, signal: AbortSignal) => ({ type: 'file', version: (await files!.stat(scope, path, signal)).version }),
        readBytes: async (_file: string, signal: AbortSignal, maxBytes?: number) => {
          const { data } = await files!.readBytes(scope, path, {}, signal)
          if (maxBytes !== undefined && data!.byteLength > maxBytes) throw Object.assign(new Error(`${path} is too large`), { code: 'FS_TOO_LARGE' })
          return data
        },
      }
      const ctx = { get: (name: string): unknown => name === 'fs' ? fs : target.ctx.get(name) }
      const view = new Proxy(target, {
        get: (object, key) => {
          if (key === 'ctx') return ctx
          const value = Reflect.get(object, key, object) as unknown
          return typeof value === 'function' ? (value as Method).bind(object) : value
        },
      })
      return Reflect.apply(original, view, args)
    })
  }

  /**
   * Slash commands (`/goal`, `/compact`, …) of a host conversation are the
   * host agent's: DSH registers them per composed agent, and the stand-in is
   * not one, so here its menu would be empty and `/goal …` would go to the
   * model as text. The composer's menu (`list`) and each run (`execute`) go
   * to the host; run here a command would act on the stand-in and write
   * `command/run` into the mirror. Attachments go as the host admits them
   * (see {@link portable}).
   */
  routeCommands(service: object): void {
    const self = this
    const proto = Object.getPrototypeOf(service) as object
    this.patch(proto, 'list', (original) => function (this: unknown, ...args: never[]) {
      const agent = args[0] as { id?: unknown } | string | undefined
      const id = typeof agent === 'string' ? agent : agent?.id
      const host = self.ownerOf(id)
      if (host === undefined) return Reflect.apply(original, this, args)
      return host.connection.request('command.list', { sessionId: id as string })
    })
    this.patch(proto, 'execute', (original) => function (this: unknown, ...args: never[]) {
      const [agent, line, attachments] = args as unknown as [{ id?: unknown } | string | undefined, string, unknown[] | undefined]
      const id = typeof agent === 'string' ? agent : agent?.id
      const host = self.ownerOf(id)
      // `/remote` is this machine's own command, wherever it is typed.
      if (host === undefined || /^\/?remote(?:\s|$)/.test(line.trim())) return Reflect.apply(original, this, args)
      const sessionId = id as string
      return (async () => {
        const portable = await self.portable(host, sessionId, attachments ?? [])
        return (await host.connection.request('command.execute', { sessionId, line, attachments: portable })) ?? undefined
      })()
    })
  }

  routeTerminal(controller: object): void {
    const proto = Object.getPrototypeOf(controller) as object
    const self = this
    this.patch(proto, 'execution', (original) => function (this: unknown, ...args: never[]) {
      const agent = args[0] as { id?: unknown } | undefined
      const host = self.ownerOf(agent?.id)
      if (host === undefined || host.terminals === undefined) return Reflect.apply(original, this, args)
      const sessionId = agent!.id as string
      const remote = host.mirror.remoteCwdOf(sessionId)!
      let sandboxPolicy: unknown
      try {
        sandboxPolicy = (Reflect.apply(original, this, args) as { sandboxPolicy: unknown }).sandboxPolicy
      } catch {
        sandboxPolicy = {}
      }
      return {
        subprocess: new RemoteSubprocess(host.connection, host.terminals, sessionId),
        sandboxPolicy,
        workingDirectory: { get: () => remote, ensure: async () => remote },
      }
    })
  }

  /** Learn each host's home folder (for the browser's "SSH: <host>" entry). */
  noteHome(alias: string, home: string): void {
    this.homes.set(alias, home)
  }
}

/** A file the user staged here for a prompt (from the app's upload store). */
export type StagedLocal =
  | { kind: 'image'; mediaType: string; data: string; name?: string }
  | { kind: 'file'; name: string; data: string }

/** Reads what the app staged for a session's prompt. */
export type ReceiptReader = (sessionId: string, receiptId: string) => Promise<StagedLocal | undefined>

/**
 * The host refuses a model it does not have with DSH's generic "Select an
 * available model". Its models follow this machine's model settings, but not
 * providers that come from a sign-in here (the DeepSeek account).
 */
export function modelError(alias: string, selection: object, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (!/available model/i.test(message)) return error instanceof Error ? error : new Error(message)
  const { provider, model } = selection as { provider?: unknown; model?: unknown }
  const which = `${String(provider)} / ${String(model)}`
  return Object.assign(new Error(`${alias} has no ${which}. Its models follow your model settings here, but not models from a sign-in on this machine (such as the DeepSeek account); pick one of the others.`), { cause: error })
}
