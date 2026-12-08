import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeTunnelConfig } from '../src/cli/tunnel.ts'
import { HostConnection } from '../src/connection.ts'

const path = process.env.PATH

/** An `ssh` that answers `-G` with the address in a file, and otherwise notes the address it was told to use and fails. */
function fakeSsh(): { dir: string; address(value: string): void; used(): string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'dshr-'))
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
if [ "$1" = -G ]; then [ -s '${dir}/address' ] || exit 1; echo "hostname $(cat '${dir}/address')"; echo "localforward 8888 [127.0.0.1]:8888"; exit 0; fi
grep hostname "$2" >> '${dir}/used'; exit 255
`)
  chmodSync(join(dir, 'ssh'), 0o755)
  process.env.PATH = `${dir}:${path ?? ''}`
  return {
    dir,
    address: (value) => { writeFileSync(join(dir, 'address'), value) },
    used: () => { try { return readFileSync(join(dir, 'used'), 'utf8').trim().split('\n').map((l) => l.trim().split(' ')[1]!) } catch { return [] } },
  }
}

describe('the SSH settings of a host', () => {
  afterEach(() => { process.env.PATH = path })

  it('are read again before each connection, so a new address in ~/.ssh/config is used', async () => {
    const ssh = fakeSsh()
    const changes: boolean[] = []
    const warnings: string[] = []
    ssh.address('192.168.1.26')
    const connection = new HostConnection({
      alias: 'box', remoteSocket: '/s', stateDir: ssh.dir, sshConfig: join(ssh.dir, 'ssh_config'), log: () => undefined, warn: (m) => { warnings.push(m) },
      refreshConfig: async () => { changes.push((await writeTunnelConfig('box', ssh.dir)).changed) },
    })
    connection.start()
    try {
      await vi.waitFor(() => { expect(ssh.used()).toEqual(['192.168.1.26']) }, 5_000)
      ssh.address('100.64.0.1')
      await vi.waitFor(() => { expect(ssh.used()).toEqual(['192.168.1.26', '100.64.0.1']) }, 5_000)
      expect(changes).toEqual([true, true])
      expect(readFileSync(join(ssh.dir, 'ssh_config'), 'utf8')).not.toContain('forward')
      // Settings that cannot be read now: the ones from before stay in use.
      ssh.address('')
      await vi.waitFor(() => { expect(ssh.used()).toHaveLength(3) }, 5_000)
      expect(ssh.used()[2]).toBe('100.64.0.1')
      expect(warnings.some((w) => w.includes('keeping the SSH settings from before'))).toBe(true)
    } finally {
      await connection.stop()
    }
  }, 20_000)
})

describe('reconnecting', () => {
  afterEach(() => { process.env.PATH = path })

  it('makes one attempt at a time when the connection drops during the handshake', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dshr-'))
    // An ssh whose host answers hello and then drops the connection at the next request.
    writeFileSync(join(dir, 'ssh'), `#!${process.execPath}
const spec = process.argv[process.argv.indexOf('-L') + 1]
require('net').createServer((s) => {
  s.on('error', () => {})
  s.on('data', (d) => {
    for (const line of String(d).trim().split('\\n')) {
      const { id, method } = JSON.parse(line)
      if (method !== 'hello') return s.destroy()
      require('fs').appendFileSync(${JSON.stringify(join(dir, 'hellos'))}, '.')
      s.write(JSON.stringify({ id, result: { protocol: 3, dsh: 'x', home: '/', hostname: 'box' } }) + '\\n')
    }
  })
}).listen(spec.split(':')[0])
`)
    chmodSync(join(dir, 'ssh'), 0o755)
    process.env.PATH = `${dir}:${path ?? ''}`
    const connection = new HostConnection({ alias: 'box', remoteSocket: '/s', stateDir: dir, sshConfig: join(dir, 'c'), log: () => undefined })
    connection.onConnected = async () => { await connection.request('sessions.list', {}) }
    connection.start()
    try {
      await new Promise((resolve) => setTimeout(resolve, 6_000))
      // At once, after 1 s and after 2 s more; the next is due at 7 s.
      expect(readFileSync(join(dir, 'hellos'), 'utf8')).toBe('...')
    } finally {
      await connection.stop()
    }
  }, 20_000)
})
