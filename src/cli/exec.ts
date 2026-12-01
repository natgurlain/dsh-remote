/**
 * Running things locally and on the SSH host. Remote scripts go to `sh -s`
 * on stdin, so nothing is quoted through the remote login shell twice.
 *
 * @module @natgurlain/dsh-remote/cli/exec
 */

import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Quote a value for a POSIX shell. */
export function shq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Options for every ssh call setup makes: never prompt, never open the alias's forwards. */
export const SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15'] as const

export function run(command: string, args: readonly string[], options: { input?: string | NodeJS.ReadableStream; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: options.env ?? process.env, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => { resolve({ code: code ?? 1, stdout, stderr }) })
    if (typeof options.input === 'string') child.stdin.end(options.input)
    else if (options.input !== undefined) options.input.pipe(child.stdin)
    else child.stdin.end()
  })
}

/** Run a POSIX sh script on the host. */
export function remote(alias: string, script: string): Promise<RunResult> {
  return run('ssh', [...SSH_OPTIONS, alias, 'sh -s'], { input: `set -e\n${script}\n` })
}

/** Run a script on the host and fail with its output when it fails. */
export async function remoteOk(alias: string, script: string, what: string): Promise<string> {
  const result = await remote(alias, script)
  if (result.code !== 0) throw new Error(`${what} failed on ${alias} (exit ${result.code}):\n${(result.stderr || result.stdout).trim()}`)
  return result.stdout
}

/** Copy a local file to an absolute path on the host. */
export async function upload(alias: string, local: string, remotePath: string): Promise<void> {
  const result = await run('ssh', [...SSH_OPTIONS, alias, `cat > ${shq(remotePath)}`], { input: createReadStream(local) })
  if (result.code !== 0) throw new Error(`upload to ${alias}:${remotePath} failed (exit ${result.code}): ${result.stderr.trim()}`)
}
