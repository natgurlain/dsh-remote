/**
 * The remote runtime: `~/.dsh-remote/runtime-<dsh version>/` on the host,
 * holding Node, the version-matched `dsh-ssh` helper and the PTC bootstrap,
 * plus a manifest with their digests. The connection refuses a helper whose
 * digest differs from the one in the profile, so the manifest is what the
 * profile is generated from.
 *
 * @module @natgurlain/dsh-remote/cli/provision
 */

import { remote, remoteOk, shq, upload } from './exec.ts'
import { fetchNode } from './node-dist.ts'
import type { Preflight } from './preflight.ts'

export interface Manifest {
  /** DSH version the helper matches; the helper's peers pin it exactly. */
  dshVersion: string
  nodeVersion: string
  runtimeDir: string
  node: string
  helper: string
  helperHash: string
  bootstrap: string
  bootstrapHash: string
  rg?: string | undefined
  installedAt: string
}

/** Where everything lives on the host. */
export function runtimeLayout(home: string, dshVersion: string): { base: string; dir: string; node: string; app: string; helper: string; bootstrap: string; manifest: string } {
  if (!/^[0-9A-Za-z.+-]+$/.test(dshVersion)) throw new Error(`unexpected DSH version "${dshVersion}"`)
  const base = `${home.replace(/\/+$/, '')}/.dsh-remote`
  const dir = `${base}/runtime-${dshVersion}`
  return {
    base,
    dir,
    node: `${dir}/node/bin/node`,
    app: `${dir}/app`,
    helper: `${dir}/app/node_modules/@deepseek-ai/dsh-ssh/lib/helper.js`,
    bootstrap: `${dir}/app/node_modules/@deepseek-ai/dsh-ptc-runtime-node/lib/process.js`,
    manifest: `${dir}/manifest.json`,
  }
}

const SHA = 'if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d" " -f1; else shasum -a 256 "$1" | cut -d" " -f1; fi'

/** Shell that prints the manifest when it exists and its files still match their digests. */
export function checkScript(layout: ReturnType<typeof runtimeLayout>): string {
  return `
sha() { ${SHA}; }
m=${shq(layout.manifest)}
[ -f "$m" ] || exit 3
h=$(sed -n 's/.*"helperHash": *"\\([0-9a-f]*\\)".*/\\1/p' "$m")
b=$(sed -n 's/.*"bootstrapHash": *"\\([0-9a-f]*\\)".*/\\1/p' "$m")
[ -x ${shq(layout.node)} ] || exit 4
[ "$(sha ${shq(layout.helper)})" = "$h" ] || exit 5
[ "$(sha ${shq(layout.bootstrap)})" = "$b" ] || exit 5
cat "$m"
`
}

/** The manifest if the runtime is installed and intact, else undefined. */
export async function installed(alias: string, layout: ReturnType<typeof runtimeLayout>): Promise<Manifest | undefined> {
  const result = await remote(alias, checkScript(layout))
  if (result.code !== 0) return undefined
  return JSON.parse(result.stdout) as Manifest
}

export interface ProvisionOptions {
  alias: string
  preflight: Preflight
  dshVersion: string
  /** Local cache for downloaded Node tarballs. */
  cacheDir: string
  /** Reinstall even when the runtime is intact. */
  force?: boolean
  log?: (line: string) => void
}

/** Install (or reuse) the runtime for `dshVersion` on the host. */
export async function provision(options: ProvisionOptions): Promise<Manifest> {
  const { alias, preflight, dshVersion } = options
  const log = options.log ?? (() => undefined)
  const layout = runtimeLayout(preflight.home, dshVersion)
  if (options.force !== true) {
    const existing = await installed(alias, layout)
    if (existing !== undefined && existing.dshVersion === dshVersion) {
      log(`runtime for DSH ${dshVersion} already installed on ${alias}`)
      return existing
    }
  }

  log(`downloading Node.js for ${preflight.os}-${preflight.arch}`)
  const node = await fetchNode(preflight, options.cacheDir)
  log(`installing Node.js ${node.version} on ${alias}`)
  const tarball = `${layout.dir}/${node.file}`
  await remoteOk(alias, `mkdir -p ${shq(layout.dir)} && chmod 700 ${shq(layout.base)}`, 'creating the runtime directory')
  await upload(alias, node.path, tarball)
  await remoteOk(alias, `
sha() { ${SHA}; }
t=${shq(tarball)}
[ "$(sha "$t")" = ${shq(node.sha256)} ] || { echo "uploaded Node tarball is corrupt" >&2; rm -f "$t"; exit 1; }
rm -rf ${shq(`${layout.dir}/node`)} && mkdir -p ${shq(`${layout.dir}/node`)}
tar -xJf "$t" -C ${shq(`${layout.dir}/node`)} --strip-components=1
rm -f "$t"
${shq(layout.node)} -v >/dev/null
`, 'installing Node.js')

  log(`installing the DSH ${dshVersion} helper on ${alias} (npm)`)
  await remoteOk(alias, `
export PATH=${shq(`${layout.dir}/node/bin`)}:$PATH
export npm_config_cache=${shq(`${layout.base}/npm-cache`)}
export NODE_OPTIONS=--dns-result-order=ipv4first
mkdir -p ${shq(layout.app)} && cd ${shq(layout.app)}
printf '{"name":"dsh-remote-runtime","private":true,"type":"module"}\\n' > package.json
npm install --save-exact --no-fund --no-audit --loglevel=error ${shq(`@deepseek-ai/dsh-ssh@${dshVersion}`)} ${shq(`@deepseek-ai/dsh-ptc-runtime-node@${dshVersion}`)} >&2
`, 'installing the helper')

  const facts = await remoteOk(alias, `
sha() { ${SHA}; }
echo "helperHash=$(sha ${shq(layout.helper)})"
echo "bootstrapHash=$(sha ${shq(layout.bootstrap)})"
echo "rg=$(command -v rg || true)"
`, 'reading digests')
  const value = (key: string): string => /^[^=]+=(.*)$/m.exec(facts.split('\n').find((line) => line.startsWith(`${key}=`)) ?? '')?.[1]?.trim() ?? ''
  const manifest: Manifest = {
    dshVersion,
    nodeVersion: node.version,
    runtimeDir: layout.dir,
    node: layout.node,
    helper: layout.helper,
    helperHash: value('helperHash'),
    bootstrap: layout.bootstrap,
    bootstrapHash: value('bootstrapHash'),
    rg: value('rg') || undefined,
    installedAt: new Date().toISOString(),
  }
  if (!/^[0-9a-f]{64}$/.test(manifest.helperHash) || !/^[0-9a-f]{64}$/.test(manifest.bootstrapHash)) {
    throw new Error(`could not read the helper digests on ${alias}`)
  }
  await remoteOk(alias, `cat > ${shq(layout.manifest)} <<'DSH_REMOTE_MANIFEST'\n${JSON.stringify(manifest, null, 2)}\nDSH_REMOTE_MANIFEST`, 'writing the manifest')
  return manifest
}
