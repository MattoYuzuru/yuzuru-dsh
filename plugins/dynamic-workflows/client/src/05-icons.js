    function WorkflowIcon({ size = 16, className }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        className,
        'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 3, width: 6, height: 5, rx: 1.5 }),
      h('rect', { x: 15, y: 3, width: 6, height: 5, rx: 1.5 }),
      h('rect', { x: 9, y: 16, width: 6, height: 5, rx: 1.5 }),
      h('path', { d: 'M6 8v3a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8' }),
      h('path', { d: 'M12 13v3' }))
    }

    function SmallIcon({ kind, size = 14 }) {
      if (kind === 'close') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('path', { d: 'M18 6L6 18M6 6l12 12' }))
      }
      if (kind === 'expand') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('path', { d: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7' }))
      }
      if (kind === 'dock') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }),
          h('path', { d: 'M15 3v18' }))
      }
      if (kind === 'play') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('polygon', { points: '5 3 19 12 5 21 5 3' }))
      }
      if (kind === 'stop') {
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
          h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 1.5 }))
      }
      return h(WorkflowIcon, { size })
    }
