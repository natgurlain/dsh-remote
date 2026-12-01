import { readFileSync } from 'node:fs'
import { SshConnection } from '@deepseek-ai/dsh-ssh'
import { describe, expect, it } from 'vitest'
import plugin, { RemoteSubprocessRuntime as Exported } from '../src/index.ts'
import subprocessEntry from '../src/subprocess-entry.ts'
import { RemoteSubprocessRuntime } from '../src/subprocess.ts'
import { canPatchControlCommand, controlArgs, RemoteSshConnection } from '../src/ssh.ts'
import { HOST_PATH_VARIABLES, isLocalRipgrep, remoteArgv, scrubEnv } from '../src/subprocess.ts'
import { VERSION } from '../src/version.ts'

describe('ssh control commands', () => {
  it('isolate control commands from the ssh config', () => {
    expect(controlArgs(['-O', 'forward', '-o', 'ExitOnForwardFailure=yes', '-L', '/a:/b'])).toEqual(['-F', 'none', '-O', 'forward', '-o', 'ExitOnForwardFailure=yes', '-L', '/a:/b'])
    expect(controlArgs(['-O', 'cancel', '-L', '/a:/b'])[0]).toBe('-F')
  })

  it('leave an explicit -F alone', () => {
    expect(controlArgs(['-F', '/etc/x', '-O', 'exit'])).toEqual(['-F', '/etc/x', '-O', 'exit'])
  })

  it('wrap the stock controlCommand in this dsh-ssh version', () => {
    expect(canPatchControlCommand()).toBe(true)
    const own = Object.getOwnPropertyDescriptor(RemoteSshConnection.prototype, 'controlCommand')?.value as unknown
    const base = (SshConnection.prototype as unknown as { controlCommand: unknown }).controlCommand
    expect(typeof own).toBe('function')
    expect(own).not.toBe(base)
  })

  it('calls the stock method on the same connection with -F none prepended', async () => {
    const calls: Array<{ self: unknown; args: string[]; signal: unknown }> = []
    const original = Object.getOwnPropertyDescriptor(SshConnection.prototype, 'controlCommand')
    Object.defineProperty(SshConnection.prototype, 'controlCommand', {
      configurable: true, writable: true,
      value: async function (this: unknown, args: string[], signal?: AbortSignal) { calls.push({ self: this, args, signal }) },
    })
    try {
      const connection = Object.create(RemoteSshConnection.prototype) as { controlCommand(args: string[], signal?: AbortSignal): Promise<void> }
      const signal = new AbortController().signal
      await connection.controlCommand(['-O', 'forward', '-o', 'ExitOnForwardFailure=yes', '-L', '/l:/r'], signal)
      expect(calls).toEqual([{ self: connection, args: ['-F', 'none', '-O', 'forward', '-o', 'ExitOnForwardFailure=yes', '-L', '/l:/r'], signal }])
    } finally {
      if (original !== undefined) Object.defineProperty(SshConnection.prototype, 'controlCommand', original)
    }
  })
})

describe('ripgrep rewrite', () => {
  const exists = (path: string): boolean => path === '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep/bin/rg'
  const local = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/node_modules/@vscode/ripgrep/bin/rg'

  it('recognises the packaged rg followed by --no-config', () => {
    expect(isLocalRipgrep([local, '--no-config', '--files'], exists)).toBe(true)
    expect(isLocalRipgrep([local, '--files'], exists)).toBe(false)
    expect(isLocalRipgrep(['/usr/bin/rg', '--no-config'], exists)).toBe(false)
    expect(isLocalRipgrep(['rg', '--no-config'], exists)).toBe(false)
    expect(isLocalRipgrep(['/bin/bash', '--no-config'], () => true)).toBe(false)
  })

  it('points it at the host rg, or rg on the host PATH', () => {
    expect(remoteArgv([local, '--no-config', '-l', 'x'], '/usr/bin/rg', exists)).toEqual(['/usr/bin/rg', '--no-config', '-l', 'x'])
    expect(remoteArgv([local, '--no-config', '--files'], undefined, exists)).toEqual(['/usr/bin/env', 'rg', '--no-config', '--files'])
  })

  it('leaves other commands alone', () => {
    const argv = ['/bin/bash', '-c', 'ls']
    expect(remoteArgv(argv, '/usr/bin/rg', exists)).toBe(argv)
  })
})

describe('environment scrub', () => {
  it('drops host-path DSH variables and keeps the rest', () => {
    const env = { DSH_HOME: '/Users/me/.dsh', DSH_PROFILE_DIR: '/Users/me/.dsh/profiles/x', DSH_INSTALL_DIR: '/x', DSH_NODE_EXECUTABLE: '/x/node', DSH_SESSION_ID: 's-1', DSH_SHELL: 'bash', PATH: '/usr/bin' }
    expect(scrubEnv(env)).toEqual({ DSH_SESSION_ID: 's-1', DSH_SHELL: 'bash', PATH: '/usr/bin' })
    expect(env.DSH_HOME).toBe('/Users/me/.dsh')
  })

  it('returns the same object when there is nothing to drop', () => {
    const env = { PATH: '/usr/bin' }
    expect(scrubEnv(env)).toBe(env)
    expect(scrubEnv(undefined)).toBeUndefined()
    expect(HOST_PATH_VARIABLES).toContain('DSH_HOME')
  })
})

describe('entry points', () => {
  it('export one provider class per loader row', () => {
    expect(plugin).toBe(RemoteSshConnection)
    expect(subprocessEntry).toBe(RemoteSubprocessRuntime)
    expect(Exported).toBe(RemoteSubprocessRuntime)
  })

  it('inherit the stock config schema and injections', () => {
    expect((plugin as unknown as { Config: unknown }).Config).toBe((SshConnection as unknown as { Config: unknown }).Config)
    expect((RemoteSubprocessRuntime as unknown as { inject: unknown }).inject).toEqual(['ssh'])
    const config = (RemoteSubprocessRuntime as unknown as { Config: (value: unknown) => unknown }).Config({ rg: '/usr/bin/rg' })
    expect(config).toEqual({ rg: '/usr/bin/rg', scrubEnv: true })
  })

  it('keeps VERSION equal to package.json', () => {
    expect(VERSION).toBe((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version)
  })
})
