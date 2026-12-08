/**
 * This machine's copy of each host conversation's log, so a restart reads
 * only what is new (`session.read` with `afterSeq`) instead of every log in
 * full over SSH. The host's log stays the record: a copy that no longer
 * matches it is replaced by the full log. Copies are kept current while
 * connected and carry the host's session header, so other plugins can read
 * them too (dsh-token-usage counts host conversations from these files).
 *
 * @module @natgurlain/dsh-remote/log-cache
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import type { SessionLog } from './protocol.ts'

const zip = promisify(gzip)
const unzip = promisify(gunzip)

interface Cached {
  events: SessionLog['events']
  inheritedEventCount: number
  /** The host's session header, with the folder on the host. */
  header?: Record<string, unknown>
}

const safe = (id: string): boolean => /^[A-Za-z0-9._-]+$/.test(id)

export class LogCache {
  private writing: Promise<void> = Promise.resolve()

  constructor(private readonly dir: string) {}

  private file(id: string): string {
    return join(this.dir, `${id}.json.gz`)
  }

  /** The copy of a log, or undefined when there is none or it cannot be read. */
  async read(id: string): Promise<Cached | undefined> {
    if (!safe(id) || !existsSync(this.file(id))) return undefined
    try {
      const value = JSON.parse((await unzip(await readFile(this.file(id)))).toString('utf8')) as Cached
      // Seq for seq from 0, as the mirror needs it.
      if (!Array.isArray(value.events) || !value.events.every((event, index) => event.seq === index)) return undefined
      return value
    } catch {
      return undefined
    }
  }

  /** Keep a copy of a log (queued; never blocks the caller). */
  write(id: string, log: Cached): Promise<void> {
    if (!safe(id)) return Promise.resolve()
    const data = { ...(log.header === undefined ? {} : { header: log.header }), events: log.events, inheritedEventCount: log.inheritedEventCount }
    this.writing = this.writing.then(async () => {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const path = this.file(id)
      await writeFile(`${path}.tmp`, await zip(JSON.stringify(data)), { mode: 0o600 })
      await rename(`${path}.tmp`, path)
    }).catch(() => undefined)
    return this.writing
  }

  /** Drop the copies of conversations the host no longer has. */
  prune(keep: ReadonlySet<string>): Promise<void> {
    // Behind pending writes: a write queued before must not bring a dropped copy back.
    this.writing = this.writing.then(async () => {
      if (!existsSync(this.dir)) return
      for (const name of readdirSync(this.dir)) {
        const id = name.replace(/\.json\.gz(?:\.tmp)?$/, '')
        if (!keep.has(id)) await rm(join(this.dir, name), { force: true })
      }
    }).catch(() => undefined)
    return this.writing
  }
}

/**
 * Read a host log, sending only what is new when a copy exists here.
 * Old companions ignore `afterSeq` and send the full log, which is used as it is.
 */
export async function readWithCache(
  read: (params: { sessionId: string; afterSeq?: number; knownTime?: number }) => Promise<SessionLog>,
  cache: LogCache,
  sessionId: string,
): Promise<{ log: SessionLog; fromCache: number; isCurrent: (header: Record<string, unknown>) => boolean }> {
  const cached = await cache.read(sessionId)
  const last = cached?.events.at(-1)
  if (cached === undefined || last === undefined || typeof last.seq !== 'number') return { log: await read({ sessionId }), fromCache: 0, isCurrent: () => false }
  const delta = await read({ sessionId, afterSeq: last.seq, ...(typeof last.time === 'number' ? { knownTime: last.time } : {}) })
  if (delta.from !== last.seq) return { log: delta, fromCache: 0, isCurrent: () => false }
  return {
    log: { ...delta, events: [...cached.events, ...delta.events] },
    fromCache: cached.events.length,
    // Nothing to write then: a rewritten copy looks changed to whoever reads these files.
    isCurrent: (header) => delta.events.length === 0 && delta.inheritedEventCount === cached.inheritedEventCount && isDeepStrictEqual(JSON.parse(JSON.stringify(header)), cached.header),
  }
}
