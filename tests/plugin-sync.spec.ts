import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { Config } from '../src/index.ts'
import { applyMemory, readMemoryCopies, storeKey } from '../src/dreaming-sync.ts'
import { applyModels } from '../src/model-sync.ts'
import { applyPlugins, packageContents, packPlugin, planOf, PluginSync, readPluginSetup, storeTarball, tarballPath, type PluginPlan } from '../src/plugin-sync.ts'

const temp = (): string => mkdtempSync(join(tmpdir(), 'dsh-remote-plugins-'))
const write = (path: string, text: string): void => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }

/** A desktop profile here: built-ins (one of them only in the app), this plugin, the browser bridge, dsh-dreaming from npm, one plugin from a folder. */
function desktopHome(): { home: string; folder: string } {
  const home = temp()
  const folder = join(temp(), 'my-plugin')
  write(join(folder, 'package.json'), JSON.stringify({ name: '@me/my-plugin', version: '1.0.0', files: ['lib/*.js', 'cordis.patch.yml'] }))
  write(join(folder, 'lib', 'index.js'), 'export const name = "mine"\n')
  write(join(folder, 'lib', 'skip.ts'), 'not packed\n')
  write(join(folder, 'cordis.patch.yml'), '- insert: []\n')
  write(join(folder, 'README.md'), '# mine\n')
  write(join(folder, 'node_modules', 'x', 'index.js'), 'not packed\n')
  const profile = join(home, 'profiles', 'desktop')
  write(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-desktop-host', '@natgurlain/dsh-remote', '@natgurlain/dsh-browser-agent', '@natgurlain/dsh-dreaming', '@me/my-plugin'] } },
    dependencies: {
      '@natgurlain/dsh-remote': 'file:/x/dsh-remote.tgz',
      '@natgurlain/dsh-browser-agent': 'link:/x/browser',
      '@natgurlain/dsh-dreaming': '^0.3.3',
      '@me/my-plugin': `link:${folder}`,
    },
  }))
  write(join(profile, 'node_modules', '@natgurlain', 'dsh-dreaming', 'package.json'), JSON.stringify({ name: '@natgurlain/dsh-dreaming', version: '0.3.4' }))
  write(join(profile, 'cordis.patch.yml'), [
    '- id: llm-a',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '- id: dreaming',
    '  name: "@natgurlain/dsh-dreaming"',
    '  config:',
    '    root: /Users/me/memory',
    '    maxSessionsPerDream: 5',
    '    import: { claudeCode: true }',
    '    auto: { enabled: true, intervalHours: 12 }',
    '- id: mine',
    '  name: "@me/my-plugin/sub"',
    '  config: { a: 1 }',
    '- id: dsh-remote',
    '  name: "@natgurlain/dsh-remote"',
    '',
  ].join('\n'))
  return { home, folder }
}

/** A host's DSH home: its web profile with the companion and model rows. */
function hostHome(): string {
  const home = temp()
  const profile = join(home, 'profiles', 'web')
  write(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', dependencies: { '@natgurlain/dsh-remote': 'file:/c.tgz' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@host/own'] } } }))
  write(join(profile, 'cordis.patch.yml'), '- id: llm-a\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n- insert:\n    - id: dsh-remote-host\n      name: \'@natgurlain/dsh-remote/host\'\n')
  return home
}

const companion = { socket: '/s', version: '1' }

describe('plugin sync', () => {
  it('reads the plugins the host should have, with their config, and makes the host a reader of memory', async () => {
    const { home, folder } = desktopHome()
    const setup = await readPluginSetup(home, 'desktop')
    expect(setup?.bundles).toEqual(['@deepseek-ai/dsh-base', '@natgurlain/dsh-dreaming', '@me/my-plugin'])
    expect(setup?.plugins.map((p) => [p.name, p.source.kind])).toEqual([['@deepseek-ai/dsh-base', 'builtin'], ['@natgurlain/dsh-dreaming', 'npm'], ['@me/my-plugin', 'tarball']])
    // The installed version, not the range.
    expect(setup?.plugins[1]?.source).toEqual({ kind: 'npm', version: '0.3.4' })
    expect(setup?.plugins[2]?.dir).toBe(folder)
    expect(setup?.dreamingRoot).toBe('/Users/me/memory')
    const rows = parse(planOf(setup!).rows) as Array<{ id: string; config: Record<string, unknown> }>
    expect(rows.map((row) => row.id)).toEqual(['dreaming', 'mine'])
    // This machine's paths and imports stay here; the host never dreams.
    expect(rows[0]?.config).toEqual({ maxSessionsPerDream: 5, auto: { enabled: false, intervalHours: 12 } })
    // An exclude list replaces the default.
    // Without a row here, the host's row starts from the bundle's own config (a row replaces it whole).
    const plain = desktopHome()
    const profile = join(plain.home, 'profiles', 'desktop')
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: llm-a\n  name: x\n')
    write(join(profile, 'node_modules', '@natgurlain', 'dsh-dreaming', 'cordis.patch.yml'), "- insert:\n    - id: dreaming\n      name: '@natgurlain/dsh-dreaming'\n      config:\n        maxSessionsPerDream: 20\n        auto:\n          enabled: true\n          intervalHours: 24\n")
    const fromBundle = await readPluginSetup(plain.home, 'desktop')
    expect(fromBundle?.dreamingRoot).toBe(join(plain.home, 'dreaming'))
    expect((parse(planOf(fromBundle!).rows) as Array<{ config: unknown }>)[0]?.config).toEqual({ maxSessionsPerDream: 20, auto: { enabled: false, intervalHours: 24 } })
    // A plugin whose folder is gone is not sent, and the host keeps what it has of it. The app's own part is never sent, even with an empty exclude list.
    const all = await readPluginSetup(home, 'desktop', [])
    expect(all?.skipped.map((entry) => entry.name)).toEqual(['@natgurlain/dsh-browser-agent'])
    expect(all?.bundles).not.toContain('@natgurlain/dsh-browser-agent')
    expect(planOf(all!).keep).toEqual(['@natgurlain/dsh-browser-agent'])
    expect(await readPluginSetup(home, 'missing')).toBeUndefined()
  })

  it('sends this package as the companion: its code, not its bundle or settings', async () => {
    const { home } = desktopHome()
    const self = join(home, 'profiles', 'desktop', 'node_modules', '@natgurlain', 'dsh-remote')
    write(join(self, 'package.json'), JSON.stringify({ name: '@natgurlain/dsh-remote', version: '9.9.9', files: ['lib'] }))
    write(join(self, 'lib', 'index.js'), 'export const v = 1\n')
    const setup = await readPluginSetup(home, 'desktop')
    const companionPackage = setup?.plugins.find((p) => p.name === '@natgurlain/dsh-remote')
    expect(companionPackage?.source).toEqual({ kind: 'tarball', hash: (await packageContents(self)).hash })
    // The host's profile lists dsh-remote itself; this machine's settings row (its hosts) stays here.
    expect(setup?.bundles).not.toContain('@natgurlain/dsh-remote')
    expect(planOf(setup!).rows).not.toContain('dsh-remote')
    // The same code is the same hash, so an unchanged companion is never reinstalled.
    expect((await readPluginSetup(home, 'desktop'))?.plugins.find((p) => p.name === '@natgurlain/dsh-remote')?.source).toEqual(companionPackage?.source)

    // On the host: installing it keeps the host's own bundle entry, and a new version changes the patch.
    const host = hostHome()
    const calls: string[][] = []
    const options = { packageManager: async (args: string[]) => { calls.push(args) }, builtin: () => true }
    const plan = planOf(setup!)
    const hash = (companionPackage!.source as { hash: string }).hash
    const bytes = await packPlugin(companionPackage!)
    await storeTarball(host, '@natgurlain/dsh-remote', hash, createHash('sha256').update(bytes).digest('hex'), bytes.toString('base64'))
    for (const other of plan.packages.filter((p) => p.source.kind === 'tarball' && p.name !== '@natgurlain/dsh-remote')) {
      const data = Buffer.from(other.name)
      await storeTarball(host, other.name, (other.source as { hash: string }).hash, createHash('sha256').update(data).digest('hex'), data.toString('base64'))
    }
    const applied = await applyPlugins({ home: host }, companion, plan, options)
    expect(applied.installed).toContain('@natgurlain/dsh-remote')
    expect(calls[0]).toContain(tarballPath(host, '@natgurlain/dsh-remote', hash))
    const bundles = (): string[] => (JSON.parse(readFileSync(join(host, 'profiles', 'web', 'package.json'), 'utf8')) as { dsh: { profile: { bundles: string[] } } }).dsh.profile.bundles
    expect(bundles()).not.toContain('@natgurlain/dsh-remote')
    expect(readFileSync(join(host, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')).toContain(`@natgurlain/dsh-remote@tgz:${hash}`)
  })

  it('packs a folder plugin like npm does, with a stable content hash', async () => {
    const { home, folder } = desktopHome()
    const setup = await readPluginSetup(home, 'desktop')
    const plugin = setup!.plugins[2]!
    const first = await packageContents(folder)
    expect(first.files.map((f) => f.path)).toEqual(['README.md', 'cordis.patch.yml', 'lib/index.js', 'package.json'])
    expect((await packageContents(folder)).hash).toBe(first.hash)
    expect(plugin.source).toEqual({ kind: 'tarball', hash: first.hash })
    const out = temp()
    writeFileSync(join(out, 'p.tgz'), await packPlugin(plugin))
    execFileSync('tar', ['-xzf', join(out, 'p.tgz'), '-C', out])
    expect(readFileSync(join(out, 'package', 'lib', 'index.js'), 'utf8')).toBe('export const name = "mine"\n')
    expect(JSON.parse(readFileSync(join(out, 'package', 'package.json'), 'utf8')).name).toBe('@me/my-plugin')
    expect(existsSync(join(out, 'package', 'lib', 'skip.ts'))).toBe(false)
    // A changed file is a new version.
    writeFileSync(join(folder, 'lib', 'index.js'), 'export const name = "mine2"\n')
    expect((await packageContents(folder)).hash).not.toBe(first.hash)
  })

  it('installs on the host, keeps its own plugins, and removes only what it synced', async () => {
    const host = hostHome()
    const calls: string[][] = []
    const options = { packageManager: async (args: string[]) => { calls.push(args) }, builtin: (name: string) => name !== '@deepseek-ai/dsh-new' }
    const hash = 'a'.repeat(64)
    const plan: PluginPlan = {
      packages: [
        { name: '@deepseek-ai/dsh-base', source: { kind: 'builtin' } },
        { name: '@deepseek-ai/dsh-new', source: { kind: 'builtin' } },
        { name: '@natgurlain/dsh-dreaming', source: { kind: 'npm', version: '0.3.4' } },
        { name: '@me/my-plugin', source: { kind: 'tarball', hash } },
      ],
      bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-new', '@natgurlain/dsh-dreaming', '@me/my-plugin'],
      rows: '- id: dreaming\n  name: "@natgurlain/dsh-dreaming"\n  config:\n    auto: { enabled: false }\n',
    }
    // A tarball the host lacks: nothing changes until it is uploaded.
    expect(await applyPlugins({ home: host }, companion, plan, options)).toEqual({ changed: false, need: ['@me/my-plugin'], installed: [], removed: [], missing: [] })
    expect(calls).toEqual([])
    const bytes = Buffer.from('tarball')
    await expect(storeTarball(host, '@me/my-plugin', hash, 'b'.repeat(64), bytes.toString('base64'))).rejects.toThrow(/corrupt/)
    await storeTarball(host, '@me/my-plugin', hash, createHash('sha256').update(bytes).digest('hex'), bytes.toString('base64'))

    const applied = await applyPlugins({ home: host }, companion, plan, options)
    expect(applied).toEqual({ changed: true, need: [], installed: ['@natgurlain/dsh-dreaming', '@me/my-plugin'], removed: [], missing: ['@deepseek-ai/dsh-new'] })
    expect(calls).toEqual([['add', '@natgurlain/dsh-dreaming@0.3.4', tarballPath(host, '@me/my-plugin', hash)]])
    const manifest = (): { dsh: { profile: { bundles: string[] } } } => JSON.parse(readFileSync(join(host, 'profiles', 'web', 'package.json'), 'utf8'))
    expect(manifest().dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@host/own', '@natgurlain/dsh-dreaming', '@me/my-plugin'])
    const patch = (): string => readFileSync(join(host, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
    // Model rows (from before syncs kept them apart), plugin rows, then the companion.
    expect((parse(patch()) as Array<{ id?: string; insert?: Array<{ id: string }> }>).map((row) => row.id ?? row.insert?.[0]?.id)).toEqual(['llm-a', 'dreaming', 'dsh-remote-host'])

    // Nothing changed: nothing runs.
    calls.length = 0
    expect((await applyPlugins({ home: host }, companion, plan, options)).changed).toBe(false)
    expect(calls).toEqual([])

    // A new version of an installed plugin, same bundles and rows: the patch must
    // still change, because DSH reloads plugin code only on a bundles or patch change.
    expect(patch()).toContain(`# Synced plugin packages: @me/my-plugin@tgz:${hash} @natgurlain/dsh-dreaming@npm:0.3.4`)
    const newer = 'c'.repeat(64)
    const bytes2 = Buffer.from('tarball v2')
    await storeTarball(host, '@me/my-plugin', newer, createHash('sha256').update(bytes2).digest('hex'), bytes2.toString('base64'))
    const before = patch()
    const updated: PluginPlan = { ...plan, packages: plan.packages.map((p) => p.name === '@me/my-plugin' ? { ...p, source: { kind: 'tarball', hash: newer } } : p) }
    expect(await applyPlugins({ home: host }, companion, updated, options)).toMatchObject({ changed: true, installed: ['@me/my-plugin'] })
    expect(patch()).not.toBe(before)
    expect(patch()).toContain(`@me/my-plugin@tgz:${newer}`)
    expect(manifest().dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@host/own', '@natgurlain/dsh-dreaming', '@me/my-plugin'])
    // Back to the first version for the steps below.
    expect((await applyPlugins({ home: host }, companion, plan, options)).changed).toBe(true)
    expect(patch()).toBe(before)
    calls.length = 0

    // A model change keeps the plugin rows.
    await applyModels(host, companion, '- id: llm-b\n  name: x\n', [])
    expect((parse(patch()) as Array<{ id?: string; insert?: Array<{ id: string }> }>).map((row) => row.id ?? row.insert?.[0]?.id)).toEqual(['llm-b', 'dreaming', 'dsh-remote-host'])

    // This machine could not read my-plugin this time: the host keeps it.
    calls.length = 0
    const held = await applyPlugins({ home: host }, companion, { ...plan, packages: plan.packages.filter((p) => p.name !== '@me/my-plugin'), bundles: plan.bundles.filter((name) => name !== '@me/my-plugin'), keep: ['@me/my-plugin'] }, options)
    expect(held.removed).toEqual([])
    expect(calls).toEqual([])
    expect(manifest().dsh.profile.bundles).toContain('@me/my-plugin')

    // This machine drops dsh-dreaming: the host loses it, keeps its own and the built-in it had.
    const dropped: PluginPlan = { packages: plan.packages.filter((p) => p.name !== '@natgurlain/dsh-dreaming'), bundles: plan.bundles.filter((name) => name !== '@natgurlain/dsh-dreaming'), rows: '' }
    const after = await applyPlugins({ home: host }, companion, dropped, options)
    expect(after.removed).toEqual(['@natgurlain/dsh-dreaming'])
    expect(calls).toEqual([['remove', '@natgurlain/dsh-dreaming']])
    expect(manifest().dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@host/own', '@me/my-plugin'])
    expect(patch()).not.toContain('dreaming')
    expect(patch()).toContain('llm-b')
  })
})

describe('the host entry', () => {
  it('leaves no plugin out unless the entry says so, and does not share the browser', () => {
    const parse = Config as unknown as (value: unknown) => { hosts: Array<{ pluginsExcept?: string[]; shareBrowser?: boolean }> }
    const plain = parse({ hosts: [{ alias: 'a', socket: '/s' }] }).hosts[0]
    expect(plain?.pluginsExcept).toEqual([])
    expect(plain?.shareBrowser).not.toBe(true)
    expect(parse({ hosts: [{ alias: 'a', socket: '/s', pluginsExcept: ['x'] }] }).hosts[0]?.pluginsExcept).toEqual(['x'])
  })
})

describe('sending plugins', () => {
  it('sends memory first, uploads the tarballs the host asks for, then syncs again', async () => {
    const { home } = desktopHome()
    const host = hostHome()
    const calls: string[] = []
    const installs: string[][] = []
    const connection = {
      state: 'connected',
      onState: () => () => undefined,
      request: async (method: string, params: Record<string, unknown>) => {
        calls.push(method)
        if (method === 'plugins.sync') return applyPlugins({ home: host }, companion, params as unknown as PluginPlan, { packageManager: async (args) => { installs.push(args) }, builtin: () => true })
        if (method === 'plugins.upload') { await storeTarball(host, params.name as string, params.hash as string, params.sha256 as string, params.data as string); return null }
        throw new Error(`unexpected ${method}`)
      },
    }
    const warnings: string[] = []
    const sync = new PluginSync('h', connection as never, home, 'desktop', [], () => undefined, (message) => { warnings.push(message) })
    sync.beforeSync(async (setup) => { calls.push(`memory:${setup.dreamingRoot ?? ''}`) })
    const applied = await sync.sync()
    expect(calls).toEqual(['memory:/Users/me/memory', 'plugins.sync', 'plugins.upload', 'plugins.sync'])
    expect(applied?.installed).toEqual(['@natgurlain/dsh-dreaming', '@me/my-plugin'])
    expect(installs[0]?.[2]).toMatch(/me-my-plugin-[0-9a-f]{16}\.tgz$/)
    // The bridge's folder is gone here: one warning, and the host keeps what it has of it.
    expect(warnings).toEqual([expect.stringContaining('not sending @natgurlain/dsh-browser-agent')])
    calls.length = 0
    await sync.sync()
    expect(calls).toEqual(['memory:/Users/me/memory', 'plugins.sync'])
    expect(warnings).toHaveLength(1)
  })
})

describe('dsh-dreaming memory on a host', () => {
  it('sends global memory and the host folders\' memory, filed under the host folder', async () => {
    const root = temp()
    const placeholder = '/Users/me/.dsh/remote/jupyter/folders/proj'
    const stores = join(root, 'stores')
    write(join(stores, 'global', 'HEAD'), '2\n')
    write(join(stores, 'global', 'versions', 'v0002', 'snapshot.json'), '{"notes":[]}')
    write(join(stores, storeKey(placeholder), 'store.json'), JSON.stringify({ key: storeKey(placeholder), cwd: placeholder }))
    write(join(stores, storeKey(placeholder), 'HEAD'), '1\n')
    write(join(stores, storeKey('/Users/me/local'), 'store.json'), JSON.stringify({ key: storeKey('/Users/me/local'), cwd: '/Users/me/local' }))
    const copies = await readMemoryCopies(root, new Map([[placeholder, '/home/me/proj']]))
    expect(copies.map((copy) => copy.key)).toEqual([storeKey('/home/me/proj'), 'global'].sort())
    const ws = copies.find((copy) => copy.key === storeKey('/home/me/proj'))!
    expect(JSON.parse(Buffer.from(ws.files.find((f) => f.path === 'store.json')!.data, 'base64').toString())).toEqual({ key: storeKey('/home/me/proj'), cwd: '/home/me/proj' })

    const host = temp()
    const state = join(host, 'remote-sync', 'memory.json')
    write(join(host, 'dreaming', 'stores', 'ws-0000000000aa', 'HEAD'), 'host own\n')
    expect((await applyMemory(join(host, 'dreaming'), state, copies)).changed.sort()).toEqual(copies.map((copy) => copy.key).sort())
    expect(readFileSync(join(host, 'dreaming', 'stores', 'global', 'versions', 'v0002', 'snapshot.json'), 'utf8')).toBe('{"notes":[]}')
    expect(await applyMemory(join(host, 'dreaming'), state, copies)).toEqual({ changed: [], removed: [] })
    expect(await applyMemory(join(host, 'dreaming'), state, copies.filter((copy) => copy.key === 'global'))).toEqual({ changed: [], removed: [storeKey('/home/me/proj')] })
    expect(existsSync(join(host, 'dreaming', 'stores', storeKey('/home/me/proj')))).toBe(false)
    expect(existsSync(join(host, 'dreaming', 'stores', 'ws-0000000000aa', 'HEAD'))).toBe(true)
    await expect(applyMemory(join(host, 'dreaming'), state, [{ key: '../x', hash: 'h', files: [] }])).rejects.toThrow(/bad store/)
    await expect(applyMemory(join(host, 'dreaming'), state, [{ key: 'global', hash: 'h2', files: [{ path: '../../evil', data: '' }] }])).rejects.toThrow(/bad store/)
  })
})
