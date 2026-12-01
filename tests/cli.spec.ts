import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { profileName } from '../src/cli/main.ts'
import { checksumFor, nodePlatform, pickVersion } from '../src/cli/node-dist.ts'
import { assess, compareVersions, parsePreflight } from '../src/cli/preflight.ts'
import { buildPatch, DISABLED_ROWS, hasJs, JsExpression, parseEntries, providerRows, renderPatch, YAML_OPTIONS, type Entry } from '../src/cli/profile.ts'
import { runtimeLayout, type Manifest } from '../src/cli/provision.ts'
import { shq } from '../src/cli/exec.ts'

const DEFAULTS = `
# == @deepseek-ai/dsh-base
- id: subprocess
  name: '@deepseek-ai/dsh-subprocess-local'
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'
- id: sandbox-policy
  name: '@deepseek-ai/dsh-sandbox-policy'
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
    workspaceRoot: !!js process.cwd()
    additionalWritableRoots: !!js ctx.headlessStartup.additionalWritableRoots
  inject:
    - headlessStartup
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('sessions')
- id: storage-json
  name: '@deepseek-ai/dsh-storage-json'
  config:
    root: !!js dshHomePath('storages')
- id: ptc-runtime
  name: '@deepseek-ai/dsh-ptc-runtime-node'
- id: fs-sandbox
  name: '@deepseek-ai/dsh-fs-sandbox'
`

const MANIFEST: Manifest = {
  dshVersion: '0.2.2-rc.5', nodeVersion: '24.22.3', runtimeDir: '/home/u/.dsh-remote/runtime-0.2.2-rc.5',
  node: '/home/u/.dsh-remote/runtime-0.2.2-rc.5/node/bin/node',
  helper: '/home/u/.dsh-remote/runtime-0.2.2-rc.5/app/node_modules/@deepseek-ai/dsh-ssh/lib/helper.js', helperHash: 'a'.repeat(64),
  bootstrap: '/home/u/.dsh-remote/runtime-0.2.2-rc.5/app/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js', bootstrapHash: 'b'.repeat(64),
  rg: '/usr/bin/rg', installedAt: '2026-11-30T00:00:00.000Z',
}

describe('profile patch', () => {
  const defaults = parseEntries(DEFAULTS)
  const patch = buildPatch({ alias: 'box', manifest: MANIFEST, workspace: '/home/u/proj', stateDir: '/Users/me/.dsh/remote/box', defaults, providers: [] })
  const byId = (id: string): Entry | undefined => patch.find((entry) => entry.id === id)

  it('keeps !!js expressions through parse and render', () => {
    const policy = defaults.find((entry) => entry.id === 'sandbox-policy')?.config as Record<string, unknown>
    expect(policy.mode).toBeInstanceOf(JsExpression)
    expect(renderPatch(patch)).toContain("mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'")
    expect(hasJs(renderPatch(patch))).toBe(true)
  })

  it('disables only the local rows the template has', () => {
    expect(patch.filter((entry) => entry.disabled === true).map((entry) => entry.id)).toEqual(['subprocess', 'sandbox', 'fs-sandbox'])
    expect(DISABLED_ROWS).toContain('directory-picker')
  })

  it('moves sessions and storages to the host folder', () => {
    expect(byId('session-persistence-jsonl')?.config).toEqual({ root: '/Users/me/.dsh/remote/box/sessions' })
    expect(byId('storage-json')?.config).toEqual({ root: '/Users/me/.dsh/remote/box/storages' })
  })

  it('points the sandbox at the remote workspace and keeps the other fields', () => {
    const config = byId('sandbox-policy')?.config as Record<string, unknown>
    expect(config.workspaceRoot).toBe('/home/u/proj')
    expect((config.additionalWritableRoots as JsExpression).source).toBe('ctx.headlessStartup.additionalWritableRoots')
    expect(byId('sandbox-policy')).not.toHaveProperty('inject')
  })

  it('adds an empty additionalWritableRoots when the template has none', () => {
    const plain = parseEntries(DEFAULTS.replace(/\n {4}additionalWritableRoots:.*$/m, ''))
    const config = buildPatch({ alias: 'box', manifest: MANIFEST, workspace: '/w', stateDir: '/s', defaults: plain, providers: [] }).find((entry) => entry.id === 'sandbox-policy')?.config as Record<string, unknown>
    expect(config.additionalWritableRoots).toEqual([])
  })

  it('runs PTC with the remote node and bootstrap', () => {
    expect(byId('ptc-runtime')?.config).toEqual({ launch: { kind: 'node-script', executable: MANIFEST.node, bootstrapPath: MANIFEST.bootstrap } })
  })

  it('inserts the four provider rows as separate loader entries', () => {
    const insert = patch.find((entry) => entry.insert !== undefined)?.insert
    expect(insert).toEqual([
      {
        id: 'remote-ssh',
        name: '@natgurlain/dsh-remote',
        config: {
          host: 'box',
          launch: { kind: 'node-script', node: MANIFEST.node, bootstrapPath: MANIFEST.bootstrap, bootstrapHash: MANIFEST.bootstrapHash },
          helper: MANIFEST.helper, helperHash: MANIFEST.helperHash, workspace: '/home/u/proj',
        },
      },
      { id: 'fs-ssh', name: '@deepseek-ai/dsh-fs-ssh' },
      { id: 'remote-subprocess', name: '@natgurlain/dsh-remote/subprocess', config: { rg: '/usr/bin/rg' } },
      { id: 'sandbox-ssh', name: '@deepseek-ai/dsh-sandbox-ssh' },
    ])
  })

  it('renders valid YAML with a header', () => {
    const text = renderPatch(patch)
    expect(text.startsWith('# Generated by dsh-remote')).toBe(true)
    expect(Array.isArray(parse(text, YAML_OPTIONS))).toBe(true)
  })

  it('copies only provider rows from the source profile', () => {
    const source = parseEntries(`
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config: { provider: nearai, model: m }
- id: llm-pi-ai
  config: { providers: { nearai: { apiKeyEnv: NEARAI_API_KEY } } }
- id: ui-chat
  config: { transcriptView: detailed }
`)
    expect(providerRows(source).map((entry) => entry.id)).toEqual(['agent-default-model', 'llm-pi-ai'])
  })
})

describe('preflight', () => {
  const output = 'uname=Linux x86_64\nhome=/home/u\nldd=ldd (Ubuntu GLIBC 2.43-2ubuntu2.7) 2.43\nrg=/usr/bin/rg\ngit=/usr/bin/git\nbwrap=/usr/bin/bwrap\nfree=491520000\n'

  it('parses the host facts', () => {
    expect(parsePreflight(output)).toEqual({ os: 'linux', arch: 'x64', home: '/home/u', glibc: '2.43', rg: '/usr/bin/rg', git: '/usr/bin/git', bwrap: '/usr/bin/bwrap', freeKiB: 491520000 })
  })

  it('reads glibc from the GNU libc banner too', () => {
    expect(parsePreflight('uname=Linux aarch64\nhome=/root\nldd=ldd (GNU libc) 2.34\n').glibc).toBe('2.34')
  })

  it('rejects unsupported hosts', () => {
    expect(() => parsePreflight('uname=FreeBSD amd64\nhome=/h\n')).toThrow(/Linux or macOS/)
    expect(() => parsePreflight('uname=Linux riscv64\nhome=/h\n')).toThrow(/x86_64 or arm64/)
  })

  it('blocks old glibc and musl, warns about missing tools', () => {
    expect(assess({ os: 'linux', arch: 'x64', home: '/h', glibc: '2.17' }).errors[0]).toMatch(/2\.17/)
    expect(assess({ os: 'linux', arch: 'x64', home: '/h' }).errors[0]).toMatch(/musl/)
    const { errors, warnings } = assess({ os: 'linux', arch: 'x64', home: '/h', glibc: '2.39' })
    expect(errors).toEqual([])
    expect(warnings.join('\n')).toMatch(/ripgrep/)
    expect(warnings.join('\n')).toMatch(/bubblewrap/)
  })

  it('compares versions numerically', () => {
    expect(compareVersions('2.28', '2.28')).toBe(0)
    expect(compareVersions('2.4', '2.28')).toBe(-1)
    expect(compareVersions('24.10.0', '24.9.0')).toBe(1)
  })
})

describe('node distribution', () => {
  it('picks the newest 24.x at or above 24.9', () => {
    expect(pickVersion([{ version: 'v25.1.0' }, { version: 'v24.22.3' }, { version: 'v24.8.0' }, { version: 'v24.10.1' }])).toBe('24.22.3')
    expect(() => pickVersion([{ version: 'v24.8.0' }])).toThrow()
  })

  it('reads a checksum line', () => {
    const sums = `${'1'.repeat(64)}  node-v24.22.3-linux-x64.tar.xz\n${'2'.repeat(64)}  node-v24.22.3-linux-arm64.tar.xz\n`
    expect(checksumFor(sums, 'node-v24.22.3-linux-arm64.tar.xz')).toBe('2'.repeat(64))
    expect(() => checksumFor(sums, 'node-v24.22.3-darwin-arm64.tar.xz')).toThrow()
  })

  it('maps hosts to nodejs.org platforms', () => {
    expect(nodePlatform({ os: 'linux', arch: 'arm64' })).toBe('linux-arm64')
  })
})

describe('runtime layout and names', () => {
  it('lays out the runtime per DSH version', () => {
    const layout = runtimeLayout('/home/u/', '0.2.2-rc.5')
    expect(layout.dir).toBe('/home/u/.dsh-remote/runtime-0.2.2-rc.5')
    expect(layout.helper).toBe(MANIFEST.helper)
    expect(() => runtimeLayout('/home/u', '0.2; rm -rf /')).toThrow()
  })

  it('names profiles after the alias', () => {
    expect(profileName('jupyter')).toBe('remote-jupyter')
    expect(profileName('me@box.lan')).toBe('remote-me-box-lan')
  })

  it('quotes for the shell', () => {
    expect(shq("it's")).toBe(`'it'\\''s'`)
  })
})
