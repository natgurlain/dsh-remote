/**
 * The stand-in Agent of a mirrored conversation: what the app's session
 * controller and UI read from a live Agent (its session, status and queue),
 * with every action forwarded to the host's own Agent. The host runs the
 * turn; this side only shows it.
 *
 * It is entered in the app's agent registry without being announced, so
 * plugins that set up local Agents on `agent/created` (tools, models,
 * reviewers) leave it alone.
 *
 * @module @natgurlain/dsh-remote/remote-agent
 */

import type { HostConnection } from './connection.ts'

interface SessionLike { id: string; header: { cwd?: unknown } }

interface MessageLike { content?: unknown; source?: unknown }

export type RemoteStatus = 'idle' | 'running'

export class RemoteAgent {
  status: RemoteStatus
  readonly options: Record<string, never> = {}
  readonly inbox = {
    nextTurn: [] as unknown[],
    nextStep: [] as unknown[],
    remove: (): never => { throw new Error('the queue of an SSH session is edited on its host') },
    replace: (): never => { throw new Error('the queue of an SSH session is edited on its host') },
  }

  readonly model = {
    current: (): undefined => undefined,
    select: async (selection: { provider: string; model: string }): Promise<void> => {
      await this.connection.request('session.selectModel', { sessionId: this.id, ...selection })
    },
  }

  private idleWaiters: Array<() => void> = []

  constructor(
    readonly session: SessionLike,
    private readonly connection: HostConnection,
    running: boolean,
    /** Notify the app (an `agent/status` emit). */
    private readonly onStatus: (agent: RemoteAgent, status: RemoteStatus) => void,
    readonly ctx: unknown,
  ) {
    this.status = running ? 'running' : 'idle'
  }

  get id(): string {
    return this.session.id
  }

  /** A status from the host. */
  setStatus(status: string): void {
    const next: RemoteStatus = status === 'running' ? 'running' : 'idle'
    if (next === this.status) return
    this.status = next
    if (next === 'idle') {
      const waiters = this.idleWaiters
      this.idleWaiters = []
      for (const resolve of waiters) resolve()
    }
    this.onStatus(this, next)
  }

  whenIdle(): Promise<void> {
    if (this.status === 'idle') return Promise.resolve()
    return new Promise((resolve) => { this.idleWaiters.push(resolve) })
  }

  async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return task(new AbortController().signal)
  }

  cancel(): void {
    void this.connection.request('session.cancel', { sessionId: this.id }).catch(() => undefined)
  }

  /** Local callers (automations, other plugins) that hand the Agent a message: sent to the host as a prompt. */
  followup(message: MessageLike): void { this.forward(message, 'queue') }
  steer(message: MessageLike): void { this.forward(message, 'steer') }
  inject(message: MessageLike): void { this.forward(message, 'steer') }
  send(message: MessageLike, target: string): void { this.forward(message, target === 'next-step' ? 'steer' : 'queue') }

  private forward(message: MessageLike, mode: 'queue' | 'steer'): void {
    // The host's own round driver runs a host conversation's goal; a round from this app's driver would run it twice.
    if ((message.source as { kind?: unknown } | undefined)?.kind === 'goal') throw new Error('goal rounds of a host conversation run on the host')
    const content = Array.isArray(message.content) ? message.content : []
    void this.connection.request('session.prompt', {
      sessionId: this.id,
      requestId: `dsh-remote-${crypto.randomUUID()}`,
      content: JSON.parse(JSON.stringify(content)) as unknown,
      mode,
    }).catch(() => undefined)
  }
}
