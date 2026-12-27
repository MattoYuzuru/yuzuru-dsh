    function formatRelativeTime(iso) {
      if (!iso) return ''
      try {
        const d = new Date(iso)
        if (Number.isNaN(d.getTime())) return ''
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    function computeCircularGraphLayout(nodes, width = 460, height = 280) {
      if (!Array.isArray(nodes) || nodes.length === 0) return { nodes: [], width, height }
      const cx = width / 2
      const cy = height / 2
      const r = Math.min(width, height) * 0.34
      const count = nodes.length

      // Place coordinator near top-center if present, others around the circle
      const sorted = [...nodes].sort((a, b) => {
        if (a.role === 'coordinator') return -1
        if (b.role === 'coordinator') return 1
        return a.id.localeCompare(b.id)
      })

      const positioned = sorted.map((node, idx) => {
        if (count === 1) {
          return { ...node, x: cx, y: cy }
        }
        const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / count
        return {
          ...node,
          x: Math.round(cx + r * Math.cos(angle)),
          y: Math.round(cy + r * Math.sin(angle)),
        }
      })
      return { nodes: positioned, width, height }
    }

    function computeGraphSliceFromPosts(posts = [], members = [], uptoSeq = Infinity) {
      const filtered = posts.filter(p => p.seq <= uptoSeq)
      const nodesMap = new Map()
      for (const m of members) {
        nodesMap.set(m.name, {
          id: m.name,
          role: m.role,
          status: m.status,
          model: m.modelSelection?.model ?? 'inherit',
          sentCount: 0,
          receivedCount: 0,
        })
      }
      const ensure = (name) => {
        if (!nodesMap.has(name)) {
          nodesMap.set(name, {
            id: name,
            role: name === 'monitor' ? 'monitor' : 'external',
            status: 'waiting',
            model: 'system',
            sentCount: 0,
            receivedCount: 0,
          })
        }
        return nodesMap.get(name)
      }
      const edgesMap = new Map()
      for (const p of filtered) {
        ensure(p.author).sentCount += 1
        for (const t of p.targets ?? []) {
          if (t === p.author) continue
          ensure(t).receivedCount += 1
          const key = `${p.author}=>${t}`
          const ex = edgesMap.get(key)
          if (ex) {
            ex.count += 1
            ex.lastSeq = p.seq
          } else {
            edgesMap.set(key, { from: p.author, to: t, count: 1, lastSeq: p.seq })
          }
        }
      }
      return {
        nodes: [...nodesMap.values()],
        edges: [...edgesMap.values()],
      }
    }
