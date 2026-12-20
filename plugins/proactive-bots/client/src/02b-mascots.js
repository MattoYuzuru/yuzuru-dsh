    // -------------------------------------------------------------------------
    // DeepSeek Marine Creatures Mascot Renderer (8 Iconic High-Clarity SVGs)
    // -------------------------------------------------------------------------

    const MASCOT_PALETTES = Object.freeze([
      // DeepSeek Whale Sapphire
      { id: 'sapphire', top: '#60a5fa', mid: '#2563eb', deep: '#1e3a8a', belly: '#dbeafe', cheek: '#93c5fd', glow: '#eff6ff', gold: '#fbbf24', ink: '#0f172a' },
      // Bioluminescent Teal-Cyan
      { id: 'biolum', top: '#2dd4bf', mid: '#0891b2', deep: '#155e75', belly: '#cffafe', cheek: '#67e8f9', glow: '#ecfeff', gold: '#fde047', ink: '#0d222b' },
      // Arctic Indigo-Periwinkle
      { id: 'indigo', top: '#818cf8', mid: '#4f46e5', deep: '#312e81', belly: '#e0e7ff', cheek: '#c7d2fe', glow: '#eef2ff', gold: '#fcd34d', ink: '#14132b' },
      // Coral Reef Tangerine
      { id: 'coral', top: '#fb923c', mid: '#ea580c', deep: '#9a3412', belly: '#ffedd5', cheek: '#fdba74', glow: '#fff7ed', gold: '#fef08a', ink: '#26140c' },
      // Seafoam Emerald
      { id: 'kelp', top: '#34d399', mid: '#059669', deep: '#065f46', belly: '#d1fae5', cheek: '#6ee7b7', glow: '#ecfdf5', gold: '#fde68a', ink: '#0d231c' },
      // Anemone Rose
      { id: 'rose', top: '#fb7185', mid: '#e11d48', deep: '#9f1239', belly: '#ffe4e6', cheek: '#fda4af', glow: '#fff1f2', gold: '#fde047', ink: '#29101a' },
      // Abyssal Orca Slate
      { id: 'orca', top: '#475569', mid: '#1e293b', deep: '#0f172a', belly: '#f1f5f9', cheek: '#94a3b8', glow: '#e2e8f0', gold: '#38bdf8', ink: '#090d16' },
      // Amethyst Jelly
      { id: 'plum', top: '#c084fc', mid: '#7e22ce', deep: '#581c87', belly: '#f3e8ff', cheek: '#e9d5ff', glow: '#faf5ff', gold: '#fde68a', ink: '#1f1030' },
    ]);

    const MASCOT_SPECIES_LIST = Object.freeze([
      'whale',
      'orca',
      'dolphin',
      'octopus',
      'jellyfish',
      'narwhal',
      'manta',
      'puffer',
    ]);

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
      if (typeof LEGACY_MASCOT_STYLE_MAP !== 'undefined' && LEGACY_MASCOT_STYLE_MAP[key]) {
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
        : MASCOT_SPECIES_LIST[(hVal >>> 5) % MASCOT_SPECIES_LIST.length];

      const explicitPaletteId = paletteOverride || bot?.accentColor || null;
      let palette = explicitPaletteId ? MASCOT_PALETTES.find(p => p.id === explicitPaletteId) : null;
      if (!palette) {
        if (style === 'orca' && !explicitPaletteId && !seedOverride) {
          palette = MASCOT_PALETTES[6]; // Iconic crisp Orca slate + white
        } else if (isPrime && !seedOverride && (!bot?.avatarSeed || bot.avatarSeed === 'prime-chief-v2')) {
          palette = MASCOT_PALETTES[0]; // DeepSeek Whale Sapphire
        } else {
          palette = MASCOT_PALETTES[hVal % MASCOT_PALETTES.length];
        }
      }

      return { seedStr, hash: hVal, palette, style, isPrime };
    }

    function renderMarineCreature(style, p, gradId, glowId) {
      switch (style) {
        case 'orca':
          // Iconic sleek Orca: tall dorsal fin, bold dark body, crisp white eye-patch & chin belly
          return h('g', null,
            // Tail fluke
            h('path', { d: 'M10 34 C6 28 5 22 9 22 C12 22 14 27 16 32 Z', fill: p.deep }),
            h('path', { d: 'M10 35 C6 41 6 47 10 46 C13 45 15 40 16 36 Z', fill: p.deep }),
            // Tall dorsal fin
            h('path', { d: 'M25 22 C27 10 33 6 37 7 C35 13 35 18 37 22 Z', fill: p.deep }),
            // Main dark sleek body
            h('path', { d: 'M11 35 C12 22 25 18 39 19 C50 20 57 27 56 36 C55 46 44 51 31 50 C19 49 11 43 11 35 Z', fill: `url(#${gradId})` }),
            // White chin / belly swoop
            h('path', { d: 'M21 44 C26 38 41 37 53 39 C49 47 39 50 30 49.5 C25 49 22 47 21 44 Z', fill: p.belly }),
            // Signature white orca eye patch
            h('ellipse', { cx: 36, cy: 27, rx: 6.2, ry: 3.1, transform: 'rotate(-14 36 27)', fill: p.belly }),
            // Glossy top arc
            h('ellipse', { cx: 39, cy: 21.5, rx: 7, ry: 1.9, transform: 'rotate(8 39 21.5)', fill: '#ffffff', opacity: 0.24 }),
            // Side flipper
            h('path', { d: 'M27 39 C24 44 21 49 26 51 C31 52 34 45 34 40 Z', fill: p.deep }),
            // Bold eye + sparkle
            h('circle', { cx: 45, cy: 31.5, r: 2.9, fill: '#0b0f17' }),
            h('circle', { cx: 45.9, cy: 30.5, r: 1.05, fill: '#ffffff' }),
            // Gentle smile
            h('path', { d: 'M46 37.5 Q50.5 39 53.5 36.5', fill: 'none', stroke: p.ink, strokeWidth: 2, strokeLinecap: 'round' }),
          );

        case 'dolphin':
          // Joyful leaping Dolphin silhouette with rostrum beak, flipper, dorsal curve & bright eye
          return h('g', null,
            // Tail fluke
            h('path', { d: 'M12 42 C5 41 3 35 7 34 C10 34 13 38 15 41 Z', fill: p.deep }),
            h('path', { d: 'M14 44 C10 50 11 55 15 54 C17 53 18 47 18 43 Z', fill: p.deep }),
            // Swept dorsal fin
            h('path', { d: 'M22 25 C22 15 28 10 32 10 C30 15 31 19 34 22 Z', fill: p.mid }),
            // Curved body + rostrum beak
            h('path', { d: 'M13 43 C13 27 24 18 38 20 C46 21 51 27 52 34 C56 35 60 36.5 59.5 39.5 C59 42 54 42.5 50 41.5 C46 47 36 51 25 49 C18 48 14 46 13 43 Z', fill: `url(#${gradId})` }),
            // Lighter belly curve
            h('path', { d: 'M20 46.5 C26 40 39 39 50 41 C45 47 36 50.5 26 49 C23 48.5 21 47.5 20 46.5 Z', fill: p.belly }),
            // Cheek highlight
            h('ellipse', { cx: 34, cy: 25.5, rx: 6.8, ry: 2.3, transform: 'rotate(-8 34 25.5)', fill: '#ffffff', opacity: 0.3 }),
            // Flipper
            h('path', { d: 'M32 39 C28 45 27 51 32 52 C36 52 38 45 38 40 Z', fill: p.mid, stroke: p.deep, strokeWidth: 0.8 }),
            // Expressive eye & blush
            h('circle', { cx: 44.5, cy: 31, r: 3.0, fill: p.ink }),
            h('circle', { cx: 45.4, cy: 29.9, r: 1.15, fill: '#ffffff' }),
            h('ellipse', { cx: 42, cy: 35.8, rx: 2.6, ry: 1.4, fill: p.cheek, opacity: 0.72 }),
            // Smile
            h('path', { d: 'M48.5 37.5 Q52.5 39 56.5 38', fill: 'none', stroke: p.ink, strokeWidth: 1.9, strokeLinecap: 'round' }),
          );

        case 'octopus':
          // Adorable Dumbo Octopus: plump rounded dome, cute side ear-fins, 4 chunky tentacles
          return h('g', null,
            // Cute Dumbo side ear-fins
            h('ellipse', { cx: 11.5, cy: 29, rx: 6.2, ry: 4.1, transform: 'rotate(-22 11.5 29)', fill: p.mid }),
            h('ellipse', { cx: 52.5, cy: 29, rx: 6.2, ry: 4.1, transform: 'rotate(22 52.5 29)', fill: p.mid }),
            // 4 bold chunky scalloped tentacles (super crisp at 24px!)
            h('path', { d: 'M16 40 C13 48 14 55 19.5 55 C23.5 55 24 49 24.5 46 C25 53 27 56.5 30.5 56 C33.5 55.5 33.5 50 32 46 C32 50 32 55.5 35.5 56 C39 56 40 52 40 46 C41 51 42.5 55 46.5 54.5 C51.5 54 51 47 48 39 Z', fill: `url(#${gradId})` }),
            // Plump dome head
            h('path', { d: 'M14 34 C14 19 21 12 32 12 C43 12 50 19 50 34 C50 42 43 46 32 46 C21 46 14 42 14 34 Z', fill: `url(#${gradId})` }),
            // Top glossy shine
            h('ellipse', { cx: 25.5, cy: 20, rx: 6.5, ry: 3.1, transform: 'rotate(-24 25.5 20)', fill: '#ffffff', opacity: 0.34 }),
            // Cute eyes & blush
            h('ellipse', { cx: 25.5, cy: 31.5, rx: 3.2, ry: 3.8, fill: p.ink }),
            h('ellipse', { cx: 38.5, cy: 31.5, rx: 3.2, ry: 3.8, fill: p.ink }),
            h('circle', { cx: 26.5, cy: 30.1, r: 1.25, fill: '#ffffff' }),
            h('circle', { cx: 39.5, cy: 30.1, r: 1.25, fill: '#ffffff' }),
            h('ellipse', { cx: 19.5, cy: 36.2, rx: 3.2, ry: 1.8, fill: p.cheek, opacity: 0.78 }),
            h('ellipse', { cx: 44.5, cy: 36.2, rx: 3.2, ry: 1.8, fill: p.cheek, opacity: 0.78 }),
            // Sweet smile
            h('path', { d: 'M28.2 37.8 Q32 41.2 35.8 37.8', fill: 'none', stroke: p.ink, strokeWidth: 2.1, strokeLinecap: 'round' }),
          );

        case 'jellyfish':
          // Glowing Umbrella Jellyfish: bioluminescent bell dome + inner glow + 3 clean wavy tentacles
          return h('g', null,
            // 3 clean wavy tentacles
            h('path', { d: 'M22 36 C19 42 25 46 21 54', fill: 'none', stroke: p.mid, strokeWidth: 4, strokeLinecap: 'round' }),
            h('path', { d: 'M32 37 C35 43 29 48 32 56', fill: 'none', stroke: p.top, strokeWidth: 4.2, strokeLinecap: 'round' }),
            h('path', { d: 'M42 36 C45 42 39 46 43 54', fill: 'none', stroke: p.mid, strokeWidth: 4, strokeLinecap: 'round' }),
            // Bell outer dome
            h('path', { d: 'M12 35 C11 19 20 11 32 11 C44 11 53 19 52 35 C47 38.5 41 35 37 37 C34 38.5 30 38.5 27 37 C23 35 17 38.5 12 35 Z', fill: `url(#${gradId})` }),
            // Inner bioluminescent glow arc
            h('path', { d: 'M18 29 C19 20 24 16 32 16 C40 16 45 20 46 29 C40 31.5 24 31.5 18 29 Z', fill: `url(#${glowId})`, opacity: 0.42 }),
            // Glassy rim highlight
            h('ellipse', { cx: 24, cy: 19, rx: 5.5, ry: 2.6, transform: 'rotate(-26 24 19)', fill: '#ffffff', opacity: 0.48 }),
            // Expressive cute face
            h('circle', { cx: 25.5, cy: 29.5, r: 2.7, fill: p.ink }),
            h('circle', { cx: 38.5, cy: 29.5, r: 2.7, fill: p.ink }),
            h('circle', { cx: 26.4, cy: 28.6, r: 1.0, fill: '#ffffff' }),
            h('circle', { cx: 39.4, cy: 28.6, r: 1.0, fill: '#ffffff' }),
            h('ellipse', { cx: 20, cy: 33.2, rx: 2.4, ry: 1.3, fill: p.cheek, opacity: 0.72 }),
            h('ellipse', { cx: 44, cy: 33.2, rx: 2.4, ry: 1.3, fill: p.cheek, opacity: 0.72 }),
            h('path', { d: 'M29.2 33 Q32 35.5 34.8 33', fill: 'none', stroke: p.ink, strokeWidth: 1.9, strokeLinecap: 'round' }),
          );

        case 'narwhal':
          // Arctic Narwhal buddy with distinct golden glowing diagonal tusk & flippers
          return h('g', null,
            // Golden diagonal spiraled tusk (behind tip sparkle)
            h('path', { d: 'M44 26 L58 8 L48 31 Z', fill: p.gold, stroke: '#b45309', strokeWidth: 0.7, strokeLinejoin: 'round' }),
            h('line', { x1: 47.5, y1: 23, x2: 51, y2: 24.5, stroke: '#ffffff', strokeWidth: 1.3, strokeLinecap: 'round', opacity: 0.7 }),
            h('line', { x1: 50.8, y1: 18, x2: 53.6, y2: 19.3, stroke: '#ffffff', strokeWidth: 1.2, strokeLinecap: 'round', opacity: 0.7 }),
            h('line', { x1: 53.8, y1: 13.5, x2: 55.8, y2: 14.5, stroke: '#ffffff', strokeWidth: 1.1, strokeLinecap: 'round', opacity: 0.7 }),
            // Cute tiny tail fluke
            h('path', { d: 'M12 37 C6 33 5 28 9 27 C12 27 14 32 15 36 Z', fill: p.deep }),
            // Plump round arctic body
            h('ellipse', { cx: 31, cy: 36, rx: 20, ry: 17.5, fill: `url(#${gradId})` }),
            // Soft belly crescent
            h('path', { d: 'M15 44 C20 50.5 40 52 47.5 43.5 C40 42 23 41 15 44 Z', fill: p.belly }),
            // Top shine
            h('ellipse', { cx: 24, cy: 25, rx: 6.2, ry: 2.8, transform: 'rotate(-22 24 25)', fill: '#ffffff', opacity: 0.36 }),
            // Side flipper
            h('path', { d: 'M24 41 C20 46 21 51 25.5 51 C29 51 30 46 29 42 Z', fill: p.deep }),
            // Face
            h('circle', { cx: 37, cy: 33.5, r: 2.9, fill: p.ink }),
            h('circle', { cx: 45, cy: 33.5, r: 2.6, fill: p.ink }),
            h('circle', { cx: 37.9, cy: 32.5, r: 1.1, fill: '#ffffff' }),
            h('circle', { cx: 45.7, cy: 32.6, r: 0.95, fill: '#ffffff' }),
            h('ellipse', { cx: 34, cy: 38.5, rx: 2.5, ry: 1.4, fill: p.cheek, opacity: 0.78 }),
            h('path', { d: 'M38.5 39.2 Q41.5 41.5 44.5 39.2', fill: 'none', stroke: p.ink, strokeWidth: 2, strokeLinecap: 'round' }),
            // Tiny tusk glint
            h('path', { d: 'M57.5 5.5 L58.4 7.7 L60.6 8.5 L58.4 9.3 L57.5 11.5 L56.6 9.3 L54.4 8.5 L56.6 7.7 Z', fill: p.glow }),
          );

        case 'manta':
          // Graceful Manta Ray: wide diamond wings, cephalic horn lobes, serene smiling face
          return h('g', null,
            // Slender whip tail
            h('path', { d: 'M32 45 C32 51 35 55 37 58', fill: 'none', stroke: p.deep, strokeWidth: 2.6, strokeLinecap: 'round' }),
            // Wide graceful diamond wing silhouette
            h('path', { d: 'M32 18 C39 20 51 27 59 31 C53 38 41 46 32 49 C23 46 11 38 5 31 C13 27 25 20 32 18 Z', fill: `url(#${gradId})` }),
            // Forward cephalic horn lobes (manta signature!)
            h('path', { d: 'M22 22 C20 15 22.5 11 25.5 12 C26.5 14.5 26 19 26.5 22 Z', fill: p.deep }),
            h('path', { d: 'M42 22 C44 15 41.5 11 38.5 12 C37.5 14.5 38 19 37.5 22 Z', fill: p.deep }),
            // Soft belly chevron highlight
            h('path', { d: 'M32 23 C37 25 44 30 47 33 C42 39 36 44 32 45.5 C28 44 22 39 17 33 C20 30 27 25 32 23 Z', fill: p.belly, opacity: 0.48 }),
            // Wing sheen
            h('ellipse', { cx: 22, cy: 27, rx: 5, ry: 2, transform: 'rotate(-20 22 27)', fill: '#ffffff', opacity: 0.28 }),
            // Serene wide-set eyes & happy mouth
            h('circle', { cx: 24.5, cy: 30, r: 2.6, fill: p.ink }),
            h('circle', { cx: 39.5, cy: 30, r: 2.6, fill: p.ink }),
            h('circle', { cx: 25.3, cy: 29.1, r: 1.0, fill: '#ffffff' }),
            h('circle', { cx: 40.3, cy: 29.1, r: 1.0, fill: '#ffffff' }),
            h('path', { d: 'M27.5 35.8 Q32 39 36.5 35.8', fill: 'none', stroke: p.ink, strokeWidth: 2, strokeLinecap: 'round' }),
            // Subtle gill dashes
            h('line', { x1: 27, y1: 40.5, x2: 29.5, y2: 40.5, stroke: p.deep, strokeWidth: 1.2, opacity: 0.45, strokeLinecap: 'round' }),
            h('line', { x1: 34.5, y1: 40.5, x2: 37, y2: 40.5, stroke: p.deep, strokeWidth: 1.2, opacity: 0.45, strokeLinecap: 'round' }),
          );

        case 'puffer':
          // Chubby Pufferfish sea orb with 6 bold perimeter spikes, rosy cheeks & pectoral fins
          return h('g', null,
            // 6 bold perimeter spikes (unmistakable even at 24px!)
            h('polygon', { points: '32,7 36,16 28,16', fill: p.deep }),
            h('polygon', { points: '52,16 49,25 42,19', fill: p.deep }),
            h('polygon', { points: '55,39 46,41 48,33', fill: p.deep }),
            h('polygon', { points: '32,57 28,48 36,48', fill: p.deep }),
            h('polygon', { points: '9,39 16,33 18,41', fill: p.deep }),
            h('polygon', { points: '12,16 22,19 15,25', fill: p.deep }),
            // Cute little pectoral fins
            h('ellipse', { cx: 11.5, cy: 32, rx: 4.2, ry: 3.1, fill: p.top }),
            h('ellipse', { cx: 52.5, cy: 32, rx: 4.2, ry: 3.1, fill: p.top }),
            // Round puffy orb body
            h('circle', { cx: 32, cy: 32, r: 19, fill: `url(#${gradId})` }),
            // Lighter plump belly
            h('ellipse', { cx: 32, cy: 40.5, rx: 13.5, ry: 8.5, fill: p.belly, opacity: 0.72 }),
            // Glossy shine
            h('ellipse', { cx: 24.5, cy: 22, rx: 5.8, ry: 2.8, transform: 'rotate(-26 24.5 22)', fill: '#ffffff', opacity: 0.36 }),
            // Wide adorable eyes
            h('circle', { cx: 24.5, cy: 30, r: 3.3, fill: p.ink }),
            h('circle', { cx: 39.5, cy: 30, r: 3.3, fill: p.ink }),
            h('circle', { cx: 25.6, cy: 28.8, r: 1.3, fill: '#ffffff' }),
            h('circle', { cx: 40.6, cy: 28.8, r: 1.3, fill: '#ffffff' }),
            // Rosy puffer cheeks
            h('ellipse', { cx: 18.5, cy: 35.8, rx: 3.2, ry: 1.9, fill: p.cheek, opacity: 0.85 }),
            h('ellipse', { cx: 45.5, cy: 35.8, rx: 3.2, ry: 1.9, fill: p.cheek, opacity: 0.85 }),
            // Cute tiny "o" pout mouth
            h('ellipse', { cx: 32, cy: 36.8, rx: 2.6, ry: 2.1, fill: p.ink, opacity: 0.85 }),
          );

        case 'whale':
        default:
          // Iconic Friendly DeepSeek Whale: plump curved body, lighter belly, spout droplet, flipper & fluke
          return h('g', null,
            // Cute water spout droplets above head
            h('path', { d: 'M29 14 C27 9 23 8 22 10.5', fill: 'none', stroke: p.top, strokeWidth: 2.5, strokeLinecap: 'round' }),
            h('path', { d: 'M32 14 C33.5 8 38 7 39.5 10', fill: 'none', stroke: p.top, strokeWidth: 2.5, strokeLinecap: 'round' }),
            h('circle', { cx: 30.8, cy: 6.5, r: 2.1, fill: p.belly }),
            // Tail fluke curving cheerfully upward
            h('path', { d: 'M12 37 C5 33 4 24 9.5 23 C13 23 14.5 29 16 33 Z', fill: p.deep }),
            h('path', { d: 'M11 38 C6 42 5 47 9.5 47.5 C12.5 47.5 14 43 15 39 Z', fill: p.deep }),
            // Plump friendly whale body
            h('path', { d: 'M12 37 C12 22 23 14.5 37.5 15.5 C49.5 16.5 56 24.5 55.5 36 C55 47 45 52 31.5 51.5 C19.5 51 12 45 12 37 Z', fill: `url(#${gradId})` }),
            // Smooth lighter belly arc
            h('path', { d: 'M18 45.5 C24 38.5 40 37.5 53.5 41 C49 48.5 40.5 51.8 31 51.3 C24.5 51 20 48.8 18 45.5 Z', fill: p.belly }),
            // Subtle belly grooves
            h('path', { d: 'M31 48 Q38 49.2 44.5 47', fill: 'none', stroke: p.mid, strokeWidth: 1.1, opacity: 0.35, strokeLinecap: 'round' }),
            // Top glossy shine
            h('ellipse', { cx: 30, cy: 22.5, rx: 8.5, ry: 3.1, transform: 'rotate(-14 30 22.5)', fill: '#ffffff', opacity: 0.32 }),
            // Side flipper
            h('path', { d: 'M27 38 C22.5 44 22.5 51 27.5 52 C32.5 52.5 35 45.5 34.5 39.5 Z', fill: p.deep }),
            // Expressive dark eye + double sparkle
            h('circle', { cx: 43, cy: 31.5, r: 3.2, fill: p.ink }),
            h('circle', { cx: 44, cy: 30.3, r: 1.25, fill: '#ffffff' }),
            h('circle', { cx: 42.1, cy: 32.8, r: 0.55, fill: '#ffffff', opacity: 0.85 }),
            // Rosy whale cheek
            h('ellipse', { cx: 38.5, cy: 36.2, rx: 2.7, ry: 1.45, fill: p.cheek, opacity: 0.72 }),
            // Gentle happy smile
            h('path', { d: 'M45.5 38 Q50.2 40 53.5 37', fill: 'none', stroke: p.ink, strokeWidth: 2, strokeLinecap: 'round' }),
          );
      }
    }

    function BotMascotAvatar({ bot = null, size = 36, seed = null, style = null, palette = null, className = '' } = {}) {
      const cfg = resolveMascotConfig(bot, seed, style, palette);
      const uidRef = useRef(null);
      if (!uidRef.current) {
        mascotUidCounter += 1;
        uidRef.current = `m_${mascotUidCounter}`;
      }
      const uid = uidRef.current;
      const gradId = `${uid}_g`;
      const glowId = `${uid}_l`;

      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 64 64',
        className: `dots-mascot-svg${className ? ` ${className}` : ''}`,
        'aria-hidden': 'true',
      },
        h('defs', null,
          h('radialGradient', { id: gradId, cx: '34%', cy: '26%', r: '78%' },
            h('stop', { offset: '0%', stopColor: cfg.palette.top }),
            h('stop', { offset: '58%', stopColor: cfg.palette.mid }),
            h('stop', { offset: '100%', stopColor: cfg.palette.deep })),
          h('linearGradient', { id: glowId, x1: '0%', y1: '0%', x2: '0%', y2: '100%' },
            h('stop', { offset: '0%', stopColor: '#ffffff' }),
            h('stop', { offset: '100%', stopColor: cfg.palette.belly, stopOpacity: '0.15' }))),

        // Soft grounding shadow
        h('ellipse', { cx: 32, cy: 57.5, rx: 14.5, ry: 2.8, fill: '#000000', opacity: 0.13 }),

        // Distinct DeepSeek Marine Creature silhouette
        renderMarineCreature(cfg.style, cfg.palette, gradId, glowId),
      );
    }
