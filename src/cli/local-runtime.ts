/**
 * The DSH runtime on this machine that boots remote profiles.
 *
 * The desktop app's bundled runtime cannot be used: it runs on Electron,
 * whose BoringSSL lacks the `PSK-AES256-GCM-SHA384` cipher `dsh-ssh` pins for
 * every process stream, so bash, terminals and search would all fail
 * (`NO_CIPHER_MATCH`). Setup therefore installs the official
 * `@deepseek-ai/dsh` from npm, at the desktop app's version, on a Node.js
 * downloaded from nodejs.org, under `<DSH home>/remote/runtime-<version>/`,
 * with a `dsh` wrapper next to it.
 *
 * @module @natgurlain/dsh-remote/cli/local-runtime
 */

import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, shq } from './exec.ts'
import { fetchNode } from './node-dist.ts'

export function localLayout(home: string, version: string): { dir: string; node: string; npm: string; cli: string } {
  if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Error(`unexpected DSH version "${version}"`)
  const dir = join(home, 'remote', `runtime-${version}`)
  return { dir, node: join(dir, 'node', 'bin', 'node'), npm: join(dir, 'node', 'bin', 'npm'), cli: join(dir, 'dsh') }
}

/** The wrapper script that runs this runtime's `dsh` on its own Node. */
export function wrapperScript(node: string, bin: string): string {
  return `#!/bin/sh\n# Written by dsh-remote: DSH on Node.js (OpenSSL), for SSH remote profiles.\nexec ${shq(node)} ${shq(bin)} "$@"\n`
}

/** Install (or reuse) `@deepseek-ai/dsh@version` on its own Node; returns the `dsh` wrapper path. */
export async function localRuntime(home: string, version: string, log: (line: string) => void = () => undefined): Promise<string> {
  const layout = localLayout(home, version)
  if (existsSync(layout.cli)) {
    const current = await run(layout.cli, ['--version'])
    if (current.code === 0 && current.stdout.trim().split('\n').pop()?.trim() === version) return layout.cli
  }
  const os = process.platform === 'darwin' ? 'darwin' : process.platform === 'linux' ? 'linux' : undefined
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : undefined
  if (os === undefined || arch === undefined) throw new Error(`dsh-remote runs on macOS or Linux (x64/arm64), not ${process.platform}-${process.arch}`)

  log(`installing DSH ${version} for remote profiles in ${layout.dir}`)
  const node = await fetchNode({ os, arch }, join(home, 'remote', 'cache'))
  await rm(join(layout.dir, 'node'), { recursive: true, force: true })
  await mkdir(join(layout.dir, 'node'), { recursive: true })
  const untar = await run('tar', ['-xJf', node.path, '-C', join(layout.dir, 'node'), '--strip-components=1'])
  if (untar.code !== 0) throw new Error(`could not unpack Node.js: ${untar.stderr.trim()}`)

  const env = { ...process.env, PATH: `${join(layout.dir, 'node', 'bin')}:${process.env.PATH ?? ''}` }
  await writeFile(join(layout.dir, 'package.json'), '{"name":"dsh-remote-local-runtime","private":true}\n')
  const install = await run(layout.npm, ['install', '--save-exact', '--no-fund', '--no-audit', '--loglevel=error', `@deepseek-ai/dsh@${version}`], { env, cwd: layout.dir })
  if (install.code !== 0) throw new Error(`npm install @deepseek-ai/dsh@${version} failed:\n${(install.stderr || install.stdout).trim()}`)

  const manifest = JSON.parse(await readFile(join(layout.dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')) as { bin?: string | Record<string, string> }
  const binPath = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh
  if (binPath === undefined) throw new Error('@deepseek-ai/dsh has no dsh bin')
  await writeFile(layout.cli, wrapperScript(layout.node, join(layout.dir, 'node_modules', '@deepseek-ai', 'dsh', binPath)))
  await chmod(layout.cli, 0o755)
  return layout.cli
}
