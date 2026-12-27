import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { LEGACY_AVATAR_STYLE_MAP, MARINE_MASCOT_STYLES } from '../core/domain/defaults.js';
import { instantiateTemplate, listBotTemplates } from '../core/domain/templates.js';
import { validateBotManifest } from '../core/domain/schemas.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const parts = ['01-constants', '02b-mascots', '05-ui-primitives'].map(name => read('client/src/' + name + '.js'));
const { BotMascotAvatar, DotsGlyph, resolveMascotConfig, MASCOT_PALETTES, MASCOT_SPECIES_LIST } =
  runInNewContext(parts.join('\n') + '\n;({ BotMascotAvatar, DotsGlyph, resolveMascotConfig, MASCOT_PALETTES, MASCOT_SPECIES_LIST })', {
    require: () => ({
      createElement: (type, props, ...children) => ({ type, props, children }),
      useRef: current => ({ current }),
    }),
  });

test('saved Dot identities survive legacy style names, seeded auto mode and preview overrides', () => {
  assert.deepEqual(['auto', ...MASCOT_SPECIES_LIST], MARINE_MASCOT_STYLES);
  assert.deepEqual(Array.from(MASCOT_PALETTES, p => p.id),
    ['sapphire', 'biolum', 'indigo', 'coral', 'kelp', 'rose', 'orca', 'plum']);
  for (const [avatarStyle, expected] of Object.entries(LEGACY_AVATAR_STYLE_MAP)) {
    assert.equal(resolveMascotConfig({ avatarStyle }).style, expected);
  }

  const identity = (...args) => {
    const { style, palette } = resolveMascotConfig(...args);
    return [style, palette.id];
  };
  const bot = Object.freeze({ id: 'bot_prime', avatarSeed: 'prime-chief-v2', accentColor: '#6366f1' });
  assert.deepEqual(identity(bot), ['whale', 'sapphire']);
  assert.deepEqual(identity(bot, 'ink', 'auto'), ['narwhal', 'plum']);
  assert.deepEqual(identity(bot, null, 'manta', 'kelp'), ['manta', 'kelp']);
  assert.deepEqual(identity({ avatarSeed: 'lava', avatarStyle: 'auto' }), ['dolphin', 'coral']);
  assert.deepEqual(identity({ avatarStyle: 'orca' }), ['orca', 'orca']);
  for (const invalid of ['constructor', '__proto__', 'toString', 'unknown']) {
    assert.deepEqual(identity({ avatarSeed: 'lava', avatarStyle: invalid, accentColor: invalid }), ['dolphin', 'coral']);
  }
});

function luminance(hex) {
  const [r, g, b] = hex.slice(1).match(/../g).map(channel => {
    const c = parseInt(channel, 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('every palette preserves eleven distinct silhouettes and a contrasting pair of dots', () => {
  for (const { id, top, mid, deep, ink } of MASCOT_PALETTES) {
    const silhouettes = new Set();
    for (const style of MASCOT_SPECIES_LIST) {
      const avatar = BotMascotAvatar({ bot: { avatarStyle: style, accentColor: id }, size: 16 });
      assert.equal(avatar.props.width, 16);
      assert.equal(avatar.props['aria-hidden'], 'true');
      const [defs, fin, body, left, right] = avatar.children;
      const stops = shape => defs.children.find(g => shape.props.fill === 'url(#' + g.props.id + ')')
        .children.map(stop => stop.props.stopColor);
      assert.deepEqual(stops(fin), [mid, deep]);
      assert.deepEqual(stops(body), [top, mid]);
      silhouettes.add(fin.props.d + body.props.d);
      assert.ok(left.props.cx + left.props.r < right.props.cx - right.props.r);
      for (const eye of [left, right]) {
        assert.equal(eye.props.fill, ink);
        for (const color of stops(body)) {
          assert.ok((luminance(color) + 0.05) / (luminance(ink) + 0.05) >= 4.5, id);
        }
      }
    }
    assert.equal(silhouettes.size, MASCOT_SPECIES_LIST.length);
  }
});

test('auto mode retains the original seed-to-shape mapping for every slot', () => {
  const saved = ['whale', 'orca', 'dolphin', 'octopus', 'jellyfish', 'narwhal', 'manta', 'puffer'];
  const seen = new Set();
  for (let n = 0; n < 128; n++) {
    const cfg = resolveMascotConfig({ avatarSeed: 'saved-' + n, avatarStyle: 'auto' });
    assert.equal(cfg.style, saved[(cfg.hash >>> 5) % saved.length]);
    seen.add(cfg.style);
  }
  assert.equal(seen.size, saved.length);
});

test('Prime and ten presets are distinguishable without color and retain the same look through creation and rename', () => {
  const templates = listBotTemplates();
  assert.equal(templates.length, 10);
  const seen = new Set(['whale']);
  const locales = ['ru', 'en'].map(lang => JSON.parse(read('locale/' + lang + '.json')).ui);
  for (const item of templates) {
    const preview = resolveMascotConfig(item);
    assert.equal(preview.style, item.avatarStyle);
    assert.equal(preview.palette.id, item.accentColor);
    for (const t of locales) assert.ok(t['mascot.' + item.avatarStyle]);
    assert.ok(!seen.has(preview.style), item.id);
    seen.add(preview.style);
    for (const language of ['ru', 'en']) {
      const { manifest } = instantiateTemplate(item.id, { language, name: 'Renamed' });
      const stored = validateBotManifest(JSON.parse(JSON.stringify(manifest)));
      const { style, palette } = resolveMascotConfig(stored);
      assert.equal(style, preview.style);
      assert.equal(palette.id, preview.palette.id);
      for (const size of [18, 30, 52]) {
        const svg = bot => BotMascotAvatar({ bot, size }).children.slice(1).map(node => node.props.d ?? node.props.fill);
        assert.deepEqual(svg(stored), svg(item));
      }
    }
  }
  assert.equal(seen.size, 11);
  const custom = instantiateTemplate('morning-chief', { avatarStyle: 'whale', accentColor: 'plum' }).manifest;
  assert.equal(resolveMascotConfig(custom).style, 'whale');
  assert.equal(resolveMascotConfig(custom).palette.id, 'plum');
});

test('Installed uses a gradient and the compact theme glyph keeps the same whale silhouette', () => {
  const svg = read('icon.svg');
  const glyph = DotsGlyph({ size: 16 });
  const path = glyph.children[0].props;
  assert.equal(path.fill, 'currentColor');
  assert.equal(path.fillRule, 'evenodd');
  assert.equal(glyph.props.viewBox, '0 0 64 64');
  assert.match(svg, /viewBox="0 0 36 36"/);
  const gradient = svg.match(/<linearGradient id="([^"]+)"/)[1];
  assert.ok(svg.includes(`fill="url(#${gradient})"`));
  assert.match(svg, /stop-color="#54ECE7"/i);
  assert.match(svg, /stop-color="#658EFF"/i);
  // The package artwork enlarges the eye cutouts for the 22 px Installed list.
  const outline = d => d.split('Z')[0].trim().replace(/\s+([A-Z])/g, '$1');
  const artwork = svg.match(/<path\b[^>]*\sd="([^"]+)"/)[1];
  assert.equal(outline(artwork), outline(path.d));
  assert.equal(artwork.split('M').length, 4);
  assert.ok(svg.includes(`fill-rule="${path.fillRule}"`));
});

test('loading and reconnect screen renders a larger sky-blue sapphire whale rather than orange coral', () => {
  const shellSrc = read('client/src/10-studio-shell.js');
  assert.match(shellSrc, /BotMascotAvatar,\s*\{\s*seed:\s*'whale-loading',\s*style:\s*'whale',\s*palette:\s*'sapphire',\s*size:\s*96\s*\}/);
  const avatar = BotMascotAvatar({ seed: 'whale-loading', style: 'whale', palette: 'sapphire', size: 96 });
  assert.equal(avatar.props.width, 96);
  assert.equal(avatar.props.height, 96);
  const defs = avatar.children[0];
  const stopColors = defs.children.flatMap(g => g.children.map(stop => stop.props.stopColor));
  assert.ok(stopColors.includes('#8AC9FF'));
  assert.ok(stopColors.includes('#568DF9'));
  assert.ok(!stopColors.includes('#FF935C'));
});
