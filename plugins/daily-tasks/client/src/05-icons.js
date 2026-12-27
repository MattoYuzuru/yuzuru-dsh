    // -------------------------------------------------------------------------
    // Crisp SVG Icons (inherit `currentColor`)
    // -------------------------------------------------------------------------

    function ChecklistIcon({ size = 16, className }) {
      return h('svg', {
        width: size,
        height: size,
        className,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      },
      h('rect', { x: 3.5, y: 3.5, width: 17, height: 17, rx: 4.5 }),
      h('path', { d: 'M8 9.25L9.5 10.75L12.25 8' }),
      h('path', { d: 'M14.5 9.25H16.75' }),
      h('path', { d: 'M8 14.75L9.5 16.25L12.25 13.5' }),
      h('path', { d: 'M14.5 14.75H16.75' }))
    }

    function CheckmarkIcon() {
      return h('svg', {
        width: 12,
        height: 12,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2.2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }, h('path', { d: 'M3.2 8.4L6.4 11.6L12.8 4.8' }))
    }

    function SmallIcon({ kind, size = 14 }) {
      const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }
      switch (kind) {
        case 'prev':
          return h('svg', common, h('path', { d: 'M15 18l-6-6 6-6' }))
        case 'next':
          return h('svg', common, h('path', { d: 'M9 18l6-6-6-6' }))
        case 'copy':
          return h('svg', common, h('rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }), h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }))
        case 'trash':
          return h('svg', common, h('path', { d: 'M3 6h18' }), h('path', { d: 'M8 6V4h8v2' }), h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }))
        case 'edit':
          return h('svg', common, h('path', { d: 'M12 20h9' }), h('path', { d: 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z' }))
        case 'calendar':
          return h('svg', common, h('rect', { x: 3, y: 4, width: 18, height: 18, rx: 2 }), h('path', { d: 'M16 2v4M8 2v4M3 10h18' }))
        case 'download':
          return h('svg', common, h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }), h('path', { d: 'M7 10l5 5 5-5M12 15V3' }))
        case 'dock':
          return h('svg', common, h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }), h('path', { d: 'M14 4v16' }))
        case 'expand':
          return h('svg', common, h('path', { d: 'M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7' }))
        case 'close':
          return h('svg', common, h('path', { d: 'M18 6L6 18M6 6l12 12' }))
        case 'up':
          return h('svg', common, h('path', { d: 'M18 15l-6-6-6 6' }))
        case 'down':
          return h('svg', common, h('path', { d: 'M6 9l6 6 6-6' }))
        case 'check':
          return h('svg', common, h('path', { d: 'M20 6L9 17l-5-5' }))
        case 'bot':
          return h('svg', common,
            h('path', { d: 'M12 8V4H8' }),
            h('rect', { x: 4, y: 8, width: 16, height: 12, rx: 3 }),
            h('path', { d: 'M2 14h2M20 14h2' }),
            h('path', { d: 'M9 13v2M15 13v2' }))
        default:
          return h('svg', common, h('path', { d: 'M12 5v14M5 12h14' }))
      }
    }

