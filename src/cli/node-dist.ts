/**
 * Node.js for the host: the newest 24.x release from nodejs.org, downloaded
 * once into a local cache and checked against the release's SHASUMS256.txt.
 *
 * @module @natgurlain/dsh-remote/cli/node-dist
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compareVersions, type Preflight } from './preflight.ts'

const DIST = 'https://nodejs.org/dist'
/** The helper needs Node 24.9 or newer (module.registerHooks, node:sea). */
export const MIN_NODE = '24.9.0'

export interface NodeRelease {
  version: string
  file: string
  sha256: string
}

export function nodePlatform(preflight: Pick<Preflight, 'os' | 'arch'>): string {
  return `${preflight.os}-${preflight.arch}`
}

/** The newest 24.x version at or above {@link MIN_NODE} from a nodejs.org index. */
export function pickVersion(index: ReadonlyArray<{ version: string }>): string {
  const candidates = index.map((entry) => entry.version.replace(/^v/, ''))
    .filter((version) => version.startsWith('24.') && compareVersions(version, MIN_NODE) >= 0)
    .sort((a, b) => compareVersions(b, a))
  const newest = candidates[0]
  if (newest === undefined) throw new Error(`nodejs.org lists no Node ${MIN_NODE} or newer in the 24.x line`)
  return newest
}

/** The checksum line for one file from SHASUMS256.txt. */
export function checksumFor(shasums: string, file: string): string {
  for (const line of shasums.split('\n')) {
    const [hash, name] = line.trim().split(/\s+/)
    if (name === file && hash !== undefined && /^[0-9a-f]{64}$/.test(hash)) return hash
  }
  throw new Error(`SHASUMS256.txt has no entry for ${file}`)
}

async function text(url: string): Promise<string> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`)
  return response.text()
}

export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).once('error', reject).once('end', () => { resolve(hash.digest('hex')) })
  })
}

/** Download (or reuse from `cacheDir`) the Node tarball for the host. */
export async function fetchNode(preflight: Pick<Preflight, 'os' | 'arch'>, cacheDir: string, version?: string): Promise<NodeRelease & { path: string }> {
  const chosen = version ?? pickVersion(JSON.parse(await text(`${DIST}/index.json`)) as Array<{ version: string }>)
  const file = `node-v${chosen}-${nodePlatform(preflight)}.tar.xz`
  const sha256 = checksumFor(await text(`${DIST}/v${chosen}/SHASUMS256.txt`), file)
  const path = join(cacheDir, file)
  if (existsSync(path) && await sha256File(path) === sha256) return { version: chosen, file, sha256, path }
  await mkdir(cacheDir, { recursive: true })
  const response = await fetch(`${DIST}/v${chosen}/${file}`)
  if (!response.ok) throw new Error(`GET ${file}: HTTP ${response.status}`)
  const partial = `${path}.partial`
  await writeFile(partial, Buffer.from(await response.arrayBuffer()))
  const actual = await sha256File(partial)
  if (actual !== sha256) {
    await rm(partial, { force: true })
    throw new Error(`${file} does not match nodejs.org's SHASUMS256.txt (got ${actual})`)
  }
  await rename(partial, path)
  return { version: chosen, file, sha256, path }
}
