/**
 * Talking to a DSH CLI. The version of the remote runtime is taken from the
 * DSH the user runs (the desktop app's, else `dsh` on PATH); the profile is
 * then booted by the Node-based runtime from `local-runtime.ts`, because the
 * desktop app's Electron runtime cannot carry `dsh-ssh` streams.
 *
 * @module @natgurlain/dsh-remote/cli/dsh
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { run } from './exec.ts'

export const DESKTOP_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'

/** The DSH home: `$DSH_HOME`, else `~/.dsh`. */
export function dshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME !== undefined && env.DSH_HOME !== '' ? env.DSH_HOME : join(homedir(), '.dsh')
}

/** The DSH whose version remote profiles follow: the desktop app's, else `dsh` on PATH. */
export function referenceDsh(): string {
  if (process.platform === 'darwin' && existsSync(DESKTOP_CLI)) return DESKTOP_CLI
  return 'dsh'
}

async function dsh(cli: string, args: readonly string[], what: string): Promise<string> {
  const result = await run(cli, args)
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).split('\n').filter((line) => !line.startsWith('dsh: warning')).join('\n').trim()
    throw new Error(`${what} failed (exit ${result.code}): ${detail}`)
  }
  return result.stdout
}

export async function dshVersion(cli: string): Promise<string> {
  const version = (await dsh(cli, ['--version'], 'dsh --version')).trim().split('\n').pop()?.trim() ?? ''
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version)) throw new Error(`could not read the DSH version from ${cli} (got "${version}")`)
  return version
}

/** Create (or recreate) a profile from a shipped template without booting it. */
export async function createProfile(cli: string, profile: string, template: string): Promise<void> {
  await dsh(cli, [profile, '--from-default-profile', template, '--dump-config'], `creating profile ${profile}`)
}

/** The profile's composed tree without its own patch layer. */
export async function defaultConfig(cli: string, profile: string): Promise<string> {
  return dsh(cli, [profile, '--dump-default-config'], `reading the ${profile} defaults`)
}

export async function addPackages(cli: string, profile: string, specs: readonly string[]): Promise<void> {
  await dsh(cli, ['plugin', '--profile', profile, 'add', ...specs], `installing packages into ${profile}`)
}
