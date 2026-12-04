import { describe, expect, it } from 'vitest'
import { shq } from '../src/cli/exec.ts'
import { envFile, hostLayout, mergeKeysCommand } from '../src/cli/host.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keyNames } from '../src/cli/models.ts'
import { checksumFor, nodePlatform, pickVersion } from '../src/cli/node-dist.ts'
import { assess, compareVersions, parsePreflight } from '../src/cli/preflight.ts'
import { hasJs, JsExpression, parseEntries, providerRows } from '../src/cli/profile.ts'
import { tunnelConfig } from '../src/cli/tunnel.ts'
import { VERSION } from '../src/version.ts'

const DESKTOP_PATCH = `
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config: { provider: nearai, model: m }
- id: llm-pi-ai
  config:
    providers:
      nearai: { apiKeyEnv: NEARAI_API_KEY, baseURL: https://example.test/v1 }
      local: { apiKeyEnv: LOCAL_KEY }
      again: { apiKeyEnv: NEARAI_API_KEY }
- id: ui-chat
  config: { transcriptView: detailed, mode: !!js "process.env.X ?? 'a'" }
`

describe('model settings carried to the host', () => {
  const rows = providerRows(parseEntries(DESKTOP_PATCH))

  it('keeps only the provider rows', () => {
    expect(rows.map((row) => row.id)).toEqual(['agent-default-model', 'llm-pi-ai'])
  })

  it('names the keys those rows read, once each', () => {
    expect(keyNames(rows)).toEqual(['NEARAI_API_KEY', 'LOCAL_KEY'])
  })

  it('keeps !!js expressions as source text', () => {
    const ui = parseEntries(DESKTOP_PATCH).find((row) => row.id === 'ui-chat')?.config as Record<string, unknown>
    expect(ui.mode).toBeInstanceOf(JsExpression)
    expect(hasJs(DESKTOP_PATCH)).toBe(true)
  })
})

describe('host files', () => {
  it('keeps everything under ~/.dsh-remote', () => {
    const layout = hostLayout('/home/u/')
    expect(layout.base).toBe('/home/u/.dsh-remote')
    expect(layout.home).toBe('/home/u/.dsh-remote/home')
    expect(layout.env).toBe('/home/u/.dsh-remote/home/.env')
    expect(layout.dsh('0.2.2-rc.5').bin).toBe('/home/u/.dsh-remote/dsh-0.2.2-rc.5/node_modules/@deepseek-ai/dsh/lib/bin.js')
    expect(() => layout.dsh('0.2; rm -rf /')).toThrow()
  })

  it('writes keys as quoted .env lines and refuses what a line cannot hold', () => {
    expect(envFile({ NEARAI_API_KEY: 'sk-1 2"3' })).toBe('NEARAI_API_KEY="sk-1 2\\"3"\n')
    expect(() => envFile({ 'BAD NAME': 'x' })).toThrow()
    expect(() => envFile({ KEY: 'a\nb' })).toThrow()
  })
})

describe('tunnel config', () => {
  const effective = [
    'hostname 192.168.1.26', 'user me', 'port 22', 'identityfile ~/.ssh/id_ed25519', 'identityfile ~/.ssh/id_rsa',
    'localforward [127.0.0.1]:8888 [127.0.0.1]:8888', 'remoteforward 9000 localhost:9000', 'dynamicforward 1080',
    'proxyjump bastion', 'controlmaster auto', 'forwardagent yes', 'stricthostkeychecking ask', 'certificatefile none',
  ].join('\n')

  it('keeps how to reach the host and drops every forward, multiplexing and agent forwarding', () => {
    const config = tunnelConfig('jupyter', effective)
    expect(config.startsWith('Host jupyter\n')).toBe(true)
    for (const kept of ['hostname 192.168.1.26', 'user me', 'port 22', 'identityfile ~/.ssh/id_ed25519', 'identityfile ~/.ssh/id_rsa', 'proxyjump bastion', 'stricthostkeychecking ask']) {
      expect(config).toContain(kept)
    }
    for (const dropped of ['localforward', 'remoteforward', 'dynamicforward', 'controlmaster', 'forwardagent', 'certificatefile']) {
      expect(config).not.toContain(dropped)
    }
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

describe('small helpers', () => {
  it('quotes for the shell', () => {
    expect(shq("it's")).toBe(`'it'\\''s'`)
  })

  it('keeps VERSION equal to package.json', () => {
    expect(VERSION).toBe((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version)
  })
})

describe('key storage on the host', () => {
  it('replaces only the keys sent and keeps the others', () => {
    const home = mkdtempSync(join(tmpdir(), 'keys-'))
    const layout = { ...hostLayout('/home/u'), home, env: join(home, '.env') }
    writeFileSync(layout.env, 'NEARAI_API_KEY="near"\nINKLING_LOCAL_API_KEY="old"\n')
    execFileSync('sh', ['-c', mergeKeysCommand(layout, ['INKLING_LOCAL_API_KEY'])], { input: envFile({ INKLING_LOCAL_API_KEY: 'new' }) })
    expect(readFileSync(layout.env, 'utf8')).toBe('NEARAI_API_KEY="near"\nINKLING_LOCAL_API_KEY="new"\n')
    expect(() => mergeKeysCommand(layout, ['A|B'])).toThrow()
  })
})
