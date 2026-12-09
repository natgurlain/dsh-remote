/**
 * Keeps a host's plugins in step with this machine's, like its models:
 * this machine is the source of truth. A host conversation's agent loop
 * runs on the host, so the plugins that act in it (tools, memory, prompts)
 * must be installed there.
 *
 * - Here, {@link PluginSync} reads the source profile's plugins (its
 *   `dsh.profile.bundles`, how each is installed, and their config rows) and
 *   sends them on every connect and whenever that profile changes. A plugin
 *   installed from a folder or a tarball here is packed and uploaded; one
 *   from the registry is installed there by version.
 * - On the host, {@link applyPlugins} installs what changed into its `web`
 *   profile, removes what it synced before and this machine dropped, and
 *   writes the bundle list and config rows. DSH reloads a profile's bundles
 *   and patch live, so no restart.
 * - Plugins the host had of its own are left alone; so are those this
 *   machine excludes (`pluginsExcept`, by default none).
 *
 * @module @natgurlain/dsh-remote/plugin-sync
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { glob, mkdir, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { gzipSync } from 'node:zlib'
import { stringify } from 'yaml'
import type { HostConnection } from './connection.ts'
import { composeHostPatch } from './model-sync.ts'
import { parseEntries, providerRows, YAML_OPTIONS, type Entry } from './cli/profile.ts'

/** This plugin: the host runs its own companion, never a copy of this machine's. */
export const SELF = '@natgurlain/dsh-remote'
/**
 * Parts of the desktop app itself: they run the app's window and exist only in
 * the app's DSH, never in the DSH on a host, so they are not sent.
 */
export const APP_ONLY: readonly string[] = ['@deepseek-ai/dsh-desktop-host']
/** Left out unless the host entry says otherwise. */
export const DEFAULT_EXCEPT: readonly string[] = []
export const DREAMING = '@natgurlain/dsh-dreaming'

/** How the host gets a plugin. */
export type PluginSource =
  /** Comes with DSH itself. */
  | { kind: 'builtin' }
  /** From the registry, at the version installed here. */
  | { kind: 'npm'; version: string }
  /** Packed here; identified by its content. */
  | { kind: 'tarball'; hash: string }

export interface PluginPackage {
  name: string
  source: PluginSource
}

export interface PluginPlan {
  packages: PluginPackage[]
  /** Bundle names, in this machine's order. */
  bundles: string[]
  /** Config rows of these plugins (a profile patch). */
  rows: string
  /** Plugins this machine has but could not send this time: the host keeps what it has of them. */
  keep?: string[]
}

export interface PluginsApplied {
  /** Whether the host's profile changed. */
  changed: boolean
  /** Tarballs the host does not hold yet: upload them, then sync again. */
  need: string[]
  installed: string[]
  removed: string[]
  /** Plugins the host cannot get (a built-in its DSH lacks). */
  missing: string[]
}

// ---------------------------------------------------------------------------
// Here: read the source profile.

/** A plugin as installed here, with where its files are. */
export interface LocalPlugin extends PluginPackage {
  /** The folder to pack (tarball source). */
  dir?: string
  /** A tarball to send as it is (tarball source). */
  file?: string
}

export interface PluginSetup {
  plugins: LocalPlugin[]
  bundles: string[]
  rows: Entry[]
  /** Plugins that could not be read here (their folder or tarball is gone). */
  skipped: Array<{ name: string; reason: string }>
  /** Where dsh-dreaming keeps memory here, when it is synced. */
  dreamingRoot?: string
}

interface ProfileManifest {
  dependencies?: Record<string, string>
  dsh?: { profile?: { bundles?: string[] } }
}

/** The plugins of `<DSH home>/profiles/<profile>` the host should have. */
export async function readPluginSetup(home: string, profile: string, except: readonly string[] = DEFAULT_EXCEPT): Promise<PluginSetup | undefined> {
  const dir = join(home, 'profiles', profile)
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) return undefined
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ProfileManifest
  const skip = new Set([SELF, ...APP_ONLY, ...except])
  const listed = (manifest.dsh?.profile?.bundles ?? []).filter((name) => !skip.has(name))
  const plugins: LocalPlugin[] = []
  const skipped: PluginSetup['skipped'] = []
  for (const name of listed) {
    const spec = manifest.dependencies?.[name]
    if (spec === undefined) { plugins.push({ name, source: { kind: 'builtin' } }); continue }
    const local = /^(?:link|file):(.*)$/.exec(spec)?.[1]
    if (local !== undefined) {
      const path = isAbsolute(local) ? local : resolve(dir, local)
      try {
        if (/\.(?:tgz|tar\.gz)$/.test(path)) plugins.push({ name, source: { kind: 'tarball', hash: await fileHash(path) }, file: path })
        else plugins.push({ name, source: { kind: 'tarball', hash: (await packageContents(path)).hash }, dir: path })
      } catch (error) {
        skipped.push({ name, reason: error instanceof Error ? error.message : String(error) })
      }
      continue
    }
    // The version installed here, not the range: the host gets the same code.
    const installed = join(dir, 'node_modules', ...name.split('/'), 'package.json')
    const version = existsSync(installed) ? (JSON.parse(await readFile(installed, 'utf8')) as { version?: string }).version : undefined
    plugins.push({ name, source: { kind: 'npm', version: version ?? spec } })
  }
  // The companion is this package: the host gets the version installed here, so
  // updating dsh-remote here updates the host's companion on the next sync (a
  // 0.3.3+ companion reloads into it, without a restart). Not in `bundles`: the
  // host's profile lists dsh-remote itself.
  const self = join(dir, 'node_modules', ...SELF.split('/'))
  if (existsSync(join(self, 'package.json'))) {
    try {
      const real = await realpath(self)
      plugins.push({ name: SELF, source: { kind: 'tarball', hash: (await packageContents(real)).hash }, dir: real })
    } catch (error) {
      skipped.push({ name: SELF, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  // A plugin that cannot be read here stays off the host's list: the host keeps what it has of it.
  const bundles = listed.filter((name) => !skipped.some((entry) => entry.name === name))
  const patchPath = join(dir, 'cordis.patch.yml')
  const patch = existsSync(patchPath) ? parseEntries(await readFile(patchPath, 'utf8')) : []
  const owned = (entry: Entry): boolean => typeof entry.name === 'string' && bundles.some((bundle) => entry.name === bundle || (entry.name as string).startsWith(`${bundle}/`))
  const rows = patch.filter(owned)
  let dreamingRoot: string | undefined
  if (bundles.includes(DREAMING)) {
    const own = rows.find((row) => row.name === DREAMING)
    // A profile row replaces the plugin's whole config: start from the bundle's own row, as it is installed here.
    const config = own?.config !== undefined ? own.config as Record<string, unknown> : await bundleConfig(dir, DREAMING, 'dreaming')
    dreamingRoot = typeof config.root === 'string' ? config.root : join(home, 'dreaming')
    // One dreamer: this machine dreams every conversation (a host's through its mirrors) and the host gets the memory.
    const { root: _root, import: _import, ...rest } = config
    const hostRow: Entry = { id: own?.id ?? 'dreaming', name: DREAMING, config: { ...rest, auto: { ...(rest.auto as object | undefined), enabled: false } } }
    if (own === undefined) rows.push(hostRow)
    else rows.splice(rows.indexOf(own), 1, hostRow)
  }
  return { plugins, bundles, rows, skipped, ...(dreamingRoot === undefined ? {} : { dreamingRoot }) }
}

/** The config of a row a bundle inserts, from its patch as installed in a profile folder. */
async function bundleConfig(profileDir: string, name: string, id: string): Promise<Record<string, unknown>> {
  const patch = join(profileDir, 'node_modules', ...name.split('/'), 'cordis.patch.yml')
  if (!existsSync(patch)) return {}
  const find = (entries: readonly Entry[]): Entry | undefined => {
    for (const entry of entries) {
      if (entry.id === id) return entry
      const inner = Array.isArray(entry.insert) ? find(entry.insert) : undefined
      if (inner !== undefined) return inner
    }
    return undefined
  }
  return (find(parseEntries(await readFile(patch, 'utf8')))?.config ?? {}) as Record<string, unknown>
}

/** The plan sent to the host (no local paths). */
export function planOf(setup: PluginSetup): PluginPlan {
  return {
    packages: setup.plugins.map(({ name, source }) => ({ name, source })),
    bundles: setup.bundles,
    rows: setup.rows.length === 0 ? '' : stringify(setup.rows, { ...YAML_OPTIONS, lineWidth: 0 }),
    ...(setup.skipped.length === 0 ? {} : { keep: setup.skipped.map((entry) => entry.name) }),
  }
}

async function fileHash(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** The files npm would pack from a package folder: `files` (or everything), plus package.json, README and LICENSE. */
export async function packageFiles(dir: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { files?: string[] }
  const found = new Set<string>(['package.json'])
  const ignored = (path: string): boolean => path.split('/').some((part) => part === 'node_modules' || part === '.git')
  const addTree = async (rel: string): Promise<void> => {
    const full = join(dir, rel)
    const info = await stat(full).catch(() => undefined)
    if (info === undefined || ignored(rel)) return
    if (info.isFile()) { found.add(rel); return }
    if (!info.isDirectory()) return
    for (const name of await readdir(full)) await addTree(rel === '' ? name : `${rel}/${name}`)
  }
  if (manifest.files === undefined) await addTree('')
  else {
    for (const pattern of manifest.files) {
      const clean = pattern.replace(/^\.\//, '').replace(/\/$/, '')
      if (!/[*?[{]/.test(clean)) { await addTree(clean); continue }
      for await (const match of glob(clean, { cwd: dir })) await addTree(match.split(sep).join('/'))
    }
  }
  for (const name of await readdir(dir)) if (/^(?:readme|license|licence)(?:\.|$)/i.test(name)) found.add(name)
  return [...found].filter((path) => !ignored(path)).sort()
}

/** A package folder's files and a hash of their paths and contents. */
export async function packageContents(dir: string): Promise<{ hash: string; files: Array<{ path: string; data: Buffer; mode: number }> }> {
  const real = await realpath(dir)
  const hash = createHash('sha256')
  const files: Array<{ path: string; data: Buffer; mode: number }> = []
  for (const path of await packageFiles(real)) {
    const full = join(real, path)
    const data = await readFile(full)
    const mode = (await stat(full)).mode & 0o111 ? 0o755 : 0o644
    hash.update(path).update('\0').update(data).update('\0')
    files.push({ path, data, mode })
  }
  return { hash: hash.digest('hex'), files }
}

/** A gzipped tar of files under `package/`, the layout npm and pnpm install from. */
export function tarball(files: ReadonlyArray<{ path: string; data: Buffer; mode: number }>): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const name = `package/${file.path}`
    const header = Buffer.alloc(512)
    let prefix = ''
    let base = name
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', 155)
      prefix = name.slice(0, cut)
      base = name.slice(cut + 1)
      if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long to pack: ${file.path}`)
    }
    header.write(base, 0, 100, 'utf8')
    header.write(`${file.mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${file.data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    header.write(prefix, 345, 155, 'utf8')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header, file.data)
    const pad = (512 - (file.data.length % 512)) % 512
    if (pad > 0) blocks.push(Buffer.alloc(pad))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}

/** The tarball to upload for a plugin packed here. */
export async function packPlugin(plugin: LocalPlugin): Promise<Buffer> {
  if (plugin.file !== undefined) return readFile(plugin.file)
  if (plugin.dir === undefined) throw new Error(`${plugin.name} is not installed from a folder or tarball here`)
  return tarball((await packageContents(plugin.dir)).files)
}

// ---------------------------------------------------------------------------
// On the host.

export interface HostSyncPaths {
  /** The host DSH's home (`DSH_HOME`). */
  home: string
}

interface SyncState {
  /** Package → how it was installed (`npm:<version>` or `tgz:<hash>`). */
  installed: Record<string, string>
  /** Bundles this sync added to the profile. */
  bundles: string[]
}

const stateDir = (home: string): string => join(home, 'remote-sync')
const packagesDir = (home: string): string => join(stateDir(home), 'packages')
export const modelsSection = (home: string): string => join(stateDir(home), 'models.yml')
export const pluginsSection = (home: string): string => join(stateDir(home), 'plugins.yml')

export function tarballPath(home: string, name: string, hash: string): string {
  return join(packagesDir(home), `${name.replace(/^@/, '').replace(/\//g, '-')}-${hash.slice(0, 16)}.tgz`)
}

/** Keep an uploaded tarball for a later `plugins.sync`. */
export async function storeTarball(home: string, name: string, hash: string, sha256: string, data: string): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('plugins.upload needs a content hash')
  const bytes = Buffer.from(data, 'base64')
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`the upload of ${name} is corrupt`)
  const path = tarballPath(home, name, hash)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(`${path}.tmp`, bytes, { mode: 0o600 })
  await rename(`${path}.tmp`, path)
}

/** Runs the package manager in the profile folder. */
export type PackageManager = (args: string[], cwd: string) => Promise<void>

export const pnpm: PackageManager = (args, cwd) => new Promise((done, fail) => {
  execFile('pnpm', args, { cwd, env: process.env, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
    if (error === null) { done(); return }
    const detail = String(stderr).trim().split('\n').filter((line) => line.trim() !== '').slice(-5).join('\n')
    fail(new Error(`pnpm ${args[0] ?? ''} failed: ${detail || error.message}`))
  })
})

/** Whether a built-in plugin comes with the host's DSH (resolved from DSH's own install). */
export function builtinResolver(entry = process.argv[1]): (name: string) => boolean {
  if (entry === undefined || entry === '') return () => false
  const require = createRequire(entry)
  return (name) => {
    try { require.resolve(`${name}/package.json`); return true } catch { return false }
  }
}

async function writeAtomic(path: string, text: string): Promise<boolean> {
  const current = existsSync(path) ? await readFile(path, 'utf8') : undefined
  if (current === text) return false
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(`${path}.tmp`, text, { mode: 0o600 })
  await rename(`${path}.tmp`, path)
  return true
}

/** The model rows last synced, or those in the profile patch from before syncs kept them apart. */
export async function readModelsSection(home: string): Promise<string> {
  if (existsSync(modelsSection(home))) return readFile(modelsSection(home), 'utf8')
  const patch = join(home, 'profiles', 'web', 'cordis.patch.yml')
  if (!existsSync(patch)) return '[]\n'
  const rows = providerRows(parseEntries(await readFile(patch, 'utf8')))
  return rows.length === 0 ? '[]\n' : stringify(rows, { ...YAML_OPTIONS, lineWidth: 0 })
}

/** Write the host's profile patch from its parts: model rows, plugin rows, the companion's row. */
/** A patch comment naming each synced package as installed (`name@npm:1.2.3`, `name@tgz:<hash>`). */
export function packagesLine(installed: Readonly<Record<string, string>>): string {
  const entries = Object.entries(installed).sort(([a], [b]) => a.localeCompare(b)).map(([name, how]) => `${name}@${how}`)
  return entries.length === 0 ? '' : `# Synced plugin packages: ${entries.join(' ')}\n`
}

export async function writeHostPatch(home: string, companion: { socket: string; version: string }): Promise<boolean> {
  const plugins = existsSync(pluginsSection(home)) ? await readFile(pluginsSection(home), 'utf8') : ''
  const next = composeHostPatch(await readModelsSection(home), companion.socket, companion.version, plugins)
  return writeAtomic(join(home, 'profiles', 'web', 'cordis.patch.yml'), next)
}

/**
 * On the host: make the `web` profile carry these plugins.
 * Returns `need` (and changes nothing) while tarballs are missing.
 */
export async function applyPlugins(
  paths: HostSyncPaths,
  companion: { socket: string; version: string },
  plan: PluginPlan,
  options: { packageManager?: PackageManager; builtin?: (name: string) => boolean } = {},
): Promise<PluginsApplied> {
  const { home } = paths
  const run = options.packageManager ?? pnpm
  const builtin = options.builtin ?? builtinResolver()
  const profileDir = join(home, 'profiles', 'web')
  const statePath = join(stateDir(home), 'plugins.json')
  const state: SyncState = existsSync(statePath) ? JSON.parse(await readFile(statePath, 'utf8')) as SyncState : { installed: {}, bundles: [] }

  const need = plan.packages.filter((p) => p.source.kind === 'tarball' && !existsSync(tarballPath(home, p.name, p.source.hash))).map((p) => p.name)
  if (need.length > 0) return { changed: false, need, installed: [], removed: [], missing: [] }

  const missing = plan.packages.filter((p) => p.source.kind === 'builtin' && !builtin(p.name)).map((p) => p.name)
  const wanted = plan.packages.filter((p) => !missing.includes(p.name))
  const identity = (p: PluginPackage): string | undefined => p.source.kind === 'npm' ? `npm:${p.source.version}` : p.source.kind === 'tarball' ? `tgz:${p.source.hash}` : undefined
  const toInstall = wanted.filter((p) => identity(p) !== undefined && state.installed[p.name] !== identity(p))
  const held = new Set(plan.keep ?? [])
  const keep = new Set([...wanted.map((p) => p.name), ...held])
  const toRemove = Object.keys(state.installed).filter((name) => !keep.has(name))

  if (toInstall.length > 0) {
    await run(['add', ...toInstall.map((p) => p.source.kind === 'npm' ? `${p.name}@${p.source.version}` : tarballPath(home, p.name, (p.source as { hash: string }).hash))], profileDir)
    for (const p of toInstall) state.installed[p.name] = identity(p) as string
  }
  if (toRemove.length > 0) {
    await run(['remove', ...toRemove], profileDir)
    for (const name of toRemove) delete state.installed[name]
  }

  // Bundles: the host's own first, then this machine's, without the ones this sync added and this machine dropped.
  const manifestPath = join(profileDir, 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ProfileManifest & Record<string, unknown>
  const current = manifest.dsh?.profile?.bundles ?? []
  const desired = [...plan.bundles.filter((name) => !missing.includes(name)), ...state.bundles.filter((name) => held.has(name) && !plan.bundles.includes(name))]
  const next = current.filter((name) => !state.bundles.includes(name) || desired.includes(name))
  for (const name of desired) if (!next.includes(name)) next.push(name)
  const added = desired.filter((name) => !current.includes(name) || state.bundles.includes(name))
  state.bundles = [...new Set([...state.bundles.filter((name) => desired.includes(name)), ...added])]
  let changed = toInstall.length > 0 || toRemove.length > 0
  if (JSON.stringify(next) !== JSON.stringify(current)) {
    manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: next } }
    await writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    changed = true
  }
  // Rows after bundles: a row configures a plugin its bundle mounts. The
  // packages line makes a new version of an installed plugin change the
  // patch too: DSH reloads plugins only when its bundles or patch change.
  if (await writeAtomic(pluginsSection(home), `${packagesLine(state.installed)}${plan.rows}`)) changed = true
  if (await writeHostPatch(home, companion)) changed = true
  await writeAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`)
  return { changed, need: [], installed: toInstall.map((p) => p.name), removed: toRemove, missing }
}

// ---------------------------------------------------------------------------
// Here: follow the profile and send.

/** Here: sends this machine's plugins to one host on connect and on every change. */
export class PluginSync {
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private interval: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()
  private reported = ''
  private skippedReport = ''
  private readonly followers = new Set<(setup: PluginSetup) => Promise<void>>()

  constructor(
    private readonly alias: string,
    private readonly connection: HostConnection,
    private readonly home: string,
    private readonly profile: string,
    private readonly except: readonly string[],
    private readonly log: (message: string) => void,
    private readonly warn: (message: string) => void,
  ) {}

  /** Awaited before each sync (memory goes first, so a plugin finds it when it starts). */
  beforeSync(follower: (setup: PluginSetup) => Promise<void>): () => void {
    this.followers.add(follower)
    return () => { this.followers.delete(follower) }
  }

  start(): () => void {
    const off = this.connection.onState((state) => { if (state === 'connected') this.schedule(2_000) })
    const dir = join(this.home, 'profiles', this.profile)
    try {
      this.watcher = watch(dir, (_event, name) => { if (name === 'package.json' || name === 'cordis.patch.yml') this.schedule(5_000) })
      this.watcher.on('error', () => undefined)
    } catch (error) {
      this.warn(`${this.alias}: not following plugin changes in ${dir}: ${error instanceof Error ? error.message : String(error)}`)
    }
    // Plugins installed from a folder change without the profile changing: look again now and then.
    this.interval = setInterval(() => { if (this.connection.state === 'connected') this.schedule(0) }, 10 * 60_000)
    this.interval.unref?.()
    return () => {
      off()
      this.watcher?.close()
      if (this.timer !== undefined) clearTimeout(this.timer)
      if (this.interval !== undefined) clearInterval(this.interval)
    }
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    }, delay)
    this.timer.unref?.()
  }

  /** Send the plugins once (uploading tarballs the host lacks). */
  async sync(): Promise<PluginsApplied | undefined> {
    let setup: PluginSetup | undefined
    try {
      setup = await readPluginSetup(this.home, this.profile, this.except)
    } catch (error) {
      this.warn(`${this.alias}: reading the ${this.profile} profile's plugins: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    // No profile here is never a reason to strip the host's plugins.
    if (setup === undefined) return undefined
    for (const follower of this.followers) await follower(setup).catch(() => undefined)
    const plan = planOf(setup)
    const skipped = setup.skipped.map((entry) => `${entry.name} (${entry.reason})`).join('; ')
    if (skipped !== this.skippedReport) {
      this.skippedReport = skipped
      if (skipped !== '') this.warn(`${this.alias}: not sending ${skipped}; the host keeps what it has of ${setup.skipped.length === 1 ? 'it' : 'them'}`)
    }
    let applied: PluginsApplied
    try {
      applied = await this.connection.request('plugins.sync', plan)
      if (applied.need.length > 0) {
        for (const name of applied.need) {
          const plugin = setup.plugins.find((p) => p.name === name)
          if (plugin === undefined || plugin.source.kind !== 'tarball') continue
          const bytes = await packPlugin(plugin)
          await this.connection.request('plugins.upload', { name, hash: plugin.source.hash, sha256: createHash('sha256').update(bytes).digest('hex'), data: bytes.toString('base64') })
        }
        applied = await this.connection.request('plugins.sync', plan)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`${this.alias}: could not update its plugins (${message})${/unknown method/.test(message) ? `; \`dsh-remote upgrade ${this.alias}\` updates the companion` : ''}`)
      return undefined
    }
    if (applied.installed.length > 0) this.log(`${this.alias}: installed ${applied.installed.join(', ')}`)
    if (applied.removed.length > 0) this.log(`${this.alias}: removed ${applied.removed.join(', ')}`)
    else if (applied.changed && applied.installed.length === 0) this.log(`${this.alias}: plugins updated to match the ${this.profile} profile`)
    const report = applied.missing.join(',')
    if (report !== this.reported) {
      this.reported = report
      if (applied.missing.length > 0) this.warn(`${this.alias}'s DSH has no ${applied.missing.join(', ')}; conversations there run without ${applied.missing.length === 1 ? 'it' : 'them'} (a newer DSH there may have ${applied.missing.length === 1 ? 'it' : 'them'})`)
    }
    return applied
  }
}
