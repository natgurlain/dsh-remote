/**
 * The host's side of the app's controls that act on DSH services other than
 * the session controller: the calls and streams of {@link SERVICE_CALLS} and
 * {@link SERVICE_STREAMS}, made on the host's own services. A stream belongs
 * to the app connection that opened it and ends when it disconnects.
 *
 * @module @natgurlain/dsh-remote/host-services
 */

import type { Socket } from 'node:net'
import { codeOf, CodedError, type PanelsCtx } from './host-panels.ts'
import { SERVICE_CALLS, SERVICE_STREAMS, fromWire, toWire, type ServiceCall } from './protocol.ts'

type Send = (socket: Socket, event: string, data: unknown) => void
type Service = Record<string, ((...args: unknown[]) => unknown) | undefined>

/** One entry of a table by name; a name only an object prototype has is not one. */
function entry(table: Readonly<Record<string, ServiceCall>>, name: unknown): ServiceCall | undefined {
  return typeof name === 'string' && Object.hasOwn(table, name) ? table[name] : undefined
}

export class HostServices {
  private readonly streams = new Map<string, { socket: Socket; abort: AbortController }>()

  constructor(
    private readonly ctx: PanelsCtx,
    private readonly send: Send,
    private readonly liveAgent: (sessionId: string) => Promise<unknown>,
  ) {}

  /** Handle one service method; `undefined` when it is not one. */
  async handle(method: string, params: Record<string, unknown>, socket: Socket): Promise<{ result: unknown } | undefined> {
    if (!method.startsWith('service.')) return undefined
    try {
      switch (method) {
        case 'service.call': {
          const call = entry(SERVICE_CALLS, params.call)
          if (call === undefined) throw new Error(`unknown service call ${String(params.call)}`)
          const run = await this.prepare(params, call, AbortSignal.timeout(120_000))
          return { result: toWire(await run() ?? null) }
        }
        case 'service.open': {
          const call = entry(SERVICE_STREAMS, params.call)
          const { streamId } = params
          if (call === undefined) throw new Error(`unknown service stream ${String(params.call)}`)
          // The app names the stream, so frames that come before this reply are its own too.
          if (typeof streamId !== 'string' || this.streams.has(streamId)) throw new Error('a new streamId is required')
          const abort = new AbortController()
          this.streams.set(streamId, { socket, abort })
          try {
            const run = await this.prepare(params, call, abort.signal)
            void this.pump(streamId, socket, abort, run() as AsyncIterable<unknown>)
          } catch (error) {
            this.streams.delete(streamId)
            throw error
          }
          return { result: null }
        }
        case 'service.close':
          if (typeof params.streamId === 'string') this.streams.get(params.streamId)?.abort.abort()
          return { result: null }
        default:
          return undefined
      }
    } catch (error) {
      throw error instanceof Error ? new CodedError(error.message, codeOf(error)) : new Error(String(error))
    }
  }

  private async prepare(params: Record<string, unknown>, call: ServiceCall, signal: AbortSignal): Promise<() => unknown> {
    if (typeof params.sessionId !== 'string' || !Array.isArray(params.args)) throw new Error('sessionId and args are required')
    const [name, method] = (params.call as string).split('.') as [string, string]
    const service = this.ctx.get(name) as Service | undefined
    const target = service?.[method]
    if (typeof target !== 'function') throw new Error(`this host's DSH has no ${params.call as string}`)
    const args = fromWire(params.args) as unknown[]
    if (call.session === 'agent') args.unshift(await this.liveAgent(params.sessionId))
    else if (call.live === true) await this.liveAgent(params.sessionId)
    if (call.signal === true) args.push(signal)
    return () => target.apply(service, args)
  }

  private async pump(streamId: string, socket: Socket, abort: AbortController, frames: AsyncIterable<unknown>): Promise<void> {
    try {
      for await (const frame of frames) {
        if (abort.signal.aborted) break
        this.send(socket, 'service.frame', { streamId, frame: toWire(frame) })
      }
      this.send(socket, 'service.end', { streamId })
    } catch (error) {
      if (abort.signal.aborted) return
      const code = codeOf(error)
      this.send(socket, 'service.end', { streamId, error: { message: error instanceof Error ? error.message : String(error), ...(code === undefined ? {} : { code }) } })
    } finally {
      this.streams.delete(streamId)
    }
  }

  /** An app disconnected: end its streams. */
  drop(socket: Socket): void {
    for (const stream of this.streams.values()) if (stream.socket === socket) stream.abort.abort()
  }

  dispose(): void {
    for (const stream of this.streams.values()) stream.abort.abort()
  }
}
