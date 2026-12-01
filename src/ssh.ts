/**
 * The OpenSSH connection, with one fix over the stock `dsh-ssh` service.
 *
 * `dsh-ssh` adds each process stream to its running master with
 * `ssh -S <ctl> -O forward -L <local>:<remote> <alias>`. That control command
 * reads the user's ssh config again, so an alias with `LocalForward` lines
 * makes OpenSSH re-request those forwards; when their ports are busy the
 * request fails (`ExitOnForwardFailure=yes`) and every stream with it.
 * `ClearAllForwardings=yes` would also drop the requested `-L`, so control
 * commands get `-F none` instead. The master keeps the user's config
 * (keys, ProxyJump, known hosts).
 *
 * Remove when upstream passes `-F none` itself (reported as U1).
 *
 * @module @natgurlain/dsh-remote/ssh
 */

import type { Context } from '@deepseek-ai/cordis'
import { SshConnection, type Config as SshConfig } from '@deepseek-ai/dsh-ssh'

/** The ssh arguments for a control command: `-F none` first, unless already present. */
export function controlArgs(args: readonly string[]): string[] {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '-F') return [...args]
  }
  return ['-F', 'none', ...args]
}

type ControlCommand = (this: SshConnection, args: string[], signal?: AbortSignal) => Promise<void>

/** Whether this `dsh-ssh` version still has the private method the fix wraps. */
export function canPatchControlCommand(): boolean {
  return typeof (SshConnection.prototype as unknown as { controlCommand?: unknown }).controlCommand === 'function'
}

/** `ctx.ssh` with control commands isolated from the user's ssh config. */
export class RemoteSshConnection extends SshConnection {
  constructor(ctx: Context, config: SshConfig) {
    super(ctx, config)
    const logger = ctx.logger('dsh-remote')
    if (!canPatchControlCommand()) logger.warn('this dsh-ssh version has no controlCommand to patch; LocalForward lines in the ssh config may break process streams')
    this.ready.then(
      (hello) => { logger.info(`connected to ${config.host}: helper ${hello.kind} on ${hello.platform}, workspace ${hello.workspace}`) },
      (error: unknown) => { logger.warn(`could not connect to ${config.host}: ${error instanceof Error ? error.message : String(error)}. Run \`dsh-remote doctor ${config.host}\`.`) },
    )
  }
}

if (canPatchControlCommand()) {
  Object.defineProperty(RemoteSshConnection.prototype, 'controlCommand', {
    configurable: true,
    writable: true,
    value: function controlCommand(this: SshConnection, args: string[], signal?: AbortSignal): Promise<void> {
      const base = (SshConnection.prototype as unknown as { controlCommand: ControlCommand }).controlCommand
      return base.call(this, controlArgs(args), signal)
    },
  })
}
