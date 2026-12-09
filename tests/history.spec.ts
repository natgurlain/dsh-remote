import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { hostFolders, readMemoryCopies, storeKey } from '../src/dreaming-sync.ts'
import { cwdsIn, describeHostState, existingFolders, HostHistory, readHistory, runRemoteCommand, sshChatFolders, writeHistoryControl, type HistoryHost } from '../src/history.ts'
import { placeholderFor } from '../src/mirror.ts'

const temp = (): string => mkdtempSync(join(tmpdir(), 'dsh-remote-history-'))
const write = (path: string, text: string): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
const proposal = (cwd: string, note: string): string => `${JSON.stringify({ kind: 'note', cwd, text: note })}\n`

/** A fake host: its dsh-dreaming root and some folders, served by the companion's own functions. */
function fakeHost(): { dreaming: string; dirs: string; host: HistoryHost & { state: string; fire(state: string): void }; calls: string[] } {
  const dreaming = temp()
  const dirs = temp()
  const calls: string[] = []
  let listener: ((state: string) => void) | undefined
  const host = {
    state: 'connected',
    onState(next: (state: string) => void) { listener = next; return () => { listener = undefined } },
    fire(state: string) { host.state = state; listener?.(state) },
    async request(method: string, params: never): Promise<never> {
      calls.push(method)
      if (host.state !== 'connected') throw new Error('not connected')
      const p = params as Record<string, unknown>
      if (method === 'history.control') return await writeHistoryControl(dreaming, p.action as 'start' | 'stop') as never
      if (method === 'history.read') return await readHistory(dreaming, p.have as Record<string, number>, 40) as never
      if (method === 'folders.existing') return { existing: await existingFolders(p.paths as string[]) } as never
      throw new Error(`unknown ${method}`)
    },
  }
  return { dreaming, dirs, host: host as never, calls }
}

describe('history read on the host', () => {
  it('writes the control file dsh-dreaming watches', async () => {
    const root = temp()
    await writeHistoryControl(root, 'start', new Date('2026-12-09T00:00:00Z'))
    expect(JSON.parse(readFileSync(join(root, 'history', 'control.json'), 'utf8'))).toEqual({ run: true, all: true, requestedAt: '2026-12-09T00:00:00.000Z', by: 'dsh-remote' })
    await writeHistoryControl(root, 'stop')
    expect(JSON.parse(readFileSync(join(root, 'history', 'control.json'), 'utf8'))).toMatchObject({ run: false })
  })

  it('sends only whole new lines, past the sizes given, within the budget', async () => {
    const root = temp()
    const out = join(root, 'history', 'out')
    write(join(out, 'a.jsonl'), 'one\ntwo\nthr')
    write(join(out, 'b.jsonl'), 'b1\n')
    write(join(out, '../state.json'), JSON.stringify({ progress: { processed: 3, total: 10 } }))
    write(join(out, 'notes.txt'), 'not sent\n')
    const first = await readHistory(root, {})
    expect(first.state).toEqual({ progress: { processed: 3, total: 10 } })
    expect(first.chunks.map((chunk) => [chunk.name, chunk.offset, Buffer.from(chunk.data, 'base64').toString()])).toEqual([['a.jsonl', 0, 'one\ntwo\n'], ['b.jsonl', 0, 'b1\n']])
    expect((await readHistory(root, { 'a.jsonl': 8, 'b.jsonl': 3 })).chunks).toEqual([])
    appendFileSync(join(out, 'a.jsonl'), 'ee\n')
    const next = await readHistory(root, { 'a.jsonl': 8, 'b.jsonl': 3 })
    expect(next.chunks.map((chunk) => [chunk.offset, Buffer.from(chunk.data, 'base64').toString()])).toEqual([[8, 'three\n']])
    const small = await readHistory(root, {}, 5)
    expect(small.chunks.map((chunk) => Buffer.from(chunk.data, 'base64').toString())).toEqual(['one\n'])
    expect(small.more).toBe(true)
  })

  it('tells which folders exist', async () => {
    const dir = temp()
    expect(await existingFolders([dir, join(dir, 'missing'), 'relative'])).toEqual([dir])
  })
})

describe('HostHistory here', () => {
  it('starts the run, pulls proposals incrementally, maps their folders, and finishes for good', async () => {
    const { dreaming, dirs, host, calls } = fakeHost()
    const root = temp()
    const projects = temp()
    // This machine's Claude Code SSH chats: one folder on this host, one elsewhere, one huge file read only from its head.
    const onHost = join(dirs, 'gleanly')
    mkdirSync(onHost)
    write(join(projects, 'ssh-1', 'a.jsonl'), `${JSON.stringify({ type: 'user', cwd: onHost })}\n${JSON.stringify({ cwd: '/later/ignored' })}\n`)
    write(join(projects, 'ssh-2', 'b.jsonl'), `${JSON.stringify({ cwd: '/elsewhere/keel' })}\n`)
    write(join(projects, 'ssh-3', 'c.jsonl'), `${'x'.repeat(300 * 1024)}${JSON.stringify({ cwd: '/past/the/head' })}\n`)
    write(join(projects, '-Users-me-local', 'd.jsonl'), `${JSON.stringify({ cwd: '/Users/me/local' })}\n`)
    const logs: string[] = []
    const warnings: string[] = []
    let refreshed = 0
    const history = new HostHistory({ alias: 'gpu', root, host, claudeProjects: projects, log: (m) => logs.push(m), warn: (m) => warnings.push(m), onFolders: () => { refreshed += 1 } })

    expect(await history.status()).toBe('gpu: no history run yet. Start one: /remote history gpu')
    expect(await history.run()).toMatch(/^gpu: the host's dsh-dreaming is reading all its Claude Code and Codex chats/)
    expect(JSON.parse(readFileSync(join(dreaming, 'history', 'control.json'), 'utf8'))).toMatchObject({ run: true, all: true })
    history.dispose()

    write(join(dreaming, 'history', 'out', 'notes.jsonl'), proposal('/home/me/undertow', 'a') + proposal('/home/me/leitro', 'b'))
    write(join(dreaming, 'history', 'state.json'), JSON.stringify({ progress: { processed: 10, total: 100, ratePerHour: 40, etaMinutes: 135 } }))
    expect(await history.pull()).toBe(true)
    const here = join(root, 'gpu', 'history')
    expect(readFileSync(join(here, 'out', 'notes.jsonl'), 'utf8')).toBe(proposal('/home/me/undertow', 'a') + proposal('/home/me/leitro', 'b'))
    const folders = JSON.parse(readFileSync(join(here, 'folders.json'), 'utf8')) as Record<string, string>
    expect(folders).toEqual({
      [onHost]: placeholderFor(root, 'gpu', onHost),
      '/home/me/leitro': placeholderFor(root, 'gpu', '/home/me/leitro'),
      '/home/me/undertow': placeholderFor(root, 'gpu', '/home/me/undertow'),
    })
    expect(existsSync(placeholderFor(root, 'gpu', '/home/me/leitro'))).toBe(true)
    expect(refreshed).toBe(1)
    expect(await history.status()).toBe(`gpu: history 10 of 100 chats read, 40 per hour, about 135 min left; 2 proposals here (0 KB), last pulled ${(JSON.parse(readFileSync(join(here, 'job.json'), 'utf8')) as { pulledAt: string }).pulledAt}.`)

    // Only what is new crosses; a dropped connection is a warning and the run goes on.
    appendFileSync(join(dreaming, 'history', 'out', 'notes.jsonl'), proposal('/home/me/undertow', 'c'))
    calls.length = 0
    host.state = 'reconnecting'
    expect(await history.pull()).toBe(true)
    host.state = 'connected'
    expect(await history.pull()).toBe(true)
    expect(readFileSync(join(here, 'out', 'notes.jsonl'), 'utf8').split('\n')).toHaveLength(4)
    expect(refreshed).toBe(1)

    write(join(dreaming, 'history', 'state.json'), JSON.stringify({ done: true, progress: { processed: 100, total: 100 } }))
    expect(await history.pull()).toBe(false)
    const done = JSON.parse(readFileSync(join(root, 'gpu', 'history-done.json'), 'utf8')) as Record<string, unknown>
    expect(done).toMatchObject({ files: 1, lines: 3, folders: 3 })
    expect(logs.at(-1)).toBe('gpu: history done: 3 proposals from 1 file(s), 3 folder(s)')
    expect(warnings).toEqual([])
    calls.length = 0
    expect(await history.pull()).toBe(false)
    expect(calls).toEqual([])
    expect(await history.run()).toMatch(/^gpu: the history run is done/)
  })

  it('tries an automatic start again when the companion on the host did not know the history yet', async () => {
    const { host, dreaming } = fakeHost()
    const real = host.request.bind(host)
    let old = true
    host.request = (async (method: string, params: never) => {
      if (old && method === 'history.control') throw new Error('unknown method history.control')
      return await real(method as never, params)
    }) as typeof host.request
    const warnings: string[] = []
    const auto = new HostHistory({ alias: 'gpu', root: temp(), host, auto: true, retryMs: 20, claudeProjects: temp(), pullEveryMs: 10, log: () => {}, warn: (m) => { warnings.push(m) } })
    auto.start()
    await vi.waitFor(() => { expect(warnings.some((w) => /unknown method/.test(w))).toBe(true) })
    old = false
    await vi.waitFor(() => { expect(existsSync(join(dreaming, 'history', 'control.json'))).toBe(true) }, { timeout: 5_000 })
    auto.dispose()
  })

  it('resumes pulling when the host connects again, and starts on its own only with auto', async () => {
    const { host, dreaming, calls } = fakeHost()
    const root = temp()
    host.state = 'reconnecting'
    const plain = new HostHistory({ alias: 'gpu', root, host, claudeProjects: temp(), pullEveryMs: 10, log: () => {}, warn: () => {} })
    plain.start()
    host.fire('connected')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(calls).toEqual([])
    plain.dispose()

    const auto = new HostHistory({ alias: 'gpu', root, host, auto: true, claudeProjects: temp(), pullEveryMs: 10, log: () => {}, warn: () => {} })
    auto.start()
    host.fire('connected')
    await vi.waitFor(() => { expect(existsSync(join(dreaming, 'history', 'control.json'))).toBe(true) }, { timeout: 5_000 })
    expect(calls[0]).toBe('history.control')
    auto.dispose()

    // After an app restart: a run asked for before is followed again.
    write(join(dreaming, 'history', 'out', 'n.jsonl'), proposal('/w', 'x'))
    calls.length = 0
    const again = new HostHistory({ alias: 'gpu', root, host, claudeProjects: temp(), pullEveryMs: 10, log: () => {}, warn: () => {} })
    again.start()
    await vi.waitFor(() => { expect(existsSync(join(root, 'gpu', 'history', 'out', 'n.jsonl'))).toBe(true) }, { timeout: 5_000 })
    again.dispose()
    expect(calls).toContain('history.read')
  }, 20_000)

  it('stops the run on the host', async () => {
    const { host, dreaming } = fakeHost()
    const history = new HostHistory({ alias: 'gpu', root: temp(), host, claudeProjects: temp(), log: () => {}, warn: () => {} })
    await history.run()
    history.dispose()
    expect(await history.stop()).toMatch(/history run stopped/)
    expect(JSON.parse(readFileSync(join(dreaming, 'history', 'control.json'), 'utf8'))).toMatchObject({ run: false })
    expect(await history.status()).toMatch(/^gpu: history stopped;/)
  })

  it('warns in the health check wording', async () => {
    const root = temp()
    const warnings: string[] = []
    const host = { state: 'connected', onState: () => () => {}, request: async (method: string) => { if (method === 'history.read') throw new Error('unknown method history.read'); return {} } }
    const history = new HostHistory({ alias: 'gpu', root, host: host as never, claudeProjects: temp(), log: () => {}, warn: (m) => warnings.push(m) })
    await history.run()
    history.dispose()
    await history.pull()
    expect(warnings).toEqual(['gpu: could not pull its history: unknown method history.read'])
  })
})

describe('/remote', () => {
  it('runs status, history and their errors', async () => {
    const { host } = fakeHost()
    const history = new HostHistory({ alias: 'gpu', root: temp(), host, claudeProjects: temp(), log: () => {}, warn: () => {} })
    const hosts = new Map([['gpu', history]])
    const state = (): string => 'connected'
    expect(await runRemoteCommand('', hosts, state)).toEqual({ kind: 'success', text: 'gpu: connected. gpu: no history run yet. Start one: /remote history gpu' })
    expect((await runRemoteCommand('history', hosts, state)).kind).toBe('error')
    expect((await runRemoteCommand('history other', hosts, state)).text).toBe('No SSH host other. Hosts: gpu')
    expect((await runRemoteCommand('history gpu', hosts, state)).text).toMatch(/reading all its/)
    history.dispose()
    expect((await runRemoteCommand('history gpu status', hosts, state)).text).toMatch(/^gpu: history the host has not started yet/)
    expect((await runRemoteCommand('history gpu stop', hosts, state)).text).toMatch(/stopped/)
  })

  it('describes what the host reports', () => {
    expect(describeHostState(undefined)).toBe('the host has not started yet')
    expect(describeHostState({ done: true })).toBe('done on the host')
    expect(describeHostState({ processed: 5, total: 9, rate: 2.25, etaAt: '2026-12-10T08:00Z', paused: true, pausedReason: 'a conversation is busy' })).toBe('5 of 9 chats read, 2.3 per hour, done by 2026-12-10T08:00Z, paused (a conversation is busy)')
  })

  it('reads folders from proposals and chats defensively', async () => {
    expect(cwdsIn('{"cwd":"/a \\"b\\""}\n{"cwd": "/c"}\n{"cwd":"rel"}\n{"cwd":"/tr')).toEqual(['/a "b"', '/c'])
    expect(await sshChatFolders(join(temp(), 'none'))).toEqual([])
  })
})

describe('dsh-dreaming memory for folders from the history', () => {
  it('sends the host the memory of a folder known only from the history', async () => {
    const root = temp()
    const memory = temp()
    const placeholder = placeholderFor(root, 'gpu', '/home/me/keel')
    const mirrored = placeholderFor(root, 'gpu', '/home/me/app')
    writeFileSync(join(root, 'mirror-folders.json'), JSON.stringify({ [mirrored]: '/home/me/app' }))
    writeFileSync(join(root, 'history-folders.json'), JSON.stringify({ '/home/me/keel': placeholder, '/home/me/app': mirrored }))
    for (const cwd of [placeholder, mirrored]) {
      const store = join(memory, 'stores', storeKey(cwd))
      mkdirSync(store, { recursive: true })
      writeFileSync(join(store, 'store.json'), JSON.stringify({ key: storeKey(cwd), cwd }))
      writeFileSync(join(store, 'MEMORY.md'), `memory of ${cwd}\n`)
    }
    const folders = hostFolders(join(root, 'mirror-folders.json'), join(root, 'history-folders.json'))
    expect(folders).toEqual(new Map([[placeholder, '/home/me/keel'], [mirrored, '/home/me/app']]))
    expect(hostFolders(join(root, 'mirror-folders.json')).size).toBe(1)
    const copies = await readMemoryCopies(memory, folders)
    expect(copies.map((copy) => copy.key).sort()).toEqual([storeKey('/home/me/app'), storeKey('/home/me/keel')].sort())
  })
})
