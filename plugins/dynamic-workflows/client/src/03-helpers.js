    function formatDuration(startMs, endMs) {
      if (!startMs) return '—'
      const ms = Math.max(0, (endMs || Date.now()) - startMs)
      if (ms < 1000) return `${ms}ms`
      const sec = Math.floor(ms / 1000)
      if (sec < 60) return `${sec}s`
      const min = Math.floor(sec / 60)
      const rem = sec % 60
      return `${min}m ${rem}s`
    }

    function formatTokens(n) {
      const val = Number(n || 0)
      if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`
      if (val >= 1000) return `${(val / 1000).toFixed(1)}k`
      return String(val)
    }

    function statusTone(status) {
      switch (status) {
        case 'completed': return 'success'
        case 'running': return 'info'
        case 'pending_approval': return 'warn'
        case 'failed': return 'error'
        case 'stopped': return 'muted'
        default: return 'muted'
      }
    }
