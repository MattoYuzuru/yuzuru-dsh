    function SwarmIcon({ size = 16, className }) {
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
      h('circle', { cx: 12, cy: 5.5, r: 2.3 }),
      h('circle', { cx: 5.5, cy: 17.5, r: 2.3 }),
      h('circle', { cx: 18.5, cy: 17.5, r: 2.3 }),
      h('path', { d: 'M10.4 7.3L7.1 15.6' }),
      h('path', { d: 'M13.6 7.3l3.3 8.3' }),
      h('path', { d: 'M7.8 17.5h8.4' }))
    }

    function SmallIcon({ kind, size = 14 }) {
      const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }
      if (kind === 'close') {
        return h('svg', common, h('path', { d: 'M18 6L6 18M6 6l12 12' }))
      }
      if (kind === 'dock') {
        return h('svg', common, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }), h('path', { d: 'M15 4v16' }))
      }
      if (kind === 'expand') {
        return h('svg', common, h('path', { d: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7' }))
      }
      return h('svg', common, h('circle', { cx: 12, cy: 12, r: 4 }))
    }
