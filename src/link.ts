/**
 * Calls between the plugins of this machine and those of an SSH host, over
 * the connection dsh-remote already has. A plugin that runs on both sides
 * (dsh-browser-agent: the agent is on the host, the user's browser is here)
 * finds it as the DSH service {@link LINK_SERVICE}, serves a named channel
 * on one side and calls it from the other. It works the same in both
 * directions; whoever is called can call back while it works.
 *
 * On the wire it is one message type each way: the app's go as the method
 * `link`, the host's as the push `link`. The app says `hello` first, so an
 * app or host from before this is never called.
 *
 * @module @natgurlain/dsh-remote/link
 */

import { randomUUID } from 'node:crypto'

/** The DSH service other plugins read with `ctx.get`. */
export const LINK_SERVICE = 'dshRemoteLink'

export type LinkMessage =
  | { kind: 'hello' }
  | { kind: 'call'; callId: string; channel: string; params: unknown }
  | { kind: 'cancel'; callId: string }
  | { kind: 'answer'; callId: string; result?: unknown; error?: { message: string; code?: string } }

/** The machine at the other end. */
export interface LinkPeer {
  /** Its name: the SSH alias of a host; "the user's computer" on a host. */
  readonly name: string
  /** Ports of the host that open under the same number on this computer (empty on the host's side). */
  forwardedPorts(): number[]
  /** Call a channel there; rejects when the connection ends, when `signal` aborts, and with the other side's error. */
  call(channel: string, params: unknown, signal: AbortSignal): Promise<unknown>
}

/** Answers one call; `signal` aborts when the caller gives up or the connection ends. */
export type LinkHandler = (params: unknown, context: { peer: LinkPeer; signal: AbortSignal }) => Promise<unknown>

export class LinkError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message)
    this.name = 'LinkError'
  }
}

/** What plugins on one side see: the channels they serve, and the machines connected now. */
export class PluginLink {
  private readonly handlers = new Map<string, LinkHandler>()
  private readonly connected: LinkEnd[] = []

  /** Which machine this is: the one with the app, or a host it connects to. */
  constructor(readonly side: 'app' | 'host') {}

  /** Serve a channel until the returned function is called. */
  serve(channel: string, handler: LinkHandler): () => void {
    if (this.handlers.has(channel)) throw new Error(`the channel ${channel} is already served`)
    this.handlers.set(channel, handler)
    return () => { if (this.handlers.get(channel) === handler) this.handlers.delete(channel) }
  }

  /** The machines connected now, the latest first. */
  peers(): LinkPeer[] {
    return [...this.connected].reverse()
  }

  handler(channel: string): LinkHandler | undefined {
    return this.handlers.get(channel)
  }

  add(end: LinkEnd): void {
    if (!this.connected.includes(end)) this.connected.push(end)
  }

  remove(end: LinkEnd): void {
    const at = this.connected.indexOf(end)
    if (at !== -1) this.connected.splice(at, 1)
  }
}

export interface LinkEndOptions {
  name: string
  send: (message: LinkMessage) => void
  /** Why the other side may not call a channel, or `undefined` when it may. */
  refuse?: (channel: string) => string | undefined
  forwardedPorts?: () => number[]
}

/** One connection's end of the link. */
export class LinkEnd implements LinkPeer {
  readonly name: string
  private readonly waiting = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly serving = new Map<string, AbortController>()
  private closed = false

  constructor(private readonly link: PluginLink, private readonly options: LinkEndOptions) {
    this.name = options.name
  }

  forwardedPorts(): number[] {
    return this.options.forwardedPorts?.() ?? []
  }

  call(channel: string, params: unknown, signal: AbortSignal): Promise<unknown> {
    if (this.closed) return Promise.reject(new LinkError(`not connected to ${this.name}`, 'disconnected'))
    if (signal.aborted) return Promise.reject(new LinkError('the call was cancelled', 'cancelled'))
    const callId = randomUUID()
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.waiting.has(callId)) return
        settle()
        this.options.send({ kind: 'cancel', callId })
        reject(new LinkError('the call was cancelled', 'cancelled'))
      }
      const settle = (): void => {
        this.waiting.delete(callId)
        signal.removeEventListener('abort', onAbort)
      }
      this.waiting.set(callId, {
        resolve: (value) => { settle(); resolve(value) },
        reject: (error) => { settle(); reject(error) },
      })
      signal.addEventListener('abort', onAbort, { once: true })
      this.options.send({ kind: 'call', callId, channel, params })
    })
  }

  /** A message from the other side (`hello` is the connection's business, not this end's). */
  receive(message: LinkMessage): void {
    if (this.closed) return
    switch (message.kind) {
      case 'call':
        void this.answer(message)
        return
      case 'cancel':
        this.serving.get(message.callId)?.abort()
        return
      case 'answer': {
        const waiter = this.waiting.get(message.callId)
        if (message.error === undefined) waiter?.resolve(message.result)
        else waiter?.reject(new LinkError(message.error.message, message.error.code))
        return
      }
      default:
    }
  }

  private async answer({ callId, channel, params }: LinkMessage & { kind: 'call' }): Promise<void> {
    if (typeof callId !== 'string' || typeof channel !== 'string' || this.serving.has(callId)) return
    const abort = new AbortController()
    this.serving.set(callId, abort)
    let reply: LinkMessage
    try {
      const refused = this.options.refuse?.(channel)
      if (refused !== undefined) throw new LinkError(refused, 'not-allowed')
      const handler = this.link.handler(channel)
      if (handler === undefined) throw new LinkError(`nothing serves ${channel} there`, 'not-served')
      reply = { kind: 'answer', callId, result: await handler(params, { peer: this, signal: abort.signal }) }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      reply = { kind: 'answer', callId, error: { message: error instanceof Error ? error.message : String(error), ...(typeof code === 'string' ? { code } : {}) } }
    } finally {
      this.serving.delete(callId)
    }
    // A cancelled call has no one waiting for its answer.
    if (!this.closed && !abort.signal.aborted) this.options.send(reply)
  }

  /** The connection ended: calls in both directions end with it. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.link.remove(this)
    for (const abort of this.serving.values()) abort.abort()
    for (const waiter of [...this.waiting.values()]) waiter.reject(new LinkError(`the connection to ${this.name} was lost`, 'disconnected'))
  }
}

/** The host's side: one end per connected app that said hello. */
export class HostLink {
  private readonly ends = new Map<object, LinkEnd>()

  constructor(readonly link: PluginLink, private readonly send: (client: object, message: LinkMessage) => void) {}

  receive(client: object, message: LinkMessage): void {
    if (message.kind !== 'hello') { this.ends.get(client)?.receive(message); return }
    if (this.ends.has(client)) return
    const end = new LinkEnd(this.link, { name: 'the user\'s computer', send: (out) => { this.send(client, out) } })
    this.ends.set(client, end)
    this.link.add(end)
    this.send(client, { kind: 'hello' })
  }

  drop(client: object): void {
    const end = this.ends.get(client)
    this.ends.delete(client)
    end?.close()
  }

  dispose(): void {
    for (const client of [...this.ends.keys()]) this.drop(client)
  }
}

/** The part of `HostConnection` the app's side needs. */
export interface LinkConnection {
  state: string
  on(event: 'link', listener: (message: LinkMessage) => void): () => void
  onState(listener: (state: string) => void): () => void
  request(method: 'link', params: LinkMessage): Promise<null>
}

/** The app's side: says hello on every connect. Returns what ends it. */
export function linkHost(link: PluginLink, connection: LinkConnection, options: Omit<LinkEndOptions, 'send'>): () => void {
  let end: LinkEnd | undefined
  // A host from before this answers with an error; a lost connection closes the end itself.
  const send = (message: LinkMessage): void => { void connection.request('link', message).catch(() => undefined) }
  const close = (): void => { end?.close(); end = undefined }
  const offs = [
    connection.on('link', (message) => {
      if (message.kind !== 'hello') { end?.receive(message); return }
      close()
      end = new LinkEnd(link, { ...options, send })
      link.add(end)
    }),
    connection.onState((state) => {
      close()
      if (state === 'connected') send({ kind: 'hello' })
    }),
  ]
  if (connection.state === 'connected') send({ kind: 'hello' })
  return () => { for (const off of offs) off(); close() }
}
