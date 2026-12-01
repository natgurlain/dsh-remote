#!/usr/bin/env node
/**
 * `dsh-remote`: set up, check, upgrade and remove SSH hosts for DSH.
 *
 *   dsh-remote setup <alias> [--workspace <dir>] [--template headless|web]
 *                            [--from-profile <name>] [--dsh-version <v>] [--dsh <cli>]
 *                            [--plugin <spec>] [--force]
 *   dsh-remote doctor <alias>
 *   dsh-remote upgrade <alias>
 *   dsh-remote remove <alias> --yes
 *
 * @module @natgurlain/dsh-remote/cli
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { VERSION } from '../version.ts'
import { addPackages, createProfile, defaultConfig, dshHome, dshVersion, referenceDsh } from './dsh.ts'
import { localRuntime } from './local-runtime.ts'
import { remote, shq } from './exec.ts'
import { assess, preflight } from './preflight.ts'
import { buildPatch, findEntry, parseEntries, providerRows, readEntries, writePatch } from './profile.ts'
import { installed, provision, runtimeLayout, type Manifest } from './provision.ts'

const SSH_PACKAGES = ['@deepseek-ai/dsh-ssh', '@deepseek-ai/dsh-fs-ssh', '@deepseek-ai/dsh-subprocess-ssh', '@deepseek-ai/dsh-sandbox-ssh'] as const
const STATE_FILE = 'dsh-remote.json'

export interface State {
  alias: string
  profile: string
  workspace: string
  template: 'headless' | 'web'
  sourceProfile: string
  plugin: string
  dsh: string
  manifest: Manifest
}

export function profileName(alias: string): string {
  return `remote-${alias.replace(/[^A-Za-z0-9_-]+/g, '-')}`
}

function validAlias(alias: string | undefined): string {
  if (alias === undefined || !/^[a-zA-Z0-9][a-zA-Z0-9_.@-]*$/.test(alias)) throw new Error('give an OpenSSH host alias from your ssh config, e.g. `dsh-remote setup myserver`')
  return alias
}

const out = (line = ''): void => { process.stdout.write(`${line}\n`) }
const step = (line: string): void => { process.stderr.write(`· ${line}\n`) }

async function readState(home: string, alias: string): Promise<State> {
  const path = join(home, 'profiles', profileName(alias), STATE_FILE)
  if (!existsSync(path)) throw new Error(`${alias} is not set up (no ${path}); run \`dsh-remote setup ${alias}\``)
  return JSON.parse(await readFile(path, 'utf8')) as State
}

interface SetupOptions {
  workspace?: string | undefined
  template?: 'headless' | 'web' | undefined
  sourceProfile?: string | undefined
  /** A Node-based DSH CLI to use instead of installing one. */
  dsh?: string | undefined
  /** DSH version to install; default: the version of the DSH you run. */
  version?: string | undefined
  plugin?: string | undefined
  force?: boolean | undefined
  recreate?: boolean | undefined
}

async function setup(alias: string, options: SetupOptions): Promise<State> {
  const home = dshHome()
  const version = options.version ?? (options.dsh === undefined ? await dshVersion(referenceDsh()) : await dshVersion(options.dsh))
  const cli = options.dsh ?? await localRuntime(home, version, step)
  step(`DSH ${version} (${cli})`)

  step(`checking ${alias}`)
  const facts = await preflight(alias)
  const { errors, warnings } = assess(facts)
  for (const warning of warnings) process.stderr.write(`! ${warning}\n`)
  if (errors.length > 0) throw new Error(errors.join('\n'))

  const manifest = await provision({ alias, preflight: facts, dshVersion: version, cacheDir: join(home, 'remote', 'cache'), force: options.force === true, log: step })

  const workspace = options.workspace ?? facts.home
  if (!workspace.startsWith('/')) throw new Error('--workspace must be an absolute path on the host')
  const check = await remote(alias, `test -d ${shq(workspace)}`)
  if (check.code !== 0) throw new Error(`${workspace} is not a directory on ${alias}`)

  const profile = profileName(alias)
  const profileDir = join(home, 'profiles', profile)
  const template = options.template ?? 'headless'
  if (!existsSync(profileDir) || options.recreate === true) {
    step(`creating profile ${profile} from the ${template} template`)
    await createProfile(cli, profile, template)
  }
  const plugin = options.plugin ?? `@natgurlain/dsh-remote@${VERSION}`
  step(`installing the SSH providers (${version}) and ${plugin}`)
  await addPackages(cli, profile, [...SSH_PACKAGES.map((name) => `${name}@${version}`), plugin])

  const sourceProfile = options.sourceProfile ?? 'desktop'
  const providers = providerRows(await readEntries(join(home, 'profiles', sourceProfile, 'cordis.patch.yml')))
  const defaults = parseEntries(await defaultConfig(cli, profile))
  const stateDir = join(home, 'remote', alias)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  await writePatch(join(profileDir, 'cordis.patch.yml'), buildPatch({ alias, manifest, workspace, stateDir, defaults, providers }))

  const state: State = { alias, profile, workspace, template, sourceProfile, plugin, dsh: cli, manifest }
  await writeFile(join(profileDir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  return state
}

function usage(state: State): void {
  const cli = state.dsh.includes(' ') ? `"${state.dsh}"` : state.dsh
  out(`${state.alias} is ready: profile ${state.profile}, workspace ${state.workspace}, DSH ${state.manifest.dshVersion}.`)
  if (state.template === 'headless') out(`Run a task on ${state.alias}:\n  ${cli} ${state.profile} "run the tests"`)
  else out(`Serve the web UI for ${state.alias} (experimental):\n  ${cli} ${state.profile} --port 3990`)
  if (state.manifest.rg === undefined) out(`Install ripgrep on ${state.alias} for glob, grep and file search, then run \`dsh-remote upgrade ${state.alias}\`.`)
}

async function doctor(alias: string): Promise<boolean> {
  const home = dshHome()
  const state = await readState(home, alias)
  let ok = true
  const report = (good: boolean, line: string): void => {
    if (!good) ok = false
    out(`${good ? '✓' : '✗'} ${line}`)
  }
  const version = await dshVersion(state.dsh).catch(() => undefined)
  report(version === state.manifest.dshVersion, version === state.manifest.dshVersion
    ? `DSH ${version} for remote profiles (${state.dsh}) matches the installed helper`
    : `the remote-profile DSH is ${version ?? 'not runnable'} but ${alias} was set up for ${state.manifest.dshVersion}: run \`dsh-remote upgrade ${alias}\``)
  const reference = await dshVersion(referenceDsh()).catch(() => undefined)
  if (reference !== undefined && reference !== state.manifest.dshVersion) out(`! your DSH is now ${reference}; run \`dsh-remote upgrade ${alias}\` to follow it`)

  const profileDir = join(home, 'profiles', state.profile)
  for (const name of SSH_PACKAGES) {
    const path = join(profileDir, 'node_modules', name, 'package.json')
    const installedVersion = existsSync(path) ? (JSON.parse(await readFile(path, 'utf8')) as { version?: string }).version : undefined
    report(installedVersion === state.manifest.dshVersion, `${name} ${installedVersion ?? 'missing'} in ${state.profile}`)
  }

  const patch = await readEntries(join(profileDir, 'cordis.patch.yml'))
  const row = patch.flatMap((entry) => entry.insert ?? []).find((entry) => entry.id === 'remote-ssh')
  const config = row?.config as { helperHash?: string } | undefined
  report(config?.helperHash === state.manifest.helperHash, 'profile patch points at the installed helper')
  report(findEntry(patch, 'subprocess')?.disabled === true, 'local subprocess provider is disabled in the profile')

  const facts = await preflight(alias).catch((error: unknown) => { report(false, error instanceof Error ? error.message : String(error)); return undefined })
  if (facts === undefined) return false
  report(true, `${alias} reachable (${facts.os}-${facts.arch}${facts.glibc === undefined ? '' : `, glibc ${facts.glibc}`})`)
  const remoteManifest = await installed(alias, runtimeLayout(facts.home, state.manifest.dshVersion))
  report(remoteManifest?.helperHash === state.manifest.helperHash && remoteManifest.bootstrapHash === state.manifest.bootstrapHash, remoteManifest === undefined
    ? `runtime ${state.manifest.runtimeDir} is missing or changed on ${alias}: run \`dsh-remote upgrade ${alias}\``
    : `runtime intact on ${alias} (Node ${remoteManifest.nodeVersion})`)
  const workspace = await remote(alias, `test -d ${shq(state.workspace)}`)
  report(workspace.code === 0, `workspace ${state.workspace}`)
  report(facts.rg !== undefined, facts.rg === undefined ? 'ripgrep missing: glob, grep and file search fail' : `ripgrep ${facts.rg}`)
  if (facts.os === 'linux') {
    const sandbox = await remote(alias, 'bwrap --ro-bind / / --dev /dev --proc /proc true 2>&1')
    report(sandbox.code === 0, sandbox.code === 0 ? 'bubblewrap can confine commands' : `bubblewrap cannot confine commands: ${sandbox.stdout.trim() || 'not installed'}`)
  }
  return ok
}

async function removeHost(alias: string, yes: boolean): Promise<void> {
  const home = dshHome()
  const state = await readState(home, alias)
  const profileDir = join(home, 'profiles', state.profile)
  if (!yes) {
    out(`This deletes the profile ${profileDir}. Sessions in ${join(home, 'remote', alias)} are kept.`)
    out('Run again with --yes to confirm.')
    return
  }
  await rm(profileDir, { recursive: true, force: true })
  out(`Removed ${profileDir}. Sessions are kept in ${join(home, 'remote', alias)}.`)
  out(`To delete the runtime on ${alias}: ssh ${alias} rm -rf ${shq(state.manifest.runtimeDir)}`)
}

export async function main(argv: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      workspace: { type: 'string' },
      template: { type: 'string' },
      'from-profile': { type: 'string' },
      dsh: { type: 'string' },
      'dsh-version': { type: 'string' },
      plugin: { type: 'string' },
      force: { type: 'boolean' },
      yes: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  const [command, aliasArg] = positionals
  if (values.version === true) { out(VERSION); return 0 }
  if (values.help === true || command === undefined) {
    out('usage: dsh-remote setup <alias> [--workspace <dir>] [--template headless|web] [--from-profile <name>] [--dsh-version <v>] [--dsh <cli>] [--plugin <spec>] [--force]')
    out('       dsh-remote doctor <alias>')
    out('       dsh-remote upgrade <alias>')
    out('       dsh-remote remove <alias> --yes')
    return values.help === true ? 0 : 1
  }
  const template = values.template
  if (template !== undefined && template !== 'headless' && template !== 'web') throw new Error('--template is headless or web')
  switch (command) {
    case 'setup': {
      const state = await setup(validAlias(aliasArg), { workspace: values.workspace, template, sourceProfile: values['from-profile'], dsh: values.dsh, version: values['dsh-version'], plugin: values.plugin, force: values.force })
      usage(state)
      return 0
    }
    case 'upgrade': {
      const alias = validAlias(aliasArg)
      const previous = await readState(dshHome(), alias)
      const version = values['dsh-version'] ?? await dshVersion(values.dsh ?? referenceDsh())
      const state = await setup(alias, {
        workspace: values.workspace ?? previous.workspace,
        template: template ?? previous.template,
        sourceProfile: values['from-profile'] ?? previous.sourceProfile,
        dsh: values.dsh,
        version,
        plugin: values.plugin ?? previous.plugin,
        force: values.force,
        recreate: version !== previous.manifest.dshVersion,
      })
      usage(state)
      return 0
    }
    case 'doctor':
      return await doctor(validAlias(aliasArg)) ? 0 : 1
    case 'remove':
      await removeHost(validAlias(aliasArg), values.yes === true)
      return 0
    default:
      throw new Error(`unknown command "${command}"; try --help`)
  }
}

if (process.env.VITEST === undefined) {
  void main(process.argv.slice(2)).then((code) => { process.exitCode = code }, (error: unknown) => {
    process.stderr.write(`dsh-remote: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
