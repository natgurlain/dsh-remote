/**
 * Browser half of `@natgurlain/dsh-remote`:
 * - **Settings → Remote** (`settings.section`): live SSH host status, local vs
 *   remote DSH versions, one-click Upgrade button, and live progress log.
 * - **Zero-clutter sidebar footer indicator** (`sidebar.footer.action`): hidden
 *   when all hosts are up to date; appears only when a host is outdated or
 *   currently upgrading so you can trigger/watch the upgrade in one click.
 */
window.__ModuleLoader__.load({
  id: '@natgurlain/dsh-remote',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const STATUS_ROUTE = 'api/dsh-remote.status'
    const UPGRADE_ROUTE = 'api/dsh-remote.upgrade'
    const NS = 'dsh-remote'
    const SECTION_ID = 'dsh-remote'
    const STYLE_ID = '@natgurlain/dsh-remote/styles'
    const NORMAL_POLL_MS = 15_000
    const UPGRADING_POLL_MS = 2_000
    const inject = ['slots', 'locale']

    const UpgradeStatus = Object.freeze({
      IDLE: 'idle',
      RUNNING: 'running',
      SUCCEEDED: 'succeeded',
      FAILED: 'failed',
    })

    const dictionaries = {
      en: {
        nav: 'Remote',
        title: 'Remote SSH Hosts',
        subtitle: 'Manage remote DSH companions and keep versions in sync',
        localVersion: 'This Mac: DSH {0}',
        refresh: 'Refresh',
        empty: 'No remote SSH hosts configured.',
        unavailable: 'dsh-remote API is not running on this host.',
        'state.connected': 'Connected',
        'state.connecting': 'Connecting…',
        'state.reconnecting': 'Reconnecting…',
        'state.stopped': 'Stopped',
        'state.unknown': 'Unknown',
        'version.match': 'DSH {0} (up to date)',
        'version.outdated': 'DSH {0} → {1} available',
        'version.unknown': 'DSH version unknown',
        'action.upgrade': 'Upgrade to {0}',
        'action.reinstall': 'Reinstall / Repair',
        'action.upgrading': 'Upgrading…',
        'upgrade.done': 'Upgrade finished; reconnecting…',
        'upgrade.failed': 'Upgrade failed: {0}',
        'pill.outdated': 'Update {0}',
        'pill.upgrading': 'Upgrading {0}…',
      },
      zh: {
        nav: '远程主机',
        title: '远程 SSH 主机',
        subtitle: '管理远程 DSH 伴侣服务并保持版本同步',
        localVersion: '本机：DSH {0}',
        refresh: '刷新',
        empty: '未配置远程 SSH 主机。',
        unavailable: '此主机未运行 dsh-remote 接口。',
        'state.connected': '已连接',
        'state.connecting': '连接中…',
        'state.reconnecting': '重连中…',
        'state.stopped': '已停止',
        'state.unknown': '未知',
        'version.match': 'DSH {0}（已是最新）',
        'version.outdated': 'DSH {0} → 可升级至 {1}',
        'version.unknown': 'DSH 版本未知',
        'action.upgrade': '升级到 {0}',
        'action.reinstall': '重新安装 / 修复',
        'action.upgrading': '升级中…',
        'upgrade.done': '升级完成，正在重连…',
        'upgrade.failed': '升级失败：{0}',
        'pill.outdated': '更新 {0}',
        'pill.upgrading': '正在升级 {0}…',
      },
    }

    function translator(t) {
      return typeof t === 'function' ? t : (key) => dictionaries.en[key] ?? key
    }

    function fill(template, ...values) {
      return values.reduce((text, value, i) => text.replace(`{${i}}`, String(value)), template)
    }

    function dotFor(state) {
      if (state === 'connected') return '🟢'
      if (state === 'connecting' || state === 'reconnecting') return '🟡'
      return '⚫'
    }

    function sendApi(route, payload) {
      const transport = window.__DSH_TRANSPORT__
      const fetchFn = typeof transport?.fetch === 'function'
        ? transport.fetch
        : (input, init) => fetch(input, init)
      return fetchFn(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload ?? {}),
        signal: AbortSignal.timeout(20_000),
      })
    }

    function createRemoteStore() {
      let state = { snapshot: null, unavailable: false, error: null }
      const listeners = new Set()
      let timer = null
      let inFlight = null

      const emit = () => { for (const l of listeners) l() }
      const setState = (patch) => { state = { ...state, ...patch }; emit() }

      const scheduleNext = () => {
        if (timer !== null) { clearTimeout(timer); timer = null }
        if (listeners.size === 0 || state.unavailable) return
        const hosts = state.snapshot?.hosts ?? []
        const upgrading = hosts.some((host) => host.upgrade?.status === UpgradeStatus.RUNNING)
        const delay = upgrading ? UPGRADING_POLL_MS : NORMAL_POLL_MS
        timer = setTimeout(() => {
          timer = null
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            void refresh()
          } else {
            scheduleNext()
          }
        }, delay)
      }

      const refresh = async () => {
        if (inFlight !== null) return inFlight
        inFlight = (async () => {
          try {
            const response = await sendApi(STATUS_ROUTE, {})
            if (response.status === 404) {
              setState({ unavailable: true, error: null })
              return
            }
            const body = await response.json().catch(() => null)
            if (body === null || body.ok !== true) {
              throw new Error(body?.message ?? body?.error ?? `HTTP ${response.status}`)
            }
            setState({ snapshot: body, unavailable: false, error: null })
          } catch (error) {
            setState({ error: error instanceof Error ? error.message : String(error) })
          } finally {
            inFlight = null
            scheduleNext()
          }
        })()
        return inFlight
      }

      const upgrade = async (alias) => {
        setState({ error: null })
        try {
          const response = await sendApi(UPGRADE_ROUTE, { alias })
          const body = await response.json().catch(() => null)
          if (body?.snapshot?.ok === true) setState({ snapshot: body.snapshot })
          if (!response.ok && response.status !== 202) {
            throw new Error(body?.message ?? body?.error ?? `HTTP ${response.status}`)
          }
          scheduleNext()
        } catch (error) {
          setState({ error: error instanceof Error ? error.message : String(error) })
          void refresh()
        }
      }

      const onVisibility = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible' && listeners.size > 0) {
          void refresh()
        }
      }

      const subscribe = (listener) => {
        const wasEmpty = listeners.size === 0
        listeners.add(listener)
        if (wasEmpty) {
          if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
          void refresh()
        }
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) {
            if (timer !== null) { clearTimeout(timer); timer = null }
            if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          }
        }
      }

      return { getSnapshot: () => state, subscribe, refresh, upgrade }
    }

    const remoteStore = createRemoteStore()

    function useRemote() {
      const [state, setState] = useState(() => remoteStore.getSnapshot())
      useEffect(() => {
        setState(remoteStore.getSnapshot())
        return remoteStore.subscribe(() => { setState(remoteStore.getSnapshot()) })
      }, [])
      return { ...state, refresh: remoteStore.refresh, upgrade: remoteStore.upgrade }
    }

    function installStyle() {
      if (typeof document === 'undefined') return () => {}
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_ID)}]`) !== null) return () => {}
      const style = document.createElement('style')
      style.dataset.plugin = '@natgurlain/dsh-remote'
      style.dataset.pluginCss = STYLE_ID
      style.textContent = [
        '.dshRmPage{display:flex;flex-direction:column;gap:14px;padding:8px 0 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}',
        '.dshRmHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}',
        '.dshRmTitle{margin:0;font-size:16px;font-weight:600;line-height:24px}',
        '.dshRmSub{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}',
        '.dshRmCard{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill,transparent)}',
        '.dshRmRow{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
        '.dshRmName{display:inline-flex;align-items:center;gap:6px;font-weight:600;font-size:14px}',
        '.dshRmTag{display:inline-flex;align-items:center;padding:0 8px;height:20px;border-radius:6px;font-size:11px;font-weight:500;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
        '.dshRmTag[data-outdated=true]{background:rgba(217,119,6,.16);color:#d97706;font-weight:600}',
        '.dshRmBtn{height:28px;padding:0 12px;border:none;border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}',
        '.dshRmBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
        '.dshRmBtn:disabled{opacity:.55;cursor:default}',
        '.dshRmBtnPrimary{background:#d97706;color:#fff}',
        '.dshRmBtnPrimary:hover:not(:disabled){background:#b45309}',
        '.dshRmLog{margin:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font:400 11px/16px ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;max-height:150px;overflow-y:auto;white-space:pre-wrap;word-break:break-word}',
        '.dshRmErr{margin:0;color:var(--dsw-alias-state-error-primary,#dc2626);font-size:12px;line-height:18px}',
        '.dshRmOk{margin:0;color:#16a34a;font-size:12px;line-height:18px}',
        '.dshRmWrap{position:relative;display:flex;width:100%;min-width:0;padding:2px 8px 4px;box-sizing:border-box}',
        '.dshRmWrap[data-wide=false]{width:auto;padding:4px 0;justify-content:center}',
        '.dshRmPill{display:flex;align-items:center;gap:6px;width:100%;height:28px;padding:0 10px;border:.5px solid rgba(217,119,6,.45);border-radius:10px;background:rgba(217,119,6,.12);color:#d97706;font:inherit;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.dshRmPill:hover{background:rgba(217,119,6,.2)}',
        '.dshRmPillRail{display:flex;align-items:center;justify-content:center;width:36px;height:36px;padding:0;border:.5px solid rgba(217,119,6,.45);border-radius:10px;background:rgba(217,119,6,.12);color:#d97706;font-size:13px;cursor:pointer}',
        '.dshRmPopover{position:fixed;left:12px;bottom:92px;z-index:2147482600;width:min(340px,calc(100vw - 24px));max-height:min(65vh,460px);overflow-y:auto;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-base,Canvas);box-shadow:0 10px 30px rgba(0,0,0,.22);display:flex;flex-direction:column;gap:10px}',
      ].join('\n')
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    function HostCard({ host, localVersion, onUpgrade, tr }) {
      const running = host.upgrade?.status === UpgradeStatus.RUNNING
      const failed = host.upgrade?.status === UpgradeStatus.FAILED
      const succeeded = host.upgrade?.status === UpgradeStatus.SUCCEEDED
      const versionLabel = host.outdated && localVersion
        ? fill(tr('version.outdated'), host.remoteVersion, localVersion)
        : host.remoteVersion
          ? fill(tr('version.match'), host.remoteVersion)
          : tr('version.unknown')

      return h('div', { className: 'dshRmCard' },
        h('div', { className: 'dshRmRow' },
          h('span', { className: 'dshRmName' },
            h('span', { 'aria-hidden': true }, dotFor(host.state)),
            host.alias),
          h('span', { className: 'dshRmTag' }, tr(`state.${host.state}`))),
        h('div', { className: 'dshRmRow' },
          h('span', { className: 'dshRmTag', 'data-outdated': host.outdated ? 'true' : undefined }, versionLabel),
          h('button', {
            type: 'button',
            className: host.outdated ? 'dshRmBtn dshRmBtnPrimary' : 'dshRmBtn',
            disabled: running,
            onClick: () => { void onUpgrade(host.alias) },
          }, running
            ? tr('action.upgrading')
            : host.outdated && localVersion
              ? fill(tr('action.upgrade'), localVersion)
              : tr('action.reinstall'))),
        succeeded && !host.outdated ? null : succeeded ? h('p', { className: 'dshRmOk' }, tr('upgrade.done')) : null,
        failed && host.upgrade?.error ? h('p', { className: 'dshRmErr', role: 'alert' }, fill(tr('upgrade.failed'), host.upgrade.error)) : null,
        host.upgrade?.lines?.length > 0 ? h('pre', { className: 'dshRmLog' }, host.upgrade.lines.join('\n')) : null,
      )
    }

    function RemoteSettingsSection({ t }) {
      const tr = translator(t)
      const { snapshot, unavailable, error, refresh, upgrade } = useRemote()
      const hosts = snapshot?.hosts ?? []

      return h('section', { className: 'dshRmPage', 'aria-label': tr('title') },
        h('div', { className: 'dshRmHead' },
          h('div', null,
            h('h2', { className: 'dshRmTitle' }, tr('title')),
            h('p', { className: 'dshRmSub' }, [
              tr('subtitle'),
              snapshot?.localVersion ? fill(tr('localVersion'), snapshot.localVersion) : '',
            ].filter(Boolean).join(' · '))),
          h('button', { type: 'button', className: 'dshRmBtn', onClick: () => { void refresh() } }, tr('refresh'))),
        unavailable ? h('p', { className: 'dshRmSub' }, tr('unavailable')) : null,
        error ? h('p', { className: 'dshRmErr', role: 'alert' }, error) : null,
        !unavailable && hosts.length === 0 ? h('p', { className: 'dshRmSub' }, tr('empty')) : null,
        hosts.map((host) => h(HostCard, {
          key: host.alias,
          host,
          localVersion: snapshot?.localVersion ?? null,
          onUpgrade: upgrade,
          tr,
        })),
      )
    }

    function OutdatedFooterBadge({ wide, t }) {
      const tr = translator(t)
      const { snapshot, unavailable, upgrade } = useRemote()
      const [open, setOpen] = useState(false)
      const wrapRef = useRef(null)

      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (wrapRef.current !== null && !wrapRef.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (unavailable || !snapshot) return null
      const noteworthy = snapshot.hosts.filter(
        (host) => host.outdated || host.upgrade?.status === UpgradeStatus.RUNNING,
      )
      if (noteworthy.length === 0 && !open) return null

      const first = noteworthy[0] ?? snapshot.hosts[0]
      if (!first) return null
      const upgrading = noteworthy.some((host) => host.upgrade?.status === UpgradeStatus.RUNNING)
      const label = upgrading
        ? fill(tr('pill.upgrading'), first.alias)
        : fill(tr('pill.outdated'), noteworthy.map((host) => host.alias).join(', '))

      const toggle = useCallback(() => { setOpen((prev) => !prev) }, [])

      return h('div', { ref: wrapRef, className: 'dshRmWrap', 'data-wide': wide === false ? 'false' : 'true' },
        wide === false
          ? h('button', { type: 'button', className: 'dshRmPillRail', title: label, 'aria-label': label, onClick: toggle }, upgrading ? '🟡' : '⬆️')
          : h('button', { type: 'button', className: 'dshRmPill', title: label, onClick: toggle }, upgrading ? '🟡' : '⬆️', label),
        !open ? null : h('div', { className: 'dshRmPopover', role: 'dialog', 'aria-label': tr('title') },
          snapshot.hosts.map((host) => h(HostCard, {
            key: host.alias,
            host,
            localVersion: snapshot.localVersion,
            onUpgrade: upgrade,
            tr,
          }))),
      )
    }

    function RemoteIcon({ size }) {
      const s = typeof size === 'number' ? size : 16
      return h('svg', { width: s, height: s, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 2, y: 2.5, width: 12, height: 4.5, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('rect', { x: 2, y: 9, width: 12, height: 4.5, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('circle', { cx: 4.5, cy: 4.75, r: 0.9, fill: 'currentColor' }),
        h('circle', { cx: 4.5, cy: 11.25, r: 0.9, fill: 'currentColor' }))
    }

    function apply(ctx) {
      ctx.effect(() => installStyle(), 'dsh-remote: styles')
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-remote: dictionaries')
      const t = ctx.locale.bind(NS)

      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'dsh-remote-upgrade',
        order: 15,
        locale: NS,
      }, OutdatedFooterBadge))

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: SECTION_ID,
        order: 66,
        label: () => t('nav'),
        locale: NS,
      }, RemoteSettingsSection))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: SECTION_ID,
      }, RemoteIcon))
    }

    module.exports.apply = apply
    module.exports.inject = inject
    return module.exports
  },
})
