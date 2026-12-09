import { describe, expect, it, vi } from 'vitest'
import { apply, FOLDER_BROWSER, SYSTEM_DIALOG } from '../src/picker.ts'

function fakeDsh() {
  const store: Record<string, { options: { name: string }; fiber: { dispose: () => Promise<void> } }> = {}
  // The root's listeners in the order they were registered; a plugin's go when it is disposed.
  const listeners: Array<(table: unknown[]) => void> = []
  let next = 0
  class Loader {
    store = store
    async create(options: { id?: string; name: string }) {
      const id = options.id ?? String(next++)
      store[id] = { options, fiber: { dispose: async () => undefined } }
      return id
    }
    remove(id: string) { delete store[id] }
  }
  const loader = new Loader()
  /** One copy of a plugin: its effects and listeners end when it is disposed. */
  const scope = () => {
    const undo: Array<() => void> = []
    const ctx = {
      loader,
      effect: (run: () => () => void) => { undo.push(run()) },
      on: (_name: string, listener: (table: unknown[]) => void) => {
        listeners.push(listener)
        const off = () => { const at = listeners.indexOf(listener); if (at >= 0) listeners.splice(at, 1) }
        undo.push(off)
        return off
      },
    }
    return { ctx, dispose: () => { for (const u of undo.reverse()) u() } }
  }
  const first = scope()
  const page = () => { const table: unknown[] = []; for (const l of [...listeners]) l(table); return table }
  /** What the page is told last, as DSH renders it (the last value wins). */
  const told = () => (page().at(-1) as { value?: { kind?: string } } | undefined)?.value?.kind
  /** DSH's adaptive picker starting: it tells the page "system dialog", then mounts it. */
  const dshPicker = async () => {
    const auto = scope()
    auto.ctx.on('webserver/index-inject', (table) => { table.push({ kind: 'global', name: '__DSH_DIRECTORY_PICKER_BACKEND__', value: { kind: 'native' } }) })
    await loader.create({ name: SYSTEM_DIALOG })
    return auto
  }
  return { ctx: first.ctx, dispose: first.dispose, scope, store, page, told, listeners, dshPicker }
}
const names = (store: Record<string, { options: { name: string } }>) => Object.values(store).map((e) => e.options.name)

describe('folder browser in place of the system dialog', () => {
  it('mounts the in-app browser when DSH chooses the system dialog, and tells the page last', async () => {
    const dsh = fakeDsh()
    apply(dsh.ctx as never)
    dsh.listeners.push((table) => { table.push({ value: { kind: 'native' } }) })
    await dsh.ctx.loader.create({ name: SYSTEM_DIALOG })
    await dsh.ctx.loader.create({ name: 'other' })
    expect(names(dsh.store)).toEqual([FOLDER_BROWSER, 'other'])
    expect(dsh.page().at(-1)).toMatchObject({ name: '__DSH_DIRECTORY_PICKER_BACKEND__', value: { kind: 'browse' } })
    dsh.dispose()
    await dsh.ctx.loader.create({ name: SYSTEM_DIALOG })
    expect(names(dsh.store)).toContain(SYSTEM_DIALOG)
  })

  it('replaces a system dialog that is already mounted', async () => {
    const dsh = fakeDsh()
    await dsh.ctx.loader.create({ name: SYSTEM_DIALOG })
    apply(dsh.ctx as never)
    await vi.waitFor(() => { expect(names(dsh.store)).toEqual([FOLDER_BROWSER]) })
  })

  it('goes on telling the page after this plugin is reloaded or updated while DSH runs', async () => {
    const dsh = fakeDsh()
    apply(dsh.ctx as never)
    await dsh.dshPicker()
    expect(names(dsh.store)).toEqual([FOLDER_BROWSER])
    expect(dsh.told()).toBe('browse')
    dsh.dispose()
    const reloaded = dsh.scope()
    apply(reloaded.ctx as never)
    expect(names(dsh.store)).toEqual([FOLDER_BROWSER])
    expect(dsh.told()).toBe('browse')
  })

  it('still wins when DSH restarts its own picker', async () => {
    const dsh = fakeDsh()
    apply(dsh.ctx as never)
    const auto = await dsh.dshPicker()
    auto.dispose()
    for (const id of Object.keys(dsh.store)) dsh.ctx.loader.remove(id)
    await dsh.dshPicker()
    expect(names(dsh.store)).toEqual([FOLDER_BROWSER])
    expect(dsh.told()).toBe('browse')
  })
})
