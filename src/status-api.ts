/**
 * Authenticated `/api/dsh-remote.*` routes for the DSH desktop UI:
 * - `POST /api/dsh-remote.status`: local vs remote DSH versions, connection state, and upgrade progress.
 * - `POST /api/dsh-remote.upgrade`: triggers `dsh-remote upgrade <alias>` in a background child process.
 *
 * @module @natgurlain/dsh-remote/status-api
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ConnectionState, HostConnection } from './connection.ts'
import { dshVersion, referenceDsh } from './cli/dsh.ts'

export const REMOTE_STATUS_API_PATH = '/api/dsh-remote.status'
export const REMOTE_UPGRADE_API_PATH = '/api/dsh-remote.upgrade'

export enum UpgradeStatus {
  Idle = 'idle',
  Running = 'running',
  Succeeded = 'succeeded',
  Failed = 'failed',
}

export interface HostUpgradeState {
  readonly status: UpgradeStatus
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly lines: readonly string[]
  readonly error: string | null
}

export interface RemoteHostSnapshot {
  readonly alias: string
  readonly state: ConnectionState | 'unknown'
  readonly connected: boolean
  readonly remoteVersion: string | null
  readonly hostname: string | null
  readonly outdated: boolean
  readonly upgrade: HostUpgradeState
}

export interface RemoteStatusSnapshot {
  readonly ok: true
  readonly fetchedAt: number
  readonly localVersion: string | null
  readonly hosts: readonly RemoteHostSnapshot[]
}

export interface FetchRegistry {
  register(route: {
    readonly path: string
    readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
    readonly requestBody: 'buffered' | 'streaming'
    readonly fetch: (request: Request) => Promise<Response>
  }): () => unknown
}

export type UpgradeRunner = (
  alias: string,
  onLine: (line: string) => void,
) => Promise<{ readonly code: number; readonly error?: string }>

const MAX_LOG_LINES = 40
const IDLE_UPGRADE: HostUpgradeState = Object.freeze({
  status: UpgradeStatus.Idle,
  startedAt: null,
  finishedAt: null,
  lines: [],
  error: null,
})

function defaultCliPath(): string {
  return fileURLToPath(new URL('./cli.js', import.meta.url))
}

export function createCliUpgradeRunner(cliPath: string = defaultCliPath()): UpgradeRunner {
  return (alias, onLine) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, 'upgrade', alias], {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let lastErr = ''
    const consume = (chunk: Buffer, isErr: boolean): void => {
      for (const raw of chunk.toString('utf8').split(/\r?\n/u)) {
        const line = raw.trim()
        if (line === '') continue
        if (isErr) lastErr = line
        onLine(line)
      }
    }
    child.stdout.on('data', (chunk: Buffer) => { consume(chunk, false) })
    child.stderr.on('data', (chunk: Buffer) => { consume(chunk, true) })
    child.on('error', (error: Error) => {
      resolve({ code: 1, error: error.message })
    })
    child.on('close', (code: number | null) => {
      const exitCode = code ?? 1
      resolve(exitCode === 0 ? { code: 0 } : { code: exitCode, error: lastErr || `upgrade exited with code ${exitCode}` })
    })
  })
}

export class UpgradeManager {
  private readonly states = new Map<string, HostUpgradeState>()
  private readonly runner: UpgradeRunner
  private readonly now: () => number

  constructor(options: { readonly runner?: UpgradeRunner; readonly now?: () => number } = {}) {
    this.runner = options.runner ?? createCliUpgradeRunner()
    this.now = options.now ?? (() => Date.now())
  }

  get(alias: string): HostUpgradeState {
    return this.states.get(alias) ?? IDLE_UPGRADE
  }

  start(alias: string): { readonly started: boolean; readonly state: HostUpgradeState } {
    const existing = this.states.get(alias)
    if (existing?.status === UpgradeStatus.Running) {
      return { started: false, state: existing }
    }
    const lines: string[] = []
    const initial: HostUpgradeState = {
      status: UpgradeStatus.Running,
      startedAt: this.now(),
      finishedAt: null,
      lines,
      error: null,
    }
    this.states.set(alias, initial)

    void this.runner(alias, (line) => {
      const next = [...lines, line].slice(-MAX_LOG_LINES)
      lines.length = 0
      lines.push(...next)
      this.states.set(alias, {
        status: UpgradeStatus.Running,
        startedAt: initial.startedAt,
        finishedAt: null,
        lines: [...lines],
        error: null,
      })
    }).then((result) => {
      const finishedAt = this.now()
      this.states.set(alias, {
        status: result.code === 0 ? UpgradeStatus.Succeeded : UpgradeStatus.Failed,
        startedAt: initial.startedAt,
        finishedAt,
        lines: [...lines],
        error: result.code === 0 ? null : (result.error ?? `upgrade exited with code ${result.code}`),
      })
    }).catch((error: unknown) => {
      this.states.set(alias, {
        status: UpgradeStatus.Failed,
        startedAt: initial.startedAt,
        finishedAt: this.now(),
        lines: [...lines],
        error: error instanceof Error ? error.message : String(error),
      })
    })

    return { started: true, state: initial }
  }
}

export function isVersionOutdated(localVersion: string | null, remoteVersion: string | null): boolean {
  if (localVersion === null || localVersion === '') return false
  if (remoteVersion === null || remoteVersion === '' || remoteVersion === 'unknown') return false
  return remoteVersion !== localVersion
}

export function buildRemoteSnapshot(
  localVersion: string | null,
  aliases: readonly string[],
  connections: ReadonlyMap<string, Pick<HostConnection, 'state' | 'hello'>>,
  upgrades: UpgradeManager,
  now: number = Date.now(),
): RemoteStatusSnapshot {
  const hosts: RemoteHostSnapshot[] = aliases.map((alias) => {
    const conn = connections.get(alias)
    const state = conn?.state ?? 'unknown'
    const connected = state === 'connected'
    const remoteVersion = conn?.hello?.dsh ?? null
    const hostname = conn?.hello?.hostname ?? null
    return {
      alias,
      state,
      connected,
      remoteVersion,
      hostname,
      outdated: connected && isVersionOutdated(localVersion, remoteVersion),
      upgrade: upgrades.get(alias),
    }
  })

  return {
    ok: true,
    fetchedAt: now,
    localVersion,
    hosts,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function isJsonRequest(request: Request): boolean {
  return /^application\/json\b/iu.test(request.headers.get('content-type') ?? '')
}

export function createLocalVersionReader(): () => Promise<string | null> {
  let cached: Promise<string | null> | undefined
  return () => {
    cached ??= dshVersion(referenceDsh()).catch(() => null)
    return cached
  }
}

export async function handleRemoteStatusRequest(
  request: Request,
  readLocalVersion: () => Promise<string | null>,
  aliases: readonly string[],
  connections: ReadonlyMap<string, Pick<HostConnection, 'state' | 'hello'>>,
  upgrades: UpgradeManager,
): Promise<Response> {
  if (request.method === 'POST' && request.headers.get('content-type') !== null && !isJsonRequest(request)) {
    return json({ ok: false, error: 'unsupported-media-type' }, 415)
  }
  const localVersion = await readLocalVersion()
  return json(buildRemoteSnapshot(localVersion, aliases, connections, upgrades))
}

export async function handleRemoteUpgradeRequest(
  request: Request,
  readLocalVersion: () => Promise<string | null>,
  aliases: readonly string[],
  connections: ReadonlyMap<string, Pick<HostConnection, 'state' | 'hello'>>,
  upgrades: UpgradeManager,
): Promise<Response> {
  if (!isJsonRequest(request)) {
    return json({ ok: false, error: 'unsupported-media-type' }, 415)
  }
  let body: { alias?: unknown } | null
  try {
    body = await request.json() as { alias?: unknown } | null
  } catch {
    return json({ ok: false, error: 'invalid-json' }, 400)
  }
  const alias = typeof body?.alias === 'string' ? body.alias.trim() : ''
  if (alias === '' || !aliases.includes(alias)) {
    return json({ ok: false, error: 'unknown-host', message: `Unknown remote host "${alias}".` }, 404)
  }
  const { started } = upgrades.start(alias)
  const localVersion = await readLocalVersion()
  const snapshot = buildRemoteSnapshot(localVersion, aliases, connections, upgrades)
  if (!started) {
    return json({ ok: false, error: 'already-upgrading', message: `${alias} is already upgrading.`, snapshot }, 409)
  }
  return json({ ok: true, alias, snapshot }, 202)
}
