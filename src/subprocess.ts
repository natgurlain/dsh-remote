/**
 * The remote subprocess provider, with two fixes over the stock one.
 *
 * - **ripgrep.** glob, grep and the UI file search start the ripgrep binary
 *   packaged with DSH on this machine (`@vscode/ripgrep`) through
 *   `ctx.subprocess`, so on a remote provider they ask the host to run a
 *   path that only exists here. Such a spawn (a local `rg` binary followed by
 *   `--no-config`) is pointed at the host's own `rg`. Upstream U2.
 * - **Host paths in the environment.** The shell tool passes this machine's
 *   `DSH_HOME`, `DSH_PROFILE_DIR`, `DSH_INSTALL_DIR` and
 *   `DSH_NODE_EXECUTABLE` to every command. They mean nothing on the host
 *   and reveal local paths, so they are dropped. Upstream U8.
 *
 * @module @natgurlain/dsh-remote/subprocess
 */

import { existsSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { SshSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-ssh'

/** `DSH_*` variables that hold paths on this machine. */
export const HOST_PATH_VARIABLES = ['DSH_HOME', 'DSH_PROFILE_DIR', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE'] as const

/** Whether `argv` starts the ripgrep packaged on this machine. */
export function isLocalRipgrep(argv: readonly string[], exists: (path: string) => boolean = existsSync): boolean {
  const program = argv[0]
  if (program === undefined || !isAbsolute(program) || argv[1] !== '--no-config') return false
  const name = basename(program)
  return (name === 'rg' || name === 'rg.exe') && exists(program)
}

/**
 * Point a local ripgrep spawn at the host's `rg`: the configured path, or
 * `rg` found on the host's PATH through `/usr/bin/env`. Any other argv is
 * returned unchanged.
 */
export function remoteArgv(argv: readonly string[], remoteRg?: string, exists?: (path: string) => boolean): readonly string[] {
  if (!isLocalRipgrep(argv, exists)) return argv
  return remoteRg === undefined ? ['/usr/bin/env', 'rg', ...argv.slice(1)] : [remoteRg, ...argv.slice(1)]
}

/** Drop this machine's paths from an explicit environment. */
export function scrubEnv<T extends Record<string, string | undefined>>(env: T | undefined): T | undefined {
  if (env === undefined || !HOST_PATH_VARIABLES.some((key) => key in env)) return env
  const copy = { ...env }
  for (const key of HOST_PATH_VARIABLES) delete copy[key]
  return copy
}

export interface RemoteSubprocessOptions {
  /** Absolute path of `rg` on the host; when omitted, `rg` from the host's PATH. */
  rg?: string | undefined
  /** Drop host-path `DSH_*` variables (default true). */
  scrubEnv?: boolean | undefined
}

/** `ctx.subprocess` on the host, with the ripgrep and environment fixes. */
export class RemoteSubprocessRuntime extends SshSubprocessRuntime {
  static Config: z<RemoteSubprocessOptions> = z.object({
    rg: z.string().description('Absolute path of rg on the SSH host; when omitted, rg from the host PATH.'),
    scrubEnv: z.boolean().default(true).description("Keep this machine's DSH_* paths out of remote commands."),
  }) as z<RemoteSubprocessOptions>

  private readonly options: RemoteSubprocessOptions

  constructor(ctx: Context, options: RemoteSubprocessOptions = {}) {
    super(ctx)
    this.options = options
  }

  private prepare<T extends { env?: Record<string, string | undefined> | undefined }>(spec: T): T {
    if (this.options.scrubEnv === false || spec.env === undefined) return spec
    return { ...spec, env: scrubEnv(spec.env) }
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const prepared = this.prepare(spec)
    return super.spawn({ ...prepared, argv: remoteArgv(prepared.argv, this.options.rg) })
  }

  override spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return super.spawnTerminal(this.prepare(spec))
  }
}
