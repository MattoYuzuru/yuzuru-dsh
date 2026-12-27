    // Each Dot is made of two overlapping cutouts and the same pair of eyes.
    // Order is part of the seeded avatar format. Keep it stable for saved bots.
    const MASCOT_PALETTES = Object.freeze([
      { id: 'sapphire', top: '#8AC9FF', mid: '#568DF9', deep: '#305DC7', ink: '#102550' },
      { id: 'biolum',   top: '#88E6E0', mid: '#3EB9CA', deep: '#187E9C', ink: '#07353F' },
      { id: 'indigo',   top: '#B1BAFF', mid: '#8484F2', deep: '#574CBD', ink: '#212054' },
      { id: 'coral',    top: '#FFD18D', mid: '#FF935C', deep: '#D85A43', ink: '#522012' },
      { id: 'kelp',     top: '#ADE9B7', mid: '#51C392', deep: '#268260', ink: '#10372F' },
      { id: 'rose',     top: '#FFB7C7', mid: '#FD7891', deep: '#C74168', ink: '#520F31' },
      { id: 'orca',     top: '#C0CDDC', mid: '#869BB4', deep: '#485975', ink: '#162133' },
      { id: 'plum',     top: '#E0BAFF', mid: '#BC86F1', deep: '#8644BD', ink: '#361450' },
    ]);

    const MASCOT_SPECIES_LIST = Object.freeze(MASCOT_STYLES.filter(style => style !== 'auto'));
    // The eight original positions and the modulus are part of saved auto
    // identities. Explicit choices and new presets can use the full catalog.
    const AUTO_MASCOT_SPECIES = Object.freeze(MASCOT_SPECIES_LIST.slice(0, 8));

    let mascotUidCounter = 0;

    function hashMascotSeed(raw) {
      const s = String(raw ?? 'dot');
      let h1 = 2166136261 >>> 0;
      for (let i = 0; i < s.length; i++) {
        h1 ^= s.charCodeAt(i);
        h1 = Math.imul(h1, 16777619) >>> 0;
      }
      return h1 >>> 0;
    }

    function normalizeMascotStyle(rawStyle) {
      const key = String(rawStyle || '').trim();
      if (!key || key === 'auto') return 'auto';
      if (MASCOT_SPECIES_LIST.includes(key)) return key;
      if (Object.hasOwn(LEGACY_MASCOT_STYLE_MAP, key)) {
        return LEGACY_MASCOT_STYLE_MAP[key];
      }
      return 'auto';
    }

    function resolveMascotConfig(bot, seedOverride = null, styleOverride = null, paletteOverride = null) {
      const isPrime = bot?.id === PRIME_BOT_ID || bot?.role === 'chief_meta';
      const seedStr = String(seedOverride || bot?.avatarSeed || bot?.id || bot?.name || 'whale-dot');
      const hVal = hashMascotSeed(seedStr);

      const requestedStyle = normalizeMascotStyle(styleOverride || bot?.avatarStyle || (isPrime ? 'whale' : 'auto'));
      const style = requestedStyle !== 'auto'
        ? requestedStyle
        : AUTO_MASCOT_SPECIES[(hVal >>> 5) % AUTO_MASCOT_SPECIES.length];

      const explicitPaletteId = paletteOverride || bot?.accentColor || null;
      let palette = explicitPaletteId ? MASCOT_PALETTES.find(p => p.id === explicitPaletteId) : null;
      if (!palette) {
        if (style === 'orca' && !explicitPaletteId && !seedOverride) {
          palette = MASCOT_PALETTES[6];
        } else if (isPrime && !seedOverride && (!bot?.avatarSeed || bot.avatarSeed === 'prime-chief-v2')) {
          palette = MASCOT_PALETTES[0];
        } else {
          palette = MASCOT_PALETTES[hVal % MASCOT_PALETTES.length];
        }
      }

      return { seedStr, hash: hVal, palette, style, isPrime };
    }

    // Draw the identifying feature at silhouette scale, so each species is
    // distinguishable even at rail size or when all share one swatch.
    const MASCOT_SHAPES = Object.freeze({
      whale: {
        back: 'M6 22 C16 22 22 29 22 38 C12 38 6 32 6 22 Z M19 39 C13 33 12 21 22 14 C29 23 28 34 19 39 Z',
        body: 'M8 31 C13 36 18 35 23 26 C27 18 33 14 41 14 C52 14 60 22 60 34 C60 46 51 53 37 53 C20 53 8 44 8 31 Z',
        eyes: [42, 33],
      },
      orca: {
        back: 'M14 37 C14 21 22 9 38 7 C34 13 34 18 39 25 L30 39 Z',
        body: 'M6 38 C6 26 19 19 32 19 C45 19 58 26 58 38 C58 49 48 53 32 53 C16 53 6 49 6 38 Z',
        eyes: [32, 35],
      },
      dolphin: {
        back: 'M14 43 C6 43 2 38 2 31 C10 30 17 34 18 42 C26 42 27 52 22 58 Q13 55 14 43 Z',
        body: 'M11 41 C11 24 21 11 36 11 C46 11 53 19 54 29 L59 31 C63 33 62 38 57 39 L32 43 Q22 45 18 48 Q11 51 11 41 Z',
        eyes: [37, 29],
      },
      octopus: {
        back: 'M7 46 Q11 43 12 33 H52 Q53 43 57 46 C65 53 51 61 46 51 C44 48 41 47 40 43 H24 Q22 48 18 51 C13 61 -1 53 7 46 Z',
        body: 'M12 30 C12 17 20 9 32 9 C44 9 52 17 52 30 C52 39 47 48 44 53 C41 58 34 57 33 51 Q32 45 31 51 C30 57 23 58 20 53 C17 48 12 39 12 30 Z',
        eyes: [32, 30],
      },
      jellyfish: {
        back: 'M14 31 H50 V46 A4 4 0 0 1 42 46 V40 Q42 35 37 35 V52 A5 5 0 0 1 27 52 V35 Q22 35 22 40 V46 A4 4 0 0 1 14 46 Z',
        body: 'M8 32 A24 24 0 0 1 56 32 Q56 39 49 39 H15 Q8 39 8 32 Z',
        eyes: [32, 26],
      },
      narwhal: {
        back: 'M32 22 L51 5 Q55 2 54 7 L49 32 Z',
        body: 'M9 35 C9 24 18 15 30 15 C43 15 55 27 55 39 C55 50 46 55 31 55 C18 55 9 47 9 35 Z',
        eyes: [31, 35],
      },
      manta: {
        back: 'M22 40 H42 Q38 50 34 56 Q32 59 30 56 Q26 50 22 40 Z',
        body: 'M5 31 L22 16 Q32 7 42 16 L59 31 Q66 37 57 40 L42 46 Q32 50 22 46 L7 40 Q-2 37 5 31 Z',
        eyes: [32, 30],
      },
      puffer: {
        back: 'M32 5 C38 5 39 13 44 12 C52 10 55 14 53 21 C52 26 59 26 59 32 C59 38 52 38 53 43 C55 51 51 54 44 52 C39 51 38 59 32 59 C26 59 25 51 20 52 C13 54 9 51 11 43 C12 38 5 38 5 32 C5 26 12 26 11 21 C9 14 12 10 20 12 C25 13 26 5 32 5 Z',
        body: 'M11 32 A21 21 0 1 1 53 32 A21 21 0 1 1 11 32 Z',
        eyes: [32, 32],
      },
      starfish: {
        back: 'M20 33 H44 L51 52 Q53 63 43 57 L32 50 L21 57 Q11 63 13 52 Z',
        body: 'M27 8 Q32 -1 37 8 L42 21 L56 22 Q66 24 59 32 L47 42 Q41 48 32 48 Q23 48 17 42 L5 32 Q-2 24 8 22 L22 21 Z',
        eyes: [32, 32],
      },
      crab: {
        back: 'M19 43 Q-2 37 3 16 Q4 12 7 15 L12 21 L17 12 Q20 9 22 15 Q26 28 17 32 L23 37 Z M45 43 Q66 37 61 16 Q60 12 57 15 L52 21 L47 12 Q44 9 42 15 Q38 28 47 32 L41 37 Z',
        body: 'M11 45 C11 32 20 24 32 24 C44 24 53 32 53 45 Q53 56 32 56 Q11 56 11 45 Z',
        eyes: [32, 39],
      },
      shell: {
        back: 'M21 39 H43 L48 53 Q50 60 43 58 Q32 54 21 58 Q14 60 16 53 Z',
        body: 'M5 33 C-1 24 4 17 12 18 Q12 6 24 11 Q32 -1 40 11 Q52 6 52 18 C60 17 65 24 59 33 L43 49 Q32 57 21 49 Z',
        eyes: [32, 30],
      },
    });

    function BotMascotAvatar({ bot = null, size = 36, seed = null, style = null, palette = null, className = '' } = {}) {
      const cfg = resolveMascotConfig(bot, seed, style, palette);
      const { back, body, eyes: [x, y] } = MASCOT_SHAPES[cfg.style];
      const { top, mid, deep, ink } = cfg.palette;
      const uidRef = useRef(null);
      if (!uidRef.current) uidRef.current = `dots-mascot-${++mascotUidCounter}`;
      const uid = uidRef.current;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 64 64',
        className: `dots-mascot-svg${className ? ` ${className}` : ''}`,
        'aria-hidden': 'true', focusable: 'false',
      },
        h('defs', null,
          h('linearGradient', { id: `${uid}-back`, x1: '0%', y1: '0%', x2: '70%', y2: '100%' },
            h('stop', { offset: '0%', stopColor: mid }),
            h('stop', { offset: '100%', stopColor: deep })),
          h('linearGradient', { id: `${uid}-body`, x1: '20%', y1: '0%', x2: '65%', y2: '100%' },
            h('stop', { offset: '0%', stopColor: top }),
            h('stop', { offset: '100%', stopColor: mid }))),
        h('path', { d: back, fill: `url(#${uid}-back)` }),
        h('path', { d: body, fill: `url(#${uid}-body)` }),
        h('circle', { cx: x - 6, cy: y, r: 3.2, fill: ink }),
        h('circle', { cx: x + 6, cy: y, r: 3.2, fill: ink }));
    }
