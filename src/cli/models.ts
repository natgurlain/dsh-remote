/**
 * The user's model setup on this machine, carried to the host: the provider
 * rows of a DSH profile's patch (which models, which endpoints, which key
 * names) and the keys those rows name. Keys leave this machine only after
 * the user agrees, and go to the host's DSH home only.
 *
 * @module @natgurlain/dsh-remote/cli/models
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse, stringify } from 'yaml'
import { parseEntries, providerRows, YAML_OPTIONS, type Entry } from './profile.ts'

/** Key names the provider rows read (`apiKeyEnv`), in order, without duplicates. */
export function keyNames(rows: readonly Entry[]): string[] {
  const names: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (typeof value !== 'object' || value === null) return
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'apiKeyEnv' && typeof inner === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !names.includes(inner)) names.push(inner)
      else visit(inner)
    }
  }
  visit(rows)
  return names
}

export interface ModelSetup {
  rows: Entry[]
  patch: string
  keyNames: string[]
}

/** The model rows of `<DSH home>/profiles/<profile>/cordis.patch.yml`. */
export async function readModelSetup(home: string, profile: string): Promise<ModelSetup> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  const rows = existsSync(path) ? providerRows(parseEntries(await readFile(path, 'utf8'))) : []
  const patch = `# Model settings kept in step with your DSH by dsh-remote; change them there, not here.\n${rows.length === 0 ? '[]\n' : stringify(rows, { ...YAML_OPTIONS, lineWidth: 0 })}`
  return { rows, patch, keyNames: keyNames(rows) }
}

/** The stored values of the named keys in `<DSH home>/.credentials.yaml` (and the environment). */
export async function readKeys(home: string, names: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  const path = join(home, '.credentials.yaml')
  let refs: Record<string, unknown> = {}
  if (existsSync(path)) {
    const parsed = parse(await readFile(path, 'utf8')) as { refs?: Record<string, unknown> } | null
    refs = parsed?.refs ?? {}
  }
  const found: Record<string, string> = {}
  for (const name of names) {
    const stored = refs[name]
    const value = typeof stored === 'string' && stored !== '' ? stored : env[name]
    if (typeof value === 'string' && value !== '') found[name] = value
  }
  return found
}
