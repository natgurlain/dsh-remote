import { describe, expect, it } from 'vitest'
import { withHost, withHostSwitch } from '../src/cli/app.ts'
import { HostLink, linkHost, PluginLink, type LinkConnection, type LinkMessage } from '../src/link.ts'

/** An app and a host joined by a connection that carries JSON, as the real one does. */
function joined(options: { refuse?: (channel: string) => string | undefined; oldHost?: boolean } = {}) {
  const app = new PluginLink('app')
  const client = {}
  const pushes = new Set<(message: LinkMessage) => void>()
  const states = new Set<(state: string) => void>()
  const copy = (message: LinkMessage): LinkMessage => JSON.parse(JSON.stringify(message)) as LinkMessage
  const host = new HostLink(new PluginLink('host'), (_client, message) => { const sent = copy(message); setTimeout(() => { for (const push of pushes) push(sent) }) })
  const connection: LinkConnection & { state: string } = {
    state: 'connecting',
    on: (_event, listener) => { pushes.add(listener); return () => { pushes.delete(listener) } },
    onState: (listener) => { states.add(listener); return () => { states.delete(listener) } },
    request: async (_method, message) => {
      if (options.oldHost === true) throw new Error('unknown method link')
      host.receive(client, copy(message))
      return null
    },
  }
  const stop = linkHost(app, connection, { name: 'box', forwardedPorts: () => [5173], ...(options.refuse === undefined ? {} : { refuse: options.refuse }) })
  const state = (next: string): void => { connection.state = next; if (next !== 'connected') host.drop(client); for (const listener of states) listener(next) }
  const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 5) })
  return { app, host: host.link, state, settle, stop }
}
const never = new AbortController().signal

describe('calls between plugins of the app and of a host', () => {
  it('go both ways, also back to the caller while it waits', async () => {
    const { app, host, state, settle } = joined()
    expect(host.peers()).toEqual([])
    state('connected')
    await settle()
    expect(app.peers().map((peer) => [peer.name, peer.forwardedPorts()])).toEqual([['box', [5173]]])
    host.serve('browser', async (params) => ({ approved: params }))
    app.serve('browser', async (params, { peer, signal }) => ({ did: params, after: await peer.call('browser', 'ask', signal) }))
    await expect(host.peers()[0]!.call('browser', { click: 1 }, never)).resolves.toEqual({ did: { click: 1 }, after: { approved: 'ask' } })
  })

  it('carry errors with their code, refusals and large results', async () => {
    const { app, host, state, settle } = joined({ refuse: (channel) => channel === 'private' ? 'not shared' : undefined })
    state('connected')
    await settle()
    const peer = host.peers()[0]!
    app.serve('private', async () => 'secret')
    app.serve('big', async () => 'x'.repeat(8_000_000))
    app.serve('bad', async () => { throw Object.assign(new Error('no'), { code: 'nope' }) })
    await expect(peer.call('private', null, never)).rejects.toMatchObject({ message: 'not shared', code: 'not-allowed' })
    await expect(peer.call('other', null, never)).rejects.toMatchObject({ code: 'not-served' })
    await expect(peer.call('bad', null, never)).rejects.toMatchObject({ message: 'no', code: 'nope' })
    expect(await peer.call('big', null, never)).toHaveLength(8_000_000)
  })

  it('stop the work there when the caller gives up', async () => {
    const { app, host, state, settle } = joined()
    state('connected')
    await settle()
    let stopped = false
    app.serve('slow', (_params, { signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => { stopped = true; resolve(null) }) }))
    const abort = new AbortController()
    const call = host.peers()[0]!.call('slow', null, abort.signal)
    await settle()
    abort.abort()
    await expect(call).rejects.toMatchObject({ code: 'cancelled' })
    await settle()
    expect(stopped).toBe(true)
  })

  it('end on both sides when the connection drops, and work again after it is back', async () => {
    const { app, host, state, settle } = joined()
    state('connected')
    await settle()
    let stopped = false
    const unserve = app.serve('slow', (_params, { signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => { stopped = true; resolve(null) }) }))
    const call = host.peers()[0]!.call('slow', null, never)
    const failed = expect(call).rejects.toMatchObject({ code: 'disconnected' })
    await settle()
    state('reconnecting')
    await failed
    expect(stopped).toBe(true)
    expect([app.peers(), host.peers()]).toEqual([[], []])
    state('connected')
    await settle()
    unserve()
    app.serve('slow', async () => 'quick')
    await expect(host.peers()[0]!.call('slow', null, never)).resolves.toBe('quick')
  })

  it('are never made to a host from before them', async () => {
    const { app, state, settle } = joined({ oldHost: true })
    state('connected')
    await settle()
    expect(app.peers()).toEqual([])
  })
})

describe('share-browser', () => {
  it('turns the host\'s use of this browser on and off, and setup keeps it', () => {
    const text = withHost('# mine\n- id: other\n  name: x\n', { alias: 'box', socket: '/s' })
    const shared = withHostSwitch(text, 'box', 'shareBrowser', true)
    expect(shared).toContain('shareBrowser: true')
    expect(shared).toContain('# mine')
    expect(withHost(shared, { alias: 'box', socket: '/new' })).toContain('shareBrowser: true')
    expect(withHostSwitch(shared, 'box', 'shareBrowser', false)).not.toContain('shareBrowser')
    expect(() => withHostSwitch(text, 'nope', 'shareBrowser', true)).toThrow('not set up')
  })
})
