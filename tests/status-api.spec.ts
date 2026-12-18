import { describe, expect, it } from 'vitest'
import {
  buildRemoteSnapshot,
  handleRemoteStatusRequest,
  handleRemoteUpgradeRequest,
  isVersionOutdated,
  UpgradeManager,
  UpgradeStatus,
} from '../src/status-api.ts'
import type { HostConnection } from '../src/connection.ts'

function makeConn(state: HostConnection['state'], dsh?: string): Pick<HostConnection, 'state' | 'hello'> {
  return {
    state,
    hello: dsh === undefined ? undefined : { protocol: 1, dsh, home: '/home/u', hostname: 'gpu-host' },
  }
}

describe('remote status and upgrade API', () => {
  it('detects outdated remote DSH versions accurately', () => {
    expect(isVersionOutdated('0.3.0-rc.4', '0.3.0-rc.2')).toBe(true)
    expect(isVersionOutdated('0.3.0-rc.4', '0.3.0-rc.4')).toBe(false)
    expect(isVersionOutdated('0.3.0-rc.4', 'unknown')).toBe(false)
    expect(isVersionOutdated('0.3.0-rc.4', null)).toBe(false)
    expect(isVersionOutdated(null, '0.3.0-rc.2')).toBe(false)
  })

  it('builds status snapshot with outdated flag and upgrade state', () => {
    const connections = new Map([
      ['gpu', makeConn('connected', '0.3.0-rc.2')],
      ['box2', makeConn('reconnecting', '0.3.0-rc.2')],
    ])
    const upgrades = new UpgradeManager()
    const snap = buildRemoteSnapshot('0.3.0-rc.4', ['gpu', 'box2'], connections, upgrades, 1_000)

    expect(snap.localVersion).toBe('0.3.0-rc.4')
    expect(snap.hosts[0]).toMatchObject({
      alias: 'gpu',
      connected: true,
      remoteVersion: '0.3.0-rc.2',
      outdated: true,
      upgrade: { status: UpgradeStatus.Idle },
    })
    expect(snap.hosts[1]).toMatchObject({
      alias: 'box2',
      connected: false,
      outdated: false,
    })
  })

  it('returns 404 for unknown host and 409 for duplicate concurrent upgrade', async () => {
    let finish!: (res: { code: number; error?: string }) => void
    const upgrades = new UpgradeManager({
      runner: (_alias, onLine) => new Promise((resolve) => {
        onLine('installing DSH 0.3.0-rc.4')
        finish = resolve
      }),
    })
    const connections = new Map([['gpu', makeConn('connected', '0.3.0-rc.2')]])
    const readLocal = async (): Promise<string | null> => '0.3.0-rc.4'

    const unknownRes = await handleRemoteUpgradeRequest(
      new Request('http://localhost/api/dsh-remote.upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'missing' }),
      }),
      readLocal,
      ['gpu'],
      connections,
      upgrades,
    )
    expect(unknownRes.status).toBe(404)

    const startRes = await handleRemoteUpgradeRequest(
      new Request('http://localhost/api/dsh-remote.upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'gpu' }),
      }),
      readLocal,
      ['gpu'],
      connections,
      upgrades,
    )
    expect(startRes.status).toBe(202)
    const startBody = await startRes.json() as { snapshot: { hosts: Array<{ upgrade: { status: string; lines: string[] } }> } }
    expect(startBody.snapshot.hosts[0]?.upgrade.status).toBe(UpgradeStatus.Running)
    expect(startBody.snapshot.hosts[0]?.upgrade.lines).toEqual(['installing DSH 0.3.0-rc.4'])

    const dupRes = await handleRemoteUpgradeRequest(
      new Request('http://localhost/api/dsh-remote.upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ alias: 'gpu' }),
      }),
      readLocal,
      ['gpu'],
      connections,
      upgrades,
    )
    expect(dupRes.status).toBe(409)

    finish({ code: 0 })
    await new Promise((r) => setTimeout(r, 10))

    const statusRes = await handleRemoteStatusRequest(
      new Request('http://localhost/api/dsh-remote.status', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      readLocal,
      ['gpu'],
      connections,
      upgrades,
    )
    expect(statusRes.status).toBe(200)
    const statusBody = await statusRes.json() as { hosts: Array<{ upgrade: { status: string } }> }
    expect(statusBody.hosts[0]?.upgrade.status).toBe(UpgradeStatus.Succeeded)
  })
})
