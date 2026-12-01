/**
 * `@natgurlain/dsh-remote`: SSH remote work for DeepSeek Harness.
 *
 * The Harness (UI, models, keys, sessions, other plugins) runs on this
 * machine; the execution world comes from an SSH host. A profile made by
 * `dsh-remote setup <alias>` disables the local providers and mounts four
 * rows: this package's connection (`ctx.ssh`, the default export here), the
 * stock `dsh-fs-ssh` and `dsh-sandbox-ssh`, and this package's subprocess
 * provider (`@natgurlain/dsh-remote/subprocess`).
 *
 * The workarounds over the stock providers: control commands ignore the
 * user's ssh config, glob/grep run the host's `rg`, and this machine's
 * `DSH_*` paths stay out of remote commands.
 *
 * @module @natgurlain/dsh-remote
 */

import { RemoteSshConnection } from './ssh.ts'

export { canPatchControlCommand, controlArgs, RemoteSshConnection } from './ssh.ts'
export { HOST_PATH_VARIABLES, isLocalRipgrep, remoteArgv, RemoteSubprocessRuntime, scrubEnv } from './subprocess.ts'
export { VERSION } from './version.ts'

export default RemoteSshConnection
