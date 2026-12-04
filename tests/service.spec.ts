import { describe, expect, it } from 'vitest'
import { hostLayout, serviceUnit } from '../src/cli/host.ts'

describe('the host service', () => {
  const layout = hostLayout('/home/u')

  it('runs dsh web on loopback with the SSH session\'s PATH, restarting on failure and starting at boot', () => {
    const unit = serviceUnit(layout, '0.2.2-rc.5', 18100, '/home/u/work', '/home/u/.local/bin:/usr/bin')
    const lines = unit.split('\n')
    expect(lines).toContain('WorkingDirectory=/home/u/work')
    expect(lines).toContain('Environment="DSH_HOME=/home/u/.dsh-remote/home"')
    expect(lines).toContain('Environment="PATH=/home/u/.dsh-remote/pnpm/node_modules/.bin:/home/u/.dsh-remote/node/bin:/home/u/.local/bin:/usr/bin"')
    const exec = lines.find((line) => line.startsWith('ExecStart='))
    expect(exec).toBe(`ExecStart="/home/u/.dsh-remote/node/bin/node" "${layout.dsh('0.2.2-rc.5').bin}" "web" "--no-open" "--host" "127.0.0.1" "--port" "18100"`)
    expect(lines).toContain('Restart=on-failure')
    expect(lines).toContain('WantedBy=default.target')
    expect(lines).toContain(`StandardOutput=append:${layout.log}`)
  })

  it('escapes what systemd would expand or split', () => {
    const unit = serviceUnit(hostLayout('/home/a b'), '1', 1, '/w', '/p/$HOME/50%/"q"')
    expect(unit).toContain('PATH=/home/a b/.dsh-remote/pnpm/node_modules/.bin:/home/a b/.dsh-remote/node/bin:/p/$$HOME/50%%/\\"q\\""')
    expect(unit).toContain('ExecStart="/home/a b/.dsh-remote/node/bin/node"')
  })
})
