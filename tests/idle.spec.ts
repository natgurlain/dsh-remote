import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { RUNNING_SCRIPT } from '../src/cli/host.ts'

const run = promisify(execFile)
let server: Server | undefined
afterEach(() => { server?.close(); server = undefined })

async function companion(reply: (frame: { id: number; method: string }) => unknown): Promise<string> {
  const socket = join(mkdtempSync(join(tmpdir(), 'idle-')), 'c.sock')
  server = createServer((conn) => {
    let buffer = ''
    conn.on('data', (data) => {
      buffer += String(data)
      const at = buffer.indexOf('\n')
      if (at === -1) return
      const frame = JSON.parse(buffer.slice(0, at)) as { id: number; method: string }
      // A push first, then the reply split across two writes.
      conn.write(`${JSON.stringify({ event: 'sessions.changed' })}\n`)
      const text = `${JSON.stringify(reply(frame))}\n`
      conn.write(text.slice(0, 5))
      setTimeout(() => conn.write(text.slice(5)), 20)
    })
  })
  await new Promise<void>((resolve) => server!.listen(socket, resolve))
  return socket
}

async function running(socket: string): Promise<unknown> {
  const { stdout } = await run(process.execPath, ['-e', RUNNING_SCRIPT, socket])
  return JSON.parse(stdout.trim())
}

describe('asking the host what runs', () => {
  it('lists running conversations and forks, not idle ones or subagents', async () => {
    const socket = await companion((frame) => ({
      id: frame.id,
      result: frame.method !== 'sessions.list' ? null : [
        { id: 'a', running: true, header: { cwd: '/w' } },
        { id: 'b', running: false, header: { cwd: '/w' } },
        { id: 'c', running: true, header: { cwd: '/w', parentSession: 'a', origin: 'subagent' } },
        { id: 'd', running: true, header: { cwd: '/f', parentSession: 'a' } },
      ],
    }))
    expect(await running(socket)).toEqual([{ id: 'a', cwd: '/w' }, { id: 'd', cwd: '/f' }])
  })

  it('answers null when the companion is not there or errs', async () => {
    expect(await running(join(tmpdir(), 'no-such.sock'))).toBeNull()
    expect(await running(await companion((frame) => ({ id: frame.id, error: { message: 'x' } })))).toBeNull()
  })
})
