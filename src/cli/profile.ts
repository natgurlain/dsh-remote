/**
 * The per-host DSH profile: `remote-<alias>` under the DSH home, created from
 * a shipped template, with the SSH packages installed and a generated patch
 * that swaps the local execution world for the host's.
 *
 * Sessions and the workspace registry get their own folders under
 * `<DSH home>/remote/<alias>/`, so remote sessions never show up (as missing
 * folders) in the desktop app's lists.
 *
 * @module @natgurlain/dsh-remote/cli/profile
 */

import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap, isScalar, isSeq, parse, parseDocument, Scalar, stringify, type ScalarTag } from 'yaml'
import { stringifyString } from 'yaml/util'
import type { Manifest } from './provision.ts'

/** A `!!js` expression, kept as source text through parse and stringify. */
export class JsExpression {
  constructor(readonly source: string) {}
}

const jsTag: ScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: (value) => value instanceof JsExpression,
  resolve: (source) => new JsExpression(source),
  stringify: (item, ctx, onComment, onChompKeep) => stringifyString({ value: ((item as Scalar).value as JsExpression).source }, ctx, onComment, onChompKeep),
}

export const YAML_OPTIONS = { customTags: [jsTag] }

export type Entry = Record<string, unknown> & { id?: string; insert?: Entry[] }

/** Parse a profile tree or patch list (comments dropped). */
export function parseEntries(text: string): Entry[] {
  const value = parse(text, YAML_OPTIONS) as unknown
  if (value === null || value === undefined) return []
  if (!Array.isArray(value)) throw new Error('expected a YAML list of plugin entries')
  return value as Entry[]
}

/** Find a row by id in a composed tree, searching groups. */
export function findEntry(entries: readonly Entry[], id: string): Entry | undefined {
  for (const entry of entries) {
    if (entry.id === id) return entry
    const config = entry.config as { children?: unknown } | undefined
    if (Array.isArray(config?.children)) {
      const found = findEntry(config.children as Entry[], id)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** Rows copied from the source profile's own patch: the model provider and default model. */
export function providerRows(sourcePatch: readonly Entry[]): Entry[] {
  return sourcePatch.filter((entry) => typeof entry.id === 'string' && (entry.id === 'agent-default-model' || entry.id.startsWith('llm-')))
}

export interface PatchOptions {
  alias: string
  manifest: Manifest
  /** Remote default workspace (absolute). */
  workspace: string
  /** Where this host's sessions and storages live on this machine. */
  stateDir: string
  /** The template's composed default tree (`--dump-default-config`). */
  defaults: readonly Entry[]
  /** Provider rows to carry over from the user's main profile. */
  providers: readonly Entry[]
}

/** Local rows that must not run against a remote world. */
export const DISABLED_ROWS = ['subprocess', 'sandbox', 'fs-sandbox', 'directory-picker', 'workspace-changes', 'open-in-app'] as const

/** The generated profile patch for one host. */
export function buildPatch(options: PatchOptions): Entry[] {
  const { manifest } = options
  const existing = new Set<string>()
  const collect = (entries: readonly Entry[]): void => {
    for (const entry of entries) {
      if (typeof entry.id === 'string') existing.add(entry.id)
      const children = (entry.config as { children?: unknown } | undefined)?.children
      if (Array.isArray(children)) collect(children as Entry[])
    }
  }
  collect(options.defaults)

  const override = (id: string, fields: Record<string, unknown>): Entry | undefined => {
    const row = findEntry(options.defaults, id)
    if (row === undefined) return undefined
    const config = (typeof row.config === 'object' && row.config !== null ? row.config : {}) as Record<string, unknown>
    return { id, config: { ...config, ...fields } }
  }

  const patch: Entry[] = DISABLED_ROWS.filter((id) => existing.has(id)).map((id) => ({ id, disabled: true }))
  for (const row of [
    override('session-persistence-jsonl', { root: join(options.stateDir, 'sessions') }),
    override('storage-json', { root: join(options.stateDir, 'storages') }),
    override('sandbox-policy', { workspaceRoot: options.workspace, ...(findEntry(options.defaults, 'sandbox-policy')?.config as { additionalWritableRoots?: unknown } | undefined)?.additionalWritableRoots === undefined ? { additionalWritableRoots: [] } : {} }),
    override('ptc-runtime', { launch: { kind: 'node-script', executable: manifest.node, bootstrapPath: manifest.bootstrap } }),
  ]) {
    if (row !== undefined) patch.push(row)
  }
  // Separate loader rows, so each service is visible to the whole tree.
  patch.push({
    insert: [
      {
        id: 'remote-ssh',
        name: '@natgurlain/dsh-remote',
        config: {
          host: options.alias,
          launch: { kind: 'node-script', node: manifest.node, bootstrapPath: manifest.bootstrap, bootstrapHash: manifest.bootstrapHash },
          helper: manifest.helper,
          helperHash: manifest.helperHash,
          workspace: options.workspace,
        },
      },
      { id: 'fs-ssh', name: '@deepseek-ai/dsh-fs-ssh' },
      {
        id: 'remote-subprocess',
        name: '@natgurlain/dsh-remote/subprocess',
        config: manifest.rg === undefined ? {} : { rg: manifest.rg },
      },
      { id: 'sandbox-ssh', name: '@deepseek-ai/dsh-sandbox-ssh' },
    ],
  })
  patch.push(...options.providers)
  return patch
}

export const PATCH_HEADER = [
  '# Generated by dsh-remote setup for an SSH host. Rerun `dsh-remote setup <alias>`',
  '# (or `dsh-remote upgrade <alias>`) instead of editing; edits here are overwritten.',
  '',
].join('\n')

export function renderPatch(patch: readonly Entry[]): string {
  return PATCH_HEADER + stringify(patch, { ...YAML_OPTIONS, lineWidth: 0 })
}

/** Read a YAML list that may not exist yet. */
export async function readEntries(path: string): Promise<Entry[]> {
  if (!existsSync(path)) return []
  return parseEntries(await readFile(path, 'utf8'))
}

export async function writePatch(path: string, patch: readonly Entry[]): Promise<void> {
  await writeFile(path, renderPatch(patch), { mode: 0o600 })
}

/** Whether a YAML document node tree contains any `!!js` scalars (used by tests). */
export function hasJs(text: string): boolean {
  const doc = parseDocument(text, YAML_OPTIONS)
  let found = false
  const visit = (node: unknown): void => {
    if (isScalar(node) && node.value instanceof JsExpression) found = true
    else if (isMap(node)) for (const pair of node.items) visit(pair.value)
    else if (isSeq(node)) for (const item of node.items) visit(item)
  }
  visit(doc.contents)
  return found
}
