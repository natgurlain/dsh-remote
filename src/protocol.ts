/**
 * The protocol between the desktop plugin (this machine) and the companion
 * plugin inside DSH on the host: newline-delimited JSON over a Unix socket
 * that the host's DSH serves and the desktop plugin reaches through its SSH
 * master (`-L <local socket>:<host socket>`). No web port, token or cookie:
 * only the user's own SSH login can reach the socket (mode 0600).
 *
 * Requests:  { id, method, params }      → { id, result } | { id, error }
 * Pushes:    { event, data }             (after `subscribe`)
 *
 * @module @natgurlain/dsh-remote/protocol
 */

import type { MemoryStoreCopy } from './dreaming-sync.ts'
import type { HistoryControl, HistoryRead } from './history.ts'
import type { LinkMessage } from './link.ts'
import type { PluginPlan, PluginsApplied } from './plugin-sync.ts'

export const PROTOCOL_VERSION = 3

/** One session as the list shows it (the host's header, as JSON). */
export interface RemoteSessionSummary {
  id: string
  header: Record<string, unknown>
  live: boolean
  /** The host Agent is running a turn. */
  running: boolean
}

export interface HelloResult {
  protocol: number
  /** DSH version on the host. */
  dsh: string
  /** Home directory on the host. */
  home: string
  hostname: string
}

export interface SessionLog {
  /** The full header comes with `sessions.list`; DSH's log read carries none. */
  header?: Record<string, unknown>
  events: Array<Record<string, unknown>>
  inheritedEventCount: number
  /** Set when only the events after this seq were sent (`afterSeq` matched the host's log). */
  from?: number
}

export interface Methods {
  hello: { params: { protocol: number }; result: HelloResult }
  'sessions.list': { params: Record<string, never>; result: RemoteSessionSummary[] }
  /** A conversation's log; with `afterSeq` (and the time of that event), only the events after it, when it still matches. */
  'session.read': { params: { sessionId: string; afterSeq?: number; knownTime?: number }; result: SessionLog }
  /** Start pushes: session list changes, every session's events, assistant stream frames, agent status. */
  subscribe: { params: Record<string, never>; result: { subscribed: true } }
  /** One folder level on the host, for choosing where to work (folders only). */
  'fs.list': { params: { path?: string; hidden?: boolean }; result: RemoteListing }
  /** Create one folder under an existing one on the host. */
  'fs.mkdir': { params: { path: string; name: string }; result: { path: string } }
  /**
   * The host's own session commands (its `sessionController`), called as the
   * app would call them locally: create a conversation in a host folder,
   * prompt, stop, choose its model, edit its queue, rename it.
   */
  'session.create': { params: { cwd: string; agentPreset?: string }; result: { sessionId: string; agentPreset?: string } }
  'session.prompt': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  'session.cancel': { params: { sessionId: string }; result: unknown }
  'session.selectModel': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  'session.fork': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  /** A goals-service call for a conversation's live agent on the host (`create`, `get`, `edit`, `pause`, `resume`, `complete`, `clear`). */
  'goal.call': { params: { sessionId: string; method: string; args: unknown[] }; result: unknown }
  /** Turn agent teamwork on or off for a conversation (`agentTeams.setEnabled` on the host). */
  'team.setEnabled': { params: { sessionId: string; enabled: boolean }; result: null }
  /** One call of {@link SERVICE_CALLS} (`call` is its key) for a conversation, on the host's own service. */
  'service.call': { params: { sessionId: string; call: string; args: unknown[] }; result: unknown }
  /** Open one stream of {@link SERVICE_STREAMS}; its frames come as `service.frame` pushes under the app's `streamId`. */
  'service.open': { params: { sessionId: string; call: string; args: unknown[]; streamId: string }; result: null }
  'service.close': { params: { streamId: string }; result: null }
  /** Run one slash command (`/goal`, `/compact`, …) for a conversation on the host; its result as the app's command result. */
  /** The slash commands a conversation's agent offers on the host (the composer's command menu). */
  'command.list': { params: { sessionId: string }; result: unknown[] }
  'command.execute': { params: { sessionId: string; line: string; attachments: unknown[] }; result: unknown }
  'session.updateQueue': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  'session.rename': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  /** Read one stored image of a host conversation (its history shows it). */
  'session.attachment': { params: Record<string, unknown> & { sessionId: string }; result: unknown }
  /** Stage a file for the next prompt of a host conversation; returns the host's receipt. */
  'session.upload': { params: { sessionId: string; name: string; data: string }; result: { receiptId: string } }
  /** The app's answer to a pushed `interaction.request`. */
  'interaction.answer': { params: InteractionAnswer; result: { accepted: boolean } }
  /**
   * One call of the host's `workspaceFiles` for a host conversation (file
   * tree, preview, search): `read`, `readBytes`, `stat`, `list` or `search`, with the
   * arguments after the scope. Bytes travel as base64.
   */
  'files.call': { params: { sessionId: string; method: FilesMethod; args: unknown[] }; result: unknown }
  /** Follow changes under one path (`workspaceFiles.changes`); frames come as `files.change` pushes. */
  'files.watch': { params: { sessionId: string; path: string }; result: { watchId: string } }
  'files.unwatch': { params: { watchId: string }; result: null }
  /** Files and folders for an @-mention (`fileReferences.list` on the host). */
  'files.references': { params: { sessionId: string; query: string }; result: Array<{ path: string; kind: string }> }
  /** The changes view of a turn (`workspaceChanges` on the host). */
  'changes.summary': { params: { sessionId: string; seq: number }; result: unknown }
  'changes.diff': { params: { sessionId: string; seq: number; index: number }; result: unknown }
  /** A terminal on the host: what the app's terminal panel needs from a subprocess provider. */
  'term.environment': { params: Record<string, never>; result: { platform: string; defaultShell?: string } }
  'term.which': { params: { command: string }; result: { path: string } }
  'term.spawn': { params: { argv: string[]; cwd: string; cols: number; rows: number; terminalType: string; env?: Record<string, string> }; result: { terminalId: string; pid: number } }
  'term.write': { params: { terminalId: string; data: string }; result: null }
  'term.resize': { params: { terminalId: string; cols: number; rows: number }; result: null }
  'term.activity': { params: { terminalId: string }; result: { state: string; revision: number } }
  'term.terminate': { params: { terminalId: string }; result: null }
  /** Make the host's models those of this machine (model rows of a profile patch) and report the key names it lacks. */
  'models.sync': { params: { patch: string; keys: string[] }; result: { changed: boolean; missingKeys: string[] } }
  /** Make the host's plugins those of this machine; `need` lists tarballs to upload first. */
  'plugins.sync': { params: PluginPlan; result: PluginsApplied }
  /** A plugin packed here, kept on the host for `plugins.sync`. */
  'plugins.upload': { params: { name: string; hash: string; sha256: string; data: string }; result: null }
  /** dsh-dreaming's memory, copied from this machine. */
  'dreaming.sync': { params: { stores: MemoryStoreCopy[] }; result: { changed: string[]; removed: string[] } }
  /** Ask the host's dsh-dreaming to run (all chats) or stop its one-time history read (history.ts). */
  'history.control': { params: { action: 'start' | 'stop' }; result: HistoryControl }
  /** The history read's progress and what is new of its proposals, past the sizes this machine has. */
  'history.read': { params: { have: Record<string, number>; maxBytes?: number }; result: HistoryRead }
  /** Which of these folders exist on the host. */
  'folders.existing': { params: { paths: string[] }; result: { existing: string[] } }
  /** One message between plugins of this machine and of the host (link.ts). */
  link: { params: LinkMessage; result: null }
}

export const FILES_METHODS = ['read', 'readBytes', 'stat', 'list', 'search'] as const
export type FilesMethod = typeof FILES_METHODS[number]

/** How a service method names its conversation, and what it needs on the host. */
export interface ServiceCall {
  /** The first argument is the conversation's Agent, its id, or a request with the id in this field. */
  session: 'agent' | 'id' | 'sessionId' | 'childSessionId'
  /** The method's last argument is an AbortSignal. */
  signal?: true
  /** The method needs (or records through) the live conversation: load it first. */
  live?: true
  /** A stream whose every frame is the whole state, so it can be opened again after a reconnect. */
  state?: true
}

/**
 * The app's controls that act on a DSH service by conversation, as
 * `service.method`. Run here they would act on the stand-in or on this
 * machine's registries, and what they record would be declined: nothing
 * happens, often without an error. Each goes to the host's service instead.
 */
export const SERVICE_CALLS: Readonly<Record<string, ServiceCall>> = {
  // The mode picker of a new conversation.
  'agentPresets.select': { session: 'agent' },
  // Buttons of an action card.
  'actionCards.act': { session: 'agent' },
  // Stop a background job.
  'jobController.kill': { session: 'sessionId' },
  // Message, stop or choose the model of a subagent.
  'subagents.prompt': { session: 'childSessionId', signal: true },
  'subagents.interruptByUser': { session: 'id' },
  'subagents.selectModelByUser': { session: 'childSessionId', signal: true },
  // Thumbs and notes on a message (reading them works from the mirror), and session feedback.
  'messageFeedback.put': { session: 'sessionId', live: true },
  'messageFeedback.delete': { session: 'sessionId', live: true },
  'sessionFeedback.record': { session: 'sessionId', live: true },
  // The skills the composer offers: those of the host and of its project folder.
  'sessionSkillCatalog.list': { session: 'sessionId', signal: true },
}

/** As {@link SERVICE_CALLS}, for methods that stream. */
export const SERVICE_STREAMS: Readonly<Record<string, ServiceCall>> = {
  // The background job list, and one job's output.
  'jobController.list': { session: 'sessionId', signal: true, state: true },
  'jobController.follow': { session: 'sessionId', signal: true },
  // The full value of one tool result (inspector).
  'sessionToolResults.watch': { session: 'sessionId', signal: true, state: true },
}

/** A port the host listens on for this user (forwarded to the same port here). */
export interface ListeningPort {
  port: number
  /** Address to reach it on the host: `127.0.0.1` or `::1`. */
  address: string
}

/** Session commands the companion passes to the host's `sessionController`. */
export const FORWARDED = ['prompt', 'cancel', 'selectModel', 'updateQueue', 'rename', 'attachment', 'fork'] as const
export type Forwarded = typeof FORWARDED[number]

export interface RemoteListing {
  path: string
  /** Parent folder, absent at the root. */
  parent?: string
  home: string
  entries: Array<{ name: string; path: string }>
  /** The level had more folders than are listed. */
  truncated?: boolean
}

export type MethodName = keyof Methods

export interface Pushes {
  /** A session appeared, ended or changed header on the host. */
  'session.changed': { session: RemoteSessionSummary } | { removed: string }
  /** One committed event, in order. */
  'session.event': { sessionId: string; event: Record<string, unknown> }
  /** One assistant stream frame of a running turn (not durable). */
  'agent.stream': { sessionId: string; frame: unknown }
  /** The host Agent's status changed. */
  'agent.status': { sessionId: string; status: string }
  /** A goal's activation (armed or not) changed on the host; it lives only in the host's memory, not in the log. */
  'goal.activation': { sessionId: string; goal?: { id: string; revision: number; activation: string } }
  /** The host asks the user: a tool approval or questions (also replayed to a client that subscribes later). */
  'interaction.request': InteractionRequest
  /** A pushed request ended on the host (turn stopped, timed out, answered there). */
  'interaction.cancel': { id: string }
  /** A `workspaceFiles.changes` frame of one watch (absolute paths are the host's); `end` closes it. */
  'files.change': { watchId: string; frame: unknown }
  'files.end': { watchId: string; error?: { message: string; code?: string } }
  /** One frame of a service stream; `end` closes it. */
  'service.frame': { streamId: string; frame: unknown }
  'service.end': { streamId: string; error?: { message: string; code?: string } }
  /** Terminal output (base64 bytes) and exit; sent only to the app that opened the terminal. */
  'term.output': { terminalId: string; data: string }
  'term.exit': { terminalId: string; exitCode: number | null; signal: string | null; error?: string }
  /** The ports the user's processes listen on now (sent on subscribe and on every change). */
  'ports.changed': { ports: ListeningPort[] }
  /** One message between plugins of the host and of this machine (link.ts); sent only to an app that said hello. */
  link: LinkMessage
}

/** One question as DSH asks it (`AskUserQuestionItem`). */
export type QuestionItem = Record<string, unknown> & { id: string; question: string }

export type InteractionRequest = {
  id: string
  /** The mirrored conversation that shows it (a subagent's request shows in its root conversation). */
  sessionId: string
} & (
  | { kind: 'approval'; toolName: string; callId?: string; reason?: string; displayReason?: Record<string, string> }
  | { kind: 'questions'; questions: QuestionItem[] }
)

export type InteractionAnswer =
  | { id: string; outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' }
  | { id: string; answer: { answers: Array<{ id: string; selected: string[]; custom?: string }> } }
  | { id: string; error: string }

export type PushName = keyof Pushes

export type Frame =
  | { id: number; method: string; params: unknown }
  | { id: number; result: unknown }
  | { id: number; error: { message: string; code?: string } }
  | { event: string; data: unknown }

/** Split a byte stream into JSON frames (one per line). */
export class LineDecoder {
  private buffer = ''

  push(chunk: string, onFrame: (frame: Frame) => void): void {
    this.buffer += chunk
    let end: number
    while ((end = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      if (line === '') continue
      onFrame(JSON.parse(line) as Frame)
    }
  }
}

/** A value as JSON can carry it: byte arrays become `{ $bytes: <base64> }`. */
export function toWire(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') }
  if (Array.isArray(value)) return value.map(toWire)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = toWire(item)
    return out
  }
  return value
}

/** The inverse of {@link toWire}. */
export function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire)
  if (value !== null && typeof value === 'object') {
    const bytes = (value as { $bytes?: unknown }).$bytes
    if (typeof bytes === 'string' && Object.keys(value).length === 1) return new Uint8Array(Buffer.from(bytes, 'base64'))
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = fromWire(item)
    return out
  }
  return value
}

export function encode(frame: Frame): string {
  return `${JSON.stringify(frame)}\n`
}
