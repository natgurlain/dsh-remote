import { describe, expect, it, vi } from 'vitest'
import { codeOf, parentOf, parseListening } from '../src/host-panels.ts'
import { forwardSpec, PathMap, PortForwarder, RemoteSubprocess, TerminalHub } from '../src/panels.ts'
import { fromWire, toWire } from '../src/protocol.ts'
import { Router } from '../src/router.ts'

type Listener = (data: never) => void

/** A host connection double: requests go to `answer`, tests push events and change state. */
function fakeConnection(answer: (method: string, params: Record<string, unknown>) => unknown) {
  const listeners = new Map<string, Set<Listener>>()
  const states = new Set<(state: string) => void>()
  return {
    state: 'connected',
    generation: 1,
    on(event: string, listener: Listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => { set.delete(listener) }
    },
    onState(listener: (state: string) => void) { states.add(listener); return () => { states.delete(listener) } },
    request: vi.fn(async (method: string, params: Record<string, unknown>) => answer(method, params)),
    portForward: vi.fn(async (_op: string, _spec: string) => undefined),
    push(event: string, data: unknown) { for (const l of listeners.get(event) ?? []) l(data as never) },
    setState(state: string) { this.state = state; for (const l of states) l(state) },
  }
}

describe('paths of host conversations', () => {
  it('maps the placeholder to the host folder and back, and nothing else', () => {
    const map = new PathMap('/r/box/workspaces/home_u_app', '/home/u/app')
    expect(map.toRemote('/r/box/workspaces/home_u_app')).toBe('/home/u/app')
    expect(map.toRemote('/r/box/workspaces/home_u_app/src/a.ts')).toBe('/home/u/app/src/a.ts')
    expect(map.toRemote('src/a.ts')).toBe('src/a.ts')
    expect(map.toRemote('/r/box/workspaces/home_u_apple')).toBe('/r/box/workspaces/home_u_apple')
    expect(map.toLocal('/home/u/app/src/a.ts')).toBe('/r/box/workspaces/home_u_app/src/a.ts')
    expect(map.toLocal('/etc/hosts')).toBe('/etc/hosts')
    expect(map.results({ absolutePath: '/home/u/app/x', nested: [{ change: { absolutePath: '/home/u/app/y' } }], cwd: '/home/u/app', text: '/home/u/app' }))
      .toEqual({ absolutePath: '/r/box/workspaces/home_u_app/x', nested: [{ change: { absolutePath: '/r/box/workspaces/home_u_app/y' } }], cwd: '/r/box/workspaces/home_u_app', text: '/home/u/app' })
  })

  it('carries bytes through JSON', () => {
    const value = { data: new Uint8Array([0, 1, 255]), n: 1, skip: undefined }
    const back = fromWire(JSON.parse(JSON.stringify(toWire(value)))) as { data: Uint8Array; n: number }
    expect([...back.data]).toEqual([0, 1, 255])
    expect(back.n).toBe(1)
    expect('skip' in back).toBe(false)
  })
})

describe('file panels', () => {
  function setup(answer: (method: string, params: Record<string, unknown>) => unknown) {
    class RemoteError extends Error {
      constructor(readonly code: string, message: string, readonly details: Record<string, unknown>) { super(message) }
    }
    class WorkspaceFiles {
      async list(_scope: unknown, path: string) {
        if (path === '/') throw new RemoteError('workspace-file/outside-workspace', 'outside', {})
        return { local: true }
      }
      async read() { return { local: true } }
      async readBytes() { return { local: true } }
      async stat() { return { local: true } }
      async *changes() { yield { local: true } }
    }
    const connection = fakeConnection(answer)
    const mirror = { owns: (id: string) => id === 'remote-1', remoteCwdOf: (id: string) => id === 'remote-1' ? '/home/u/app' : undefined, placeholder: () => '/r/box/workspaces/home_u_app' }
    const router = new Router('/r', [{ alias: 'box', mirror: mirror as never, connection: connection as never }], () => undefined)
    const files = new WorkspaceFiles()
    router.routeFiles(files)
    return { router, files, connection, RemoteError }
  }

  it('reads, lists and stats a host conversation\'s files on the host, in its paths', async () => {
    const { router, files, connection } = setup((method, params) => {
      if (method !== 'files.call') throw new Error(method)
      if (params.method === 'readBytes') return { absolutePath: '/home/u/app/a.png', data: { $bytes: 'AAE=' } }
      return { absolutePath: '/home/u/app/src/a.ts', args: params.args }
    })
    const signal = AbortSignal.timeout(1_000)
    expect(await files.stat({ sessionId: 'local-1' } as never, 'x' as never)).toEqual({ local: true })
    const stat = await (files.stat as (...a: unknown[]) => Promise<unknown>)({ sessionId: 'remote-1' }, '/r/box/workspaces/home_u_app/src/a.ts', signal)
    expect(stat).toEqual({ absolutePath: '/r/box/workspaces/home_u_app/src/a.ts', args: ['/home/u/app/src/a.ts'] })
    const bytes = await (files.readBytes as (...a: unknown[]) => Promise<{ data: Uint8Array }>)({ sessionId: 'remote-1' }, 'a.png', { baseFile: '/r/box/workspaces/home_u_app/README.md' }, signal)
    expect([...bytes.data]).toEqual([0, 1])
    expect(connection.request).toHaveBeenLastCalledWith('files.call', { sessionId: 'remote-1', method: 'readBytes', args: ['a.png', { baseFile: '/home/u/app/README.md' }] })
    router.dispose()
    expect(await (files.stat as (...a: unknown[]) => Promise<unknown>)({ sessionId: 'remote-1' }, 'x')).toEqual({ local: true })
  })

  it('rebuilds the host\'s errors as the app\'s own remote errors', async () => {
    const { files, RemoteError } = setup(() => { throw Object.assign(new Error('no entry at "x"'), { code: 'workspace-file/not-found' }) })
    const failure = await (files.stat as (...a: unknown[]) => Promise<unknown>)({ sessionId: 'remote-1' }, 'x').catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as { code: string }).code).toBe('workspace-file/not-found')
  })

  it('follows changes on the host and stops the watch when the app does', async () => {
    const { files, connection } = setup((method) => method === 'files.watch' ? { watchId: 'w1' } : null)
    const abort = new AbortController()
    const frames = (files.changes as (...a: unknown[]) => AsyncGenerator<unknown>)({ sessionId: 'remote-1' }, '/r/box/workspaces/home_u_app', abort.signal)
    const first = frames.next()
    await vi.waitFor(() => { expect(connection.request).toHaveBeenCalledWith('files.watch', { sessionId: 'remote-1', path: '/home/u/app' }) })
    connection.push('files.change', { watchId: 'w1', frame: { kind: 'ready' } })
    connection.push('files.change', { watchId: 'other', frame: { kind: 'ready' } })
    expect((await first).value).toEqual({ kind: 'ready' })
    const second = frames.next()
    connection.push('files.change', { watchId: 'w1', frame: { kind: 'change', change: { absolutePath: '/home/u/app/b', absent: true } } })
    expect((await second).value).toEqual({ kind: 'change', change: { absolutePath: '/r/box/workspaces/home_u_app/b', absent: true } })
    const third = frames.next()
    abort.abort()
    expect((await third).done).toBe(true)
    expect(connection.request).toHaveBeenCalledWith('files.unwatch', { watchId: 'w1' })
  })

  it('ends a watch with an error when the connection drops (the app reconnects it)', async () => {
    const { files, connection } = setup((method) => method === 'files.watch' ? { watchId: 'w1' } : null)
    const frames = (files.changes as (...a: unknown[]) => AsyncGenerator<unknown>)({ sessionId: 'remote-1' }, '/r/box/workspaces/home_u_app')
    const first = frames.next()
    await vi.waitFor(() => { expect(connection.request).toHaveBeenCalled() })
    connection.setState('reconnecting')
    await expect(first).rejects.toThrow('lost')
  })

  it('takes @-mentions and the changes view from the host', async () => {
    const connection = fakeConnection((method, params) => {
      if (method === 'files.references') return [{ path: `src/${String(params.query)}`, kind: 'file' }]
      if (method === 'changes.summary') return { turn: 3, cwd: '/home/u/app', files: [] }
      if (method === 'changes.diff') return { kind: 'binary', path: 'a.bin' }
      throw new Error(method)
    })
    const mirror = { owns: (id: string) => id === 'remote-1', remoteCwdOf: () => '/home/u/app', placeholder: () => '/r/box/workspaces/home_u_app' }
    const router = new Router('/r', [{ alias: 'box', mirror: mirror as never, connection: connection as never }], () => undefined)
    class References { async list() { return ['local'] } }
    const references = new References()
    router.routeFileReferences(references)
    expect(await (references.list as (...a: unknown[]) => Promise<unknown>)({ id: 'remote-1', session: { id: 'remote-1' } }, 'a.ts')).toEqual([{ path: 'src/a.ts', kind: 'file' }])
    expect(await (references.list as (...a: unknown[]) => Promise<unknown>)({ id: 'local-1' }, 'a.ts')).toEqual(['local'])

    const changes = { summary: (_id: string, _seq: number): unknown => 'local', diff: async (): Promise<unknown> => 'local' }
    router.routeChanges(changes)
    expect(changes.summary('local-1', 5)).toBe('local')
    expect(changes.summary('remote-1', 5)).toBeUndefined()
    router.noteEvent('box', 'remote-1', { type: 'workspace/changes', seq: 7 })
    await vi.waitFor(() => { expect(changes.summary('remote-1', 7)).toEqual({ turn: 3, cwd: '/r/box/workspaces/home_u_app', files: [] }) })
    expect(await changes.diff('remote-1' as never, 7 as never, 0 as never)).toEqual({ kind: 'binary', path: 'a.bin' })
  })
})

describe('terminals on the host', () => {
  it('runs the PTY on the host and streams its output, even output that beats the spawn reply', async () => {
    const connection = fakeConnection((method) => {
      if (method === 'term.spawn') {
        connection.push('term.output', { terminalId: 't1', data: Buffer.from('early ').toString('base64') })
        return { terminalId: 't1', pid: 42 }
      }
      if (method === 'term.activity') throw new Error('gone')
      return null
    })
    const hub = new TerminalHub(connection as never)
    const subprocess = new RemoteSubprocess(connection as never, hub, 'remote-1')
    const handle = await subprocess.spawnTerminal({ argv: ['/bin/bash', '-l'], cwd: '/home/u/app', cols: 80, rows: 24, terminalType: 'xterm-256color', env: { DSH_SESSION_ID: 'x' } }) as {
      pid: number; output: NodeJS.ReadableStream; done: Promise<unknown>; write(d: string): Promise<void>; inspectActivity(): Promise<unknown>
    }
    expect(connection.request).toHaveBeenCalledWith('term.spawn', { argv: ['/bin/bash', '-l'], cwd: '/home/u/app', cols: 80, rows: 24, terminalType: 'xterm-256color', env: { DSH_SESSION_ID: 'remote-1' } })
    expect(handle.pid).toBe(42)
    const chunks: string[] = []
    handle.output.on('data', (c: Buffer) => { chunks.push(c.toString()) })
    connection.push('term.output', { terminalId: 't1', data: Buffer.from('late').toString('base64') })
    await handle.write('ls\r')
    expect(connection.request).toHaveBeenCalledWith('term.write', { terminalId: 't1', data: 'ls\r' })
    expect(await handle.inspectActivity()).toEqual({ state: 'unknown', revision: 0 })
    connection.push('term.exit', { terminalId: 't1', exitCode: 0, signal: null })
    expect(await handle.done).toEqual({ exitCode: 0, signal: null })
    expect(chunks.join('')).toBe('early late')
  })

  it('fails the terminal when the connection drops, and reports a missing shell as DSH does', async () => {
    const connection = fakeConnection((method) => {
      if (method === 'term.spawn') return { terminalId: 't2', pid: 1 }
      // Shaped like DSH's SubprocessExecutableNotFoundError, sent with the code the host's companion takes from it.
      if (method === 'term.which') throw Object.assign(new Error('fish not found'), { code: codeOf(Object.assign(new Error('x'), { name: 'SubprocessExecutableNotFoundError', code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })) })
      return null
    })
    const hub = new TerminalHub(connection as never)
    const subprocess = new RemoteSubprocess(connection as never, hub, 's')
    await expect(subprocess.resolveExecutable('fish')).rejects.toMatchObject({ name: 'SubprocessExecutableNotFoundError' })
    const handle = await subprocess.spawnTerminal({ argv: ['sh'], cwd: '/', cols: 80, rows: 24, terminalType: 'xterm' }) as { done: Promise<unknown> }
    connection.setState('reconnecting')
    await expect(handle.done).rejects.toThrow('lost')
  })

  it('swaps the terminal controller\'s execution environment for host conversations only', () => {
    class Controller {
      execution(agent: { id: string }) { return { subprocess: 'local', sandboxPolicy: 'policy', workingDirectory: 'local', agent: agent.id } }
    }
    const controller = new Controller()
    const connection = fakeConnection(() => null)
    const mirror = { owns: (id: string) => id === 'remote-1', remoteCwdOf: () => '/home/u/app', placeholder: () => '/p' }
    const router = new Router('/r', [{ alias: 'box', mirror: mirror as never, connection: connection as never, terminals: new TerminalHub(connection as never) }], () => undefined)
    router.routeTerminal(controller)
    expect(controller.execution({ id: 'local-1' }).subprocess).toBe('local')
    const remote = controller.execution({ id: 'remote-1' }) as unknown as { subprocess: unknown; sandboxPolicy: unknown; workingDirectory: { get(): string } }
    expect(remote.subprocess).toBeInstanceOf(RemoteSubprocess)
    expect(remote.sandboxPolicy).toBe('policy')
    expect(remote.workingDirectory.get()).toBe('/home/u/app')
  })
})

describe('ports', () => {
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n'
  const row = (addr: string, port: number, st: string, uid: number, inode: string) =>
    `   0: ${addr}:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  ${String(uid)}        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`

  it('finds the user\'s listening ports on loopback or any address', () => {
    const v4 = header + row('0100007F', 5173, '0A', 1000, '11') + row('00000000', 8000, '0A', 1000, '12') + row('0100007F', 3000, '0A', 0, '13')
      + row('0100007F', 9999, '01', 1000, '14') + row('0100007F', 80, '0A', 1000, '15') + row('0200A8C0', 6000, '0A', 1000, '16')
    expect(parseListening(v4, 1000, false)).toEqual([{ port: 5173, address: '127.0.0.1', inode: '11' }, { port: 8000, address: '127.0.0.1', inode: '12' }])
    const v6 = header + row('00000000000000000000000001000000', 5174, '0A', 1000, '21') + row('00000000000000000000000000000000', 5175, '0A', 1000, '22')
    expect(parseListening(v6, 1000, true)).toEqual([{ port: 5174, address: '::1', inode: '21' }, { port: 5175, address: '127.0.0.1', inode: '22' }])
    expect(forwardSpec({ port: 5174, address: '::1' })).toBe('localhost:5174:[::1]:5174')
    expect(parentOf('123 (node (vite) x) S 77 123 1 0')).toBe(77)
  })

  it('forwards new ports to the same port here, skips busy ones, and drops closed ones', async () => {
    const connection = fakeConnection(() => null)
    const log = vi.fn()
    const forwarder = new PortForwarder('box', connection as never, log, async (port) => port !== 8888)
    await forwarder.reconcile([{ port: 5173, address: '127.0.0.1' }, { port: 8888, address: '127.0.0.1' }])
    expect(forwarder.ports).toEqual([5173])
    expect(connection.portForward).toHaveBeenCalledWith('forward', 'localhost:5173:127.0.0.1:5173')
    expect(log).toHaveBeenCalledWith('box: port 8888 is in use here; not forwarded')
    await forwarder.reconcile([{ port: 5173, address: '127.0.0.1' }, { port: 8888, address: '127.0.0.1' }])
    expect(connection.portForward).toHaveBeenCalledTimes(1)
    await forwarder.reconcile([])
    expect(connection.portForward).toHaveBeenLastCalledWith('cancel', 'localhost:5173:127.0.0.1:5173')
    expect(forwarder.ports).toEqual([])
    // A new SSH master: forward again.
    await forwarder.reconcile([{ port: 5173, address: '127.0.0.1' }])
    connection.generation = 2
    await forwarder.reconcile([{ port: 5173, address: '127.0.0.1' }])
    expect(connection.portForward.mock.calls.filter(([op]) => op === 'forward')).toHaveLength(3)
  })
})
