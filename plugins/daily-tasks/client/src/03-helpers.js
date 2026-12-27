    // -------------------------------------------------------------------------
    // Pure Date & Calendar Helpers (Browser-local wall clock)
    // -------------------------------------------------------------------------

    function localTodayKey(now = new Date()) {
      const y = String(now.getFullYear()).padStart(4, '0')
      const m = String(now.getMonth() + 1).padStart(2, '0')
      const d = String(now.getDate()).padStart(2, '0')
      return `${y}-${m}-${d}`
    }

    function shiftDate(dateKey, deltaDays) {
      const [y, m, d] = dateKey.split('-').map(Number)
      const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0))
      return [
        String(dt.getUTCFullYear()).padStart(4, '0'),
        String(dt.getUTCMonth() + 1).padStart(2, '0'),
        String(dt.getUTCDate()).padStart(2, '0'),
      ].join('-')
    }

    function shiftMonth(monthKey, deltaMonths) {
      const [y, m] = monthKey.split('-').map(Number)
      const dt = new Date(Date.UTC(y, m - 1 + deltaMonths, 1, 12, 0, 0))
      return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`
    }

    function buildMonthGrid(monthKey) {
      const [y, m] = monthKey.split('-').map(Number)
      const first = new Date(Date.UTC(y, m - 1, 1, 12, 0, 0))
      const daysInMonth = new Date(Date.UTC(y, m, 0, 12, 0, 0)).getUTCDate()
      // Monday-first offset: 0 (Mon) .. 6 (Sun)
      const startOffset = (first.getUTCDay() + 6) % 7
      const cells = []
      for (let i = 0; i < startOffset; i += 1) cells.push(null)
      for (let d = 1; d <= daysInMonth; d += 1) {
        cells.push(`${monthKey}-${String(d).padStart(2, '0')}`)
      }
      return cells
    }

    function formatHumanDate(dateKey, todayKey, t) {
      if (dateKey === todayKey) return `${t('today')} · ${dateKey}`
      if (dateKey === shiftDate(todayKey, -1)) return `${t('yesterday')} · ${dateKey}`
      if (dateKey === shiftDate(todayKey, 1)) return `${t('tomorrow')} · ${dateKey}`
      return dateKey
    }

    function formatMonthTitle(monthKey, t) {
      const [y, m] = monthKey.split('-').map(Number)
      const names = String(t('months')).split(',')
      return `${names[m - 1] || monthKey} ${y}`
    }

    function resolveBrowserTimeZone() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null
      } catch {
        return null
      }
    }

    function buildGoogleLink(dateKey, item, defaultDur = 45) {
      const compact = dateKey.replace(/-/g, '')
      const params = new URLSearchParams({ action: 'TEMPLATE', text: item.title })
      const details = [
        item.notes || '',
        item.linkedWorkspace ? `Workspace: ${item.linkedWorkspace}` : '',
        (item.tags || []).map(tag => `#${tag}`).join(' '),
      ].filter(Boolean).join('\n')
      if (details) params.set('details', details)
      if (item.schedule?.startTime) {
        const [sh, sm] = item.schedule.startTime.split(':').map(Number)
        const dur = item.schedule.durationMin || defaultDur
        const endTotal = sh * 60 + sm + dur
        const extraDays = Math.floor(endTotal / 1440)
        const endMod = ((endTotal % 1440) + 1440) % 1440
        const endDate = extraDays ? shiftDate(dateKey, extraDays).replace(/-/g, '') : compact
        const sStr = `${compact}T${String(sh).padStart(2, '0')}${String(sm).padStart(2, '0')}00`
        const eStr = `${endDate}T${String(Math.floor(endMod / 60)).padStart(2, '0')}${String(endMod % 60).padStart(2, '0')}00`
        params.set('dates', `${sStr}/${eStr}`)
        const tz = resolveBrowserTimeZone()
        if (tz) params.set('ctz', tz)
      } else {
        const next = shiftDate(dateKey, 1).replace(/-/g, '')
        params.set('dates', `${compact}/${next}`)
      }
      return `https://calendar.google.com/calendar/render?${params.toString()}`
    }

    function buildOutlookLink(dateKey, item, defaultDur = 45) {
      const params = new URLSearchParams({
        path: '/calendar/action/compose',
        rru: 'addevent',
        subject: item.title,
      })
      const details = [
        item.notes || '',
        item.linkedWorkspace ? `Workspace: ${item.linkedWorkspace}` : '',
        (item.tags || []).map(tag => `#${tag}`).join(' '),
      ].filter(Boolean).join('\n')
      if (details) params.set('body', details)
      if (item.schedule?.startTime) {
        const [sh, sm] = item.schedule.startTime.split(':').map(Number)
        const dur = item.schedule.durationMin || defaultDur
        const endTotal = sh * 60 + sm + dur
        const extraDays = Math.floor(endTotal / 1440)
        const endMod = ((endTotal % 1440) + 1440) % 1440
        const endDate = extraDays ? shiftDate(dateKey, extraDays) : dateKey
        params.set('startdt', `${dateKey}T${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}:00`)
        params.set('enddt', `${endDate}T${String(Math.floor(endMod / 60)).padStart(2, '0')}:${String(endMod % 60).padStart(2, '0')}:00`)
      } else {
        params.set('startdt', `${dateKey}T00:00:00`)
        params.set('enddt', `${shiftDate(dateKey, 1)}T00:00:00`)
        params.set('allday', 'true')
      }
      return `https://outlook.live.com/calendar/0/deeplink/compose?${params.toString()}`
    }

    function triggerDownload(filename, content, mimeType) {
      if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return
      const blob = new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      setTimeout(() => {
        a.remove()
        URL.revokeObjectURL(url)
      }, 200)
    }

    function isDesktopApp() {
      const env = globalThis
      const loc = env.location
      if (loc?.protocol === 'dsh-app:') return true
      if (env.dshDesktop !== undefined) return true
      if (/\bElectron\b/.test(String(env.navigator?.userAgent ?? ''))) return true
      return loc === undefined
    }

    async function writeBrowserClipboard(plain, html) {
      if (typeof navigator === 'undefined' || !navigator.clipboard) return false
      try {
        if (html && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
          await navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([html], { type: 'text/html' }),
              'text/plain': new Blob([plain], { type: 'text/plain' }),
            }),
          ])
          return true
        }
        if (typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(plain)
          return true
        }
      } catch {
        // Host clipboard bridge handles macOS/desktop natively; browser failure is non-fatal.
      }
      return false
    }

