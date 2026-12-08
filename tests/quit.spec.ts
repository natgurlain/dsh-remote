import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { withHost, withHostSwitch } from '../src/cli/app.ts'

const QUIT = fileURLToPath(new URL('../src/quit.ts', import.meta.url))
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** An `ssh` that notes its arguments, and "apps": processes that ask for the host to quit with them. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'quit-'))
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh\necho "$@" >> '${dir}/calls'\n`)
  chmodSync(join(dir, 'ssh'), 0o755)
  const app = async (grace: number, then = '') => {
    const code = `import { quitWithApp, cancelQuit } from ${JSON.stringify(QUIT)}
const options = { alias: 'box', stateDir: ${JSON.stringify(dir)}, sshConfig: '/cfg', graceSeconds: ${String(grace)} }
quitWithApp(options); ${then}; console.log('up'); setInterval(() => {}, 1000)`
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', code], { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` }, stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((resolve) => { child.stdout.once('data', () => { resolve() }) })
    return child
  }
  return { dir, app, calls: () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') : [] }
}

describe('quitting DSH on the host with the app', () => {
  it('stops it once when the app is gone, even killed, and not before', async () => {
    const { app, calls, dir } = setup()
    // A plugin reload asks again in the same process: still one watcher.
    const child = await app(0, 'quitWithApp(options)')
    await wait(500)
    expect(calls()).toEqual([])
    child.kill('SIGKILL')
    await vi.waitFor(() => { expect(readFileSync(join(dir, 'plugin.log'), 'utf8')).toContain('stopped DSH on box') }, 5_000)
    await wait(300)
    expect(calls()).toHaveLength(1)
    expect(calls()[0]).toContain('box systemctl --user stop dsh-remote.service')
    expect(existsSync(join(dir, 'quit.pid'))).toBe(false)
  }, 15_000)

  it('leaves it running when the app restarts at once', async () => {
    const { app, calls } = setup()
    const first = await app(2)
    first.kill()
    const second = await app(0)
    await wait(2_500)
    expect(calls()).toEqual([])
    second.kill()
    await vi.waitFor(() => { expect(calls()).toHaveLength(1) }, 5_000)
  }, 15_000)

  it('leaves it running once the setting is off', async () => {
    const { app, calls } = setup()
    const child = await app(0, 'cancelQuit(options.stateDir)')
    child.kill()
    await wait(1_000)
    expect(calls()).toEqual([])
  }, 15_000)

  it('is a setting of the host that setup keeps', () => {
    const on = withHostSwitch(withHost('', { alias: 'box', socket: '/s' }), 'box', 'quitWithApp', true)
    expect(withHost(on, { alias: 'box', socket: '/new' })).toContain('quitWithApp: true')
    expect(withHostSwitch(on, 'box', 'quitWithApp', false)).not.toContain('quitWithApp')
  })
})
