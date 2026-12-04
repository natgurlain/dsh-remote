import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { hostLayout, hostPatch } from '../src/cli/host.ts'
import { readModelSetup } from '../src/cli/models.ts'
import { applyModels, composeHostPatch, envKeyNames, ModelSync } from '../src/model-sync.ts'

const PROFILE = `- id: llm-pi-ai
  config:
    providers:
      - id: near
        apiKeyEnv: NEARAI_API_KEY
        models: [glm]
      - id: inkling
        apiKeyEnv: INKLING_LOCAL_API_KEY
        models: [qwen]
- id: dsh-remote
  name: '@natgurlain/dsh-remote'
  config:
    hosts: [{ alias: box, socket: /s }]
`

function home(profile = PROFILE): string {
  const dir = mkdtempSync(join(tmpdir(), 'models-'))
  mkdirSync(join(dir, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), profile)
  return dir
}

describe('host model patch', () => {
  it('is the same text the CLI writes, so a sync after setup changes nothing', () => {
    const layout = hostLayout('/home/u')
    expect(composeHostPatch('# m\n- id: x\n', `${layout.base}/run/companion.sock`, '1')).toBe(hostPatch('# m\n- id: x\n', layout, '1'))
  })

  it('reads key names from a .env without their values', () => {
    expect(envKeyNames('A="1"\nB=2\n# C=3\nbad line\n')).toEqual(['A', 'B'])
  })
})

describe('applying models on the host', () => {
  const companion = { socket: '/s', version: '1' }

  it('rewrites the web profile only when the models differ, and names the keys it lacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-'))
    mkdirSync(join(dir, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(dir, '.env'), 'INKLING_LOCAL_API_KEY="x"\n')
    const file = join(dir, 'profiles', 'web', 'cordis.patch.yml')
    const first = await applyModels(dir, companion, '- id: a\n', ['NEARAI_API_KEY', 'INKLING_LOCAL_API_KEY'])
    expect(first).toEqual({ changed: true, missingKeys: ['NEARAI_API_KEY'] })
    expect(readFileSync(file, 'utf8')).toBe(composeHostPatch('- id: a\n', '/s', '1'))
    const written = statSync(file).mtimeMs
    expect(await applyModels(dir, companion, '- id: a\n', [])).toEqual({ changed: false, missingKeys: [] })
    expect(statSync(file).mtimeMs).toBe(written)
    expect((await applyModels(dir, companion, '- id: b\n', [])).changed).toBe(true)
  })
})

describe('following this machine\'s models', () => {
  function connection(reply: { changed: boolean; missingKeys: string[] }) {
    const listeners = new Set<(state: string) => void>()
    return {
      request: vi.fn(async () => reply),
      onState: (listener: (state: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      emit: (state: string) => { for (const l of listeners) l(state) },
    }
  }

  it('sends the source profile\'s model rows and key names', async () => {
    const dir = home()
    const conn = connection({ changed: true, missingKeys: [] })
    const logs: string[] = []
    const sync = new ModelSync('box', conn as never, dir, 'desktop', (m) => { logs.push(m) }, (m) => { logs.push(m) })
    await sync.sync()
    const setup = await readModelSetup(dir, 'desktop')
    expect(conn.request).toHaveBeenCalledWith('models.sync', { patch: setup.patch, keys: ['NEARAI_API_KEY', 'INKLING_LOCAL_API_KEY'] })
    expect(setup.patch).not.toContain('@natgurlain/dsh-remote')
    expect(logs).toEqual(['box: models updated to match the desktop profile'])
  })

  it('warns once about missing keys, with the command that copies them', async () => {
    const conn = connection({ changed: false, missingKeys: ['NEARAI_API_KEY'] })
    const warnings: string[] = []
    const sync = new ModelSync('box', conn as never, home(), 'desktop', () => undefined, (m) => { warnings.push(m) })
    await sync.sync()
    await sync.sync()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('dsh-remote upgrade box --copy-keys --keys NEARAI_API_KEY')
  })

  it('never empties the host\'s models when the source profile has none', async () => {
    const conn = connection({ changed: true, missingKeys: [] })
    const warnings: string[] = []
    const sync = new ModelSync('box', conn as never, mkdtempSync(join(tmpdir(), 'none-')), 'desktop', () => undefined, (m) => { warnings.push(m) })
    expect(await sync.sync()).toBeUndefined()
    expect(conn.request).not.toHaveBeenCalled()
    expect(warnings[0]).toContain('left as they are')
  })

  it('syncs on connect and when the profile changes', async () => {
    const dir = home()
    const conn = connection({ changed: false, missingKeys: [] })
    const stop = new ModelSync('box', conn as never, dir, 'desktop', () => undefined, () => undefined).start()
    try {
      conn.emit('connected')
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(1) })
      writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), PROFILE.replace('[qwen]', '[qwen, mini]'))
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(2) }, { timeout: 4_000 })
      expect(JSON.stringify(conn.request.mock.calls[1])).toContain('mini')
    } finally {
      stop()
    }
  })
})
