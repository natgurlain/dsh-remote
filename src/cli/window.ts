/**
 * The window on this machine: the host's DSH interface in an app-style
 * window of a Chromium browser (no tabs or address bar), like the desktop
 * app; any browser tab otherwise.
 *
 * @module @natgurlain/dsh-remote/cli/window
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { run } from './exec.ts'

const MAC_BROWSERS = ['Google Chrome', 'Brave Browser', 'Microsoft Edge', 'Chromium', 'Vivaldi']
const LINUX_BROWSERS = ['google-chrome', 'google-chrome-stable', 'brave-browser', 'microsoft-edge', 'chromium', 'chromium-browser']

function macApp(name: string): boolean {
  return [join('/Applications', `${name}.app`), join(homedir(), 'Applications', `${name}.app`)].some((path) => existsSync(path))
}

/** Open `url` in an app window; returns what was used. The url (it holds the access token) is never printed. */
export async function openWindow(url: string, preferred?: string): Promise<string> {
  if (process.platform === 'darwin') {
    const names = preferred === undefined ? MAC_BROWSERS : [preferred, ...MAC_BROWSERS]
    const browser = names.find(macApp)
    if (browser !== undefined) {
      const result = await run('open', ['-na', browser, '--args', `--app=${url}`])
      if (result.code === 0) return `${browser} (app window)`
    }
    const fallback = await run('open', [url])
    if (fallback.code !== 0) throw new Error('could not open a browser window')
    return 'your default browser'
  }
  for (const browser of preferred === undefined ? LINUX_BROWSERS : [preferred, ...LINUX_BROWSERS]) {
    const which = await run('sh', ['-c', `command -v ${browser}`])
    if (which.code === 0) {
      void run('sh', ['-c', `"${which.stdout.trim()}" --app="$1" >/dev/null 2>&1 &`, 'sh', url])
      return `${browser} (app window)`
    }
  }
  await run('xdg-open', [url])
  return 'your default browser'
}
