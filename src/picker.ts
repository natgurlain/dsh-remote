/**
 * Folders are chosen with DSH's in-app folder browser: it can list SSH hosts
 * next to this machine's folders, which the macOS dialog cannot.
 *
 * DSH's adaptive picker (`dsh-host-directory-picker-auto`) decides at boot
 * which of the two to mount, with no setting for it, and tells each page. This
 * plugin loads with it, mounts the in-app browser where DSH would mount the
 * system dialog, and corrects what the page is told.
 *
 * @module @natgurlain/dsh-remote/picker
 */

interface EntryOptions { id?: string; name: string }
interface Loader {
  store: Record<string, { options: EntryOptions; fiber?: { dispose(): Promise<void> } } | undefined>
  create(options: EntryOptions, ...rest: unknown[]): Promise<string>
  remove(id: string): void
}
interface Context {
  loader: Loader
  effect(run: () => () => void, label?: string): unknown
  on(name: string, listener: (table: unknown[]) => void): () => void
  logger?: { warn(message: string): void }
}

export const SYSTEM_DIALOG = '@deepseek-ai/dsh-host-directory-picker-native'
export const FOLDER_BROWSER = '@deepseek-ai/dsh-host-directory-picker-browse'
/** Page global DSH's picker reads to choose its surface (`DIRECTORY_PICKER_BACKEND_KEY`). */
const PAGE_GLOBAL = '__DSH_DIRECTORY_PICKER_BACKEND__'

export const name = 'dsh-remote-picker'
export const inject = ['loader']

export function apply(ctx: Context): void {
  const loader = ctx.loader
  let told = false
  // Registered once DSH's own listener is, so this value is the later one and wins.
  const tell = (): void => {
    if (told) return
    told = true
    ctx.on('webserver/index-inject', (table) => { table.push({ kind: 'global', name: PAGE_GLOBAL, value: { kind: 'browse' } }) })
  }

  ctx.effect(() => {
    const had = Object.hasOwn(loader, 'create')
    const original = loader.create
    loader.create = function (this: Loader, options: EntryOptions, ...rest: unknown[]): Promise<string> {
      if (options.name !== SYSTEM_DIALOG) return Reflect.apply(original, this, [options, ...rest]) as Promise<string>
      tell()
      return Reflect.apply(original, this, [{ ...options, name: FOLDER_BROWSER }, ...rest]) as Promise<string>
    }
    return () => {
      if (had) loader.create = original
      else Reflect.deleteProperty(loader, 'create')
    }
  }, 'dsh-remote: folder browser')

  // The system dialog is already there (this plugin was added while DSH runs): replace it.
  const mounted = Object.entries(loader.store).find(([, entry]) => entry?.options.name === SYSTEM_DIALOG)
  if (mounted === undefined) return
  const [id, entry] = mounted
  tell()
  const gone = entry?.fiber?.dispose()
  loader.remove(id)
  void Promise.resolve(gone).then(() => loader.create({ id, name: FOLDER_BROWSER })).catch((error: unknown) => {
    ctx.logger?.warn(`cannot mount the in-app folder browser: ${String(error)}`)
  })
}
