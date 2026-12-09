/**
 * `@natgurlain/dsh-remote/host`: the companion plugin inside DSH on the SSH
 * host. It serves {@link ./protocol.ts} on a Unix socket (mode 0600, in a
 * 0700 directory) and talks to DSH in-process: the session list and full
 * logs come from `ctx.sessionQuery`, and every committed event, assistant
 * stream frame and status change is pushed as it happens (no polling).
 *
 * @module @natgurlain/dsh-remote/host
 */

import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { hostname, homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { CodedError, HostPanels, listeningPorts } from './host-panels.ts'
import { HostServices } from './host-services.ts'
import { applyModels } from './model-sync.ts'
import { applyPlugins, storeTarball, type PluginPlan } from './plugin-sync.ts'
import { applyMemory, type MemoryStoreCopy } from './dreaming-sync.ts'
import { existingFolders, readHistory, writeHistoryControl } from './history.ts'
import { HostLink, LINK_SERVICE, PluginLink, type LinkMessage } from './link.ts'
import { InteractionAborted, InteractionRelay } from './interactions.ts'
import { encode, FORWARDED, LineDecoder, PROTOCOL_VERSION, type Frame, type ListeningPort, type RemoteListing, type RemoteSessionSummary } from './protocol.ts'

/** Folders listed per level at most. */
const MAX_ENTRIES = 2_000

/** One folder level (folders only, sorted, hidden ones on request). */
/**
 * A log for `session.read`: only the events after `afterSeq` when the reader's
 * last event (seq and time) is still this log's, else the whole log.
 */
export function logFor(
  log: { header?: unknown; events: readonly unknown[]; inheritedEventCount: number },
  afterSeq?: unknown,
  knownTime?: unknown,
): { header: unknown; events: unknown[]; inheritedEventCount: number; from?: number } {
  if (typeof afterSeq === 'number' && Number.isInteger(afterSeq) && afterSeq >= 0) {
    const known = log.events[afterSeq] as { seq?: unknown; time?: unknown } | undefined
    if (known !== undefined && known.seq === afterSeq && (typeof knownTime !== 'number' || known.time === knownTime)) {
      return { header: log.header, events: log.events.slice(afterSeq + 1), inheritedEventCount: log.inheritedEventCount, from: afterSeq }
    }
  }
  return { header: log.header, events: [...log.events], inheritedEventCount: log.inheritedEventCount }
}

export async function listFolders(path: string | undefined, hidden: boolean, home = homedir()): Promise<RemoteListing> {
  const target = path === undefined || path === '' ? home : path
  if (!isAbsolute(target)) throw new Error(`not an absolute path: ${target}`)
  const dir = resolve(target)
  const dirents = await readdir(dir, { withFileTypes: true })
  const names: string[] = []
  for (const entry of dirents) {
    if (!hidden && entry.name.startsWith('.')) continue
    let folder = entry.isDirectory()
    if (!folder && entry.isSymbolicLink()) folder = await stat(join(dir, entry.name)).then((s) => s.isDirectory(), () => false)
    if (folder) names.push(entry.name)
  }
  names.sort((a, b) => a.localeCompare(b))
  const parent = dirname(dir)
  return {
    path: dir,
    ...(parent === dir ? {} : { parent }),
    home,
    entries: names.slice(0, MAX_ENTRIES).map((name) => ({ name, path: join(dir, name) })),
    ...(names.length > MAX_ENTRIES ? { truncated: true } : {}),
  }
}

/** Create one folder under an existing one; the name is a single segment. */
export async function makeFolder(parent: string, name: string): Promise<string> {
  if (!isAbsolute(parent)) throw new Error(`not an absolute path: ${parent}`)
  if (name.trim() === '' || name === '.' || name === '..' || /[\\/]/.test(name)) throw new Error(`not a folder name: ${name}`)
  const path = join(resolve(parent), name)
  await mkdir(path)
  return path
}

export const name = 'dsh-remote-host'
export const inject = ['sessionQuery', 'sessions', 'agents']

export interface Config {
  /** Absolute path of the Unix socket to serve. */
  socket: string
  /** DSH version, for `hello` (setup writes it). */
  dshVersion?: string
}

interface HeaderLike { id: string; cwd?: unknown; parentSession?: unknown; origin?: unknown }
interface SessionLike { id: string; header: HeaderLike }
interface ApprovalRequestLike { agent?: { id?: unknown }; toolName: string; callId?: string; reason?: string; displayReason?: Record<string, string>; signal?: AbortSignal }
interface QuestionsRequestLike { agent?: { id?: unknown }; questions: unknown[]; signal?: AbortSignal }
interface AgentLike { id: unknown; status?: unknown; session?: SessionLike }
interface RecordLike { header: HeaderLike; live: boolean }

interface Ctx {
  sessionQuery: {
    listSessions(signal?: AbortSignal): Promise<RecordLike[]>
    readSession(id: string): Promise<{ header: unknown; events: readonly unknown[]; inheritedEventCount: number }>
  }
  sessions: { get(id: string): SessionLike | undefined }
  agents: { get(id: string): AgentLike | undefined }
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  effect(setup: () => () => void, label?: string): void
  provide(name: string, value: unknown): unknown
  logger(name: string): { info(message: string): void; warn(message: string): void }
  get(name: string): unknown
}

type Controller = Record<string, (request: unknown, signal?: AbortSignal) => unknown>

/**
 * A conversation of its own, not a subagent. Subagents carry
 * `origin: 'subagent'` and are mirrored nested under their parent; a fork
 * also names its source as `parentSession` but is a conversation.
 */
export function isConversation(header: HeaderLike): boolean {
  return header.origin !== 'subagent'
}

/** Goal calls the app may make for a conversation (the round driver's own calls stay on the host). */
const GOAL_METHODS: ReadonlySet<string> = new Set(['get', 'create', 'edit', 'pause', 'resume', 'complete', 'clear'])

function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function apply(rawCtx: unknown, config: Config): void {
  const ctx = rawCtx as Ctx
  const logger = ctx.logger('dsh-remote-host')
  const clients = new Set<Socket>()
  const subscribed = new WeakSet<Socket>()

  const summary = (header: HeaderLike, live: boolean): RemoteSessionSummary => ({
    id: header.id,
    header: json(header) as unknown as Record<string, unknown>,
    live,
    running: ctx.agents.get(header.id)?.status === 'running',
  })

  const relay = new InteractionRelay(
    (event, data) => { push(event, data) },
    () => [...clients].some((client) => subscribed.has(client) && !client.destroyed),
  )

  /** The conversation that shows a session's requests: the session itself, or its root for a subagent. */
  const conversationFor = (id: unknown): string | undefined => {
    if (typeof id !== 'string') return undefined
    let current = id
    for (let depth = 0; depth < 16; depth++) {
      const header = ctx.sessions.get(current)?.header
      // Only a subagent shows its requests in its parent's conversation; a fork has its own.
      const parent = header?.origin === 'subagent' ? header.parentSession : undefined
      if (typeof parent !== 'string') return current
      current = parent
    }
    return current
  }

  /** The host's session commands, as the web UI reaches them. */
  const controller = (): Controller => {
    const service = ctx.get('sessionController') as Controller | undefined
    if (service === undefined) throw new Error('this host has no session controller (is DSH web running there?)')
    return service
  }

  /** A conversation's live agent, loaded the way opening it in the host's own UI does when the host has not loaded it since it started. */
  const liveAgent = async (sessionId: string): Promise<unknown> => {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const agents = (controller() as unknown as { agents?: { resolveAgent?: (id: string) => Promise<{ agent: unknown } | { error: unknown }> } }).agents
    const found = await agents?.resolveAgent?.(sessionId)
    if (found === undefined) throw new Error('this conversation is not loaded on the host yet; send it a message first')
    if ('error' in found) throw found.error instanceof Error ? found.error : new Error(String(found.error))
    return found.agent
  }

  const push = (event: string, data: unknown): void => {
    const line = encode({ event, data })
    for (const client of clients) if (subscribed.has(client) && !client.destroyed) client.write(line)
  }

  const panels = new HostPanels(ctx, (socket, event, data) => {
    if (!socket.destroyed) socket.write(encode({ event, data }))
  })

  const services = new HostServices(ctx, (socket, event, data) => {
    if (!socket.destroyed) socket.write(encode({ event, data }))
  }, liveAgent)

  // Calls between plugins here and in the app (link.ts), as a service for plugins on this host.
  const link = new HostLink(new PluginLink('host'), (client, message) => {
    const socket = client as Socket
    if (!socket.destroyed) socket.write(encode({ event: 'link', data: message }))
  })
  ctx.provide(LINK_SERVICE, link.link)
  ctx.effect(() => () => { link.dispose() }, 'dsh-remote host link')

  // Ports the user's processes listen on, for the app's same-port forwards (polled: Linux has no listen events).
  let ports: ListeningPort[] = []
  const samePorts = (a: ListeningPort[], b: ListeningPort[]): boolean => a.length === b.length && a.every((p, i) => p.port === b[i]!.port && p.address === b[i]!.address)
  ctx.effect(() => {
    let stopped = false
    let timer: NodeJS.Timeout | undefined
    const scan = async (): Promise<void> => {
      try {
        const now = await listeningPorts()
        if (!samePorts(now, ports)) {
          ports = now
          push('ports.changed', { ports })
        }
      } catch (error) {
        logger.warn(`listing ports: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!stopped) timer = setTimeout(() => { void scan() }, 2_000)
    }
    void scan()
    return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); panels.dispose(); services.dispose() }
  }, 'dsh-remote host panels')

  const handle = async (method: string, params: Record<string, unknown>, socket: Socket): Promise<unknown> => {
    // First and without waiting, so a cancel never overtakes its call.
    if (method === 'link') { link.receive(socket, params as unknown as LinkMessage); return null }
    const panel = await panels.handle(method, params, socket)
    if (panel !== undefined) return panel.result
    const service = await services.handle(method, params, socket)
    if (service !== undefined) return service.result
    switch (method) {
      case 'models.sync': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        if (typeof params.patch !== 'string' || !Array.isArray(params.keys)) throw new Error('models.sync needs a patch and key names')
        return applyModels(home, { socket: config.socket, version: config.dshVersion ?? 'unknown' }, params.patch, params.keys.filter((key): key is string => typeof key === 'string'))
      }
      case 'plugins.sync': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        if (!Array.isArray(params.packages) || !Array.isArray(params.bundles) || typeof params.rows !== 'string') throw new Error('plugins.sync needs packages, bundles and rows')
        return applyPlugins({ home }, { socket: config.socket, version: config.dshVersion ?? 'unknown' }, params as unknown as PluginPlan)
      }
      case 'plugins.upload': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        if (typeof params.name !== 'string' || typeof params.hash !== 'string' || typeof params.sha256 !== 'string' || typeof params.data !== 'string') throw new Error('plugins.upload needs name, hash, sha256 and data')
        await storeTarball(home, params.name, params.hash, params.sha256, params.data)
        return null
      }
      case 'dreaming.sync': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        if (!Array.isArray(params.stores)) throw new Error('dreaming.sync needs stores')
        return applyMemory(join(home, 'dreaming'), join(home, 'remote-sync', 'memory.json'), params.stores as MemoryStoreCopy[])
      }
      case 'history.control': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        if (params.action !== 'start' && params.action !== 'stop') throw new Error('history.control needs action start or stop')
        return writeHistoryControl(join(home, 'dreaming'), params.action)
      }
      case 'history.read': {
        const home = process.env.DSH_HOME
        if (home === undefined || home === '') throw new Error('this DSH was not started by dsh-remote (no DSH_HOME)')
        const have = typeof params.have === 'object' && params.have !== null ? params.have as Record<string, number> : {}
        return readHistory(join(home, 'dreaming'), have, typeof params.maxBytes === 'number' ? Math.min(params.maxBytes, 16 * 1024 * 1024) : undefined)
      }
      case 'folders.existing':
        if (!Array.isArray(params.paths)) throw new Error('folders.existing needs paths')
        return { existing: await existingFolders(params.paths.slice(0, 10_000) as string[]) }
      case 'hello':
        if (params.protocol !== PROTOCOL_VERSION) throw new Error(`protocol ${String(params.protocol)} is not supported here (this host speaks ${String(PROTOCOL_VERSION)}): run dsh-remote upgrade`)
        return { protocol: PROTOCOL_VERSION, dsh: config.dshVersion ?? 'unknown', home: homedir(), hostname: hostname() }
      case 'sessions.list': {
        const records = await ctx.sessionQuery.listSessions()
        // Children too: the app opens a subagent's own session from its parent's conversation.
        return records.map((record) => summary(record.header, record.live))
      }
      case 'session.read': {
        if (typeof params.sessionId !== 'string') throw new Error('sessionId is required')
        const log = await ctx.sessionQuery.readSession(params.sessionId)
        return json(logFor(log, params.afterSeq, params.knownTime))
      }
      case 'interaction.answer':
        return { accepted: relay.answer(params as never) }
      case 'fs.list':
        return listFolders(typeof params.path === 'string' ? params.path : undefined, params.hidden === true)
      case 'fs.mkdir':
        if (typeof params.path !== 'string' || typeof params.name !== 'string') throw new Error('path and name are required')
        return { path: await makeFolder(params.path, params.name) }
      case 'session.create': {
        if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)) throw new Error('cwd must be an absolute path on the host')
        const request = { cwd: params.cwd, ...(typeof params.agentPreset === 'string' ? { agentPreset: params.agentPreset } : {}) }
        return json(await controller().create!(request))
      }
      case 'goal.call': {
        const method = params.method
        if (typeof params.sessionId !== 'string' || typeof method !== 'string' || !GOAL_METHODS.has(method) || !Array.isArray(params.args)) throw new Error('sessionId, a goal method and args are required')
        const goals = ctx.get('goals') as Record<string, (agent: unknown, ...args: unknown[]) => unknown> | undefined
        if (goals === undefined) throw new Error('goals are not available on this host')
        if (method === 'get' && ctx.agents.get(params.sessionId) === undefined) return null
        const agent = await liveAgent(params.sessionId)
        const call = method === 'create' ? (goals.remoteExportCreate ?? goals.create) : goals[method]
        if (call === undefined) throw new Error(`this host's goals have no ${method}`)
        return json(await call.call(goals, agent, ...params.args) ?? null)
      }
      case 'team.setEnabled': {
        if (typeof params.sessionId !== 'string' || typeof params.enabled !== 'boolean') throw new Error('sessionId and enabled are required')
        const teams = ctx.get('agentTeams') as { setEnabled(agent: unknown, enabled: boolean): Promise<void> } | undefined
        if (teams === undefined) throw new Error('agent teamwork is not available on this host')
        await teams.setEnabled(await liveAgent(params.sessionId), params.enabled)
        return null
      }
      case 'command.list': {
        if (typeof params.sessionId !== 'string') throw new Error('sessionId is required')
        const commands = ctx.get('commands') as { list(agent: unknown): unknown[] } | undefined
        if (commands === undefined) return []
        return json([...commands.list(await liveAgent(params.sessionId))])
      }
      case 'command.execute': {
        if (typeof params.sessionId !== 'string' || typeof params.line !== 'string' || !Array.isArray(params.attachments)) throw new Error('sessionId, line and attachments are required')
        const commands = ctx.get('commands') as { execute(agent: unknown, line: string, attachments: unknown[], signal: AbortSignal): Promise<unknown> } | undefined
        if (commands === undefined) throw new Error('commands are not available on this host')
        return json(await commands.execute(await liveAgent(params.sessionId), params.line, params.attachments, new AbortController().signal) ?? null)
      }
      case 'session.upload': {
        if (typeof params.sessionId !== 'string' || typeof params.name !== 'string' || typeof params.data !== 'string') throw new Error('sessionId, name and data are required')
        const uploads = ctx.get('fileUploads') as { uploadStream(request: { sessionId: string; name: string; data: AsyncIterable<Uint8Array> }): Promise<{ receiptId: string }> } | undefined
        if (uploads === undefined) throw new Error('file uploads are not available on this host')
        const bytes = Buffer.from(params.data, 'base64')
        const { receiptId } = await uploads.uploadStream({ sessionId: params.sessionId, name: params.name, data: (async function* () { yield new Uint8Array(bytes) })() })
        return { receiptId }
      }
      default: {
        const command = method.startsWith('session.') ? method.slice('session.'.length) : ''
        if (!(FORWARDED as readonly string[]).includes(command)) throw new Error(`unknown method ${method}`)
        if (typeof params.sessionId !== 'string') throw new Error('sessionId is required')
        const signal = AbortSignal.timeout(120_000)
        return json(await controller()[command]!(params, signal) ?? null)
      }
    }
  }

  const serve = (socket: Socket): void => {
    clients.add(socket)
    socket.setEncoding('utf8')
    const decoder = new LineDecoder()
    socket.on('data', (chunk: string) => {
      try {
        decoder.push(chunk, (frame: Frame) => {
          if (!('method' in frame)) return
          if (frame.method === 'subscribe') {
            subscribed.add(socket)
            socket.write(encode({ id: frame.id, result: { subscribed: true } }))
            // Requests still waiting (the app reconnected): show them again.
            for (const request of relay.open()) socket.write(encode({ event: 'interaction.request', data: request }))
            socket.write(encode({ event: 'ports.changed', data: { ports } }))
            return
          }
          handle(frame.method, (frame.params ?? {}) as Record<string, unknown>, socket).then(
            (result) => { if (!socket.destroyed) socket.write(encode({ id: frame.id, result })) },
            (error: unknown) => {
              if (socket.destroyed) return
              const code = error instanceof CodedError ? error.code : undefined
              socket.write(encode({ id: frame.id, error: { message: error instanceof Error ? error.message : String(error), ...(code === undefined ? {} : { code }) } }))
            },
          )
        })
      } catch (error) {
        logger.warn(`dropping a client that sent invalid data: ${error instanceof Error ? error.message : String(error)}`)
        socket.destroy()
      }
    })
    socket.on('close', () => { clients.delete(socket); panels.drop(socket); services.drop(socket); link.drop(socket) })
    socket.on('error', () => { clients.delete(socket); panels.drop(socket); services.drop(socket); link.drop(socket) })
  }

  ctx.effect(() => {
    const dir = dirname(config.socket)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    if (existsSync(config.socket)) rmSync(config.socket, { force: true })
    const server: Server = createServer(serve)
    server.listen(config.socket, () => {
      chmodSync(config.socket, 0o600)
      logger.info(`serving dsh-remote on ${config.socket}`)
    })
    server.on('error', (error) => { logger.warn(`socket ${config.socket}: ${error.message}`) })
    return () => {
      for (const client of clients) client.destroy()
      server.close()
      rmSync(config.socket, { force: true })
    }
  }, 'dsh-remote host socket')

  const conversationOf = (_session: SessionLike): boolean => true

  // Approvals and questions go to the app while it is connected (prepended: DSH's web forwarder never yields).
  ctx.effect(() => {
    const off = [
      ctx.on('approval/request', (async (request: ApprovalRequestLike, next: () => Promise<string>) => {
        const sessionId = conversationFor(request.agent?.id)
        const waiting = sessionId === undefined ? undefined : relay.ask({
          kind: 'approval',
          sessionId,
          toolName: request.toolName,
          ...(request.callId === undefined ? {} : { callId: request.callId }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
          ...(request.displayReason === undefined ? {} : { displayReason: json(request.displayReason) }),
        }, request.signal)
        if (waiting === undefined) return next()
        try {
          const answer = await waiting
          if ('outcome' in answer) return answer.outcome
          logger.warn(`the app could not show an approval for ${request.toolName}: ${'error' in answer ? answer.error : 'no outcome'}`)
          return next()
        } catch (error) {
          if (error instanceof InteractionAborted) return 'cancelled'
          throw error
        }
      }) as never, { prepend: true }),
      ctx.on('user-questions/request', (async (request: QuestionsRequestLike, next: () => Promise<unknown>) => {
        const sessionId = conversationFor(request.agent?.id)
        const waiting = sessionId === undefined ? undefined : relay.ask({ kind: 'questions', sessionId, questions: json(request.questions) as never }, request.signal)
        if (waiting === undefined) return next()
        const answer = await waiting
        if ('answer' in answer) return answer.answer
        logger.warn(`the app could not show questions: ${'error' in answer ? answer.error : 'no answer'}`)
        return next()
      }) as never, { prepend: true }),
    ]
    return () => { for (const dispose of off) dispose() }
  }, 'dsh-remote host interactions')

  ctx.effect(() => {
    const off = [
      ctx.on('session/created', ((session: SessionLike) => {
        if (conversationOf(session)) push('session.changed', { session: summary(session.header, true) })
      }) as never),
      ctx.on('session/disposed', ((session: SessionLike) => {
        if (conversationOf(session)) push('session.changed', { session: summary(session.header, false) })
      }) as never),
      ctx.on('session/event', ((session: SessionLike, event: unknown) => {
        if (conversationOf(session)) push('session.event', { sessionId: session.id, event: json(event) })
      }) as never),
      ctx.on('agent/assistant-stream', ((payload: { agent: AgentLike; frame: unknown }) => {
        const session = payload.agent.session
        if (session !== undefined && conversationOf(session)) push('agent.stream', { sessionId: session.id, frame: json(payload.frame) })
      }) as never),
      ctx.on('goal/activation-changed', ((payload: { sessionId: string; goal?: unknown }) => {
        push('goal.activation', json(payload))
      }) as never),
      ctx.on('agent/status', ((payload: { agent: AgentLike; status: unknown }) => {
        const session = payload.agent.session
        if (session !== undefined && conversationOf(session)) push('agent.status', { sessionId: session.id, status: String(payload.status) })
      }) as never),
    ]
    return () => { for (const dispose of off) dispose() }
  }, 'dsh-remote host feed')
}
