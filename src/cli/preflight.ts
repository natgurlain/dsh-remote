/**
 * What the host offers: OS, CPU, glibc, home, and the tools the remote side
 * needs. Read-only.
 *
 * @module @natgurlain/dsh-remote/cli/preflight
 */

import { remote } from './exec.ts'

export interface Preflight {
  os: 'linux' | 'darwin'
  arch: 'x64' | 'arm64'
  home: string
  /** glibc version on Linux (`2.39`), undefined on macOS or musl. */
  glibc?: string | undefined
  rg?: string | undefined
  git?: string | undefined
  bwrap?: string | undefined
  /** Free space in the home directory, in KiB. */
  freeKiB?: number | undefined
}

export const PREFLIGHT_SCRIPT = `
echo "uname=$(uname -s) $(uname -m)"
echo "home=$HOME"
if command -v ldd >/dev/null 2>&1; then echo "ldd=$(ldd --version 2>&1 | head -n 1)"; fi
echo "rg=$(command -v rg || true)"
echo "git=$(command -v git || true)"
echo "bwrap=$(command -v bwrap || true)"
echo "free=$(df -Pk "$HOME" | awk 'NR==2 {print $4}')"
`

/** Parse the preflight script's `key=value` lines. */
export function parsePreflight(output: string): Preflight {
  const values = new Map<string, string>()
  for (const line of output.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0) values.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const [kernel = '', machine = ''] = (values.get('uname') ?? '').split(' ')
  const os = kernel === 'Linux' ? 'linux' : kernel === 'Darwin' ? 'darwin' : undefined
  if (os === undefined) throw new Error(`unsupported host OS "${kernel || 'unknown'}": dsh-remote needs Linux or macOS`)
  const arch = machine === 'x86_64' || machine === 'amd64' ? 'x64' : machine === 'aarch64' || machine === 'arm64' ? 'arm64' : undefined
  if (arch === undefined) throw new Error(`unsupported host CPU "${machine || 'unknown'}": dsh-remote needs x86_64 or arm64`)
  const home = values.get('home') ?? ''
  if (!home.startsWith('/')) throw new Error('could not read the home directory on the host')
  const glibc = /GLIBC ([0-9]+\.[0-9]+)|GNU libc\)? ([0-9]+\.[0-9]+)/.exec(values.get('ldd') ?? '')
  const optional = (key: string): string | undefined => {
    const value = values.get(key)
    return value === undefined || value === '' ? undefined : value
  }
  const free = Number(values.get('free'))
  return {
    os,
    arch,
    home,
    glibc: glibc?.[1] ?? glibc?.[2],
    rg: optional('rg'),
    git: optional('git'),
    bwrap: optional('bwrap'),
    freeKiB: Number.isFinite(free) && free > 0 ? free : undefined,
  }
}

/** Problems that stop setup, and warnings that only limit features. */
export function assess(preflight: Preflight): { errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  if (preflight.os === 'linux') {
    if (preflight.glibc === undefined) errors.push('the host has no glibc (musl/Alpine?); the Node.js builds dsh-remote installs need glibc 2.28 or newer')
    else if (compareVersions(preflight.glibc, '2.28') < 0) errors.push(`the host has glibc ${preflight.glibc}; Node.js 24 needs 2.28 or newer`)
    if (preflight.bwrap === undefined) warnings.push('bubblewrap (bwrap) is not installed: commands cannot be confined to the workspace')
  }
  if (preflight.freeKiB !== undefined && preflight.freeKiB < 600 * 1024) errors.push(`only ${Math.round(preflight.freeKiB / 1024)} MiB free in ${preflight.home}; the runtime needs about 500 MiB`)
  if (preflight.rg === undefined) warnings.push('ripgrep (rg) is not installed: glob, grep and file search will fail until it is')
  if (preflight.git === undefined) warnings.push('git is not installed')
  return { errors, warnings }
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff !== 0) return Math.sign(diff)
  }
  return 0
}

export async function preflight(alias: string): Promise<Preflight> {
  const result = await remote(alias, PREFLIGHT_SCRIPT)
  if (result.code !== 0) {
    throw new Error(`could not run commands on "${alias}" over ssh (exit ${result.code}). Check that \`ssh ${alias}\` logs in without a password prompt and that the host key is in known_hosts.\n${result.stderr.trim()}`)
  }
  return parsePreflight(result.stdout)
}
