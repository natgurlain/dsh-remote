/**
 * Approvals and questions of host conversations, answered in the app.
 *
 * Host side ({@link InteractionRelay}): the companion claims each
 * `approval/request` and `user-questions/request` while the app is connected,
 * pushes it, and waits for the app's answer; a request that ends on the host
 * (turn stopped, question timed out) is withdrawn. With no app connected the
 * request goes on to the host's own web UI, as before.
 *
 * App side ({@link approvalQuestion}, {@link approvalOutcome}): a tool
 * approval is shown as DSH's approval card (a question with the `approval`
 * intent), questions as DSH's question card, through the app's own
 * `userQuestions.ask` on the conversation's stand-in Agent.
 *
 * @module @natgurlain/dsh-remote/interactions
 */

import { randomUUID } from 'node:crypto'
import type { InteractionAnswer, InteractionRequest, QuestionItem } from './protocol.ts'

type Distribute<T> = T extends unknown ? Omit<T, 'id'> : never
export type NewInteraction = Distribute<InteractionRequest>

export class InteractionAborted extends Error {
  constructor(reason?: unknown) {
    super(`the request ended on the host${reason instanceof Error ? `: ${reason.message}` : ''}`)
    this.name = 'InteractionAborted'
  }
}

export class InteractionRelay {
  private readonly pending = new Map<string, { request: InteractionRequest; settle: (answer: InteractionAnswer) => void }>()

  constructor(
    private readonly push: (event: 'interaction.request' | 'interaction.cancel', data: unknown) => void,
    /** Whether an app is connected to answer. */
    private readonly connected: () => boolean,
  ) {}

  get size(): number {
    return this.pending.size
  }

  /**
   * Hand one request to the app.
   * @returns the app's answer, or `undefined` when no app is connected (the caller lets the host answer).
   * @throws {InteractionAborted} when `signal` aborts first.
   */
  ask(request: NewInteraction, signal?: AbortSignal): Promise<InteractionAnswer> | undefined {
    if (!this.connected()) return undefined
    if (signal?.aborted === true) return Promise.reject(new InteractionAborted(signal.reason))
    const id = randomUUID()
    const full = { ...request, id } as InteractionRequest
    return new Promise<InteractionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        this.push('interaction.cancel', { id })
        reject(new InteractionAborted(signal?.reason))
      }
      this.pending.set(id, {
        request: full,
        settle: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.push('interaction.request', full)
    })
  }

  /** An answer from the app; false when the request is gone. */
  answer(answer: InteractionAnswer): boolean {
    const entry = this.pending.get(answer.id)
    if (entry === undefined) return false
    this.pending.delete(answer.id)
    entry.settle(answer)
    // Every connected app showed it: take it down in the others.
    this.push('interaction.cancel', { id: answer.id })
    return true
  }

  /** Requests still waiting, for an app that (re)subscribes. */
  open(): InteractionRequest[] {
    return [...this.pending.values()].map((entry) => entry.request)
  }
}

/** Labels of the approval card's actions (also its answer values). */
export const ALLOW = 'Allow'
export const REJECT = 'Reject'

/** A host tool approval as DSH's approval card. */
export function approvalQuestion(alias: string, request: Extract<InteractionRequest, { kind: 'approval' }>): QuestionItem {
  const detail = request.reason ?? request.displayReason?.en ?? `${request.toolName} needs your permission to run.`
  return {
    id: 'approval',
    header: 'Permission',
    question: `Allow ${request.toolName} on ${alias}?`,
    detail,
    options: [{ label: ALLOW }, { label: REJECT }],
    intent: {
      kind: 'approval',
      approve: ALLOW,
      reject: REJECT,
      subject: { name: `${request.toolName} on ${alias}` },
      display: {
        question: { en: `Allow ${request.toolName} on ${alias}?` },
        detail: request.displayReason ?? { en: detail },
      },
    },
  }
}

/** The approval card's answer as the host's approval outcome. */
export function approvalOutcome(answer: { answers: Array<{ id: string; selected: string[] }> }): 'allowed-once' | 'rejected' {
  return answer.answers.some((item) => item.selected.includes(ALLOW)) ? 'allowed-once' : 'rejected'
}
