/**
 * DSH profile YAML: parse and render plugin entries, keeping `!!js`
 * expressions as source text, and pick the model-provider rows.
 *
 * @module @natgurlain/dsh-remote/cli/profile
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isMap, isScalar, isSeq, parse, parseDocument, Scalar, type ScalarTag } from 'yaml'
import { stringifyString } from 'yaml/util'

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

/** Read a YAML list that may not exist yet. */
export async function readEntries(path: string): Promise<Entry[]> {
  if (!existsSync(path)) return []
  return parseEntries(await readFile(path, 'utf8'))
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
