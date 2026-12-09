/**
 * dsh-dreaming's memory on a host. This machine is the one dreamer: it
 * reads every conversation, a host's through their mirrors, and keeps memory
 * per folder under `<root>/stores/ws-<sha1(cwd)>`. A host conversation's
 * agent loop runs on the host and loads memory for the host's folder, so the
 * host gets this machine's global memory and the memory of each of its
 * folders, filed under the host's folder (a mirror's folder here is a
 * placeholder for it). The host's dsh-dreaming does not dream (plugin sync
 * turns its automatic dreams off) and follows these files as they change.
 *
 * @module @natgurlain/dsh-remote/dreaming-sync
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { HostConnection } from './connection.ts'

export interface MemoryStoreCopy {
  key: string
  /** Hash of the files below, to skip unchanged stores. */
  hash: string
  files: Array<{ path: string; data: string }>
}

/** dsh-dreaming's store key for a folder. */
export function storeKey(cwd: string): string {
  return `ws-${createHash('sha1').update(cwd).digest('hex').slice(0, 12)}`
}

async function walk(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  for (const name of (await readdir(join(dir, rel))).sort()) {
    const path = rel === '' ? name : `${rel}/${name}`
    const info = await stat(join(dir, path))
    if (info.isDirectory()) out.push(...await walk(dir, path))
    else if (info.isFile() && !name.endsWith('.tmp')) out.push(path)
  }
  return out
}

/**
 * The stores a host gets: `global`, and each store of a placeholder folder
 * of this host, re-filed under the host's folder.
 * @param folders - placeholder folder here → host folder.
 */
export async function readMemoryCopies(root: string, folders: ReadonlyMap<string, string>): Promise<MemoryStoreCopy[]> {
  const stores = join(root, 'stores')
  if (!existsSync(stores)) return []
  const copies: MemoryStoreCopy[] = []
  for (const name of (await readdir(stores)).sort()) {
    const dir = join(stores, name)
    if (!(await stat(dir)).isDirectory()) continue
    let target: { key: string; cwd?: string } | undefined
    if (name === 'global') target = { key: 'global' }
    else {
      const meta = existsSync(join(dir, 'store.json')) ? JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { cwd?: string } : {}
      const remote = meta.cwd === undefined ? undefined : folders.get(meta.cwd)
      if (remote !== undefined) target = { key: storeKey(remote), cwd: remote }
    }
    if (target === undefined) continue
    const hash = createHash('sha256').update(target.key)
    const files: MemoryStoreCopy['files'] = []
    for (const path of await walk(dir)) {
      let data = await readFile(join(dir, path))
      if (path === 'store.json') data = Buffer.from(`${JSON.stringify({ ...JSON.parse(data.toString('utf8')) as object, key: target.key, ...(target.cwd === undefined ? {} : { cwd: target.cwd }) }, null, 2)}\n`)
      hash.update(path).update('\0').update(data).update('\0')
      files.push({ path, data: data.toString('base64') })
    }
    copies.push({ key: target.key, hash: hash.digest('hex'), files })
  }
  return copies
}

/**
 * Placeholder folder here → host folder, for every host folder known here:
 * those the mirror opened (`foldersFile`, placeholder → host folder) and those
 * named by the host's history read or this machine's SSH chats there
 * (`historyFolders`, `history/folders.json`: host
 * folder → placeholder). The mirror's entries win.
 */
export function hostFolders(foldersFile: string, historyFolders?: string): Map<string, string> {
  const folders = new Map<string, string>()
  const read = (file: string | undefined): Record<string, string> => {
    try {
      if (file !== undefined && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    } catch { /* none yet, or half written */ }
    return {}
  }
  for (const [hostCwd, placeholder] of Object.entries(read(historyFolders))) {
    if (typeof placeholder === 'string') folders.set(placeholder, hostCwd)
  }
  for (const [placeholder, hostCwd] of Object.entries(read(foldersFile))) {
    if (typeof hostCwd === 'string') folders.set(placeholder, hostCwd)
  }
  return folders
}

const safeKey = (key: string): boolean => key === 'global' || /^ws-[0-9a-f]{12}$/.test(key)
const safePath = (path: string): boolean => path !== '' && !path.startsWith('/') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

/**
 * On the host: make `<root>/stores` hold these copies. Stores synced before
 * and no longer sent are removed; stores the host made itself are left alone.
 */
export async function applyMemory(root: string, stateFile: string, copies: readonly MemoryStoreCopy[]): Promise<{ changed: string[]; removed: string[] }> {
  const state = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, string> : {}
  const stores = join(root, 'stores')
  await mkdir(stores, { recursive: true, mode: 0o700 })
  const changed: string[] = []
  for (const copy of copies) {
    if (!safeKey(copy.key) || !copy.files.every((file) => safePath(file.path))) throw new Error(`dreaming.sync: bad store ${copy.key}`)
    const target = join(stores, copy.key)
    if (state[copy.key] === copy.hash && existsSync(target)) continue
    // Whole store at once: a reader never sees half a copy.
    const next = `${target}.sync-tmp`
    await rm(next, { recursive: true, force: true })
    for (const file of copy.files) {
      const path = join(next, file.path)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, Buffer.from(file.data, 'base64'), { mode: 0o600 })
    }
    const old = `${target}.sync-old`
    await rm(old, { recursive: true, force: true })
    if (existsSync(target)) await rename(target, old)
    await rename(next, target)
    await rm(old, { recursive: true, force: true })
    state[copy.key] = copy.hash
    changed.push(copy.key)
  }
  const sent = new Set(copies.map((copy) => copy.key))
  const removed: string[] = []
  for (const key of Object.keys(state)) {
    if (sent.has(key)) continue
    if (safeKey(key)) await rm(join(stores, key), { recursive: true, force: true })
    delete state[key]
    removed.push(key)
  }
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
  await writeFile(`${stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(`${stateFile}.tmp`, stateFile)
  return { changed, removed }
}

/** Here: sends this machine's memory to one host while dsh-dreaming is synced there. */
export class DreamingSync {
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()
  private root: string | undefined

  constructor(
    private readonly alias: string,
    private readonly connection: HostConnection,
    /** The file mirror keeps placeholder → host folder in. */
    private readonly foldersFile: string,
    private readonly log: (message: string) => void,
    private readonly warn: (message: string) => void,
    /** The file the history run keeps host folder → placeholder in (history.ts). */
    private readonly historyFolders?: string,
  ) {}

  /** Send the memory again now (a host folder became known). */
  refresh(): Promise<void> {
    return this.root === undefined ? Promise.resolve() : this.now()
  }

  /** Follow `root` (dsh-dreaming's memory here), or stop following when undefined; resolves after sending it once. */
  async follow(root: string | undefined): Promise<void> {
    if (root === this.root) { await this.now(); return }
    this.watcher?.close()
    this.watcher = undefined
    this.root = root
    if (root === undefined) return
    try {
      this.watcher = watch(join(root, 'stores'), { recursive: true }, (_event, name) => {
        if (name !== null && /(?:^|[\\/])(?:HEAD|store\.json)$|^[^\\/]+$/.test(name.toString())) this.schedule(5_000)
      })
      this.watcher.on('error', () => undefined)
    } catch (error) {
      this.warn(`${this.alias}: not following memory changes in ${root}: ${error instanceof Error ? error.message : String(error)}`)
    }
    await this.now()
  }

  private now(): Promise<void> {
    this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    return this.running
  }

  stop(): void {
    this.watcher?.close()
    if (this.timer !== undefined) clearTimeout(this.timer)
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    }, delay)
    this.timer.unref?.()
  }

  async sync(): Promise<void> {
    const root = this.root
    if (root === undefined || this.connection.state !== 'connected') return
    const folders = hostFolders(this.foldersFile, this.historyFolders)
    try {
      const copies = await readMemoryCopies(root, folders)
      const result = await this.connection.request('dreaming.sync', { stores: copies })
      if (result.changed.length > 0 || result.removed.length > 0) this.log(`${this.alias}: memory updated (${[...result.changed, ...result.removed.map((key) => `-${key}`)].join(', ')})`)
    } catch (error) {
      this.warn(`${this.alias}: could not update its memory: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
