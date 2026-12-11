/**
 * `@natgurlain/dsh-remote`: work on SSH hosts from the DeepSeek Harness
 * desktop app, the way Claude Code's SSH sessions work. Install it in the
 * desktop profile; `dsh-remote setup <alias>` prepares each host (DSH and the
 * companion plugin there) and adds it to this plugin's config.
 *
 * For every configured host this plugin keeps one SSH connection and mirrors
 * the host's conversations into the app's sidebar and Conversation UI.
 *
 * @module @natgurlain/dsh-remote
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, type SessionDataService } from '@deepseek-ai/dsh-session-data'
import { HostConnection } from './connection.ts'
import { LINK_SERVICE, linkHost, PluginLink, type LinkConnection } from './link.ts'
import { Mirror, type MirrorHost, type MirrorLog } from './mirror.ts'
import { ModelSync } from './model-sync.ts'
import { DEFAULT_EXCEPT, PluginSync } from './plugin-sync.ts'
import { DreamingSync } from './dreaming-sync.ts'
import { HostHistory, runRemoteCommand } from './history.ts'
import { readFile } from 'node:fs/promises'
import { writeTunnelConfig } from './cli/tunnel.ts'
import { SERVICE_CALLS, SERVICE_STREAMS } from './protocol.ts'
import { cancelQuit, quitWithApp, START_COMMAND } from './quit.ts'
import { Router, type ReceiptReader, type RoutedHost } from './router.ts'
import { PortForwarder, TerminalHub } from './panels.ts'

export const name = 'dsh-remote'
export const inject = ['sessions', 'workspaceRegistry', 'agents', 'sessionController']

/** The channel dsh-browser-agent serves here: the user's browser, with their logins. */
const BROWSER_CHANNEL = 'browser'

export interface HostConfig {
  /** OpenSSH host alias. */
  alias: string
  /** Absolute path of the companion's socket on the host (setup writes it). */
  socket: string
  /** The profile here whose models and plugins the host follows; default `desktop`. */
  modelsFrom?: string
  /** Whether the host gets this machine's plugins too; default true. */
  syncPlugins?: boolean
  /** Plugins the host does not get; default none. */
  pluginsExcept?: string[]
  /** Whether agents on the host may use the browser on this machine (through dsh-browser-agent); default false. */
  shareBrowser?: boolean
  /** Whether DSH on the host runs only while the app does (quit.ts); default false. */
  quitWithApp?: boolean
  /** The host's one-time history read for dsh-dreaming (history.ts). */
  history?: {
    /** Start it on the first connect, without `/remote history <alias>`; default false. */
    auto?: boolean
  }
}

export interface Config {
  hosts: HostConfig[]
  /** Where host state lives here; default `<DSH home>/remote`. */
  root?: string
}

export const Config: z<Config> = z.object({
  hosts: z.array(z.object({
    alias: z.string().required(),
    socket: z.string().required(),
    modelsFrom: z.string(),
    syncPlugins: z.boolean(),
    // Schemastery fills an unset array with [], so the default lives here, not at the use.
    pluginsExcept: z.array(z.string()).default([...DEFAULT_EXCEPT]),
    shareBrowser: z.boolean(),
    quitWithApp: z.boolean(),
    history: z.object({
      auto: z.boolean(),
    }),
  })).default([]),
  root: z.string(),
}) as z<Config>

/**
 * DSH's in-memory session data over a host's log. It has no storage behind it,
 * so a mirror is never written on this machine. Each call gets its own list of
 * events: the data object takes it over and adds to it.
 *
 * DSH 0.3.0 constructs array data with the `sessionData` service that binds it
 * for its whole lifetime (the upgrade guide's first migration step); 0.2.3's
 * constructor takes the log only, ignores a second argument, and mounts no such
 * service, so `apply` passes `undefined` there. The cast bridges the two
 * constructor shapes; each version receives the arguments it expects.
 */
export function mirrorData(log: MirrorLog, service?: SessionDataService): ArraySessionData {
  const construct = ArraySessionData as unknown as new (
    log: ReturnType<typeof checkSessionLog>,
    service?: SessionDataService,
  ) => ArraySessionData
  return new construct(checkSessionLog(log.id as never, log.header as never, [...log.events] as never, log.inheritedEventCount as never, 'detached'), service)
}

interface Ctx {
  sessions: MirrorHost['sessions']
  get(name: string): unknown
  emit(name: string, payload: unknown): void
  effect(setup: () => () => void, label?: string): void
  provide(name: string, value: unknown): unknown
  logger(name: string): { info(message: string): void; warn(message: string): void }
}

export function apply(rawCtx: unknown, config: Config): void {
  const ctx = rawCtx as Ctx
  const logger = ctx.logger('dsh-remote')
  const root = config.root ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'remote')
  const routed: RoutedHost[] = []
  // Calls between plugins here and on the hosts (link.ts), as a service for plugins here.
  const link = new PluginLink('app')
  // Not without hosts: while setup installs this package on a host, this half loads there too, and the service is the host half's.
  if (config.hosts.length > 0) ctx.provide(LINK_SERVICE, link)
  // The app's own commands, routed to a host when they are about its conversations or folders.
  // Uploads the app staged for a host conversation's prompt, read back from its attachment store.
  const readReceipt: ReceiptReader = async (sessionId, receiptId) => {
    const agent = (ctx.get('agents') as { get(id: string): unknown }).get(sessionId)
    const uploads = ctx.get('fileUploads') as { resolve(agent: unknown, id: string): { type: 'file' | 'image'; attachment: { name?: string; mediaType?: string } } | undefined } | undefined
    const attachments = ctx.get('attachments') as { imageHostPath(ref: unknown): string | undefined; fileHostPath(ref: unknown): string | undefined } | undefined
    if (agent === undefined || uploads === undefined || attachments === undefined) return undefined
    const staged = uploads.resolve(agent, receiptId)
    if (staged === undefined) return undefined
    const path = staged.type === 'image' ? attachments.imageHostPath(staged.attachment) : attachments.fileHostPath(staged.attachment)
    if (path === undefined) return undefined
    const data = (await readFile(path)).toString('base64')
    return staged.type === 'image'
      ? { kind: 'image', mediaType: staged.attachment.mediaType ?? 'image/png', data, ...(staged.attachment.name === undefined ? {} : { name: staged.attachment.name }) }
      : { kind: 'file', name: staged.attachment.name ?? 'file', data }
  }
  // Per host: its history run (`/remote history`) and connection, for the /remote command.
  const histories = new Map<string, HostHistory>()
  const connections = new Map<string, HostConnection>()
  const router = new Router(root, routed, (message) => { logger.warn(message) }, readReceipt)
  for (const host of config.hosts) {
    ctx.effect(() => {
      const stateDir = join(root, host.alias)
      // The app keeps no log files: each host gets its own, next to its state.
      const file = (level: string, message: string): void => {
        try {
          mkdirSync(stateDir, { recursive: true, mode: 0o700 })
          appendFileSync(join(stateDir, 'plugin.log'), `${new Date().toISOString()} ${level} ${message}\n`)
        } catch { /* logging must never break the plugin */ }
      }
      file('info', `starting (${String(config.hosts.length)} host(s) configured)`)
      const connection = new HostConnection({
        alias: host.alias,
        remoteSocket: host.socket,
        stateDir,
        sshConfig: join(stateDir, 'ssh_config'),
        refreshConfig: async () => {
          if ((await writeTunnelConfig(host.alias, stateDir)).changed) file('info', `${host.alias}: your SSH settings for it changed; using them`)
        },
        ...(host.quitWithApp === true ? { startCommand: START_COMMAND } : {}),
        log: (message) => { logger.info(message); file('info', message) },
        warn: (message) => { logger.warn(message); file('warn', message) },
      })
      const mirror = new Mirror(host.alias, root, connection, {
        sessions: ctx.sessions,
        // 0.3.0 binds the mirror's data to the mounted sessionData service;
        // 0.2.3 mounts none, and ctx.get returns undefined there, which its
        // constructor ignores. Resolved per call: the service can mount after
        // this plugin starts, and mirror data is only built once a host
        // conversation arrives.
        sessionData: (log: MirrorLog) => mirrorData(log, ctx.get('sessionData') as SessionDataService | undefined),
        workspaceRegistry: ctx.get('workspaceRegistry') as MirrorHost['workspaceRegistry'],
        agents: ctx.get('agents') as MirrorHost['agents'],
        emit: (name, payload) => { ctx.emit(name, payload) },
        ask: async (request) => {
          const questions = ctx.get('userQuestions') as { ask(request: unknown): Promise<never> } | undefined
          if (questions === undefined) throw new Error('this app has no question cards')
          return questions.ask(request)
        },
        ctx,
        log: (message) => { logger.info(message); file('info', message) },
        onEvent: (sessionId, event) => { router.noteEvent(host.alias, sessionId, event) },
      })
      const entry: RoutedHost = { alias: host.alias, mirror, connection, terminals: new TerminalHub(connection) }
      // Previews: the host's listening ports on the same ports here.
      const forwarder = new PortForwarder(host.alias, connection, (message) => { logger.info(message); file('info', message) })
      routed.push(entry)
      const stopLink = linkHost(link, connection as unknown as LinkConnection, {
        name: host.alias,
        forwardedPorts: () => forwarder.ports,
        refuse: (channel) => channel === BROWSER_CHANNEL && host.shareBrowser !== true
          ? `this computer does not share its browser with ${host.alias} (the user can allow it there: dsh-remote share-browser ${host.alias})`
          : undefined,
      })
      connection.onState((state) => {
        if (state === 'connected' && connection.hello !== undefined) router.noteHome(host.alias, connection.hello.home)
      })
      // The host's models follow this machine's.
      const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
      const stopModels = new ModelSync(host.alias, connection, dshHome, host.modelsFrom ?? 'desktop',
        (message) => { logger.info(message); file('info', message) },
        (message) => { logger.warn(message); file('warn', message) }).start()
      // So do its plugins, and dsh-dreaming's memory while that is one of them.
      let stopPlugins = (): void => {}
      const dreaming = new DreamingSync(host.alias, connection, join(root, host.alias, 'folders.json'),
        (message) => { logger.info(message); file('info', message) },
        (message) => { logger.warn(message); file('warn', message) },
        join(root, host.alias, 'history', 'folders.json'))
      // The host's one-time history read (/remote history): its proposals come here; their folders get memory there.
      const history = new HostHistory({
        alias: host.alias,
        root,
        host: connection,
        ...(host.history?.auto === true ? { auto: true } : {}),
        log: (message) => { logger.info(message); file('info', message) },
        warn: (message) => { logger.warn(message); file('warn', message) },
        onFolders: () => { void dreaming.refresh() },
      })
      histories.set(host.alias, history)
      connections.set(host.alias, connection)
      const stopHistory = history.start()
      if (host.syncPlugins !== false) {
        const plugins = new PluginSync(host.alias, connection, dshHome, host.modelsFrom ?? 'desktop', host.pluginsExcept ?? DEFAULT_EXCEPT,
          (message) => { logger.info(message); file('info', message) },
          (message) => { logger.warn(message); file('warn', message) })
        const offSynced = plugins.beforeSync((setup) => dreaming.follow(setup.dreamingRoot))
        const stop = plugins.start()
        stopPlugins = () => { offSynced(); stop() }
      }
      // Before connecting: a previous app's watcher must not stop what this one starts.
      if (host.quitWithApp === true) quitWithApp({ alias: host.alias, stateDir, sshConfig: join(stateDir, 'ssh_config') })
      else cancelQuit(stateDir)
      connection.start()
      return () => {
        stopLink()
        stopModels()
        stopPlugins()
        stopHistory()
        histories.delete(host.alias)
        connections.delete(host.alias)
        dreaming.stop()
        routed.splice(routed.indexOf(entry), 1)
        mirror.dispose()
        void connection.stop()
      }
    }, `dsh-remote: ${host.alias}`)
  }

  ctx.effect(() => {
    router.routeSessions(ctx.get('sessionController') as object)
    router.routeWorkspaces(ctx.get('workspaceRegistry') as object)
    // Some services are mounted by their own loaders after boot: route each once it is there (all optional).
    const timers = new Set<NodeJS.Timeout>()
    let offCommand = (): void => {}
    const when = (service: string, route: (instance: never) => void): void => {
      let tries = 0
      const look = (): void => {
        const instance = ctx.get(service)
        if (instance !== undefined) {
          try { route(instance as never) } catch (error) { logger.warn(`routing ${service}: ${error instanceof Error ? error.message : String(error)}`) }
          return
        }
        if (++tries < 60) { const timer = setTimeout(() => { timers.delete(timer); look() }, 500); timers.add(timer) }
        else logger.info(`${service} is not mounted; SSH conversations do without it`)
      }
      look()
    }
    when('directoryPicker', (picker: { capability(): { kind: string } }) => {
      if (!router.routeFolderBrowser(picker, homedir())) logger.warn('the native folder dialog cannot show SSH folders; the in-app folder browser can')
    })
    when('workspaceFiles', (service: object) => { router.routeFiles(service) })
    when('fileReferences', (service: object) => { router.routeFileReferences(service) })
    when('workspaceChanges', (service: object) => { router.routeChanges(service) })
    when('terminalController', (service: object) => { router.routeTerminal(service) })
    when('sessionTitle', (service: object) => { router.routeTitles(service) })
    when('goals', (service: object) => { router.routeGoals(service) })
    when('agentTeams', (service: object) => { router.routeTeams(service) })
    for (const name of new Set(Object.keys({ ...SERVICE_CALLS, ...SERVICE_STREAMS }).map((key) => key.split('.')[0]!))) {
      when(name, (service: object) => { router.routeService(name, service) })
    }
    when('officeKit', (service: object) => { router.routeOffice(service) })
    when('commands', (service: object) => {
      router.routeCommands(service)
      const register = (service as { register?: (definition: unknown) => () => void }).register
      if (typeof register === 'function' && config.hosts.length > 0) {
        offCommand = register.call(service, {
          name: 'remote',
          description: 'SSH hosts: status, and the one-time history read of a host\'s chats for dsh-dreaming',
          input: { hint: 'status | history <host> [status | stop]' },
          handler: (invocation: { rawInput: string }) => runRemoteCommand(invocation.rawInput, histories, (alias) => connections.get(alias)?.state),
        })
      }
    })
    return () => {
      for (const timer of timers) clearTimeout(timer)
      offCommand()
      router.dispose()
    }
  }, 'dsh-remote: routes')
}
