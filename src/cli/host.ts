/**
 * DSH on the SSH host, the way Claude Code's SSH sessions work: the Harness
 * itself (agent, tools, sessions, search) runs on the host, and the user's
 * machine only shows its interface through a tunnel.
 *
 * Everything lives under `~/.dsh-remote` on the host and nowhere else:
 *
 *   node/                  Node.js from nodejs.org (checksum verified)
 *   dsh-<version>/         npm `@deepseek-ai/dsh` at the user's DSH version
 *   home/                  the DSH home it runs with (profiles, sessions,
 *                          `.env` with the model keys the user agreed to copy)
 *   web.pid, web.log       the running `dsh web` server
 *
 * A `~/.dsh` the user already has on the host is never touched.
 *
 * @module @natgurlain/dsh-remote/cli/host
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { remote, remoteOk, run, shq, SSH_OPTIONS, upload } from './exec.ts'
import { fetchNode } from './node-dist.ts'
import { composeHostPatch } from '../model-sync.ts'
import { SERVICE } from '../quit.ts'
import type { Preflight } from './preflight.ts'

export interface HostLayout {
  base: string
  node: string
  nodeBin: string
  dsh: (version: string) => { dir: string; bin: string }
  home: string
  profile: string
  env: string
  pid: string
  log: string
}

export function hostLayout(home: string): HostLayout {
  const base = `${home.replace(/\/+$/, '')}/.dsh-remote`
  return {
    base,
    node: `${base}/node/bin/node`,
    nodeBin: `${base}/node/bin`,
    dsh: (version: string) => {
      if (!/^[0-9A-Za-z.+-]+$/.test(version)) throw new Error(`unexpected DSH version "${version}"`)
      const dir = `${base}/dsh-${version}`
      return { dir, bin: `${dir}/node_modules/@deepseek-ai/dsh/lib/bin.js` }
    },
    home: `${base}/home`,
    profile: `${base}/home/profiles/web`,
    env: `${base}/home/.env`,
    pid: `${base}/web.pid`,
    log: `${base}/web.log`,
  }
}

const SHA = 'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1; else shasum -a 256 "$1" | cut -d" " -f1; fi'

/** Node.js on the host: reuse it when its version matches, else upload and unpack a verified tarball. */
export async function installNode(alias: string, preflight: Preflight, layout: HostLayout, cacheDir: string, log: (line: string) => void): Promise<string> {
  const node = await fetchNode(preflight, cacheDir)
  const current = await remote(alias, `${shq(layout.node)} -v`)
  if (current.code === 0 && current.stdout.trim() === `v${node.version}`) return node.version
  log(`installing Node.js ${node.version} on ${alias}`)
  await remoteOk(alias, `mkdir -p ${shq(layout.base)} && chmod 700 ${shq(layout.base)}`, 'creating ~/.dsh-remote')
  const tarball = `${layout.base}/${node.file}`
  await upload(alias, node.path, tarball)
  await remoteOk(alias, `
sha() { ${SHA}; }
t=${shq(tarball)}
[ "$(sha "$t")" = ${shq(node.sha256)} ] || { echo "uploaded Node tarball is corrupt" >&2; rm -f "$t"; exit 1; }
rm -rf ${shq(`${layout.base}/node`)} && mkdir -p ${shq(`${layout.base}/node`)}
tar -xJf "$t" -C ${shq(`${layout.base}/node`)} --strip-components=1
rm -f "$t"
${shq(layout.node)} -v >/dev/null
`, 'installing Node.js')
  return node.version
}

/** The installed DSH version on the host, if any. */
export async function hostDshVersion(alias: string, layout: HostLayout, version: string): Promise<string | undefined> {
  const { bin } = layout.dsh(version)
  const result = await remote(alias, `[ -f ${shq(bin)} ] && ${shq(layout.node)} ${shq(bin)} --version`)
  const found = result.stdout.trim().split('\n').pop()?.trim()
  return result.code === 0 && found !== undefined && found !== '' ? found : undefined
}

/** npm `@deepseek-ai/dsh@version` on the host (skipped when already there). */
export async function installDsh(alias: string, layout: HostLayout, version: string, log: (line: string) => void): Promise<void> {
  if (await hostDshVersion(alias, layout, version) === version) return
  const { dir } = layout.dsh(version)
  log(`installing DSH ${version} on ${alias} (npm, a few minutes the first time)`)
  await remoteOk(alias, `
export PATH=${shq(layout.nodeBin)}:$PATH
export npm_config_cache=${shq(`${layout.base}/npm-cache`)}
export NODE_OPTIONS=--dns-result-order=ipv4first
mkdir -p ${shq(dir)} && cd ${shq(dir)}
printf '{"name":"dsh-remote-host","private":true}\\n' > package.json
npm install --save-exact --no-fund --no-audit --loglevel=error ${shq(`@deepseek-ai/dsh@${version}`)} >&2
`, 'installing DSH')
  if (await hostDshVersion(alias, layout, version) !== version) throw new Error(`DSH ${version} did not install on ${alias}`)
}

function dshEnv(layout: HostLayout): string {
  return `export PATH=${shq(`${layout.base}/pnpm/node_modules/.bin`)}:${shq(layout.nodeBin)}:$PATH DSH_HOME=${shq(layout.home)}`
}

/** pnpm 10 in ~/.dsh-remote/pnpm (DSH's plugin command runs it); skipped when already there. */
export async function installPnpm(alias: string, layout: HostLayout, log: (line: string) => void): Promise<void> {
  const bin = `${layout.base}/pnpm/node_modules/.bin/pnpm`
  if ((await remote(alias, `[ -x ${shq(bin)} ] && PATH=${shq(layout.nodeBin)}:$PATH ${shq(bin)} --version`)).code === 0) return
  log(`installing pnpm on ${alias}`)
  await remoteOk(alias, `
export PATH=${shq(layout.nodeBin)}:$PATH npm_config_cache=${shq(`${layout.base}/npm-cache`)} NODE_OPTIONS=--dns-result-order=ipv4first
mkdir -p ${shq(`${layout.base}/pnpm`)} && cd ${shq(`${layout.base}/pnpm`)}
printf '{"name":"dsh-remote-pnpm","private":true}\\n' > package.json
npm install --save-exact --no-fund --no-audit --loglevel=error pnpm@10 >&2
${shq(bin)} --version >/dev/null
`, 'installing pnpm')
}

/** Create the host's `web` profile (first run) and write its patch: the user's model settings. */
export async function writeProfile(alias: string, layout: HostLayout, version: string, patch: string): Promise<void> {
  const { bin } = layout.dsh(version)
  await remoteOk(alias, `
${dshEnv(layout)}
mkdir -p ${shq(layout.home)} && chmod 700 ${shq(layout.home)}
[ -d ${shq(layout.profile)} ] || ${shq(layout.node)} ${shq(bin)} web --dump-config >/dev/null 2>&1
[ -d ${shq(layout.profile)} ] || { echo "could not create the web profile" >&2; exit 1; }
cat > ${shq(`${layout.profile}/cordis.patch.yml`)} <<'DSH_REMOTE_PATCH'
${patch}
DSH_REMOTE_PATCH
`, 'writing the host profile')
}

/** `KEY=value` lines for the host's `.env`; refuses values a line cannot hold. */
export function envFile(keys: Readonly<Record<string, string>>): string {
  return Object.entries(keys).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`unexpected key name ${name}`)
    if (/[\r\n]/.test(value)) throw new Error(`${name} spans several lines`)
    return `${name}=${JSON.stringify(value)}`
  }).join('\n') + '\n'
}

/**
 * The host command that stores keys in its `.env`: lines for the keys sent
 * (over stdin) replace those of the same name, every other line stays.
 */
export function mergeKeysCommand(layout: HostLayout, names: readonly string[]): string {
  for (const name of names) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`unexpected key name ${name}`)
  const env = shq(layout.env)
  const tmp = shq(`${layout.env}.tmp`)
  return `umask 077 && mkdir -p ${shq(layout.home)} && touch ${env} && { grep -v -E '^(${names.join('|')})=' ${env} || true; cat; } > ${tmp} && mv ${tmp} ${env}`
}

/** Store the model keys in the host's DSH home (`.env`, mode 0600), over stdin, never in a command line; other keys there stay. */
export async function writeKeys(alias: string, layout: HostLayout, keys: Readonly<Record<string, string>>): Promise<void> {
  const result = await run('ssh', [...SSH_OPTIONS, alias, mergeKeysCommand(layout, Object.keys(keys))], { input: envFile(keys) })
  if (result.code !== 0) throw new Error(`writing the keys on ${alias} failed: ${result.stderr.trim()}`)
}

/** Key names already in the host's `.env` (values never read back). */
export async function hostKeyNames(alias: string, layout: HostLayout): Promise<string[]> {
  const result = await remote(alias, `[ -f ${shq(layout.env)} ] && sed -n 's/^\\([A-Za-z_][A-Za-z0-9_]*\\)=.*/\\1/p' ${shq(layout.env)} || true`)
  return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

export interface ServerState {
  running: boolean
  /** Runs as the systemd user service (it restarts on failure and starts at boot). */
  service?: boolean | undefined
  pid?: number | undefined
  port?: number | undefined
  version?: string | undefined
}

/** Whether `dsh web` runs on the host, and on which port and version. */
export async function serverState(alias: string, layout: HostLayout): Promise<ServerState> {
  const result = await remote(alias, `
p=$(systemctl --user show -p MainPID --value ${SERVICE} 2>/dev/null || true)
[ "$p" = 0 ] && p=
[ -n "$p" ] && echo "service=yes" || p=$(cat ${shq(layout.pid)} 2>/dev/null || true)
[ -n "$p" ] && kill -0 "$p" 2>/dev/null || { echo "running=no"; exit 0; }
echo "running=yes"; echo "pid=$p"
tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null || ps -o args= -p "$p"
`)
  const text = result.stdout
  if (!text.includes('running=yes')) return { running: false }
  const pid = Number(/pid=(\d+)/.exec(text)?.[1])
  const port = Number(/--port (\d+)/.exec(text)?.[1])
  const version = /dsh-([0-9A-Za-z.+-]+)\/node_modules\/@deepseek-ai\/dsh/.exec(text)?.[1]
  return { running: true, service: text.includes('service=yes'), pid: Number.isFinite(pid) ? pid : undefined, port: Number.isFinite(port) ? port : undefined, version }
}

export { SERVICE }

/** A systemd unit argument: double-quoted, with `\`, `"`, `%` and `$` escaped. */
function unitQuote(value: string): string {
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`).replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`
}

/**
 * The unit: `dsh web` as the user, restarted when it fails, started at boot
 * (with linger, without a login). `path` is the PATH an SSH session on the
 * host has, so the agent's commands find what they found under nohup.
 */
export function serviceUnit(layout: HostLayout, version: string, port: number, workspace: string, path: string): string {
  const { bin } = layout.dsh(version)
  return [
    '# Written by dsh-remote setup; `dsh-remote upgrade` rewrites it.',
    '[Unit]',
    'Description=DeepSeek Harness for dsh-remote',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${workspace}`,
    `Environment=${unitQuote(`DSH_HOME=${layout.home}`)}`,
    `Environment=${unitQuote(`PATH=${layout.base}/pnpm/node_modules/.bin:${layout.nodeBin}:${path}`)}`,
    `ExecStart=${[layout.node, bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', String(port)].map(unitQuote).join(' ')}`,
    `StandardOutput=append:${layout.log}`,
    `StandardError=append:${layout.log}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

/** Whether the host has a systemd user manager this SSH session can reach. */
async function hasUserSystemd(alias: string): Promise<boolean> {
  return (await remote(alias, 'command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1')).code === 0
}

/**
 * Start `dsh web` on the host (loopback only), in the workspace, and wait
 * until it serves: as a systemd user service with linger where the host has
 * one (it then survives logout and reboot), with nohup otherwise.
 * `boot`: whether the service starts at boot (not when it runs only with the app).
 * @returns how it runs.
 */
export async function startServer(alias: string, layout: HostLayout, version: string, port: number, workspace: string, boot = true): Promise<'systemd' | 'nohup'> {
  const { bin } = layout.dsh(version)
  const systemd = await hasUserSystemd(alias)
  let launch: string
  if (systemd) {
    const path = (await remoteOk(alias, 'printf %s "$PATH"', 'reading PATH on the host')).trim()
    const unit = Buffer.from(serviceUnit(layout, version, port, workspace, path)).toString('base64')
    launch = `
d="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; mkdir -p "$d"
printf %s ${shq(unit)} | base64 -d > "$d/${SERVICE}"
loginctl enable-linger "$USER" >/dev/null 2>&1 || echo "! linger is off: DSH stops when you log out of ${alias} (ask an admin for loginctl enable-linger)" >&2
systemctl --user daemon-reload
systemctl --user ${boot ? 'enable' : 'disable'} ${SERVICE} >/dev/null 2>&1
systemctl --user restart ${SERVICE}
systemctl --user show -p MainPID --value ${SERVICE} > ${shq(layout.pid)}`
  } else {
    launch = `
cd ${shq(workspace)}
nohup ${shq(layout.node)} ${shq(bin)} web --no-open --host 127.0.0.1 --port ${String(port)} >> ${shq(layout.log)} 2>&1 < /dev/null &
echo $! > ${shq(layout.pid)}`
  }
  await remoteOk(alias, `
${dshEnv(layout)}
: > ${shq(layout.log)}
${launch}
i=0
while [ $i -lt 90 ]; do
  grep -q "http://127.0.0.1:${String(port)}/?token=" ${shq(layout.log)} && exit 0
  kill -0 "$(cat ${shq(layout.pid)})" 2>/dev/null || { tail -20 ${shq(layout.log)} >&2; exit 1; }
  sleep 1; i=$((i+1))
done
echo "DSH did not start within 90 s" >&2; tail -20 ${shq(layout.log)} >&2; exit 1
`, 'starting DSH on the host')
  return systemd ? 'systemd' : 'nohup'
}

/** Whether the host's service starts at boot. Fails where DSH does not run as a service. */
export async function setBootStart(alias: string, boot: boolean): Promise<void> {
  if (!(await hasUserSystemd(alias)) || (await remote(alias, `systemctl --user cat ${SERVICE} >/dev/null 2>&1`)).code !== 0) {
    throw new Error(`DSH on ${alias} does not run as a systemd user service, so the app cannot start and stop it`)
  }
  await remoteOk(alias, `systemctl --user ${boot ? 'enable' : 'disable'} ${SERVICE} >/dev/null 2>&1`, 'changing when DSH starts')
}

/** Stop the host server: the service when it runs as one (so it does not come back), else its process. */
export async function stopServer(alias: string, layout: HostLayout): Promise<boolean> {
  const result = await remote(alias, `
if command -v systemctl >/dev/null && systemctl --user is-active --quiet ${SERVICE} 2>/dev/null; then
  systemctl --user stop ${SERVICE}; rm -f ${shq(layout.pid)}; echo stopped=yes; exit 0
fi
p=$(cat ${shq(layout.pid)} 2>/dev/null || true)
[ -n "$p" ] && kill -0 "$p" 2>/dev/null || { rm -f ${shq(layout.pid)}; echo stopped=no; exit 0; }
kill "$p"; i=0; while kill -0 "$p" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.5; i=$((i+1)); done
kill -0 "$p" 2>/dev/null && kill -9 "$p"
rm -f ${shq(layout.pid)}; echo stopped=yes
`)
  return result.stdout.includes('stopped=yes')
}

/** The sign-in address the server printed (with its access token). Never logged. */
export async function serverUrl(alias: string, layout: HostLayout, port: number): Promise<string> {
  const result = await remoteOk(alias, `grep -o "http://127.0.0.1:${String(port)}/?token=[A-Za-z0-9_-]*" ${shq(layout.log)} | tail -1`, 'reading the DSH address')
  const url = result.trim()
  if (!url.startsWith(`http://127.0.0.1:${String(port)}/?token=`)) throw new Error(`DSH on the host printed no address; see ${layout.log} there`)
  return url
}

/** Where the companion serves its socket on the host. */
export function companionSocket(layout: HostLayout): string {
  return `${layout.base}/run/companion.sock`
}

/** The host profile's patch: the user's model rows plus the companion plugin row. */
export function hostPatch(modelPatch: string, layout: HostLayout, version: string): string {
  return composeHostPatch(modelPatch, companionSocket(layout), version)
}

/** Install this package (a packed tarball) into the host's `web` profile. */
export async function installCompanion(alias: string, layout: HostLayout, version: string, tarball: string, log: (line: string) => void): Promise<void> {
  const { bin } = layout.dsh(version)
  // Named by content: pnpm keeps what it installed from an unchanged file name and version.
  const digest = createHash('sha256').update(readFileSync(tarball)).digest('hex').slice(0, 12)
  const target = `${layout.base}/packages/dsh-remote-${digest}.tgz`
  log(`installing the dsh-remote companion into DSH on ${alias}`)
  await remoteOk(alias, `mkdir -p ${shq(`${layout.base}/packages`)}`, 'creating the packages folder')
  await upload(alias, tarball, target)
  await remoteOk(alias, `
${dshEnv(layout)}
${shq(layout.node)} ${shq(bin)} plugin --profile web add ${shq(target)} >&2
`, 'installing the companion plugin')
}

/**
 * Node script run on the host: asks the companion which conversations are
 * running and prints them as JSON (`null` when the companion does not answer).
 * argv[1] is the companion's socket.
 */
export const RUNNING_SCRIPT = [
  "const s = require('net').connect(process.argv[1]); let b = ''; let done = false",
  "const end = (v) => { if (done) return; done = true; console.log(JSON.stringify(v)); s.destroy() }",
  "s.on('connect', () => s.write(JSON.stringify({ id: 1, method: 'sessions.list', params: {} }) + '\\n'))",
  "s.on('data', (d) => { b += d; let i; while ((i = b.indexOf('\\n')) !== -1) { const f = JSON.parse(b.slice(0, i)); b = b.slice(i + 1); if (f.id !== 1) continue; end(Array.isArray(f.result) ? f.result.filter((x) => x.running && x.header.origin !== 'subagent').map((x) => ({ id: x.id, cwd: x.header.cwd })) : null) } })",
  "s.on('error', () => end(null)); setTimeout(() => end(null), 5000).unref()",
].join('\n')

/** Host conversations running now (subagents count with their parent, forks on their own), or undefined when the companion does not answer. */
export async function runningConversations(alias: string, layout: HostLayout): Promise<Array<{ id: string; cwd?: string }> | undefined> {
  const result = await remote(alias, `${shq(layout.node)} -e ${shq(RUNNING_SCRIPT)} ${shq(companionSocket(layout))}`)
  if (result.code !== 0) return undefined
  try {
    return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? 'null') ?? undefined
  } catch {
    return undefined
  }
}
