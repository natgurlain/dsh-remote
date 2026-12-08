import { describe, expect, it, vi } from 'vitest'
import { apply, FOLDER_BROWSER, SYSTEM_DIALOG } from '../src/picker.ts'

function fakeDsh() {
  const store: Record<string, { options: { name: string }; fiber: { dispose: () => Promise<void> } }> = {}
  const listeners: Array<(table: unknown[]) => void> = []
  const undo: Array<() => void> = []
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
  const ctx = {
    loader: new Loader(),
    effect: (run: () => () => void) => { undo.push(run()) },
    on: (_name: string, listener: (table: unknown[]) => void) => { listeners.push(listener); return () => undefined },
  }
  const page = () => { const table: unknown[] = []; for (const l of listeners) l(table); return table }
  return { ctx, store, page, listeners, dispose: () => { for (const u of undo) u() } }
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
})
