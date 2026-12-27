/**
 * Browser half of `@local/dsh-mcp-router`.
 *
 * Registers a read-only observability panel in `plugins.bundle.config`
 * (`key: '@local/dsh-mcp-router'`) showing configured MCP servers, disk cache
 * tool counts, control daemon pool state, and recent scope-guard blocks.
 *
 * Zero secrets are ever fetched or rendered. Uses pure `React.createElement`
 * and DSH `--dsw-*` semantic design tokens.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-mcp-router',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    const PKG_NAME = '@local/dsh-mcp-router'
    const NS = 'mcp-router'
    const API_STATUS = '/api/mcp-router/status'
    const STYLE_ID = 'dsh-mcp-router-styles'

    const en = {
      title: 'MCP Router & Scope Guard',
      subtitle: 'Read-only diagnostics for configured upstream MCP servers, schema cache, upstream pool health, and per-agent scope enforcement.',
      refresh: 'Refresh',
      loading: 'Loading MCP Router status…',
      loadError: 'Failed to load MCP Router status',
      metricServers: 'Configured servers',
      metricCachedTools: 'Cached tools',
      metricDefaultMode: 'Default mode',
      metricControl: 'Control daemon',
      controlOnline: 'Online (PID {pid})',
      controlOffline: 'Idle / On-demand',
      serversTitle: 'Configured servers',
      serversSub: 'Non-secret metadata live-reloaded from mcp-router.json / .yml.',
      serversEmpty: 'No upstream MCP servers configured.',
      colServer: 'Server',
      colState: 'State',
      colCachedTools: 'Cached tools',
      colTags: 'Tags',
      colDescription: 'Description',
      stateDisabled: 'disabled',
      blocksTitle: 'Recent scope guard blocks',
      blocksSub: 'Latest denied or approval-gated MCP calls in this host session.',
      blocksEmpty: 'No blocked MCP calls recorded in this session.',
      colTime: 'Time',
      colKind: 'Op',
      colTarget: 'Server : Tool',
      colCode: 'Code',
      colReason: 'Reason',
      activePolicies: 'Active scoped agents: {count}',
      cacheUpdated: 'Cache updated: {ts}',
      configMissing: 'Config file not created yet (empty server roster).',
    }

    const ru = {
      title: 'MCP-роутер и контроль доступа',
      subtitle: 'Панель диагностики только для чтения: настроенные MCP-серверы, кэш схем, состояние пула и недавние блокировки областей доступа.',
      refresh: 'Обновить',
      loading: 'Загрузка статуса MCP-роутера…',
      loadError: 'Не удалось загрузить статус MCP-роутера',
      metricServers: 'Серверов в конфиге',
      metricCachedTools: 'Инструментов в кэше',
      metricDefaultMode: 'Режим по умолчанию',
      metricControl: 'Control-сервер',
      controlOnline: 'Активен (PID {pid})',
      controlOffline: 'Ожидание / По запросу',
      serversTitle: 'Настроенные серверы',
      serversSub: 'Безопасные метаданные с живой перезагрузкой из mcp-router.json / .yml.',
      serversEmpty: 'Upstream MCP-серверы пока не настроены.',
      colServer: 'Сервер',
      colState: 'Состояние',
      colCachedTools: 'Инструменты',
      colTags: 'Теги',
      colDescription: 'Описание',
      stateDisabled: 'отключён',
      blocksTitle: 'Недавние блокировки доступа',
      blocksSub: 'Последние отклонённые или требующие подтверждения MCP-вызовы в текущей сессии.',
      blocksEmpty: 'Заблокированных вызовов в этой сессии пока нет.',
      colTime: 'Время',
      colKind: 'Операция',
      colTarget: 'Сервер : Инструмент',
      colCode: 'Код',
      colReason: 'Причина',
      activePolicies: 'Активных политик агентов: {count}',
      cacheUpdated: 'Кэш обновлён: {ts}',
      configMissing: 'Файл конфигурации ещё не создан (список серверов пуст).',
    }

    function fmt(template, vars) {
      let out = String(template || '')
      for (const [k, v] of Object.entries(vars || {})) {
        out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v ?? ''))
      }
      return out
    }

    function fmtTime(iso) {
      if (!iso) return '—'
      try {
        return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return String(iso)
      }
    }

    let styleUsers = 0
    function acquireStyles() {
      if (typeof document === 'undefined') return () => {}
      styleUsers++
      if (!document.getElementById(STYLE_ID)) {
        const el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = `
          .mr-root { display: flex; flex-direction: column; gap: 14px; color: var(--dsw-color-text-primary, #e5e7eb); font-size: 13px; }
          .mr-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
          .mr-title { margin: 0; font-size: 16px; font-weight: 600; }
          .mr-sub { margin: 4px 0 0; font-size: 12px; color: var(--dsw-color-text-secondary, #9ca3af); }
          .mr-btn { padding: 6px 12px; border-radius: 6px; border: 1px solid var(--dsw-color-border-primary, rgba(255,255,255,0.14)); background: var(--dsw-color-bg-secondary, rgba(255,255,255,0.06)); color: inherit; cursor: pointer; font-size: 12px; }
          .mr-btn:disabled { opacity: 0.55; cursor: default; }
          .mr-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
          .mr-card { padding: 12px; border-radius: 8px; border: 1px solid var(--dsw-color-border-primary, rgba(255,255,255,0.12)); background: var(--dsw-color-bg-secondary, rgba(255,255,255,0.03)); display: flex; flex-direction: column; gap: 8px; }
          .mr-metric-label { font-size: 11px; color: var(--dsw-color-text-secondary, #9ca3af); }
          .mr-metric-val { font-size: 15px; font-weight: 600; }
          .mr-sec-title { margin: 0; font-size: 14px; font-weight: 600; }
          .mr-table-wrap { overflow-x: auto; }
          .mr-table { width: 100%; border-collapse: collapse; font-size: 12px; }
          .mr-table th, .mr-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--dsw-color-border-primary, rgba(255,255,255,0.08)); vertical-align: top; }
          .mr-table th { color: var(--dsw-color-text-secondary, #9ca3af); font-weight: 500; }
          .mr-pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; background: var(--dsw-color-bg-tertiary, rgba(255,255,255,0.08)); }
          .mr-pill-ok { color: var(--dsw-color-status-success, #34d399); }
          .mr-pill-err { color: var(--dsw-color-status-danger, #f87171); }
          .mr-warn { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--dsw-color-border-primary, rgba(255,255,255,0.14)); color: var(--dsw-color-status-danger, #f87171); font-size: 12px; }
          .mr-meta { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-color-text-secondary, #9ca3af); }
        `
        document.head.appendChild(el)
      }
      return () => {
        styleUsers = Math.max(0, styleUsers - 1)
        if (styleUsers === 0) {
          document.getElementById(STYLE_ID)?.remove()
        }
      }
    }

    function useTranslator(ctx) {
      return useCallback((key) => {
        const lang = ctx?.locale?.current?.() || (typeof navigator !== 'undefined' && navigator.language?.startsWith('ru') ? 'ru' : 'en')
        const dict = lang === 'ru' ? ru : en
        return dict[key] ?? en[key] ?? key
      }, [ctx])
    }

    function BundleConfigPage(props) {
      const t = props?.t || useTranslator(props?.ctx)
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState('')

      useEffect(() => acquireStyles(), [])

      const loadStatus = useCallback(async (signal) => {
        setLoading(true)
        setError('')
        try {
          const res = await fetch(API_STATUS, { method: 'GET', cache: 'no-store', signal })
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const json = await res.json()
          setData(json)
        } catch (err) {
          if (err?.name !== 'AbortError') {
            setError(err instanceof Error ? err.message : String(err))
          }
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        const ac = new AbortController()
        void loadStatus(ac.signal)
        return () => ac.abort()
      }, [loadStatus])

      const servers = Array.isArray(data?.servers) ? data.servers : []
      const recentBlocks = Array.isArray(data?.recentBlocks) ? data.recentBlocks : []
      const enabledCount = servers.filter((s) => s.enabled).length

      return h('div', { className: 'mr-root' },
        h('div', { className: 'mr-head' },
          h('div', null,
            h('h3', { className: 'mr-title' }, t('title')),
            h('p', { className: 'mr-sub' }, t('subtitle')),
          ),
          h('button', {
            type: 'button',
            className: 'mr-btn',
            disabled: loading,
            onClick: () => void loadStatus(),
          }, t('refresh')),
        ),

        error && h('div', { className: 'mr-warn' }, `${t('loadError')}: ${error}`),
        loading && !data && h('div', { className: 'mr-sub' }, t('loading')),

        data && h('div', { className: 'mr-grid' },
          h('div', { className: 'mr-card' },
            h('span', { className: 'mr-metric-label' }, t('metricServers')),
            h('span', { className: 'mr-metric-val' }, `${enabledCount} / ${servers.length}`),
          ),
          h('div', { className: 'mr-card' },
            h('span', { className: 'mr-metric-label' }, t('metricCachedTools')),
            h('span', { className: 'mr-metric-val' }, String(data.cache?.toolCount ?? 0)),
          ),
          h('div', { className: 'mr-card' },
            h('span', { className: 'mr-metric-label' }, t('metricDefaultMode')),
            h('span', { className: 'mr-metric-val' }, String(data.defaultMode ?? 'read-write')),
          ),
          h('div', { className: 'mr-card' },
            h('span', { className: 'mr-metric-label' }, t('metricControl')),
            h('span', { className: 'mr-metric-val' }, data.control?.running
              ? fmt(t('controlOnline'), { pid: data.control.pid ?? '?' })
              : t('controlOffline')),
          ),
        ),

        data && h('div', { className: 'mr-meta' },
          h('span', null, fmt(t('activePolicies'), { count: data.activeAgentPolicies ?? 0 })),
          data.cache?.updatedAt && h('span', null, fmt(t('cacheUpdated'), { ts: fmtTime(data.cache.updatedAt) })),
          data.configExists === false && h('span', null, t('configMissing')),
        ),

        data && h('div', { className: 'mr-card' },
          h('h4', { className: 'mr-sec-title' }, t('serversTitle')),
          h('p', { className: 'mr-sub' }, t('serversSub')),
          servers.length === 0
            ? h('p', { className: 'mr-sub' }, t('serversEmpty'))
            : h('div', { className: 'mr-table-wrap' },
                h('table', { className: 'mr-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('colServer')),
                      h('th', null, t('colState')),
                      h('th', null, t('colCachedTools')),
                      h('th', null, t('colTags')),
                      h('th', null, t('colDescription')),
                    ),
                  ),
                  h('tbody', null,
                    servers.map((srv) => h('tr', { key: srv.id },
                      h('td', null, srv.id),
                      h('td', null, h('span', {
                        className: `mr-pill ${srv.poolState === 'error' ? 'mr-pill-err' : srv.poolState === 'connected' ? 'mr-pill-ok' : ''}`,
                      }, srv.enabled ? (srv.poolState || 'idle') : t('stateDisabled'))),
                      h('td', null, String(srv.cachedTools ?? 0)),
                      h('td', null, Array.isArray(srv.tags) && srv.tags.length > 0 ? srv.tags.join(', ') : '—'),
                      h('td', null, srv.description || '—'),
                    )),
                  ),
                ),
              ),
        ),

        data && h('div', { className: 'mr-card' },
          h('h4', { className: 'mr-sec-title' }, t('blocksTitle')),
          h('p', { className: 'mr-sub' }, t('blocksSub')),
          recentBlocks.length === 0
            ? h('p', { className: 'mr-sub' }, t('blocksEmpty'))
            : h('div', { className: 'mr-table-wrap' },
                h('table', { className: 'mr-table' },
                  h('thead', null,
                    h('tr', null,
                      h('th', null, t('colTime')),
                      h('th', null, t('colKind')),
                      h('th', null, t('colTarget')),
                      h('th', null, t('colCode')),
                      h('th', null, t('colReason')),
                    ),
                  ),
                  h('tbody', null,
                    recentBlocks.map((ev, idx) => h('tr', { key: `${ev.timestamp}-${idx}` },
                      h('td', null, fmtTime(ev.timestamp)),
                      h('td', null, ev.kind || 'call'),
                      h('td', null, [ev.server, ev.tool].filter(Boolean).join(':') || '—'),
                      h('td', null, h('span', { className: 'mr-pill mr-pill-err' }, ev.code || ev.decision || 'deny')),
                      h('td', null, ev.reason || '—'),
                    )),
                  ),
                ),
              ),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'mcp-router: locale')

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PKG_NAME,
          locale: NS,
        }, BundleConfigPage))
      },
    }
  },
})
