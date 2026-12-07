import { describe, expect, it, vi } from 'vitest'
import { HostServices } from '../src/host-services.ts'
import { Router } from '../src/router.ts'

type Fn = (...args: unknown[]) => unknown

/** The app's router and the host's services, joined by the wire format (JSON), as over the socket. */
function setup(hostServices: Record<string, object>) {
  const listeners = new Map<string, Set<(data: unknown) => void>>()
  const states = new Set<(state: string) => void>()
  const socket = {} as never
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
  const host = new HostServices(
    { get: (name) => hostServices[name] },
    (_socket, event, data) => { for (const l of listeners.get(event) ?? []) l(wire(data)) },
    async (id) => ({ id, where: 'host' }),
  )
  const connection = {
    state: 'connected',
    on(event: string, listener: (data: unknown) => void) {
      const set = listeners.get(event) ?? new Set()
      listeners.set(event, set.add(listener))
      return () => { set.delete(listener) }
    },
    onState(listener: (state: string) => void) { states.add(listener); return () => { states.delete(listener) } },
    request: vi.fn(async (method: string, params: Record<string, unknown>) => {
      const handled = await host.handle(method, wire(params), socket)
      if (handled === undefined) throw new Error(`unknown method ${method}`)
      return wire(handled.result)
    }),
    setState(state: string) { this.state = state; if (state !== 'connected') host.drop(socket); for (const l of [...states]) l(state) },
  }
  const mirror = { owns: (id: string) => id.startsWith('remote'), remoteCwdOf: () => '/home/u/app', placeholder: () => '/r/box/workspaces/app' }
  const router = new Router('/r', [{ alias: 'box', mirror: mirror as never, connection: connection as never }], () => undefined)
  return { router, connection, host }
}

describe('controls of host conversations that act on DSH services', () => {
  it('runs each on the host with its own Agent and signal, and local ones here', async () => {
    const seen: unknown[] = []
    const { router, connection } = setup({
      agentPresets: { async select(agent: { where: string }, preset: string) { seen.push(['select', agent.where, preset]); return preset } },
      jobController: { kill(request: object) { seen.push(['kill', request]); return { outcome: 'stopped' } } },
      subagents: {
        async prompt(request: object, signal: unknown) { seen.push(['prompt', request, signal instanceof AbortSignal]); return { messageId: 'm' } },
        interruptByUser(id: string) { seen.push(['interrupt', id]); return { accepted: true } },
      },
    })
    const local: unknown[] = []
    class Presets { async select(agent: { id: string }, preset: string) { local.push([agent.id, preset]); return preset } }
    class Jobs { kill(_request: object): unknown { throw new Error('local') } }
    class Subagents { async prompt(..._args: unknown[]): Promise<unknown> { throw new Error('local') } interruptByUser(_id: string): unknown { throw new Error('local') } }
    const presets = new Presets(), jobs = new Jobs(), subagents = new Subagents()
    router.routeService('agentPresets', presets)
    router.routeService('jobController', jobs)
    router.routeService('subagents', subagents)

    expect(await presets.select({ id: 'remote-1' }, 'plan')).toBe('plan')
    expect(await jobs.kill({ sessionId: 'remote-1', jobId: 'j' })).toEqual({ outcome: 'stopped' })
    const prompt = { childSessionId: 'remote-2', requestId: 'r', content: [{ type: 'text', text: 'hi' }], delivery: 'queue' }
    expect(await subagents.prompt(prompt, new AbortController().signal)).toEqual({ messageId: 'm' })
    expect(await subagents.interruptByUser('remote-2')).toEqual({ accepted: true })
    expect(seen).toEqual([['select', 'host', 'plan'], ['kill', { sessionId: 'remote-1', jobId: 'j' }], ['prompt', prompt, true], ['interrupt', 'remote-2']])

    expect(local).toEqual([])
    const asked = connection.request.mock.calls.length
    await presets.select({ id: 'local-1' }, 'plan')
    expect(local).toEqual([['local-1', 'plan']])
    expect(() => jobs.kill({ sessionId: 'local-1', jobId: 'j' })).toThrow('local')
    expect(connection.request.mock.calls.length).toBe(asked)
    router.dispose()
    expect(() => jobs.kill({ sessionId: 'remote-1', jobId: 'j' })).toThrow('local')
  })

  it('passes the host\'s error code on and runs nothing that is not listed', async () => {
    const { router, connection } = setup({
      jobController: { kill() { throw Object.assign(new Error('no job'), { code: 'job/not-found' }) }, constructor() { return 1 } },
      credentials: { read() { return 'secret' } },
    })
    class Jobs { kill(_request: object): unknown { return undefined } }
    const jobs = new Jobs()
    router.routeService('jobController', jobs)
    await expect(jobs.kill({ sessionId: 'remote-1', jobId: 'x' })).rejects.toMatchObject({ code: 'job/not-found', message: 'no job' })
    for (const call of ['credentials.read', 'toString', 'jobController.list']) {
      await expect(connection.request('service.call', { sessionId: 'remote-1', call, args: [] })).rejects.toThrow('unknown service call')
    }
  })

  it('streams the job list, including a first frame that comes before the reply, and opens it again after a reconnect', async () => {
    let jobs = ['a']
    const ended: string[] = []
    const { router, connection } = setup({
      jobController: {
        async *list(request: { sessionId: string }, signal: AbortSignal) {
          yield { type: 'rows', jobs, for: request.sessionId }
          await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
          ended.push('list')
        },
      },
    })
    class Jobs { async *list(..._args: unknown[]): AsyncGenerator<unknown> { yield { local: true } } }
    const service = new Jobs()
    router.routeService('jobController', service)
    expect((await service.list({ sessionId: 'local-1' }).next()).value).toEqual({ local: true })

    const abort = new AbortController()
    const rows = service.list({ sessionId: 'remote-1' }, abort.signal)
    expect((await rows.next()).value).toEqual({ type: 'rows', jobs: ['a'], for: 'remote-1' })
    const next = rows.next()
    connection.setState('reconnecting')
    jobs = ['a', 'b']
    connection.setState('connected')
    expect((await next).value).toEqual({ type: 'rows', jobs: ['a', 'b'], for: 'remote-1' })
    const last = rows.next()
    abort.abort()
    expect((await last).done).toBe(true)
    await vi.waitFor(() => { expect(ended).toEqual(['list', 'list']) })
  })

  it('waits for a host whose dsh-remote does not know the job list yet', async () => {
    const { router, connection } = setup({ jobController: { async *list() { yield { jobs: [] } } } })
    class Jobs { async *list(..._args: unknown[]): AsyncGenerator<unknown> { yield 0 } }
    const service = new Jobs()
    router.routeService('jobController', service)
    connection.request.mockRejectedValueOnce(new Error('unknown method service.open'))
    const first = service.list({ sessionId: 'remote-1' }).next()
    await vi.waitFor(() => { expect(connection.request).toHaveBeenCalledTimes(1) })
    connection.setState('reconnecting')
    connection.setState('connected')
    expect((await first).value).toEqual({ jobs: [] })
  })

  it('ends a job\'s output with an error when the connection drops', async () => {
    const { router, connection } = setup({ jobController: { async *follow() { yield { type: 'opened', from: 0 }; await new Promise(() => undefined) } } })
    class Jobs { async *follow(..._args: unknown[]): AsyncGenerator<unknown> { yield 0 } }
    const service = new Jobs()
    router.routeService('jobController', service)
    const output = service.follow({ sessionId: 'remote-1', jobId: 'j' })
    expect((await output.next()).value).toEqual({ type: 'opened', from: 0 })
    const next = output.next()
    connection.setState('reconnecting')
    await expect(next).rejects.toThrow('lost')
  })

  it('converts a host conversation\'s Office file here from the host\'s bytes', async () => {
    const { router } = setup({})
    const files = { stat: vi.fn(async () => ({ version: 'v1' })), readBytes: vi.fn(async () => ({ version: 'v1', data: new Uint8Array([1, 2]) })) }
    const localFs = { resolve: async () => 'local', stat: async () => undefined }
    class Office {
      ctx = { get: (name: string) => name === 'fs' ? localFs : files }
      converted = 0
      convert(bytes: unknown) { this.converted++; return bytes }
      async renderFile(_scope: object, path: string, _priority: string, signal: AbortSignal) {
        const fs = this.ctx.get('fs') as unknown as Record<string, Fn>
        const target = await fs.resolve!(path)
        return (await fs.stat!(target, signal)) === undefined ? 'source-changed' : this.convert(await fs.readBytes!(target, signal, 100))
      }
    }
    const office = new Office()
    router.routeOffice(office)
    const signal = new AbortController().signal
    expect(await office.renderFile({ sessionId: 'remote-1' }, 'a.docx', 'p', signal)).toEqual(new Uint8Array([1, 2]))
    expect(office.converted).toBe(1)
    expect(await office.renderFile({ sessionId: 'local-1' }, 'a.docx', 'p', signal)).toBe('source-changed')
  })
})
