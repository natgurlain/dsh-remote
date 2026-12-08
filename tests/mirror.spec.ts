import { existsSync, mkdtempSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { withHost, withoutHost } from '../src/cli/app.ts'
import { companionSocket, hostLayout, hostPatch } from '../src/cli/host.ts'
import { isConversation, logFor } from '../src/host-plugin.ts'
import { LogCache } from '../src/log-cache.ts'
import { Mirror, mirrorHeader, placeholderFor, type MirrorHost, type MirrorLog } from '../src/mirror.ts'
import { encode, LineDecoder, type Frame, type RemoteSessionSummary } from '../src/protocol.ts'

type Listener = (data: never) => void

/** A connection double: answers requests from a fake host, lets tests push events. */
function fakeConnection(remote: Map<string, { header: Record<string, unknown>; events: Array<Record<string, unknown>> }>, delta = false) {
  const listeners = new Map<string, Set<Listener>>()
  const connection = {
    onConnected: undefined as undefined | (() => Promise<void>),
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => { set.delete(listener) }
    },
    request: vi.fn(async (method: string, params: { sessionId?: string; afterSeq?: number; knownTime?: number }) => {
      if (method === 'sessions.list') return [...remote.values()].map((s): RemoteSessionSummary => ({ id: s.header.id as string, header: s.header, live: true, running: false }))
      if (method === 'session.read') {
        const s = remote.get(params.sessionId as string)
        if (s === undefined) throw new Error('not found')
        // A current companion answers with what is new; an old one ignores afterSeq.
        return delta ? logFor({ events: s.events, inheritedEventCount: 0 }, params.afterSeq, params.knownTime) : { events: [...s.events], inheritedEventCount: 0 }
      }
      throw new Error(`unexpected ${method}`)
    }),
    push(event: string, data: unknown) { for (const l of listeners.get(event) ?? []) l(data as never) },
    onState(_listener: (state: string) => void) { return () => undefined },
  }
  return connection
}

/** A session store double with the seq = log length contract. */
/** Like DSH's Session: restoring a seed appends a local resume marker unless the seed ends with one. */
class FakeSession {
  log: Array<{ type: string; data: unknown; opts?: unknown }>
  constructor(readonly id: string, readonly header: unknown, seed: Array<{ type: string; data: unknown }>) {
    this.log = seed.map((e) => ({ type: e.type, data: e.data }))
    if (this.log.at(-1)?.type !== 'session/end-seed') this.append('session/end-seed', {})
  }
  get seq() { return this.log.length }
  eventAt(seq: number) { return this.log[seq] }
  append(type: string, data: unknown, opts?: unknown) { this.log.push({ type, data, opts }); return {} }
}

function fakeStore() {
  const sessions = new Map<string, FakeSession>()
  const workspace = { attachSession: vi.fn(async (id: string) => { if (!sessions.has(id)) throw new Error('not live') }) }
  const host: MirrorHost & { created: string[] } = {
    created: [],
    sessions: {
      get: (id) => sessions.get(id),
      prepare: (data) => {
        const log = data as MirrorLog
        return new FakeSession(log.id, log.header, log.events as Array<{ type: string; data: unknown }>) as never
      },
      enter: (session) => { sessions.set(session.id, session as never); return () => { sessions.delete(session.id) } },
      announce: (session) => { host.created.push(session.id) },
    },
    sessionData: (log) => log,
    workspaceRegistry: { create: vi.fn(async () => workspace) },
    log: () => undefined,
  }
  return { host, sessions, workspace }
}

const event = (seq: number, type = 'user/message', extra: Record<string, unknown> = {}) => ({ seq, time: 1, type, data: { n: seq }, ...extra })

describe('host logs kept here', () => {
  it('sends only what is new when the reader\'s last event is still the host\'s', () => {
    const log = { events: [event(0, 'session/start'), event(1), event(2)], inheritedEventCount: 0 }
    expect(logFor(log, 1, 1)).toEqual({ events: [event(2)], inheritedEventCount: 0, from: 1, header: undefined })
    expect(logFor(log, 2).events).toEqual([])
    // A different last event (the log changed), a seq past the end, or junk: the whole log.
    expect(logFor(log, 1, 99).from).toBeUndefined()
    expect(logFor(log, 5).events).toHaveLength(3)
    expect(logFor(log, -1).from).toBeUndefined()
    expect(logFor(log, '1').from).toBeUndefined()
  })

  it('reads only what is new after a restart, and the whole log when the host\'s changed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-remote-cache-'))
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/p' }, events: [event(0, 'session/start'), event(1)] as Array<Record<string, unknown>> }]])
    const first = fakeConnection(remote, true)
    new Mirror('box', root, first as never, fakeStore().host)
    await first.onConnected?.()
    expect(first.request.mock.calls.filter((c) => c[0] === 'session.read').map((c) => c[1])).toEqual([{ sessionId: 's1' }])
    await vi.waitFor(() => { expect(existsSync(join(root, 'box', 'logs', 's1.json.gz'))).toBe(true) })

    // Restart: the copy here plus the host's new event.
    remote.get('s1')!.events.push(event(2, 'assistant/message'))
    const second = fakeConnection(remote, true)
    const store = fakeStore()
    new Mirror('box', root, second as never, store.host)
    await second.onConnected?.()
    expect(second.request.mock.calls.filter((c) => c[0] === 'session.read').map((c) => c[1])).toEqual([{ sessionId: 's1', afterSeq: 1, knownTime: 1 }])
    expect(store.sessions.get('s1')!.log.map((e) => e.type)).toEqual(['session/start', 'user/message', 'assistant/message'])
    await vi.waitFor(async () => { expect((await new LogCache(join(root, 'box', 'logs')).read('s1'))?.events).toHaveLength(3) })

    // Nothing new: the copy is left alone, so readers of these files do not take it for changed.
    const file = join(root, 'box', 'logs', 's1.json.gz')
    utimesSync(file, 1000, 1000)
    const idle = fakeConnection(remote, true)
    const idleStore = fakeStore()
    const write = vi.spyOn(LogCache.prototype, 'write')
    new Mirror('box', root, idle as never, idleStore.host)
    await idle.onConnected?.()
    await vi.waitFor(() => { expect(idleStore.sessions.get('s1')?.log).toHaveLength(3) })
    expect(write).not.toHaveBeenCalled()
    expect(statSync(file).mtimeMs).toBe(1_000_000)
    write.mockRestore()

    // The host's log changed under the copy (another event 2): the whole log, not a merge.
    remote.get('s1')!.events[2] = event(2, 'assistant/message', { time: 7, data: { n: 'new' } })
    remote.get('s1')!.events[1] = event(1, 'user/message', { time: 5 })
    const third = fakeConnection(remote, true)
    const again = fakeStore()
    new Mirror('box', root, third as never, again.host)
    await third.onConnected?.()
    expect(again.sessions.get('s1')!.log.map((e) => (e.data as { n: unknown }).n)).toEqual([0, 1, 'new'])
    await vi.waitFor(async () => { expect((await new LogCache(join(root, 'box', 'logs')).read('s1'))?.events[2]?.data).toEqual({ n: 'new' }) })

    // A conversation gone from the host loses its copy here.
    remote.clear()
    const fourth = fakeConnection(remote, true)
    new Mirror('box', root, fourth as never, fakeStore().host)
    await fourth.onConnected?.()
    await vi.waitFor(() => { expect(existsSync(join(root, 'box', 'logs', 's1.json.gz'))).toBe(false) })
  })

  it('keeps the copy current while connected, with the host\'s times and header', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const root = mkdtempSync(join(tmpdir(), 'dsh-remote-cache-'))
      const remote = new Map([['s1', { header: { id: 's1', cwd: '/p', origin: 'subagent' }, events: [event(0, 'session/start')] as Array<Record<string, unknown>> }]])
      const connection = fakeConnection(remote, true)
      const mirror = new Mirror('box', root, connection as never, fakeStore().host)
      await connection.onConnected?.()
      const cache = new LogCache(join(root, 'box', 'logs'))
      const push = (e: Record<string, unknown>) => { remote.get('s1')!.events.push(e); connection.push('session.event', { sessionId: 's1', event: e }) }
      const reads = () => connection.request.mock.calls.filter((c) => c[0] === 'session.read').length
      await vi.waitFor(async () => { expect((await cache.read('s1'))?.events).toHaveLength(1) })

      // A long turn: copied every two minutes, not per event.
      push(event(1, 'turn/start'))
      push(event(2, 'assistant/message', { time: 42 }))
      await vi.advanceTimersByTimeAsync(119_000)
      expect(reads()).toBe(1)
      await vi.advanceTimersByTimeAsync(1_000)
      await vi.waitFor(async () => { expect((await cache.read('s1'))?.events).toHaveLength(3) })
      expect((await cache.read('s1'))?.events[2]?.time).toBe(42)
      expect((await cache.read('s1'))?.header).toEqual({ id: 's1', cwd: '/p', origin: 'subagent' })
      expect(reads()).toBe(2)

      // The end of a turn: soon. A failed read is tried again.
      connection.request.mockRejectedValueOnce(new Error('not connected'))
      push(event(3, 'turn/end'))
      await vi.advanceTimersByTimeAsync(5_000)
      await vi.waitFor(() => { expect(reads()).toBe(3) })
      await vi.waitFor(() => { expect(vi.getTimerCount()).toBeGreaterThan(0) })
      await vi.advanceTimersByTimeAsync(120_000)
      await vi.waitFor(async () => { expect((await cache.read('s1'))?.events).toHaveLength(4) })

      push(event(4, 'turn/start'))
      mirror.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('catches up a live mirror with only what is new', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-remote-cache-'))
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/p' }, events: [event(0, 'session/start'), event(1)] as Array<Record<string, unknown>> }]])
    const connection = fakeConnection(remote, true)
    const { host, sessions } = fakeStore()
    new Mirror('box', root, connection as never, host)
    await connection.onConnected?.()
    remote.get('s1')!.events.push(event(2), event(3))
    connection.push('session.event', { sessionId: 's1', event: event(3) })
    await vi.waitFor(() => { expect(sessions.get('s1')!.log.length).toBe(4) })
    expect(connection.request.mock.calls.at(-1)?.[1]).toEqual({ sessionId: 's1', afterSeq: 1 })
  })
})

describe('mirror', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-remote-mirror-'))

  function setup() {
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/home/u/proj', version: 4 }, events: [event(0, 'session/start'), event(1)] }]])
    const connection = fakeConnection(remote)
    const { host, sessions, workspace } = fakeStore()
    const mirror = new Mirror('box', root, connection as never, host)
    return { remote, connection, host, sessions, workspace, mirror }
  }

  it('restores every conversation on connect, in a placeholder workspace', async () => {
    const { connection, host, sessions } = setup()
    await connection.onConnected?.()
    expect(host.created).toEqual(['s1'])
    const s = sessions.get('s1')!
    expect(s.log.map((e) => e.type)).toEqual(['session/start', 'user/message'])
    expect((s.header as { cwd: string }).cwd).toBe(placeholderFor(root, 'box', '/home/u/proj'))
    expect(host.workspaceRegistry!.create).toHaveBeenCalledWith(placeholderFor(root, 'box', '/home/u/proj'), 'box · proj')
  })

  it('groups each mirror under its workspace once it is live', async () => {
    const { connection, workspace, remote } = setup()
    remote.set('s2', { header: { id: 's2', cwd: '/home/u/proj' }, events: [event(0, 'session/start')] })
    await connection.onConnected?.()
    expect(workspace.attachSession.mock.calls.map((c) => c[0])).toEqual(['s1', 's2'])
    await expect(workspace.attachSession.mock.results[0]!.value).resolves.toBeUndefined()
  })

  it('appends pushed events in order, with their surface metadata, and ignores duplicates', async () => {
    const { connection, sessions } = setup()
    await connection.onConnected?.()
    connection.push('session.event', { sessionId: 's1', event: event(2, 'assistant/message', { surfaceOp: 'append' }) })
    connection.push('session.event', { sessionId: 's1', event: event(1) })
    const s = sessions.get('s1')!
    expect(s.log.length).toBe(3)
    expect(s.log[2]).toEqual({ type: 'assistant/message', data: { n: 2 }, opts: { surfaceOp: 'append' } })
  })

  it('declines writes into a mirror from anything but the host, so the next host event keeps its seq', async () => {
    const { connection, sessions, host } = setup()
    const logs: string[] = []
    host.log = (m) => { logs.push(m) }
    await connection.onConnected?.()
    const s = sessions.get('s1')!
    expect(s.append('session/title', { title: 'local guess' })).toBeUndefined()
    s.append('session/title', { title: 'again' })
    connection.push('session.event', { sessionId: 's1', event: event(2, 'assistant/message') })
    expect(s.log.map((e) => e.type)).toEqual(['session/start', 'user/message', 'assistant/message'])
    expect(logs.filter((m) => m.includes('not writing session/title'))).toHaveLength(1)
    expect(logs.filter((m) => m.includes('differs'))).toEqual([])
  })

  it('fills a gap from the host log instead of appending out of order', async () => {
    const { remote, connection, sessions } = setup()
    await connection.onConnected?.()
    remote.get('s1')!.events.push(event(2), event(3))
    connection.push('session.event', { sessionId: 's1', event: event(3) })
    await vi.waitFor(() => { expect(sessions.get('s1')!.log.length).toBe(4) })
    expect(sessions.get('s1')!.log.map((e) => (e.data as { n: number }).n)).toEqual([0, 1, 2, 3])
  })

  it('catches up after a reconnect and mirrors conversations created meanwhile', async () => {
    const { remote, connection, sessions, host } = setup()
    await connection.onConnected?.()
    remote.get('s1')!.events.push(event(2))
    remote.set('s2', { header: { id: 's2', cwd: '/srv/app' }, events: [event(0, 'session/start')] })
    await connection.onConnected?.()
    expect(sessions.get('s1')!.log.length).toBe(3)
    expect(host.created).toEqual(['s1', 's2'])
  })

  it('never takes over a session id that already exists here', async () => {
    const { connection, sessions, host } = setup()
    sessions.set('s1', { id: 's1', seq: 0, header: {}, log: [] } as never)
    await connection.onConnected?.()
    expect(host.created).toEqual([])
  })

  it('keeps the host header, with the placeholder as working directory', () => {
    expect(mirrorHeader({ id: 's', cwd: '/x', createdAt: 5 }, '/p')).toEqual({ version: 4, id: 's', cwd: '/p', createdAt: 5 })
    expect(mirrorHeader({ version: 5, id: 's' }, '/p')).toEqual({ version: 5, id: 's', cwd: '/p' })
    expect(placeholderFor('/r', 'box', '/')).toBe('/r/box/workspaces/root')
    expect(placeholderFor('/r', 'box', '/home/u/my proj')).toBe('/r/box/workspaces/home_u_my_proj')
  })

  it('tells conversations from subagents by origin, so a fork is a conversation', () => {
    expect(isConversation({ id: 'a' })).toBe(true)
    expect(isConversation({ id: 'b', parentSession: 'a', origin: 'subagent' })).toBe(false)
    expect(isConversation({ id: 'f', parentSession: 'a' })).toBe(true)
  })
})

describe('protocol framing', () => {
  it('splits frames across chunks', () => {
    const frames: Frame[] = []
    const decoder = new LineDecoder()
    const text = encode({ id: 1, result: { a: 1 } }) + encode({ event: 'x', data: 2 })
    decoder.push(text.slice(0, 7), (f) => frames.push(f))
    decoder.push(text.slice(7), (f) => frames.push(f))
    expect(frames).toEqual([{ id: 1, result: { a: 1 } }, { event: 'x', data: 2 }])
  })
})

describe('setup files', () => {
  it('adds a host to the desktop patch, keeping comments and other rows', () => {
    const text = '# my settings\n- id: ui-chat\n  config:\n    mode: !!js "process.env.X"\n'
    const once = withHost(text, { alias: 'box', socket: '/home/u/.dsh-remote/run/companion.sock' })
    expect(once).toContain('# my settings')
    expect(once).toContain('mode: !!js')
    expect(once).toMatch(/- id: dsh-remote\n\s+name: "?@natgurlain\/dsh-remote"?\n\s+config:\n\s+hosts:\n\s+- alias: box/)
    const twice = withHost(once, { alias: 'box', socket: '/new.sock' })
    expect(twice.match(/alias: box/g)?.length).toBe(1)
    expect(twice).toContain('/new.sock')
    expect(withHost('', { alias: 'a', socket: '/s' })).toContain('alias: a')
    expect(withoutHost(twice, 'box')).not.toContain('alias: box')
  })

  it('adds the companion row to the host profile patch', () => {
    const layout = hostLayout('/home/u')
    const patch = hostPatch('# models\n- id: llm-pi-ai\n  config: {}\n', layout, '0.2.2-rc.5')
    expect(patch).toContain("name: '@natgurlain/dsh-remote/host'")
    expect(patch).toContain(`socket: ${JSON.stringify(companionSocket(layout))}`)
    expect(patch).toContain('- id: llm-pi-ai')
    expect(hostPatch('# models\n[]\n', layout, '1')).not.toContain('[]')
  })
})

describe('socket paths', () => {
  it('keeps short state folders and moves long ones to a short private folder', async () => {
    const { socketDirFor } = await import('../src/connection.ts')
    expect(socketDirFor('/Users/me/.dsh/remote/box')).toBe('/Users/me/.dsh/remote/box')
    const long = `/private/tmp/${'x'.repeat(120)}/remote/box`
    const dir = socketDirFor(long)
    expect(dir.startsWith('/tmp/dsh-remote-')).toBe(true)
    expect(Buffer.byteLength(`${dir}/c.sock`)).toBeLessThan(104)
    expect(socketDirFor(long)).toBe(dir)
  })
})

describe('host folders', () => {
  it('lists folders only, hidden ones on request, and creates one', async () => {
    const { listFolders, makeFolder } = await import('../src/host-plugin.ts')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-fs-'))
    mkdirSync(join(dir, 'b')); mkdirSync(join(dir, 'a')); mkdirSync(join(dir, '.hidden')); writeFileSync(join(dir, 'file'), '')
    const listing = await listFolders(dir, false, dir)
    expect(listing.entries.map((e) => e.name)).toEqual(['a', 'b'])
    expect((await listFolders(dir, true, dir)).entries.map((e) => e.name)).toEqual(['.hidden', 'a', 'b'])
    expect(await makeFolder(dir, 'c')).toBe(join(dir, 'c'))
    await expect(makeFolder(dir, '../x')).rejects.toThrow('not a folder name')
    await expect(listFolders('relative', false)).rejects.toThrow('not an absolute path')
  })
})

describe('router', () => {
  it('maps host paths into the folder browser and back', async () => {
    const { fromVirtual, toVirtual, virtualListing } = await import('../src/router.ts')
    expect(toVirtual('/r', 'box', '/home/u')).toBe('/r/box/host/home/u')
    expect(fromVirtual('/r', ['box'], '/r/box/host/home/u')).toEqual({ alias: 'box', hostPath: '/home/u' })
    expect(fromVirtual('/r', ['box'], '/r/box/host')).toEqual({ alias: 'box', hostPath: '/' })
    expect(fromVirtual('/r', ['box'], '/r/box/hostile')).toBeUndefined()
    const l = virtualListing('/r', 'box', { path: '/home/u', parent: '/home', home: '/home/u', entries: [{ name: 'p', path: '/home/u/p' }] }, '/Users/me')
    expect(l.crumbs.map((c) => c.name)).toEqual(['This Mac', 'SSH: box', 'home', 'u'])
    expect(l.entries[0]!.path).toBe('/r/box/host/home/u/p')
    expect(l.home).toBe('/r/box/host/home/u')
  })

  it('sends a host conversation\'s commands to the host and keeps local ones local', async () => {
    const { Router } = await import('../src/router.ts')
    class Controller {
      prompt(request: unknown) { return { local: request } }
      cancel(request: unknown) { return { local: request } }
      create(request: unknown) { return { local: request } }
      selectModel() { return 'local' }
      updateQueue() { return 'local' }
      rename() { return 'local' }
      fork() { return 'local' }
    }
    const controller = new Controller()
    const request = vi.fn(async (method: string, params: unknown) => ({ method, params }))
    const mirror = { owns: (id: string) => id === 'remote-1', folderOf: () => undefined } as never
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request } as never }], () => undefined)
    router.routeSessions(controller)
    expect(await controller.prompt({ sessionId: 'local-1' })).toEqual({ local: { sessionId: 'local-1' } })
    expect(await controller.prompt({ sessionId: 'remote-1', content: [{ type: 'text', text: 'hi' }] })).toEqual({ method: 'session.prompt', params: { sessionId: 'remote-1', content: [{ type: 'text', text: 'hi' }] } })
    expect(await controller.prompt({ sessionId: 'remote-1', content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }] })).toEqual({ method: 'session.prompt', params: { sessionId: 'remote-1', content: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }] } })
    await expect(controller.prompt({ sessionId: 'remote-1', content: [{ type: 'file', receiptId: 'gone' }] })).rejects.toThrow('no longer staged')
    expect(await controller.cancel({ sessionId: 'remote-1' })).toEqual({ method: 'session.cancel', params: { sessionId: 'remote-1' } })
    router.dispose()
    expect(controller.prompt({ sessionId: 'remote-1' })).toEqual({ local: { sessionId: 'remote-1' } })
  })

  it('forks a host conversation on the host and mirrors the fork before the app opens it', async () => {
    const { Router } = await import('../src/router.ts')
    class Controller { fork() { return 'local' } }
    const controller = new Controller() as unknown as { fork(request: unknown): Promise<unknown> }
    const adopted: string[] = []
    const request = vi.fn(async (method: string) => method === 'session.fork' ? { sessionId: 'remote-2' } : null)
    const mirror = { owns: (id: string) => id === 'remote-1', adopt: async (id: string) => { adopted.push(id) } } as never
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request } as never }], () => undefined)
    router.routeSessions(controller)
    expect(await controller.fork({ sessionId: 'remote-1', atSeq: 7 })).toEqual({ sessionId: 'remote-2' })
    expect(request).toHaveBeenCalledWith('session.fork', { sessionId: 'remote-1', atSeq: 7 })
    expect(adopted).toEqual(['remote-2'])
    expect(await controller.fork({ sessionId: 'local-1' })).toBe('local')
    router.dispose()
  })

  it('says why a host refuses a model it does not have', async () => {
    const { Router } = await import('../src/router.ts')
    class Controller { selectModel() { return 'local' } }
    const controller = new Controller() as unknown as { selectModel(request: unknown): Promise<unknown> }
    const request = vi.fn(async () => { throw new Error('Select an available model before sending a message.') })
    const mirror = { owns: (id: string) => id === 'remote-1' } as never
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request } as never }], () => undefined)
    router.routeSessions(controller)
    await expect(controller.selectModel({ sessionId: 'remote-1', provider: 'deepseek', model: 'V4' })).rejects.toThrow('box has no deepseek / V4')
    router.dispose()
  })

  it('turns uploads staged here into what the host admits', async () => {
    const { Router } = await import('../src/router.ts')
    const request = vi.fn(async (method: string) => method === 'session.upload' ? { receiptId: 'host-r1' } : null)
    const host = { alias: 'box', mirror: {} as never, connection: { request } as never }
    const router = new Router('/r', [host], () => undefined, async (_s, id) => id === 'img'
      ? { kind: 'image', mediaType: 'image/png', data: 'AA==', name: 'a.png' }
      : { kind: 'file', name: 'notes.txt', data: 'aGk=' })
    const content = await router.portable(host, 's', [{ type: 'text', text: 'see' }, { type: 'file', receiptId: 'img' }, { type: 'file', receiptId: 'doc' }])
    expect(content).toEqual([{ type: 'text', text: 'see' }, { type: 'image', mediaType: 'image/png', data: 'AA==', name: 'a.png' }, { type: 'file', receiptId: 'host-r1' }])
    expect(request).toHaveBeenCalledWith('session.upload', { sessionId: 's', name: 'notes.txt', data: 'aGk=' })
  })
})

describe('this app\'s plugins and host conversations', () => {
  const mirror = { owns: (id: string) => id === 'remote-1' } as never

  it('keeps the title service from writing into a mirror', async () => {
    const { Router } = await import('../src/router.ts')
    const calls: string[] = []
    class Titles {
      onUserMessage(session: { id: string }) { calls.push(`user ${session.id}`); return 'local' }
      onRequestHeader(session: { id: string }) { calls.push(`header ${session.id}`); return 'local' }
    }
    const titles = new Titles()
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request: vi.fn() } as never }], () => undefined)
    router.routeTitles(titles)
    expect(titles.onUserMessage({ id: 'remote-1' })).toBeUndefined()
    expect(titles.onRequestHeader({ id: 'remote-1' })).toBeUndefined()
    expect(titles.onUserMessage({ id: 'local-1' })).toBe('local')
    expect(calls).toEqual(['user local-1'])
    router.dispose()
    expect(titles.onRequestHeader({ id: 'remote-1' })).toBe('local')
  })

  it('sends goal changes to the host, reads the mirror, and never lets this app drive them', async () => {
    const { Router } = await import('../src/router.ts')
    const local: string[] = []
    class Goals {
      get(agent: { id: string }) { return { owner: agent.id } }
      create(agent: { id: string }) { local.push(`create ${agent.id}`); return 'local' }
      remoteExportCreate(agent: { id: string }) { local.push(`remote create ${agent.id}`); return 'local' }
      edit(agent: { id: string }) { local.push(`edit ${agent.id}`); return 'local' }
      pause(agent: { id: string }) { local.push(`pause ${agent.id}`); return 'local' }
      resume() { return 'local' }
      complete() { return 'local' }
      clear() { return 'local' }
      disarm(agent: { id: string }) { local.push(`disarm ${agent.id}`) }
      block(agent: { id: string }) { local.push(`block ${agent.id}`) }
    }
    const goals = new Goals()
    const request = vi.fn(async (_method: string, params: { method: string }) => ({ host: params.method }))
    const connection = { state: 'connected', request, on: () => () => undefined, onState: () => () => undefined }
    const router = new Router('/r', [{ alias: 'box', mirror, connection: connection as never }], () => undefined)
    router.routeGoals(goals)
    const remote = { id: 'remote-1' }
    expect(goals.get(remote)).toEqual({ owner: 'remote-1' })
    expect(await (goals.edit as (...a: unknown[]) => unknown)(remote, { id: 'g', revision: 2 }, { objective: 'x' })).toEqual({ host: 'edit' })
    expect(request).toHaveBeenCalledWith('goal.call', { sessionId: 'remote-1', method: 'edit', args: [{ id: 'g', revision: 2 }, { objective: 'x' }] })
    expect(await (goals.remoteExportCreate as (...a: unknown[]) => unknown)(remote, { objective: 'y' })).toEqual({ host: 'create' })
    goals.disarm(remote)
    goals.block(remote)
    expect(local).toEqual([])
    expect(goals.pause({ id: 'local-1' })).toBe('local')
    goals.disarm({ id: 'local-1' })
    expect(local).toEqual(['pause local-1', 'disarm local-1'])
    router.dispose()
  })

  it('turns agent teamwork on for a host conversation on the host', async () => {
    const { Router } = await import('../src/router.ts')
    const local: unknown[] = []
    class Teams { async setEnabled(agent: { id: string }, enabled: boolean) { local.push([agent.id, enabled]) } }
    const teams = new Teams()
    const request = vi.fn(async () => null)
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request } as never }], () => undefined)
    router.routeTeams(teams)
    await teams.setEnabled({ id: 'remote-1' }, true)
    expect(request).toHaveBeenCalledWith('team.setEnabled', { sessionId: 'remote-1', enabled: true })
    await teams.setEnabled({ id: 'local-1' }, true)
    expect(local).toEqual([['local-1', true]])
    // What the host refuses reaches the switch as an error instead of silence.
    request.mockRejectedValueOnce(new Error('change Team mode from the root Session'))
    await expect(teams.setEnabled({ id: 'remote-1' }, false)).rejects.toThrow('root Session')
    router.dispose()
  })

  it('shows the host\'s goal activation without arming this app\'s driver', async () => {
    const { Router } = await import('../src/router.ts')
    const emitted: unknown[] = []
    const local: string[] = []
    class Goals {
      ctx = { emit: (_name: string, payload: unknown) => { emitted.push(payload) } }
      get(agent: { id: string }) { return { id: 'g', revision: 2, activation: 'disarmed', owner: agent.id } }
      setActivation(session: { id: string }, activation: string) { local.push(`${session.id} ${activation}`) }
    }
    const goals = new Goals()
    const pushes = new Map<string, (data: unknown) => void>()
    const states: Array<(state: string) => void> = []
    const request = vi.fn(async () => ({ id: 'g', revision: 2, activation: 'armed', objective: 'x' }))
    const connection = { state: 'connected', request, on: (event: string, listener: (data: unknown) => void) => { pushes.set(event, listener); return () => undefined }, onState: (l: (s: string) => void) => { states.push(l); return () => undefined } }
    const router = new Router('/r', [{ alias: 'box', mirror, connection: connection as never }], () => undefined)
    router.routeGoals(goals)
    // The driver's read stays disarmed; the goal bar hears the host's activation.
    expect(goals.get({ id: 'remote-1' }).activation).toBe('disarmed')
    await vi.waitFor(() => { expect(emitted).toEqual([{ sessionId: 'remote-1', goal: { id: 'g', revision: 2, activation: 'armed' } }]) })
    expect(request).toHaveBeenCalledWith('goal.call', { sessionId: 'remote-1', method: 'get', args: [] })
    // The local service's "disarmed after a mirrored change" is dropped for host conversations only.
    goals.setActivation({ id: 'remote-1' }, 'disarmed')
    goals.setActivation({ id: 'local-1' }, 'armed')
    expect(local).toEqual(['local-1 armed'])
    pushes.get('goal.activation')!({ sessionId: 'remote-1', goal: { id: 'g', revision: 3, activation: 'disarmed' } })
    expect(emitted.at(-1)).toEqual({ sessionId: 'remote-1', goal: { id: 'g', revision: 3, activation: 'disarmed' } })
    // After a reconnect (the host restarted), the activation is read again.
    states[0]!('connected')
    await vi.waitFor(() => { expect(request).toHaveBeenCalledTimes(2) })
    router.dispose()
  })

  it('lists and runs a host conversation\'s slash commands on the host', async () => {
    const { Router } = await import('../src/router.ts')
    class Commands { async execute() { return 'local' } list() { return ['local'] } }
    const commands = new Commands() as unknown as { execute(agent: unknown, line: string, attachments: unknown[], signal: AbortSignal): Promise<unknown> }
    const request = vi.fn(async () => ({ commandId: 'c1', result: { kind: 'success', text: 'Goal resumed' } }))
    const router = new Router('/r', [{ alias: 'box', mirror, connection: { request } as never }], () => undefined)
    router.routeCommands(commands)
    const signal = new AbortController().signal
    expect(await commands.execute({ id: 'remote-1' }, '/goal resume', [], signal)).toEqual({ commandId: 'c1', result: { kind: 'success', text: 'Goal resumed' } })
    expect(request).toHaveBeenCalledWith('command.execute', { sessionId: 'remote-1', line: '/goal resume', attachments: [] })
    expect(await commands.execute({ id: 'local-1' }, '/goal', [], signal)).toBe('local')
    const lister = commands as unknown as { list(agent: unknown): unknown }
    expect(lister.list({ id: 'local-1' })).toEqual(['local'])
    await lister.list({ id: 'remote-1' })
    expect(request).toHaveBeenLastCalledWith('command.list', { sessionId: 'remote-1' })
    router.dispose()
  })

  it('refuses goal rounds on a host conversation\'s stand-in', async () => {
    const { RemoteAgent } = await import('../src/remote-agent.ts')
    const request = vi.fn(async () => null)
    const agent = new RemoteAgent({ id: 'remote-1' } as never, { request } as never, false, () => undefined, {})
    expect(() => { agent.followup({ content: [{ type: 'text', text: 'round' }], source: { kind: 'goal', round: 1 } }) }).toThrow('run on the host')
    agent.followup({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('approvals and questions', () => {
  it('relays a host request to the app and back, withdraws it on abort, and replays what waits', async () => {
    const { InteractionRelay, InteractionAborted } = await import('../src/interactions.ts')
    const pushed: Array<[string, unknown]> = []
    let connected = false
    const relay = new InteractionRelay((event, data) => { pushed.push([event, data]) }, () => connected)
    expect(relay.ask({ kind: 'approval', sessionId: 's', toolName: 'bash' })).toBeUndefined()
    connected = true
    const waiting = relay.ask({ kind: 'approval', sessionId: 's', toolName: 'bash' })!
    const id = (pushed[0]![1] as { id: string }).id
    expect(relay.open().map((r) => r.id)).toEqual([id])
    expect(relay.answer({ id, outcome: 'allowed-once' })).toBe(true)
    expect(await waiting).toEqual({ id, outcome: 'allowed-once' })
    expect(pushed.at(-1)).toEqual(['interaction.cancel', { id }])
    expect(relay.answer({ id, outcome: 'rejected' })).toBe(false)
    const controller = new AbortController()
    const stopped = relay.ask({ kind: 'questions', sessionId: 's', questions: [{ id: 'q', question: '?' }] }, controller.signal)!
    controller.abort()
    await expect(stopped).rejects.toBeInstanceOf(InteractionAborted)
    expect(pushed.at(-1)![0]).toBe('interaction.cancel')
    expect(relay.size).toBe(0)
  })

  it('shows a host approval as DSH\'s approval card and maps the answer', async () => {
    const { approvalQuestion, approvalOutcome } = await import('../src/interactions.ts')
    const q = approvalQuestion('box', { id: 'r', sessionId: 's', kind: 'approval', toolName: 'bash', reason: 'rm -rf build' }) as { options: Array<{ label: string }>; intent: { approve: string; reject: string }; detail: string }
    expect(q.options.map((o) => o.label)).toEqual([q.intent.approve, q.intent.reject])
    expect(q.detail).toBe('rm -rf build')
    expect(approvalOutcome({ answers: [{ id: 'approval', selected: ['Allow'] }] })).toBe('allowed-once')
    expect(approvalOutcome({ answers: [{ id: 'approval', selected: ['Reject'] }] })).toBe('rejected')
  })

  it('answers through the app\'s question card on the conversation\'s stand-in agent', async () => {
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/w' }, events: [event(0, 'session/start')] }]])
    const connection = fakeConnection(remote)
    const answers: unknown[] = []
    connection.request.mockImplementation((async (method: string, params: { sessionId?: string }) => {
      if (method === 'interaction.answer') { answers.push(params); return { accepted: true } }
      if (method === 'sessions.list') return [...remote.values()].map((s) => ({ id: s.header.id, header: s.header, live: true, running: false }))
      return { events: remote.get(params.sessionId!)!.events, inheritedEventCount: 0 }
    }) as never)
    const { host } = fakeStore()
    const asked: unknown[] = []
    const entered: unknown[] = []
    const withAgents: MirrorHost = { ...host, agents: { enter: (a: never) => { entered.push(a); return () => undefined } }, ask: async (request) => { asked.push(request); return { answers: [{ id: 'approval', selected: ['Allow'] }] } } }
    const mirror = new Mirror('box', root2(), connection as never, withAgents)
    await connection.onConnected?.()
    await mirror.show({ id: 'r1', sessionId: 's1', kind: 'approval', toolName: 'bash' })
    expect((asked[0] as { agent: unknown }).agent).toBe(entered[0])
    expect(answers).toEqual([{ id: 'r1', outcome: 'allowed-once' }])
    await mirror.show({ id: 'r2', sessionId: 'unknown', kind: 'questions', questions: [{ id: 'q', question: '?' }] })
    expect(answers[1]).toMatchObject({ id: 'r2', error: expect.stringContaining('not shown') })
  })
})

function root2(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-remote-mirror2-'))
}

describe('mirror log integrity', () => {
  it('keeps the host\'s log seq for seq: no local resume marker takes the next host event\'s seq', async () => {
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/w' }, events: [event(0), event(1, 'agent/inbox/spliced')] }]])
    const connection = fakeConnection(remote)
    const { host, sessions } = fakeStore()
    const mirror = new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host)
    await mirror.sync()
    const local = sessions.get('s1')!
    expect(local.seq).toBe(2)
    // The host's next event lands at its own seq (before the fix it was dropped as already seen).
    connection.push('session.event', { sessionId: 's1', event: event(2, 'agent/inbox/spliced') })
    expect(local.log.map((e) => e.type)).toEqual(['user/message', 'agent/inbox/spliced', 'agent/inbox/spliced'])
    // Only the mirror's own restore was affected: other sessions keep DSH's marker.
    expect(new FakeSession('other', {}, [event(0)]).log.map((e) => e.type)).toEqual(['user/message', 'session/end-seed'])
  })

  it('keeps a resume marker the host itself recorded', async () => {
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/w' }, events: [event(0), event(1, 'session/end-seed')] }]])
    const connection = fakeConnection(remote)
    const { host, sessions } = fakeStore()
    await new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host).sync()
    expect(sessions.get('s1')!.log.map((e) => e.type)).toEqual(['user/message', 'session/end-seed'])
  })

  it('catches up on a push that arrived while the mirror was loading', async () => {
    const remote = new Map([['s1', { header: { id: 's1', cwd: '/w' }, events: [event(0)] }]])
    const connection = fakeConnection(remote)
    const { host, sessions } = fakeStore()
    const mirror = new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host)
    // The host appends and pushes while its reply to the mirror's read is on the way.
    const read = connection.request.getMockImplementation()!
    connection.request.mockImplementationOnce(async (method, params) => {
      const reply = await read(method, params)
      remote.get('s1')!.events.push(event(1, 'turn/end'))
      connection.push('session.event', { sessionId: 's1', event: event(1, 'turn/end') })
      return reply
    })
    const loading = mirror.ensure({ id: 's1', header: { id: 's1', cwd: '/w' }, running: true } as never)
    await loading
    await vi.waitFor(() => { expect(sessions.get('s1')?.log.map((e) => e.type)).toEqual(['user/message', 'turn/end']) })
  })
})

describe('a chat the host cannot read', () => {
  it('is skipped on reconnect instead of failing the connection', async () => {
    const remote = new Map([
      ['bad', { header: { id: 'bad', cwd: '/w', createdAt: 1 }, events: [event(0)] }],
      ['good', { header: { id: 'good', cwd: '/w', createdAt: 2 }, events: [event(0)] }],
    ])
    const connection = fakeConnection(remote)
    const { host, sessions } = fakeStore()
    const mirror = new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host)
    await mirror.sync()
    remote.get('good')!.events.push(event(1, 'turn/end'))
    const read = connection.request.getMockImplementation()!
    connection.request.mockImplementation(async (method, params) => {
      if (method === 'session.read' && params.sessionId === 'bad') throw new Error('failed to read stored session bad')
      return read(method, params)
    })
    // The reconnect handshake runs sync(); before the fix the bad chat threw out of it.
    await expect(mirror.sync()).resolves.toBeUndefined()
    expect(sessions.get('good')!.log.map((e) => e.type)).toEqual(['user/message', 'turn/end'])
  })
})

describe('workspace grouping after a restart', () => {
  /** Like DSH's workspace registry: stored members, checked against the headers it indexed; every change prunes the rest. */
  function registryAfterRestart(stored: string[]) {
    let record = [...stored]
    const indexed = new Set<string>()
    const prune = (ids: string[]) => ids.filter((id) => indexed.has(id))
    return {
      get sessionIds() { return prune(record) },
      index: (id: string) => { indexed.add(id) },
      attachSession: vi.fn(async (id: string) => {
        if (!record.includes(id)) { indexed.add(id); record = [id, ...record] }
        record = prune(record)
      }),
    }
  }

  it('keeps the user\'s order of host conversations across a restart', async () => {
    const remote = new Map([
      ['a', { header: { id: 'a', cwd: '/w', createdAt: 1 }, events: [event(0)] }],
      ['b', { header: { id: 'b', cwd: '/w', createdAt: 2 }, events: [event(0)] }],
      ['c', { header: { id: 'c', cwd: '/w', createdAt: 3 }, events: [event(0)] }],
    ])
    const connection = fakeConnection(remote)
    const { host } = fakeStore()
    // Dragged into a, c, b before the restart.
    const workspace = registryAfterRestart(['a', 'c', 'b'])
    const indexHeaders = vi.fn(async (headers: readonly unknown[]) => { for (const header of headers as Array<{ id: string }>) workspace.index(header.id) })
    host.workspaceRegistry = { create: vi.fn(async () => workspace), indexHeaders }
    await new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host).sync()
    expect(workspace.sessionIds).toEqual(['a', 'c', 'b'])
    expect(indexHeaders).toHaveBeenCalledTimes(3)
  })

  it('has the app show a workspace again when its host conversations were already members', async () => {
    const remote = new Map([
      ['a', { header: { id: 'a', cwd: '/w', createdAt: 1 }, events: [event(0)] }],
      ['b', { header: { id: 'b', cwd: '/w', createdAt: 2 }, events: [event(0)] }],
    ])
    const connection = fakeConnection(remote)
    const { host } = fakeStore()
    // As DSH: a write that changes nothing stored announces nothing; any other write announces the workspace.
    const announced: string[] = []
    let record = { title: 'box · w', sessionIds: ['b', 'a'] }
    const workspace = {
      get title() { return record.title },
      get sessionIds() { return record.sessionIds },
      attachSession: vi.fn(async (id: string) => {
        if (record.sessionIds.includes(id)) return
        record = { ...record, sessionIds: [id, ...record.sessionIds] }
        announced.push(record.title)
      }),
      setTitle: vi.fn(async (title: string) => { record = { ...record, title }; announced.push(title) }),
    }
    host.workspaceRegistry = { create: vi.fn(async () => workspace) }
    await new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host).sync()
    // Both were members already: attaching them announced nothing, so the app would keep them ungrouped.
    expect(workspace.attachSession).toHaveBeenCalledTimes(2)
    expect(announced).toEqual(['box · w'])
    expect(record).toEqual({ title: 'box · w', sessionIds: ['b', 'a'] })
  })

  it('keeps every mirrored conversation in its workspace, newest on top', async () => {
    const remote = new Map([
      ['old', { header: { id: 'old', cwd: '/w', createdAt: 1 }, events: [event(0)] }],
      ['new', { header: { id: 'new', cwd: '/w', createdAt: 2 }, events: [event(0)] }],
    ])
    const connection = fakeConnection(remote)
    const { host } = fakeStore()
    const workspace = registryAfterRestart(['new', 'old'])
    host.workspaceRegistry = { create: vi.fn(async () => workspace) }
    await new Mirror('box', mkdtempSync(join(tmpdir(), 'm-')), connection as never, host).sync()
    expect(workspace.sessionIds).toEqual(['new', 'old'])
  })
})
